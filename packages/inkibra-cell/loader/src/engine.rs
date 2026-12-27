//! The engine, djs, for one loaded Worker: a VM driven in steps by the
//! thread that owns it.
//!
//! The loaded code reaches the host only through the natives below, which
//! the prelude (engine/prelude.js) wraps. A host call is a promise the host
//! settles, so the VM is idle while it waits and can be written out.
//!
//! Every load starts from one heap, the prelude's, made once per process
//! and copied. A snapshot is the load's heap as it stands, less what it
//! still has of that one: the engine is deterministic, so every process of
//! a build makes the same. (djs also has a snapshot later builds can read,
//! but not yet of a heap with ES modules in it.)

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use djs_core::interp::{realm, ErrorKind, Intrinsic};
use djs_core::value::Value;
use djs_core::vm::{ExecOptions, ModuleKind, ModuleLoader, ModuleSource, Status, Vm, VmOptions};

/// Answers a host call the loaded code makes synchronously; None when nobody does.
pub type SyncCall = Box<dyn Fn(String) -> Option<String>>;

pub struct Options {
    pub memory: usize,
    pub step_ms: u64,
    pub sync_call: SyncCall,
}

/// What a step ended with.
#[derive(Debug, PartialEq)]
pub enum Step {
    /// The call's result, as the prelude wrote it: `{"ok":…}` or `{"error":…}`.
    Done(String),
    /// The code waits on host calls: a JSON array of the ones not yet reported.
    Wait(String),
    /// The load cannot go on.
    Fail(String),
    /// The step was not taken; the load is as it was.
    Refused(String),
}

const HOST_CALL: u32 = 1;
const HOST_CALL_SYNC: u32 = 2;
const RANDOM: u32 = 3;
const LOG: u32 = 4;
const NOW: u32 = 5;
/// The natives: a number, a global's name, and whether a call is a promise.
const NATIVES: [(u32, &str, bool); 5] = [
    (HOST_CALL, "__hostCall", true),
    (HOST_CALL_SYNC, "__hostCallSync", false),
    (RANDOM, "__random", false),
    (LOG, "__log", false),
    (NOW, "__now", false),
];
const PRELUDE: &str = "cell:loader-prelude";
/// How much runs between two looks at the clock (about a millisecond).
const SLICE: u64 = 200_000;
/// The most random bytes one call gives.
const RANDOM_MAX: usize = 65_536;

thread_local! {
    /// When the step running on this thread is out of time. (The engine's
    /// own look, inside a long builtin, is a plain function.)
    static DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) };
}

fn out_of_time() -> bool {
    DEADLINE.get().is_some_and(|at| Instant::now() >= at)
}

pub fn random(bytes: &mut [u8]) -> bool {
    // (At most 256 at once; Linux and macOS both have it.)
    bytes.chunks_mut(256).all(|chunk| {
        // SAFETY: `chunk` is writable for its length.
        unsafe { libc::getentropy(chunk.as_mut_ptr().cast(), chunk.len()) == 0 }
    })
}

fn vm_options(memory: usize) -> VmOptions {
    VmOptions {
        memory_limit: memory,
        exec: ExecOptions {
            // Code that is out of memory ends; no `catch` of its own sees it.
            fatal_out_of_memory: true,
            ..ExecOptions::default()
        },
        ..VmOptions::default()
    }
}

/// A Worker Loader's modules: a relative specifier against its importer's
/// directory, any other a module's exact name.
struct Modules<'a>(&'a BTreeMap<String, String>);

impl ModuleLoader for Modules<'_> {
    fn resolve(
        &mut self,
        specifier: &str,
        referrer: Option<&str>,
        _attributes: &[(&str, &str)],
    ) -> Result<String, String> {
        if !specifier.starts_with("./") && !specifier.starts_with("../") {
            return Ok(specifier.to_string());
        }
        let mut path: Vec<&str> = referrer.unwrap_or_default().split('/').collect();
        path.pop();
        for segment in specifier.split('/') {
            match segment {
                "" | "." => {}
                ".." => {
                    path.pop();
                }
                name => path.push(name),
            }
        }
        Ok(path.join("/"))
    }

    fn load(&mut self, key: &str) -> Result<ModuleSource, String> {
        let text = self
            .0
            .get(key)
            .ok_or_else(|| format!("No such module \"{key}\"."))?;
        Ok(ModuleSource {
            text: text.clone(),
            kind: ModuleKind::JavaScript,
        })
    }
}

/// The heap every load starts from: the natives, and the prelude run.
fn start() -> &'static [u8] {
    static START: OnceLock<Vec<u8>> = OnceLock::new();
    START.get_or_init(|| {
        // (The prelude is this build's own: what it cannot do is a bug here.)
        make_start().unwrap_or_else(|error| panic!("the loader's prelude: {error}"))
    })
}

fn make_start() -> Result<Vec<u8>, String> {
    let engine = |error: &dyn std::fmt::Debug| format!("{error:?}");
    let mut vm = djs_prelude::new_vm(vm_options(64 << 20)).map_err(|error| engine(&error))?;
    for (id, name, promised) in NATIVES {
        let native = if promised {
            vm.new_async_host_function(id, name)
        } else {
            vm.new_host_function(id, name)
        }
        .map_err(|error| engine(&error))?;
        vm.define_global(name, native)
            .map_err(|error| engine(&error))?;
    }
    vm.set_dynamic_import(true)
        .map_err(|error| engine(&error))?;
    let modules = BTreeMap::from([(PRELUDE.to_string(), crate::load::PRELUDE.to_string())]);
    if let Err(error) = vm.load_module(PRELUDE, &mut Modules(&modules)) {
        return Err(vm.display(error));
    }
    vm.evaluate_module(PRELUDE)
        .map_err(|error| engine(&error))?;
    loop {
        match vm.run(SLICE) {
            Status::OutOfFuel => {}
            Status::Done(value) => {
                if let Some(Some(Err(error))) = vm.promise_state(value) {
                    return Err(vm.display(error));
                }
                break;
            }
            Status::Threw(error) => return Err(vm.display(error)),
            other => return Err(format!("it stopped: {other:?}")),
        }
    }
    vm.seal().map_err(|error| engine(&error))?;
    Ok(vm.image().to_vec())
}

// ---- a heap, as what differs from the one it started from -----------------------------

/// The size compared and kept.
const BLOCK: usize = 64;

/// The blocks of `heap` that are not `start`'s: runs of `[offset, length, bytes]`, after its size.
fn difference(start: &[u8], heap: &[u8]) -> Vec<u8> {
    let mut out = (heap.len() as u32).to_le_bytes().to_vec();
    let same = |at: usize| {
        let end = (at + BLOCK).min(heap.len());
        start.get(at..end) == Some(&heap[at..end])
    };
    let mut at = 0;
    while at < heap.len() {
        if same(at) {
            at += BLOCK;
            continue;
        }
        let from = at;
        while at < heap.len() && !same(at) {
            at += BLOCK;
        }
        let run = &heap[from..at.min(heap.len())];
        out.extend_from_slice(&(from as u32).to_le_bytes());
        out.extend_from_slice(&(run.len() as u32).to_le_bytes());
        out.extend_from_slice(run);
    }
    out
}

/// The heap `difference` was made of; None when `bytes` are not one.
fn applied(start: &[u8], bytes: &[u8], most: usize) -> Option<Vec<u8>> {
    let number = |at: usize| -> Option<usize> {
        let bytes = bytes.get(at..at + 4)?;
        Some(u32::from_le_bytes(bytes.try_into().ok()?) as usize)
    };
    let size = number(0)?;
    if size > most {
        return None;
    }
    let mut heap = start[..start.len().min(size)].to_vec();
    heap.resize(size, 0);
    let mut at = 4;
    while at < bytes.len() {
        let (from, length) = (number(at)?, number(at + 4)?);
        at += 8;
        heap.get_mut(from..from.checked_add(length)?)?
            .copy_from_slice(bytes.get(at..at + length)?);
        at += length;
    }
    Some(heap)
}

// ---- a load ------------------------------------------------------------------------------

pub struct Load {
    vm: RefCell<Vm>,
    modules: BTreeMap<String, String>,
    options: Options,
    /// The code's own time, over every process it ran in.
    began: Instant,
    before: Duration,
    fuel: Cell<u64>,
    ended: Cell<bool>,
}

impl Load {
    pub fn new(options: Options, modules: BTreeMap<String, String>) -> Result<Load, String> {
        let heap = start().to_vec();
        let mut vm = Vm::from_bytes_trusted(heap, vm_options(options.memory))
            .map_err(|error| format!("{error:?}"))?;
        let mut seed = [0; 8];
        if !random(&mut seed) {
            return Err("no entropy".into());
        }
        vm.set_random_seed(u64::from_le_bytes(seed));
        Ok(Load::over(vm, options, modules, Duration::ZERO))
    }

    /// A load from `snapshot`'s bytes, on the same build. The whole heap is
    /// checked before anything of it runs.
    pub fn restore(
        options: Options,
        modules: BTreeMap<String, String>,
        snapshot: &[u8],
    ) -> Result<Load, String> {
        let (time, heap) = snapshot
            .split_at_checked(8)
            .ok_or("the snapshot is cut short")?;
        let before = Duration::from_micros(u64::from_le_bytes(time.try_into().expect("8 bytes")));
        let heap = applied(start(), heap, options.memory).ok_or("the snapshot is damaged")?;
        let vm = Vm::from_bytes(heap, vm_options(options.memory))
            .map_err(|error| format!("the snapshot does not load: {error:?}"))?;
        Ok(Load::over(vm, options, modules, before))
    }

    fn over(
        mut vm: Vm,
        options: Options,
        modules: BTreeMap<String, String>,
        before: Duration,
    ) -> Load {
        vm.set_interrupt(Some(out_of_time));
        Load {
            vm: RefCell::new(vm),
            modules,
            options,
            began: Instant::now(),
            before,
            fuel: Cell::new(0),
            ended: Cell::new(false),
        }
    }

    pub fn dispatch(&self, request: &str) -> Step {
        self.step(|vm| {
            let dispatch = vm
                .global_path("__dispatch")
                .ok_or("the loaded code removed the loader's dispatcher")?;
            let request = self.string(vm, request)?;
            vm.call(dispatch, Value::UNDEFINED, &[request])
                .map_err(|error| format!("{error:?}"))
        })
    }

    pub fn settle(&self, call: u32, answer: &str) -> Step {
        if !self.ended.get() && self.vm.borrow().host_call(call).is_none() {
            // Not this load's to answer: nothing changes.
            return Step::Refused("no such host call is waiting".into());
        }
        self.step(|vm| {
            let answer = self.string(vm, answer)?;
            vm.resolve_host_call(call, Ok(answer))
                .map_err(|error| format!("{error:?}"))
        })
    }

    /// The load as it is, for `restore`: only while it waits or rests.
    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        if self.ended.get() {
            return Err("the load has ended".into());
        }
        let mut vm = self.vm.borrow_mut();
        vm.collect().map_err(|error| format!("{error:?}"))?;
        let mut out = (self.time().as_micros() as u64).to_le_bytes().to_vec();
        out.extend(difference(start(), vm.image()));
        Ok(out)
    }

    /// The work done so far, in the engine's own units.
    pub fn fuel(&self) -> u64 {
        self.fuel.get()
    }

    pub fn memory(&self) -> usize {
        self.vm.borrow().heap().arena().len() as usize
    }

    fn time(&self) -> Duration {
        self.before + self.began.elapsed()
    }

    fn string(&self, vm: &mut Vm, text: &str) -> Result<Value, String> {
        vm.heap_mut()
            .alloc_str(text)
            .map(Value::string)
            .map_err(|_| self.out_of_memory())
    }

    fn out_of_memory(&self) -> String {
        format!(
            "the loaded code exceeded its memory limit ({} MiB)",
            self.options.memory >> 20
        )
    }

    /// Gives the code its time again: at a step's start, and after the host kept it waiting.
    fn give_time(&self) {
        DEADLINE.set(Some(
            Instant::now() + Duration::from_millis(self.options.step_ms),
        ));
    }

    /// Starts something in the VM, then runs what is ready.
    fn step(&self, begin: impl FnOnce(&mut Vm) -> Result<(), String>) -> Step {
        if self.ended.get() {
            return Step::Fail("the load has ended".into());
        }
        let mut vm = self.vm.borrow_mut();
        self.give_time();
        let step = begin(&mut vm)
            .and_then(|()| self.run(&mut vm))
            .unwrap_or_else(Step::Fail);
        if matches!(step, Step::Fail(_)) {
            self.ended.set(true);
        }
        step
    }

    fn run(&self, vm: &mut Vm) -> Result<Step, String> {
        // The host calls made in this step.
        let mut waiting = Vec::new();
        loop {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            vm.set_now(now.as_millis() as f64);
            let (status, used) = vm.run_metered(SLICE, u64::MAX);
            self.fuel.set(self.fuel.get() + used);
            match status {
                Status::OutOfFuel => {
                    if vm.interrupted() || out_of_time() {
                        return Err(format!(
                            "the loaded code ran for more than {} ms without waiting",
                            self.options.step_ms
                        ));
                    }
                }
                Status::HostCall { call_id, fn_id } => {
                    let args = vm
                        .host_call(call_id)
                        .map(|call| call.args)
                        .unwrap_or_default();
                    let result = self.native(vm, fn_id, &args);
                    vm.resolve_host_call(call_id, result)
                        .map_err(|_| self.out_of_memory())?;
                }
                Status::HostOutOfMemory => {
                    // The call is over; the load is not. What it held is garbage now.
                    let _ = vm.collect();
                    let error = serde_json::json!({ "error": { "$": "error", "name": "RangeError", "message": self.out_of_memory() } });
                    return Ok(Step::Done(error.to_string()));
                }
                Status::Threw(error) => return Err(vm.display(error)),
                Status::Done(_) | Status::Idle => {
                    if let Some(step) = self.rested(vm, &mut waiting)? {
                        return Ok(step);
                    }
                }
            }
        }
    }

    /// Nothing is ready to run: what the step ends with, or None when there
    /// is more to run (a module the code imports).
    fn rested(&self, vm: &mut Vm, waiting: &mut Vec<String>) -> Result<Option<Step>, String> {
        let mut imported = false;
        for call in vm.new_host_calls() {
            if vm.import_request(call).is_some() {
                vm.answer_import(call, &mut Modules(&self.modules))
                    .map_err(|_| self.out_of_memory())?;
                imported = true;
                continue;
            }
            let args = vm.host_call(call).map(|call| call.args).unwrap_or_default();
            waiting.push(format!(
                "{{\"call\":{call},\"payload\":{}}}",
                text(vm, args.first())
            ));
        }
        if imported {
            return Ok(None);
        }
        let out = vm.global_path("__out");
        if out.is_some_and(|out| out.as_string().is_some()) {
            let result = text(vm, out.as_ref());
            vm.define_global("__out", Value::UNDEFINED)
                .map_err(|_| self.out_of_memory())?;
            return Ok(Some(Step::Done(result)));
        }
        if vm.pending_host_calls().is_empty() {
            return Err("the loaded code stopped with no result and nothing to wait for".into());
        }
        Ok(Some(Step::Wait(format!("[{}]", waiting.join(",")))))
    }

    /// Carries out a native the code waits on: its value, or what it throws.
    fn native(&self, vm: &mut Vm, native: u32, args: &[Value]) -> Result<Value, Value> {
        let threw = |vm: &mut Vm, kind: ErrorKind, message: &str| {
            Err(vm.new_error(kind, message).unwrap_or(Value::UNDEFINED))
        };
        match native {
            // Milliseconds of the load's own, which only go forward.
            NOW => Ok(Value::number(self.time().as_secs_f64() * 1e3)),
            LOG => {
                eprintln!(
                    "loaded code {}: {}",
                    text(vm, args.first()),
                    text(vm, args.get(1))
                );
                Ok(Value::UNDEFINED)
            }
            RANDOM => {
                let asked = args.first().and_then(|n| n.as_number()).unwrap_or(-1.0);
                if !(0.0..=RANDOM_MAX as f64).contains(&asked) {
                    let message = format!("at most {RANDOM_MAX} random bytes at once");
                    return threw(vm, ErrorKind::RangeError, &message);
                }
                let mut bytes = vec![0; asked as usize];
                if !random(&mut bytes) {
                    return threw(vm, ErrorKind::InternalError, "no entropy");
                }
                let heap = vm.heap_mut();
                let buffer = realm::intrinsic_obj(heap, Intrinsic::ArrayBufferProto);
                let view = realm::intrinsic_obj(heap, Intrinsic::Uint8ArrayProto);
                heap.new_uint8_array(&bytes, Some(buffer), Some(view))
                    .map(Value::object)
                    .map_err(|_| Value::UNDEFINED)
            }
            HOST_CALL_SYNC => {
                let answer = (self.options.sync_call)(text(vm, args.first()));
                // (The wait for the host was not the code's time.)
                self.give_time();
                let Some(answer) = answer else {
                    return threw(vm, ErrorKind::TypeError, "the host gave no answer");
                };
                self.string(vm, &answer).map_err(|_| Value::UNDEFINED)
            }
            _ => threw(vm, ErrorKind::InternalError, "no such native"),
        }
    }
}

/// A string of the VM's; anything else is empty.
fn text(vm: &Vm, value: Option<&Value>) -> String {
    value
        .and_then(|value| value.as_string())
        .map(|string| vm.heap().str_to_string(string))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_heap_is_what_it_started_from_and_its_difference() {
        let start: Vec<u8> = (0..1000u32).map(|n| n as u8).collect();
        for (size, changed) in [
            (1000, vec![]),
            (1000, vec![0, 70, 999]),
            (1500, vec![64, 1200]),
            (600, vec![599]),
        ] {
            let mut heap = start[..size.min(1000)].to_vec();
            heap.resize(size, 7);
            for at in changed {
                heap[at] ^= 0xff;
            }
            let kept = difference(&start, &heap);
            assert_eq!(applied(&start, &kept, 4096), Some(heap));
            assert_eq!(applied(&start, &kept, size - 1), None);
            assert!(kept.len() <= 4 || applied(&start, &kept[..kept.len() - 1], 4096).is_none());
        }
        assert_eq!(difference(&start, &start).len(), 4);
    }
}
