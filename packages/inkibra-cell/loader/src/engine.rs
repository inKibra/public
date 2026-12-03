//! The engine (engine/engine.h) from Rust: one loaded Worker, driven in
//! steps by the thread that owns it.

use std::ffi::{c_char, c_int, c_void, CStr, CString};

/// Answers a host call the loaded code makes synchronously: a malloc'ed
/// answer, or null.
pub type SyncCall = unsafe extern "C" fn(*mut c_void, *const c_char, usize, *mut usize) -> *mut c_char;

#[repr(C)]
pub struct Options {
    pub memory_limit: usize,
    pub step_ms: i64,
    pub sync_call: Option<SyncCall>,
    pub opaque: *mut c_void,
}

#[repr(C)]
struct Raw {
    _private: [u8; 0],
}

extern "C" {
    fn cl_new(options: *const Options, prelude: *const c_char, len: usize, error: *mut *mut c_char) -> *mut Raw;
    fn cl_add_module(load: *mut Raw, name: *const c_char, source: *const c_char, len: usize);
    fn cl_dispatch(load: *mut Raw, request: *const c_char, len: usize, out: *mut *mut c_char, out_len: *mut usize) -> c_int;
    fn cl_settle(load: *mut Raw, call: c_int, answer: *const c_char, len: usize, failed: c_int, out: *mut *mut c_char, out_len: *mut usize) -> c_int;
    fn cl_snapshot(load: *mut Raw, buf: *mut *mut u8, len: *mut usize, error: *mut *mut c_char) -> c_int;
    fn cl_restore(options: *const Options, buf: *const u8, len: usize, error: *mut *mut c_char) -> *mut Raw;
    fn cl_branches(load: *mut Raw) -> u64;
    fn cl_memory(load: *mut Raw) -> usize;
    fn cl_free(load: *mut Raw);
    fn cl_release(buffer: *mut c_void);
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

pub struct Load(*mut Raw);

/// A C string the engine allocated, taken as text and released.
unsafe fn take(text: *mut c_char) -> String {
    if text.is_null() {
        return String::new();
    }
    let owned = CStr::from_ptr(text).to_string_lossy().into_owned();
    cl_release(text.cast());
    owned
}

unsafe fn step(status: c_int, out: *mut c_char, len: usize) -> Step {
    let text = if out.is_null() {
        String::new()
    } else {
        let owned = String::from_utf8_lossy(std::slice::from_raw_parts(out.cast::<u8>(), len)).into_owned();
        cl_release(out.cast());
        owned
    };
    match status {
        0 => Step::Done(text),
        1 => Step::Wait(text),
        -2 => Step::Refused(text),
        _ => Step::Fail(text),
    }
}

impl Load {
    pub fn new(options: &Options, prelude: &str) -> Result<Load, String> {
        let mut error = std::ptr::null_mut();
        // SAFETY: the pointers are valid for the call; the engine copies what it keeps.
        let raw = unsafe { cl_new(options, prelude.as_ptr().cast(), prelude.len(), &mut error) };
        if raw.is_null() {
            // SAFETY: the engine set `error` to text it allocated.
            return Err(unsafe { take(error) });
        }
        Ok(Load(raw))
    }

    pub fn restore(options: &Options, snapshot: &[u8]) -> Result<Load, String> {
        let mut error = std::ptr::null_mut();
        // SAFETY: as `new`.
        let raw = unsafe { cl_restore(options, snapshot.as_ptr(), snapshot.len(), &mut error) };
        if raw.is_null() {
            // SAFETY: as `new`.
            return Err(unsafe { take(error) });
        }
        Ok(Load(raw))
    }

    pub fn add_module(&self, name: &str, source: &str) {
        let name = CString::new(name.replace('\0', "")).expect("no NUL");
        // SAFETY: the engine copies the name and the source.
        unsafe { cl_add_module(self.0, name.as_ptr(), source.as_ptr().cast(), source.len()) }
    }

    pub fn dispatch(&self, request: &str) -> Step {
        let (mut out, mut len) = (std::ptr::null_mut(), 0);
        // SAFETY: the load is this thread's; `out` is released in `step`.
        unsafe {
            let status = cl_dispatch(self.0, request.as_ptr().cast(), request.len(), &mut out, &mut len);
            step(status, out, len)
        }
    }

    pub fn settle(&self, call: i32, answer: &str, failed: bool) -> Step {
        let (mut out, mut len) = (std::ptr::null_mut(), 0);
        // SAFETY: as `dispatch`.
        unsafe {
            let status = cl_settle(self.0, call, answer.as_ptr().cast(), answer.len(), c_int::from(failed), &mut out, &mut len);
            step(status, out, len)
        }
    }

    pub fn snapshot(&self) -> Result<Vec<u8>, String> {
        let (mut buf, mut len, mut error) = (std::ptr::null_mut(), 0, std::ptr::null_mut());
        // SAFETY: on success the engine hands over `len` bytes at `buf`.
        unsafe {
            if cl_snapshot(self.0, &mut buf, &mut len, &mut error) != 0 {
                return Err(take(error));
            }
            let bytes = std::slice::from_raw_parts(buf, len).to_vec();
            cl_release(buf.cast());
            Ok(bytes)
        }
    }

    pub fn branches(&self) -> u64 {
        // SAFETY: the load is live.
        unsafe { cl_branches(self.0) }
    }

    pub fn memory(&self) -> usize {
        // SAFETY: the load is live.
        unsafe { cl_memory(self.0) }
    }
}

impl Drop for Load {
    fn drop(&mut self) {
        // SAFETY: the load is not used again.
        unsafe { cl_free(self.0) }
    }
}
