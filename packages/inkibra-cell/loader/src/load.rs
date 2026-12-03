//! One load: a thread that owns the engine and takes commands one at a
//! time. The loaded code runs only inside a step; between steps the load
//! waits here, for the next call or for the answer to a host call.

use crate::engine::{Load, Options, Step};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::ffi::{c_char, c_void};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

/// The prelude every load starts from: the value codec, then the globals
/// and the dispatcher.
pub const PRELUDE: &str = concat!(include_str!("../engine/codec.js"), "\n", include_str!("../engine/prelude.js"));
/// The engine build: a snapshot loads only into the build that wrote it.
pub const BUILD: &str = env!("CELL_LOADER_BUILD");

/// A load nobody has used for this long ends.
const IDLE: Duration = Duration::from_secs(600);
/// How long loaded code blocked on a synchronous host call waits for its answer.
const SYNC_WAIT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Setup {
    pub modules: Vec<(String, String)>,
    pub main: String,
    /// The caller's `env`, encoded (engine/codec.js).
    pub env: Value,
    pub memory: usize,
    pub step_ms: i64,
}

/// What a step ended with, as the caller is told.
#[derive(Debug, PartialEq)]
pub enum Reply {
    /// `{"ok":…}` or `{"error":…}`.
    Done(String),
    /// Host calls the code now waits on: `[{"call":N,"payload":…}]`.
    Wait(String),
    /// The code is blocked on one host call, whose payload this is.
    Sync(String),
    Fail(String),
    Refused(String),
}

pub enum Command {
    Call { request: String, reply: Sender<Reply> },
    Settle { call: i32, answer: String, failed: bool, reply: Sender<Reply> },
    SyncAnswer { answer: String, reply: Sender<Reply> },
    Snapshot { reply: Sender<Result<Vec<u8>, String>> },
    Stats { reply: Sender<Value> },
    Dispose,
}

/// What the thread and the engine's synchronous callback share. The
/// callback runs on the thread, inside a step, so nothing here is locked.
struct Shared {
    commands: Receiver<Command>,
    /// Who is told how the running step ends.
    reply: RefCell<Option<Sender<Reply>>>,
    /// Commands that arrived while the code was blocked on a synchronous call.
    inbox: RefCell<VecDeque<Command>>,
    ending: Cell<bool>,
}

/// The engine's synchronous host call: tells the caller, then waits here
/// for the answer.
unsafe extern "C" fn sync_call(opaque: *mut c_void, payload: *const c_char, len: usize, out_len: *mut usize) -> *mut c_char {
    // SAFETY: `opaque` is the thread's `Shared`, which outlives the engine;
    // `payload` is `len` bytes.
    let shared = &*(opaque as *const Shared);
    let payload = String::from_utf8_lossy(std::slice::from_raw_parts(payload.cast::<u8>(), len)).into_owned();
    let Some(reply) = shared.reply.borrow_mut().take() else {
        return std::ptr::null_mut();
    };
    if reply.send(Reply::Sync(payload)).is_err() {
        return std::ptr::null_mut();
    }
    loop {
        match shared.commands.recv_timeout(SYNC_WAIT) {
            Ok(Command::SyncAnswer { answer, reply }) => {
                *shared.reply.borrow_mut() = Some(reply);
                // The engine frees it.
                let text = libc::malloc(answer.len() + 1).cast::<u8>();
                if text.is_null() {
                    return std::ptr::null_mut();
                }
                std::ptr::copy_nonoverlapping(answer.as_ptr(), text, answer.len());
                *text.add(answer.len()) = 0;
                *out_len = answer.len();
                return text.cast();
            }
            Ok(Command::Dispose) | Err(_) => {
                shared.ending.set(true);
                return std::ptr::null_mut();
            }
            Ok(other) => shared.inbox.borrow_mut().push_back(other),
        }
    }
}

/// A snapshot as it leaves the helper: what the load was made of, then the
/// engine's bytes.
fn envelope(setup: &Setup, in_flight: bool, engine: &[u8]) -> Vec<u8> {
    let header = json!({
        "build": BUILD,
        "main": setup.main,
        "modules": setup.modules,
        "memory": setup.memory,
        "stepMs": setup.step_ms,
        "inFlight": in_flight,
    })
    .to_string();
    let mut out = Vec::with_capacity(8 + header.len() + engine.len());
    out.extend_from_slice(b"CLS1");
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(engine);
    out
}

/// The parts of an `envelope`, checked against this build.
fn open(snapshot: &[u8]) -> Result<(Setup, bool, &[u8]), String> {
    if snapshot.len() < 8 || &snapshot[..4] != b"CLS1" {
        return Err("not a load's snapshot".into());
    }
    let len = u32::from_le_bytes(snapshot[4..8].try_into().expect("four bytes")) as usize;
    let header = snapshot.get(8..8 + len).ok_or("the snapshot is cut short")?;
    let header: Value = serde_json::from_slice(header).map_err(|error| format!("the snapshot's header: {error}"))?;
    if header["build"] != BUILD {
        return Err(format!("the snapshot was written by loader build {}; this is {BUILD}", header["build"]));
    }
    let modules: Vec<(String, String)> = serde_json::from_value(header["modules"].clone()).map_err(|error| format!("the snapshot's modules: {error}"))?;
    let setup = Setup {
        modules,
        main: header["main"].as_str().unwrap_or_default().to_string(),
        env: Value::Null,
        memory: header["memory"].as_u64().unwrap_or(0) as usize,
        step_ms: header["stepMs"].as_i64().unwrap_or(0),
    };
    Ok((setup, header["inFlight"] == true, &snapshot[8 + len..]))
}

pub enum Source {
    Fresh(Setup),
    Snapshot(Vec<u8>),
}

/// Starts a load's thread; the sender is the load. `ended` runs as the
/// thread leaves.
pub fn spawn(source: Source, ended: impl FnOnce() + Send + 'static) -> Result<Sender<Command>, String> {
    let (commands, receiver) = channel();
    let (ready, started) = channel();
    std::thread::Builder::new()
        .name("load".into())
        // The engine's own stack limit is 1 MiB; leave it room.
        .stack_size(4 * 1024 * 1024)
        .spawn(move || {
            run(source, receiver, ready);
            ended();
        })
        .map_err(|error| format!("starting the load's thread: {error}"))?;
    started.recv().map_err(|_| "the load ended as it started".to_string())??;
    Ok(commands)
}

fn run(source: Source, commands: Receiver<Command>, ready: Sender<Result<(), String>>) {
    let shared = Box::new(Shared { commands, reply: RefCell::new(None), inbox: RefCell::new(VecDeque::new()), ending: Cell::new(false) });
    let opaque = (&*shared as *const Shared).cast_mut().cast::<c_void>();
    let made = (|| -> Result<(Load, Setup, bool), String> {
        match source {
            Source::Fresh(setup) => {
                let options = Options { memory_limit: setup.memory, step_ms: setup.step_ms, sync_call: Some(sync_call), opaque };
                let load = Load::new(&options, PRELUDE)?;
                for (name, text) in &setup.modules {
                    load.add_module(name, text);
                }
                match load.dispatch(&json!({ "setup": { "main": setup.main, "env": setup.env } }).to_string()) {
                    Step::Done(_) => Ok((load, setup, false)),
                    Step::Wait(text) | Step::Fail(text) | Step::Refused(text) => Err(format!("setting the load up: {text}")),
                }
            }
            Source::Snapshot(bytes) => {
                let (setup, in_flight, engine) = open(&bytes)?;
                let options = Options { memory_limit: setup.memory, step_ms: setup.step_ms, sync_call: Some(sync_call), opaque };
                let load = Load::restore(&options, engine)?;
                // For imports the code has yet to make.
                for (name, text) in &setup.modules {
                    load.add_module(name, text);
                }
                Ok((load, setup, in_flight))
            }
        }
    })();
    let (load, setup, mut in_flight) = match made {
        Ok(made) => {
            let _ = ready.send(Ok(()));
            made
        }
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    // Calls that arrived while one was in flight: a load runs one at a time.
    let mut deferred: VecDeque<(String, Sender<Reply>)> = VecDeque::new();
    let mut steps = 0u64;
    while !shared.ending.get() {
        let next = shared.inbox.borrow_mut().pop_front();
        let command = match next {
            Some(command) => command,
            None => match shared.commands.recv_timeout(IDLE) {
                Ok(command) => command,
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
            },
        };
        let step = match command {
            Command::Call { request, reply } => {
                if in_flight {
                    deferred.push_back((request, reply));
                    continue;
                }
                in_flight = true;
                *shared.reply.borrow_mut() = Some(reply);
                load.dispatch(&request)
            }
            Command::Settle { call, answer, failed, reply } => {
                if !in_flight {
                    let _ = reply.send(Reply::Refused("the load has no call in flight".into()));
                    continue;
                }
                *shared.reply.borrow_mut() = Some(reply);
                load.settle(call, &answer, failed)
            }
            Command::SyncAnswer { reply, .. } => {
                let _ = reply.send(Reply::Refused("the load is not blocked on a host call".into()));
                continue;
            }
            Command::Snapshot { reply } => {
                let _ = reply.send(load.snapshot().map(|engine| envelope(&setup, in_flight, &engine)));
                continue;
            }
            Command::Stats { reply } => {
                let _ = reply.send(json!({ "branches": load.branches(), "memory": load.memory(), "inFlight": in_flight, "steps": steps }));
                continue;
            }
            Command::Dispose => break,
        };
        steps += 1;
        let reply = shared.reply.borrow_mut().take();
        let told = match step {
            Step::Done(text) => {
                in_flight = false;
                Reply::Done(text)
            }
            Step::Wait(text) => Reply::Wait(text),
            Step::Refused(text) => Reply::Refused(text),
            Step::Fail(text) => {
                in_flight = false;
                Reply::Fail(text)
            }
        };
        if let Some(reply) = reply {
            let _ = reply.send(told);
        }
        if !in_flight {
            if let Some((request, reply)) = deferred.pop_front() {
                shared.inbox.borrow_mut().push_front(Command::Call { request, reply });
            }
        }
    }
    // The engine goes before what its callback points at.
    drop(load);
    drop(shared);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(main: &str) -> Setup {
        Setup { modules: vec![("main.js".into(), main.into())], main: "main.js".into(), env: json!({}), memory: 32 << 20, step_ms: 500 }
    }

    fn ask(load: &Sender<Command>, command: impl FnOnce(Sender<Reply>) -> Command) -> Reply {
        let (reply, answer) = channel();
        load.send(command(reply)).expect("the load is there");
        answer.recv().expect("an answer")
    }

    fn call(load: &Sender<Command>, method: &str, args: Value) -> Reply {
        ask(load, |reply| Command::Call { request: json!({ "call": { "method": method, "args": args } }).to_string(), reply })
    }

    fn done(reply: Reply) -> Value {
        match reply {
            Reply::Done(text) => serde_json::from_str(&text).expect("JSON"),
            other => panic!("not done: {other:?}"),
        }
    }

    #[test]
    fn a_call_returns_its_value_and_values_keep_their_types() {
        let load = spawn(
            Source::Fresh(setup(
                "export default { add: (a, b) => a + b, types: (m) => ({ size: m.size, when: new Date(5), bytes: new Uint8Array([1, 2, 255]), n: 10n }), fail() { const e = new RangeError('too far'); e.code = 'E_FAR'; throw e; } };",
            )),
            || {},
        )
        .expect("a load");
        assert_eq!(done(call(&load, "add", json!([2, 3]))), json!({ "ok": 5 }));
        let typed = done(call(&load, "types", json!([{ "$": "map", "v": [["a", 1], ["b", 2]] }])));
        assert_eq!(typed["ok"]["size"], 2);
        assert_eq!(typed["ok"]["when"], json!({ "$": "date", "v": 5 }));
        assert_eq!(typed["ok"]["bytes"], json!({ "$": "bytes", "type": "Uint8Array", "v": "AQL/" }));
        assert_eq!(typed["ok"]["n"], json!({ "$": "bigint", "v": "10" }));
        let failed = done(call(&load, "fail", json!([])));
        assert_eq!(failed["error"]["name"], "RangeError");
        assert_eq!(failed["error"]["message"], "too far");
        assert_eq!(failed["error"]["code"], "E_FAR");
        let missing = done(call(&load, "nope", json!([])));
        assert!(missing["error"]["message"].as_str().expect("text").contains("default.nope is not a function"));
    }

    #[test]
    fn code_waits_on_a_capability_and_goes_on_with_the_answer() {
        let mut made = setup("export default { async total(ids) { let sum = 0; for (const id of ids) sum += (await env.price(id)).cents; return sum; }, both: () => Promise.all([env.price('a'), env.price('b')]) };");
        made.env = json!({ "price": { "$": "capability", "v": 7 } });
        let load = spawn(Source::Fresh(made), || {}).expect("a load");
        let mut reply = call(&load, "total", json!([["x", "y"]]));
        for (index, id, cents) in [(0, "x", 150), (1, "y", 275)] {
            let Reply::Wait(text) = reply else { panic!("not waiting: {reply:?}") };
            let waiting: Value = serde_json::from_str(&text).expect("JSON");
            assert_eq!(waiting, json!([{ "call": index, "payload": { "capability": 7, "args": [id] } }]));
            reply = ask(&load, |reply| Command::Settle { call: index, answer: json!({ "ok": { "cents": cents } }).to_string(), failed: false, reply });
        }
        assert_eq!(done(reply), json!({ "ok": 425 }));
        // Two at once are reported together, and answered in any order.
        let Reply::Wait(text) = call(&load, "both", json!([])) else { panic!("not waiting") };
        assert_eq!(serde_json::from_str::<Value>(&text).expect("JSON").as_array().expect("calls").len(), 2);
        let Reply::Wait(rest) = ask(&load, |reply| Command::Settle { call: 3, answer: json!({ "ok": "B" }).to_string(), failed: false, reply }) else { panic!("not waiting") };
        assert_eq!(rest, "[]");
        assert_eq!(done(ask(&load, |reply| Command::Settle { call: 2, answer: json!({ "ok": "A" }).to_string(), failed: false, reply })), json!({ "ok": ["A", "B"] }));
        // An answer nobody waits for changes nothing.
        assert!(matches!(ask(&load, |reply| Command::Settle { call: 9, answer: "{}".into(), failed: false, reply }), Reply::Refused(_)));
    }

    #[test]
    fn a_capability_answers_synchronously_too_and_an_error_is_thrown_in_the_code() {
        let mut made = setup("export default { now: () => env.clock.sync() + 1, async safe() { try { await env.clock(); } catch (error) { return error.name + ': ' + error.message; } } };");
        made.env = json!({ "clock": { "$": "capability", "v": 1 } });
        let load = spawn(Source::Fresh(made), || {}).expect("a load");
        let Reply::Sync(payload) = call(&load, "now", json!([])) else { panic!("not blocked") };
        assert_eq!(serde_json::from_str::<Value>(&payload).expect("JSON"), json!({ "capability": 1, "args": [] }));
        assert_eq!(done(ask(&load, |reply| Command::SyncAnswer { answer: json!({ "ok": 41 }).to_string(), reply })), json!({ "ok": 42 }));
        let Reply::Wait(_) = call(&load, "safe", json!([])) else { panic!("not waiting") };
        let refused = json!({ "error": { "$": "error", "name": "TypeError", "message": "no clock here" } }).to_string();
        assert_eq!(done(ask(&load, |reply| Command::Settle { call: 0, answer: refused, failed: false, reply })), json!({ "ok": "TypeError: no clock here" }));
    }

    #[test]
    fn code_that_never_stops_or_takes_too_much_ends_its_load_only() {
        let load = spawn(Source::Fresh(setup("export default { spin() { for (;;); }, hoard() { const all = []; for (;;) all.push('x'.repeat(1 << 20) + all.length); } };")), || {}).expect("a load");
        let Reply::Fail(message) = call(&load, "spin", json!([])) else { panic!("it stopped by itself") };
        assert!(message.contains("more than 500 ms"), "{message}");
        assert!(matches!(call(&load, "hoard", json!([])), Reply::Fail(_)));
        let other = spawn(Source::Fresh(setup("export default { hoard() { const all = []; for (;;) all.push('x'.repeat(1 << 20) + all.length); }, fine: () => 1 };")), || {}).expect("a load");
        let hoarded = done(call(&other, "hoard", json!([])));
        assert!(hoarded["error"]["message"].as_str().expect("text").contains("out of memory"), "{hoarded}");
        assert_eq!(done(call(&other, "fine", json!([]))), json!({ "ok": 1 }));
    }

    #[test]
    fn a_waiting_load_is_written_out_and_goes_on_in_another() {
        let mut made = setup("let calls = 0; export default { async run(n) { const seen = []; for (let i = 0; i < n; i++) { seen.push(await env.step(i)); calls++; } return { seen, calls }; } };");
        made.env = json!({ "step": { "$": "capability", "v": 0 } });
        let first = spawn(Source::Fresh(made), || {}).expect("a load");
        let Reply::Wait(_) = call(&first, "run", json!([3])) else { panic!("not waiting") };
        let Reply::Wait(_) = ask(&first, |reply| Command::Settle { call: 0, answer: json!({ "ok": "a" }).to_string(), failed: false, reply }) else { panic!("not waiting") };
        let (reply, written) = channel();
        first.send(Command::Snapshot { reply }).expect("the load is there");
        let snapshot = written.recv().expect("an answer").expect("a snapshot");
        first.send(Command::Dispose).expect("the load is there");
        // Another load, from the bytes: it waits where the first did.
        let second = spawn(Source::Snapshot(snapshot.clone()), || {}).expect("a restored load");
        let Reply::Wait(_) = ask(&second, |reply| Command::Settle { call: 1, answer: json!({ "ok": "b" }).to_string(), failed: false, reply }) else { panic!("not waiting") };
        assert_eq!(done(ask(&second, |reply| Command::Settle { call: 2, answer: json!({ "ok": "c" }).to_string(), failed: false, reply })), json!({ "ok": { "seen": ["a", "b", "c"], "calls": 3 } }));
        // Bytes from another build are refused.
        let mut other = snapshot;
        let at = other.windows(BUILD.len()).position(|window| window == BUILD.as_bytes()).expect("the build in the header");
        other[at] ^= 1;
        assert!(spawn(Source::Snapshot(other), || {}).err().expect("refused").contains("loader build"));
    }
}
