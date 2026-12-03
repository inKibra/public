//! `cell-loaderd`: the node's loader helper (docs/environments.md, "Worker
//! Loader"). Code a Worker loads at runtime runs here, in a process that
//! holds no secret, no database and no network: what it reaches of the
//! world, it reaches by asking the caller that loaded it.
//!
//! The node starts one for an environment on first use, sandboxed, and
//! carries its callers' requests to this socket (HTTP/1, one request a
//! connection):
//!
//!   POST /load      {modules, main, env, memoryMiB?, stepMs?}  -> {id}
//!   POST /call      {id, entrypoint?, method, args}            -> a step
//!   POST /settle    {id, call, answer} | {id, sync: true, answer} -> a step
//!   POST /snapshot  {id}                                        -> bytes
//!   POST /restore   bytes                                       -> {id, inFlight}
//!   POST /dispose   {id}
//!   GET  /stats
//!
//! A step is how far the loaded code got: `{status: "done", result}`,
//! `{status: "wait", calls}` (it waits on host calls, each answered with
//! /settle), `{status: "sync", payload}` (it is blocked on one, answered
//! with /settle `sync`), `{status: "failed" | "refused", message}`.
//!
//! usage: cell-loaderd SOCKET

mod engine;
mod load;

use load::{Command, Reply, Setup, Source};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The most loads one helper holds.
const MAX_LOADS: usize = 512;
/// The largest request body: a Worker's modules, or a snapshot.
const MAX_BODY: usize = 64 << 20;
/// A helper with no load and no request for this long leaves; the node
/// starts another on the next use.
const IDLE_EXIT: Duration = Duration::from_secs(300);

/// A load as the helper keeps it: its thread, when it was last used, and
/// whether a call is in flight (it then waits on its caller).
#[derive(Clone)]
struct Kept {
    commands: Sender<Command>,
    used: Arc<AtomicU64>,
    busy: Arc<AtomicBool>,
}
type Loads = Arc<Mutex<HashMap<String, Kept>>>;

fn now_ms() -> u64 {
    started().elapsed().as_millis() as u64
}

fn started() -> Instant {
    static STARTED: OnceLock<Instant> = OnceLock::new();
    *STARTED.get_or_init(Instant::now)
}
/// Milliseconds since the helper started, at the last request.
static LAST_REQUEST: AtomicU64 = AtomicU64::new(0);

fn random_id() -> String {
    let mut bytes = [0u8; 16];
    // SAFETY: the buffer is 16 writable bytes.
    let got = unsafe { libc::getrandom(bytes.as_mut_ptr().cast(), bytes.len(), 0) };
    assert_eq!(got, 16, "the kernel gives 16 random bytes");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

struct Request {
    method: String,
    path: String,
    body: Vec<u8>,
}

fn read_request(stream: &mut UnixStream) -> Result<Request, String> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 16384];
    let head_end = loop {
        if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        if buffer.len() > 65536 {
            return Err("the request's head is too long".into());
        }
        let n = stream.read(&mut chunk).map_err(|error| error.to_string())?;
        if n == 0 {
            return Err("the connection closed before a request".into());
        }
        buffer.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, path) = (first.next().unwrap_or_default().to_string(), first.next().unwrap_or_default().to_string());
    let mut length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().map_err(|_| "content-length is not a number".to_string())?;
            }
            if name.eq_ignore_ascii_case("transfer-encoding") {
                return Err("a body needs a content-length".into());
            }
        }
    }
    if length > MAX_BODY {
        return Err(format!("the body is over {MAX_BODY} bytes"));
    }
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut chunk).map_err(|error| error.to_string())?;
        if n == 0 {
            return Err("the connection closed inside the body".into());
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(length);
    Ok(Request { method, path: path.split('?').next().unwrap_or_default().to_string(), body })
}

fn respond(stream: &mut UnixStream, status: u16, content_type: &str, body: &[u8]) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        429 => "Too Many Requests",
        _ => "Error",
    };
    let head = format!("HTTP/1.1 {status} {reason}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
}

fn step(reply: Reply) -> Value {
    // What the engine wrote is JSON; carry it as JSON, not as text.
    let parsed = |text: &str| serde_json::from_str::<Value>(text).unwrap_or_else(|_| Value::String(text.to_string()));
    match reply {
        Reply::Done(text) => json!({ "status": "done", "result": parsed(&text) }),
        Reply::Wait(text) => json!({ "status": "wait", "calls": parsed(&text) }),
        Reply::Sync(text) => json!({ "status": "sync", "payload": parsed(&text) }),
        Reply::Fail(message) => json!({ "status": "failed", "message": message }),
        Reply::Refused(message) => json!({ "status": "refused", "message": message }),
    }
}

/// A response: its status and its JSON, or bytes.
enum Answer {
    Json(u16, Value),
    Bytes(Vec<u8>),
}

fn gone() -> Answer {
    Answer::Json(404, json!({ "error": "no such load" }))
}

fn add(loads: &Loads, source: Source) -> Result<String, Answer> {
    {
        // Full: the load longest unused goes, unless every one is in the
        // middle of a call. Its caller loads it again if it comes back.
        let mut held = loads.lock().expect("loads");
        if held.len() >= MAX_LOADS {
            let oldest = held.iter().filter(|(_, kept)| !kept.busy.load(Ordering::Relaxed)).min_by_key(|(_, kept)| kept.used.load(Ordering::Relaxed)).map(|(id, _)| id.clone());
            let Some(oldest) = oldest else {
                return Err(Answer::Json(429, json!({ "error": format!("this helper holds {MAX_LOADS} loads, each in the middle of a call") })));
            };
            if let Some(kept) = held.remove(&oldest) {
                let _ = kept.commands.send(Command::Dispose);
            }
        }
    }
    let id = random_id();
    let (ended_in, ended_id) = (loads.clone(), id.clone());
    let commands = load::spawn(source, move || {
        ended_in.lock().expect("loads").remove(&ended_id);
    })
    .map_err(|message| Answer::Json(400, json!({ "error": message })))?;
    loads.lock().expect("loads").insert(id.clone(), Kept { commands, used: Arc::new(AtomicU64::new(now_ms())), busy: Arc::new(AtomicBool::new(false)) });
    Ok(id)
}

fn handle(loads: &Loads, request: Request) -> Answer {
    if request.method == "GET" && request.path == "/stats" {
        return Answer::Json(200, json!({ "build": load::BUILD, "loads": loads.lock().expect("loads").len() }));
    }
    if request.method != "POST" {
        return Answer::Json(404, json!({ "error": "no such route" }));
    }
    if request.path == "/restore" {
        let in_flight = request.body.windows(16).any(|window| window == b"\"inFlight\":true,") || request.body.windows(15).any(|window| window == b"\"inFlight\":true");
        return match add(loads, Source::Snapshot(request.body)) {
            Ok(id) => Answer::Json(200, json!({ "id": id, "inFlight": in_flight })),
            Err(answer) => answer,
        };
    }
    let body: Value = match serde_json::from_slice(&request.body) {
        Ok(body) => body,
        Err(error) => return Answer::Json(400, json!({ "error": format!("the body is not JSON: {error}") })),
    };
    if request.path == "/load" {
        let Some(modules) = body["modules"].as_object() else {
            return Answer::Json(400, json!({ "error": "modules: an object of name to source" }));
        };
        let mut sources = Vec::with_capacity(modules.len());
        for (name, source) in modules {
            let Some(source) = source.as_str() else {
                return Answer::Json(400, json!({ "error": format!("module {name}: its source as text") }));
            };
            sources.push((name.clone(), source.to_string()));
        }
        let Some(main) = body["main"].as_str() else {
            return Answer::Json(400, json!({ "error": "main: the module to start from" }));
        };
        let setup = Setup {
            modules: sources,
            main: main.to_string(),
            env: body["env"].clone(),
            memory: (body["memoryMiB"].as_u64().unwrap_or(64).clamp(8, 1024) as usize) << 20,
            step_ms: body["stepMs"].as_i64().unwrap_or(1000).clamp(10, 300_000),
        };
        return match add(loads, Source::Fresh(setup)) {
            Ok(id) => Answer::Json(200, json!({ "id": id })),
            Err(answer) => answer,
        };
    }
    let Some(id) = body["id"].as_str() else {
        return Answer::Json(400, json!({ "error": "id: the load" }));
    };
    let Some(kept) = loads.lock().expect("loads").get(id).cloned() else {
        return gone();
    };
    kept.used.store(now_ms(), Ordering::Relaxed);
    let commands = kept.commands.clone();
    let stepped = |command: &dyn Fn(Sender<Reply>) -> Command| -> Answer {
        let (reply, answer) = channel();
        if commands.send(command(reply)).is_err() {
            return gone();
        }
        match answer.recv() {
            Ok(reply) => {
                kept.busy.store(matches!(reply, Reply::Wait(_) | Reply::Sync(_)), Ordering::Relaxed);
                kept.used.store(now_ms(), Ordering::Relaxed);
                Answer::Json(200, step(reply))
            }
            Err(_) => gone(),
        }
    };
    match request.path.as_str() {
        "/call" => {
            let Some(method) = body["method"].as_str() else {
                return Answer::Json(400, json!({ "error": "method: the method to call" }));
            };
            let call = json!({ "call": { "entrypoint": body["entrypoint"], "method": method, "args": body.get("args").cloned().unwrap_or_else(|| json!([])) } }).to_string();
            stepped(&|reply| Command::Call { request: call.clone(), reply })
        }
        "/settle" => {
            let answer = body["answer"].to_string();
            if body["sync"] == true {
                return stepped(&|reply| Command::SyncAnswer { answer: answer.clone(), reply });
            }
            let Some(call) = body["call"].as_i64() else {
                return Answer::Json(400, json!({ "error": "call: the host call answered" }));
            };
            stepped(&|reply| Command::Settle { call: call as i32, answer: answer.clone(), failed: false, reply })
        }
        "/snapshot" => {
            let (reply, answer) = channel();
            if commands.send(Command::Snapshot { reply }).is_err() {
                return gone();
            }
            match answer.recv() {
                Ok(Ok(bytes)) => Answer::Bytes(bytes),
                Ok(Err(message)) => Answer::Json(400, json!({ "error": message })),
                Err(_) => gone(),
            }
        }
        "/stats" => {
            let (reply, answer) = channel();
            if commands.send(Command::Stats { reply }).is_err() {
                return gone();
            }
            answer.recv().map_or_else(|_| gone(), |stats| Answer::Json(200, stats))
        }
        "/dispose" => {
            let _ = commands.send(Command::Dispose);
            loads.lock().expect("loads").remove(id);
            Answer::Json(200, json!({ "disposed": true }))
        }
        _ => Answer::Json(404, json!({ "error": "no such route" })),
    }
}

fn main() {
    let Some(socket) = std::env::args().nth(1) else {
        eprintln!("usage: cell-loaderd SOCKET");
        std::process::exit(2);
    };
    let _ = std::fs::remove_file(&socket);
    let listener = match UnixListener::bind(&socket) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("cell-loaderd: {socket}: {error}");
            std::process::exit(1);
        }
    };
    started();
    let loads: Loads = Arc::new(Mutex::new(HashMap::new()));
    let watched = loads.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(15));
        let idle = now_ms().saturating_sub(LAST_REQUEST.load(Ordering::Relaxed));
        if idle > IDLE_EXIT.as_millis() as u64 && watched.lock().expect("loads").is_empty() {
            std::process::exit(0);
        }
    });
    eprintln!("cell-loaderd {} listening at {socket}", load::BUILD);
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let loads = loads.clone();
        std::thread::spawn(move || {
            LAST_REQUEST.store(now_ms(), Ordering::Relaxed);
            match read_request(&mut stream) {
                Ok(request) => match handle(&loads, request) {
                    Answer::Json(status, value) => respond(&mut stream, status, "application/json", value.to_string().as_bytes()),
                    Answer::Bytes(bytes) => respond(&mut stream, 200, "application/octet-stream", &bytes),
                },
                Err(message) => respond(&mut stream, 400, "application/json", json!({ "error": message }).to_string().as_bytes()),
            }
        });
    }
}
