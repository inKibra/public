//! celld's Queue policy (`crates/celld/queue_policy_run.rs`, the function
//! celld's own engines call) behind a C interface, for a cell that runs in
//! another process.
//!
//! `cell_queue_policy(request, length)` takes a JSON request and returns a
//! NUL-terminated JSON answer, `{"ok": …}` or `{"error": "…"}`, which the
//! caller gives back to `cell_policy_free`.
//!
//! `cell_cron_policy(request, length)` is the same for the reserved cron
//! cell's schedule (`crates/celld/cron_policy_run.rs`): `{"op": "plan",
//! "crons", "firedMs", "nowMs", "retry", "failed"}` answers `{"matching",
//! "armAt", "armIsRetry"}`, and `{"op": "check", "crons"}` answers the
//! expressions that do not parse, `[{"index", "error"}]`.

use std::ffi::c_char;
use std::ffi::CString;

#[path = "../celld/queue_policy_run.rs"]
mod queue;
#[path = "../celld/cron_policy_run.rs"]
mod cron;

fn cron_answer(request: &[u8]) -> serde_json::Value {
    let request: serde_json::Value = match serde_json::from_slice(request) {
        Ok(request) => request,
        Err(error) => return serde_json::json!({ "error": format!("cron policy input is not JSON: {error}") }),
    };
    let Some(list) = request["crons"].as_array() else {
        return serde_json::json!({ "error": "cron policy input has no `crons` list" });
    };
    // An entry that is not a string keeps its place, as an expression that does not parse.
    let crons: Vec<String> = list.iter().map(|value| value.as_str().unwrap_or_default().to_string()).collect();
    match request["op"].as_str() {
        Some("plan") => {
            // A JavaScript number: an integer, or a time with a fraction.
            let number = |name: &str, absent: i64| request[name].as_i64().or_else(|| request[name].as_f64().map(|value| value as i64)).unwrap_or(absent);
            let plan = cron::plan(&crons, number("firedMs", -1), number("nowMs", 0), number("retry", 0), request["failed"].as_bool().unwrap_or(false));
            serde_json::json!({ "ok": { "matching": plan.matching, "armAt": plan.arm_at, "armIsRetry": plan.arm_is_retry } })
        }
        Some("check") => {
            let bad: Vec<_> = cron::check(&crons).into_iter().map(|(index, error)| serde_json::json!({ "index": index, "error": error })).collect();
            serde_json::json!({ "ok": bad })
        }
        _ => serde_json::json!({ "error": "cron policy input has no known `op`" }),
    }
}

fn answer_text(text: String) -> *mut c_char {
    // JSON text has no NUL byte; an answer that somehow did is reported, not truncated.
    CString::new(text)
        .unwrap_or_else(|_| CString::new(r#"{"error":"policy answer held a NUL byte"}"#).expect("literal"))
        .into_raw()
}

/// # Safety
/// `request` points at `length` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn cell_cron_policy(request: *const u8, length: usize) -> *mut c_char {
    let request = if request.is_null() { &[][..] } else { std::slice::from_raw_parts(request, length) };
    answer_text(cron_answer(request).to_string())
}

fn answer(request: &[u8]) -> serde_json::Value {
    let request: serde_json::Value = match serde_json::from_slice(request) {
        Ok(request) => request,
        Err(error) => return serde_json::json!({ "error": format!("Queue policy input is not JSON: {error}") }),
    };
    match queue::run(&request) {
        Ok(answer) => serde_json::json!({ "ok": answer }),
        Err(error) => serde_json::json!({ "error": format!("{error:#}") }),
    }
}

/// # Safety
/// `request` points at `length` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn cell_queue_policy(request: *const u8, length: usize) -> *mut c_char {
    let request = if request.is_null() { &[][..] } else { std::slice::from_raw_parts(request, length) };
    let text = answer(request).to_string();
    // JSON text has no NUL byte; an answer that somehow did is reported, not truncated.
    CString::new(text)
        .unwrap_or_else(|_| CString::new(r#"{"error":"Queue policy answer held a NUL byte"}"#).expect("literal"))
        .into_raw()
}

/// # Safety
/// `answer` came from `cell_queue_policy` and is freed once.
#[no_mangle]
pub unsafe extern "C" fn cell_policy_free(answer: *mut c_char) {
    if !answer.is_null() {
        drop(CString::from_raw(answer));
    }
}
