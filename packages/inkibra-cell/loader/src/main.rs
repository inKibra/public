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
//!   POST /settle    {id, call, answer, order?} | {id, sync: true, answer} -> a step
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
use serde_json::value::RawValue;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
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
    answers: Arc<Answers>,
}
type Loads = Arc<Mutex<HashMap<String, Kept>>>;

/// How long an answer waits for the ones the caller gave before it.
const EARLIER_ANSWERS: Duration = Duration::from_secs(10);

/// Puts a load's answers in the order its caller gave them (`order`, from
/// 0): they come on connections of their own, so any may arrive first.
#[derive(Default)]
struct Answers {
    next: Mutex<u64>,
    came: Condvar,
}

impl Answers {
    /// Runs `send` once every earlier answer has gone; None, and nothing is
    /// sent, when one of them has not come `within` that time.
    fn in_order(&self, order: u64, within: Duration, send: impl FnOnce() -> bool) -> Option<bool> {
        let next = self.next.lock().expect("answers");
        let (mut next, waited) = self
            .came
            .wait_timeout_while(next, within, |next| *next < order)
            .expect("answers");
        if waited.timed_out() {
            return None;
        }
        let sent = send();
        *next = (*next).max(order + 1);
        self.came.notify_all();
        Some(sent)
    }
}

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
    assert!(engine::random(&mut bytes), "the kernel gives random bytes");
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
    let (method, path) = (
        first.next().unwrap_or_default().to_string(),
        first.next().unwrap_or_default().to_string(),
    );
    let mut length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value
                    .trim()
                    .parse()
                    .map_err(|_| "content-length is not a number".to_string())?;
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
    Ok(Request {
        method,
        path: path.split('?').next().unwrap_or_default().to_string(),
        body,
    })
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

/// A step as the caller is told. What the engine wrote is JSON already, and
/// goes on as it is: read into values and written again, an object's keys
/// would change their order, and half a surrogate pair would be refused.
fn step(reply: Reply) -> String {
    let told = |status: &str, name: &str, text: &str| {
        match serde_json::from_str::<&RawValue>(text) {
        Ok(json) => format!("{{\"status\":\"{status}\",\"{name}\":{json}}}"),
        Err(error) => json!({ "status": "failed", "message": format!("the loaded code's {name} is not JSON: {error}") }).to_string(),
    }
    };
    match reply {
        Reply::Done(text) => told("done", "result", &text),
        Reply::Wait(text) => told("wait", "calls", &text),
        Reply::Sync(text) => told("sync", "payload", &text),
        Reply::Fail(message) => json!({ "status": "failed", "message": message }).to_string(),
        Reply::Refused(message) => json!({ "status": "refused", "message": message }).to_string(),
    }
}

/// A request's parts, each as the JSON it came as.
type Parts = HashMap<String, Box<RawValue>>;

fn part<'a>(body: &'a Parts, name: &str, absent: &'a str) -> &'a str {
    body.get(name).map_or(absent, |value| value.get())
}

fn read<T: serde::de::DeserializeOwned>(body: &Parts, name: &str) -> Option<T> {
    serde_json::from_str(body.get(name)?.get()).ok()
}

/// A response: its status and its JSON, or bytes.
enum Answer {
    Json(u16, Value),
    Step(String),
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
            let oldest = held
                .iter()
                .filter(|(_, kept)| !kept.busy.load(Ordering::Relaxed))
                .min_by_key(|(_, kept)| kept.used.load(Ordering::Relaxed))
                .map(|(id, _)| id.clone());
            let Some(oldest) = oldest else {
                return Err(Answer::Json(
                    429,
                    json!({ "error": format!("this helper holds {MAX_LOADS} loads, each in the middle of a call") }),
                ));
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
    loads.lock().expect("loads").insert(
        id.clone(),
        Kept {
            commands,
            used: Arc::new(AtomicU64::new(now_ms())),
            busy: Arc::new(AtomicBool::new(false)),
            answers: Arc::default(),
        },
    );
    Ok(id)
}

fn handle(loads: &Loads, request: Request) -> Answer {
    if request.method == "GET" && request.path == "/stats" {
        return Answer::Json(
            200,
            json!({ "build": load::BUILD, "loads": loads.lock().expect("loads").len() }),
        );
    }
    if request.method != "POST" {
        return Answer::Json(404, json!({ "error": "no such route" }));
    }
    if request.path == "/restore" {
        let in_flight = request
            .body
            .windows(16)
            .any(|window| window == b"\"inFlight\":true,")
            || request
                .body
                .windows(15)
                .any(|window| window == b"\"inFlight\":true");
        return match add(loads, Source::Snapshot(request.body)) {
            Ok(id) => Answer::Json(200, json!({ "id": id, "inFlight": in_flight })),
            Err(answer) => answer,
        };
    }
    let body: Parts = match serde_json::from_slice(&request.body) {
        Ok(body) => body,
        Err(error) => {
            return Answer::Json(
                400,
                json!({ "error": format!("the body is not JSON: {error}") }),
            )
        }
    };
    if request.path == "/load" {
        let Some(modules) = read(&body, "modules") else {
            return Answer::Json(
                400,
                json!({ "error": "modules: an object of name to source, each as text" }),
            );
        };
        let Some(main) = read::<String>(&body, "main") else {
            return Answer::Json(400, json!({ "error": "main: the module to start from" }));
        };
        let setup = Setup {
            modules,
            main,
            env: part(&body, "env", "null").to_string(),
            memory: (read::<usize>(&body, "memoryMiB").unwrap_or(64))
                .clamp(*load::MEMORY_MIB.start(), *load::MEMORY_MIB.end())
                << 20,
            step_ms: read::<u64>(&body, "stepMs")
                .unwrap_or(1000)
                .clamp(10, 300_000),
        };
        return match add(loads, Source::Fresh(setup)) {
            Ok(id) => Answer::Json(200, json!({ "id": id })),
            Err(answer) => answer,
        };
    }
    let Some(id) = read::<String>(&body, "id") else {
        return Answer::Json(400, json!({ "error": "id: the load" }));
    };
    let Some(kept) = loads.lock().expect("loads").get(&id).cloned() else {
        return gone();
    };
    kept.used.store(now_ms(), Ordering::Relaxed);
    let commands = kept.commands.clone();
    let order = read::<u64>(&body, "order");
    let stepped = |command: &dyn Fn(Sender<Reply>) -> Command| -> Answer {
        let (reply, answer) = channel();
        let send = || commands.send(command(reply)).is_ok();
        let sent = match order {
            Some(order) => kept.answers.in_order(order, EARLIER_ANSWERS, send),
            None => Some(send()),
        };
        match sent {
            Some(true) => {}
            Some(false) => return gone(),
            // The code cannot go on without it, nor hear the later ones first.
            None => {
                loads.lock().expect("loads").remove(&id);
                let _ = commands.send(Command::Dispose);
                return Answer::Json(
                    500,
                    json!({ "error": "an earlier answer to the loaded code never came" }),
                );
            }
        }
        match answer.recv() {
            Ok(reply) => {
                kept.busy.store(
                    matches!(reply, Reply::Wait(_) | Reply::Sync(_)),
                    Ordering::Relaxed,
                );
                kept.used.store(now_ms(), Ordering::Relaxed);
                Answer::Step(step(reply))
            }
            Err(_) => gone(),
        }
    };
    match request.path.as_str() {
        "/call" => {
            let Some(method) = read::<String>(&body, "method") else {
                return Answer::Json(400, json!({ "error": "method: the method to call" }));
            };
            let call = format!(
                "{{\"call\":{{\"entrypoint\":{},\"method\":{},\"args\":{}}}}}",
                part(&body, "entrypoint", "null"),
                json!(method),
                part(&body, "args", "[]")
            );
            stepped(&|reply| Command::Call {
                request: call.clone(),
                reply,
            })
        }
        "/settle" => {
            let answer = part(&body, "answer", "null").to_string();
            if read::<bool>(&body, "sync") == Some(true) {
                return stepped(&|reply| Command::SyncAnswer {
                    answer: answer.clone(),
                    reply,
                });
            }
            let Some(call) = read::<u32>(&body, "call") else {
                return Answer::Json(400, json!({ "error": "call: the host call answered" }));
            };
            stepped(&|reply| Command::Settle {
                call,
                answer: answer.clone(),
                reply,
            })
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
            answer
                .recv()
                .map_or_else(|_| gone(), |stats| Answer::Json(200, stats))
        }
        "/dispose" => {
            let _ = commands.send(Command::Dispose);
            loads.lock().expect("loads").remove(&id);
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
                    Answer::Json(status, value) => respond(
                        &mut stream,
                        status,
                        "application/json",
                        value.to_string().as_bytes(),
                    ),
                    Answer::Step(text) => {
                        respond(&mut stream, 200, "application/json", text.as_bytes())
                    }
                    Answer::Bytes(bytes) => {
                        respond(&mut stream, 200, "application/octet-stream", &bytes)
                    }
                },
                Err(message) => respond(
                    &mut stream,
                    400,
                    "application/json",
                    json!({ "error": message }).to_string().as_bytes(),
                ),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_later_answer_is_not_sent_before_one_that_is_missing() {
        let answers = Answers::default();
        let sent = Mutex::new(Vec::new());
        let send = |order: u64, within: u64| {
            answers.in_order(order, Duration::from_millis(within), || {
                sent.lock().unwrap().push(order);
                true
            })
        };
        assert_eq!(send(1, 10), None);
        std::thread::scope(|scope| {
            scope.spawn(|| assert_eq!(send(1, 10_000), Some(true)));
            std::thread::sleep(Duration::from_millis(20));
            assert_eq!(send(0, 10), Some(true));
        });
        assert_eq!(*sent.lock().unwrap(), [0, 1]);
    }
}
