//! One load: a thread that owns the engine and takes commands one at a
//! time. The loaded code runs only inside a step; between steps the load
//! waits here, for the next call or for the answer to a host call.

use crate::engine::{Load, Options, Step};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

/// The prelude every load starts from: the value codec, then the globals
/// and the dispatcher.
pub const PRELUDE: &str = concat!(
    include_str!("../engine/codec.js"),
    "\n",
    include_str!("../engine/prelude.js")
);
/// The engine build: a snapshot loads only into the build that wrote it.
pub const BUILD: &str = env!("CELL_LOADER_BUILD");

/// A load nobody has used for this long ends.
const IDLE: Duration = Duration::from_secs(600);
/// How long loaded code blocked on a synchronous host call waits for its answer.
const SYNC_WAIT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Setup {
    pub modules: BTreeMap<String, String>,
    pub main: String,
    /// The caller's `env`, encoded (engine/codec.js).
    pub env: String,
    pub memory: usize,
    pub step_ms: u64,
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
    Call {
        request: String,
        reply: Sender<Reply>,
    },
    Settle {
        call: u32,
        answer: String,
        reply: Sender<Reply>,
    },
    SyncAnswer {
        answer: String,
        reply: Sender<Reply>,
    },
    Snapshot {
        reply: Sender<Result<Vec<u8>, String>>,
    },
    Stats {
        reply: Sender<Value>,
    },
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

impl Shared {
    /// The engine's synchronous host call: tells the caller, then waits
    /// here for the answer.
    fn sync_call(&self, payload: String) -> Option<String> {
        self.reply.take()?.send(Reply::Sync(payload)).ok()?;
        loop {
            match self.commands.recv_timeout(SYNC_WAIT) {
                Ok(Command::SyncAnswer { answer, reply }) => {
                    self.reply.replace(Some(reply));
                    return Some(answer);
                }
                Ok(Command::Dispose) | Err(_) => {
                    self.ending.set(true);
                    return None;
                }
                Ok(other) => self.inbox.borrow_mut().push_back(other),
            }
        }
    }
}

/// The memory a load may be given.
pub const MEMORY_MIB: std::ops::RangeInclusive<usize> = 8..=1024;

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
    let header = snapshot
        .get(8..8 + len)
        .ok_or("the snapshot is cut short")?;
    let header: Value = serde_json::from_slice(header)
        .map_err(|error| format!("the snapshot's header: {error}"))?;
    if header["build"] != BUILD {
        return Err(format!(
            "the snapshot was written by loader build {}; this is {BUILD}",
            header["build"]
        ));
    }
    let modules: BTreeMap<String, String> = serde_json::from_value(header["modules"].clone())
        .map_err(|error| format!("the snapshot's modules: {error}"))?;
    // (Before the heap is made: its size is the snapshot's to say, up to this.)
    let memory = header["memory"].as_u64().unwrap_or(0) as usize;
    if !(MEMORY_MIB.start() << 20..=MEMORY_MIB.end() << 20).contains(&memory) {
        return Err(format!("the snapshot's memory limit: {memory} bytes"));
    }
    let setup = Setup {
        modules,
        main: header["main"].as_str().unwrap_or_default().to_string(),
        env: "null".into(),
        memory,
        step_ms: header["stepMs"].as_u64().unwrap_or(0),
    };
    Ok((setup, header["inFlight"] == true, &snapshot[8 + len..]))
}

pub enum Source {
    Fresh(Setup),
    Snapshot(Vec<u8>),
}

/// Starts a load's thread; the sender is the load. `ended` runs as the
/// thread leaves.
pub fn spawn(
    source: Source,
    ended: impl FnOnce() + Send + 'static,
) -> Result<Sender<Command>, String> {
    let (commands, receiver) = channel();
    let (ready, started) = channel();
    std::thread::Builder::new()
        .name("load".into())
        .spawn(move || {
            run(source, receiver, ready);
            ended();
        })
        .map_err(|error| format!("starting the load's thread: {error}"))?;
    started
        .recv()
        .map_err(|_| "the load ended as it started".to_string())??;
    Ok(commands)
}

fn run(source: Source, commands: Receiver<Command>, ready: Sender<Result<(), String>>) {
    let shared = Rc::new(Shared {
        commands,
        reply: RefCell::new(None),
        inbox: RefCell::new(VecDeque::new()),
        ending: Cell::new(false),
    });
    let options = |setup: &Setup| {
        let asked = shared.clone();
        Options {
            memory: setup.memory,
            step_ms: setup.step_ms,
            sync_call: Box::new(move |payload| asked.sync_call(payload)),
        }
    };
    let made = (|| -> Result<(Load, Setup, bool), String> {
        match source {
            Source::Fresh(setup) => {
                let load = Load::new(options(&setup), setup.modules.clone())?;
                match load.dispatch(&format!(
                    "{{\"setup\":{{\"main\":{},\"env\":{}}}}}",
                    json!(setup.main),
                    setup.env
                )) {
                    Step::Done(_) => Ok((load, setup, false)),
                    Step::Wait(text) | Step::Fail(text) | Step::Refused(text) => {
                        Err(format!("setting the load up: {text}"))
                    }
                }
            }
            Source::Snapshot(bytes) => {
                let (setup, in_flight, engine) = open(&bytes)?;
                // (The modules, for imports the code has yet to make.)
                Ok((
                    Load::restore(options(&setup), setup.modules.clone(), engine)?,
                    setup,
                    in_flight,
                ))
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
                shared.reply.replace(Some(reply));
                load.dispatch(&request)
            }
            Command::Settle {
                call,
                answer,
                reply,
            } => {
                if !in_flight {
                    let _ = reply.send(Reply::Refused("the load has no call in flight".into()));
                    continue;
                }
                shared.reply.replace(Some(reply));
                load.settle(call, &answer)
            }
            Command::SyncAnswer { reply, .. } => {
                let _ = reply.send(Reply::Refused(
                    "the load is not blocked on a host call".into(),
                ));
                continue;
            }
            Command::Snapshot { reply } => {
                let _ = reply.send(
                    load.snapshot()
                        .map(|engine| envelope(&setup, in_flight, &engine)),
                );
                continue;
            }
            Command::Stats { reply } => {
                let _ = reply.send(json!({ "fuel": load.fuel(), "memory": load.memory(), "inFlight": in_flight, "steps": steps }));
                continue;
            }
            Command::Dispose => break,
        };
        steps += 1;
        let reply = shared.reply.take();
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
                shared
                    .inbox
                    .borrow_mut()
                    .push_front(Command::Call { request, reply });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(main: &str) -> Setup {
        Setup {
            modules: BTreeMap::from([("main.js".into(), main.into())]),
            main: "main.js".into(),
            env: "{}".into(),
            memory: 32 << 20,
            step_ms: 500,
        }
    }

    fn ask(load: &Sender<Command>, command: impl FnOnce(Sender<Reply>) -> Command) -> Reply {
        let (reply, answer) = channel();
        load.send(command(reply)).expect("the load is there");
        answer.recv().expect("an answer")
    }

    fn call(load: &Sender<Command>, method: &str, args: Value) -> Reply {
        ask(load, |reply| Command::Call {
            request: json!({ "call": { "method": method, "args": args } }).to_string(),
            reply,
        })
    }

    fn numbers(waiting: &str) -> Vec<u32> {
        serde_json::from_str::<Value>(waiting)
            .expect("JSON")
            .as_array()
            .expect("calls")
            .iter()
            .map(|c| c["call"].as_u64().expect("a number") as u32)
            .collect()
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
        let typed = done(call(
            &load,
            "types",
            json!([{ "$": "map", "v": [["a", 1], ["b", 2]] }]),
        ));
        assert_eq!(typed["ok"]["size"], 2);
        assert_eq!(typed["ok"]["when"], json!({ "$": "date", "v": 5 }));
        assert_eq!(
            typed["ok"]["bytes"],
            json!({ "$": "bytes", "type": "Uint8Array", "v": "AQL/" })
        );
        assert_eq!(typed["ok"]["n"], json!({ "$": "bigint", "v": "10" }));
        let failed = done(call(&load, "fail", json!([])));
        assert_eq!(failed["error"]["name"], "RangeError");
        assert_eq!(failed["error"]["message"], "too far");
        assert_eq!(failed["error"]["code"], "E_FAR");
        let missing = done(call(&load, "nope", json!([])));
        assert!(missing["error"]["message"]
            .as_str()
            .expect("text")
            .contains("default.nope is not a function"));
    }

    #[test]
    fn code_waits_on_a_capability_and_goes_on_with_the_answer() {
        let mut made = setup("export default { async total(ids) { let sum = 0; for (const id of ids) sum += (await env.price(id)).cents; return sum; }, both: () => Promise.all([env.price('a'), env.price('b')]) };");
        made.env = json!({ "price": { "$": "capability", "v": 7 } }).to_string();
        let load = spawn(Source::Fresh(made), || {}).expect("a load");
        let mut reply = call(&load, "total", json!([["x", "y"]]));
        for (index, id, cents) in [(0, "x", 150), (1, "y", 275)] {
            let Reply::Wait(text) = reply else {
                panic!("not waiting: {reply:?}")
            };
            let waiting: Value = serde_json::from_str(&text).expect("JSON");
            let _ = index;
            let at = waiting[0]["call"].as_u64().expect("a number") as u32;
            assert_eq!(
                waiting,
                json!([{ "call": at, "payload": { "capability": 7, "args": [id] } }])
            );
            reply = ask(&load, |reply| Command::Settle {
                call: at,
                answer: json!({ "ok": { "cents": cents } }).to_string(),
                reply,
            });
        }
        assert_eq!(done(reply), json!({ "ok": 425 }));
        // Two at once are reported together, and answered in any order.
        let Reply::Wait(text) = call(&load, "both", json!([])) else {
            panic!("not waiting")
        };
        let two = numbers(&text);
        assert_eq!(two.len(), 2);
        let Reply::Wait(rest) = ask(&load, |reply| Command::Settle {
            call: two[1],
            answer: json!({ "ok": "B" }).to_string(),
            reply,
        }) else {
            panic!("not waiting")
        };
        assert_eq!(rest, "[]");
        assert_eq!(
            done(ask(&load, |reply| Command::Settle {
                call: two[0],
                answer: json!({ "ok": "A" }).to_string(),
                reply
            })),
            json!({ "ok": ["A", "B"] })
        );
        // An answer nobody waits for changes nothing.
        assert!(matches!(
            ask(&load, |reply| Command::Settle {
                call: 900,
                answer: "{}".into(),
                reply
            }),
            Reply::Refused(_)
        ));
    }

    #[test]
    fn a_capability_answers_synchronously_too_and_an_error_is_thrown_in_the_code() {
        let mut made = setup("export default { now: () => env.clock.sync() + 1, async safe() { try { await env.clock(); } catch (error) { return error.name + ': ' + error.message; } } };");
        made.env = json!({ "clock": { "$": "capability", "v": 1 } }).to_string();
        let load = spawn(Source::Fresh(made), || {}).expect("a load");
        let Reply::Sync(payload) = call(&load, "now", json!([])) else {
            panic!("not blocked")
        };
        assert_eq!(
            serde_json::from_str::<Value>(&payload).expect("JSON"),
            json!({ "capability": 1, "args": [] })
        );
        assert_eq!(
            done(ask(&load, |reply| Command::SyncAnswer {
                answer: json!({ "ok": 41 }).to_string(),
                reply
            })),
            json!({ "ok": 42 })
        );
        let Reply::Wait(at) = call(&load, "safe", json!([])) else {
            panic!("not waiting")
        };
        let refused =
            json!({ "error": { "$": "error", "name": "TypeError", "message": "no clock here" } })
                .to_string();
        assert_eq!(
            done(ask(&load, |reply| Command::Settle {
                call: numbers(&at)[0],
                answer: refused,
                reply
            })),
            json!({ "ok": "TypeError: no clock here" })
        );
    }

    #[test]
    fn code_that_never_stops_or_takes_too_much_ends_its_load_only() {
        let load = spawn(Source::Fresh(setup("export default { spin() { for (;;); }, hoard() { const all = []; for (;;) all.push('x'.repeat(1 << 20) + all.length); } };")), || {}).expect("a load");
        let Reply::Fail(message) = call(&load, "spin", json!([])) else {
            panic!("it stopped by itself")
        };
        assert!(message.contains("more than 500 ms"), "{message}");
        assert!(matches!(call(&load, "hoard", json!([])), Reply::Fail(_)));
        let mut roomy = setup("export default { hoard() { const all = []; for (;;) all.push('x'.repeat(1 << 20) + all.length); }, fine: () => 1 };");
        // (Time enough to fill its memory on a busy machine.)
        roomy.step_ms = 20_000;
        let other = spawn(Source::Fresh(roomy), || {}).expect("a load");
        let hoarded = done(call(&other, "hoard", json!([])));
        assert!(
            hoarded["error"]["message"]
                .as_str()
                .expect("text")
                .contains("exceeded its memory limit"),
            "{hoarded}"
        );
        assert_eq!(done(call(&other, "fine", json!([]))), json!({ "ok": 1 }));
    }

    #[test]
    fn a_waiting_load_is_written_out_and_goes_on_in_another() {
        let mut made = setup("let calls = 0; export default { async run(n) { const seen = []; for (let i = 0; i < n; i++) { seen.push(await env.step(i)); calls++; } return { seen, calls }; } };");
        made.env = json!({ "step": { "$": "capability", "v": 0 } }).to_string();
        let first = spawn(Source::Fresh(made), || {}).expect("a load");
        let Reply::Wait(one) = call(&first, "run", json!([3])) else {
            panic!("not waiting")
        };
        let Reply::Wait(two) = ask(&first, |reply| Command::Settle {
            call: numbers(&one)[0],
            answer: json!({ "ok": "a" }).to_string(),
            reply,
        }) else {
            panic!("not waiting")
        };
        let (reply, written) = channel();
        first
            .send(Command::Snapshot { reply })
            .expect("the load is there");
        let snapshot = written.recv().expect("an answer").expect("a snapshot");
        first.send(Command::Dispose).expect("the load is there");
        // Another load, from the bytes: it waits where the first did.
        let second = spawn(Source::Snapshot(snapshot.clone()), || {}).expect("a restored load");
        let Reply::Wait(three) = ask(&second, |reply| Command::Settle {
            call: numbers(&two)[0],
            answer: json!({ "ok": "b" }).to_string(),
            reply,
        }) else {
            panic!("not waiting")
        };
        assert_eq!(
            done(ask(&second, |reply| Command::Settle {
                call: numbers(&three)[0],
                answer: json!({ "ok": "c" }).to_string(),
                reply
            })),
            json!({ "ok": { "seen": ["a", "b", "c"], "calls": 3 } })
        );
        // Bytes from another build are refused.
        let mut other = snapshot;
        let at = other
            .windows(BUILD.len())
            .position(|window| window == BUILD.as_bytes())
            .expect("the build in the header");
        other[at] ^= 1;
        assert!(spawn(Source::Snapshot(other), || {})
            .err()
            .expect("refused")
            .contains("loader build"));
    }
}
