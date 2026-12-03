//! `executor-spike launch <program> [args]`: runs inside the sandbox before
//! Bun. It restricts the filesystem with Landlock, then execs Bun, so every
//! thread Bun starts inherits the restriction.
//!
//! The rules allow the sandbox's own mounts, `/cell` included. While the host
//! has the cell's directory mounted at /cell/data, the shim's open is beneath
//! /cell and allowed. Once the host detaches it, the directory belongs to a
//! mount with no parent: Landlock refuses every new open of those files,
//! including through /proc/self/fd/N, while SQLite's open descriptors keep
//! working.

use anyhow::{bail, Context, Result};
use std::ffi::CString;
use std::os::unix::process::CommandExt;

const CREATE_RULESET: libc::c_long = 444;
const ADD_RULE: libc::c_long = 445;
const RESTRICT_SELF: libc::c_long = 446;
const CREATE_RULESET_VERSION: libc::c_long = 1;
const RULE_PATH_BENEATH: libc::c_long = 1;

const EXECUTE: u64 = 1 << 0;
const WRITE_FILE: u64 = 1 << 1;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;
const TRUNCATE: u64 = 1 << 14;

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
}

#[repr(C, packed)]
struct PathBeneath {
    allowed_access: u64,
    parent_fd: i32,
}

fn syscall_result(rc: libc::c_long, what: &str) -> Result<libc::c_long> {
    if rc < 0 {
        bail!("{what}: {}", std::io::Error::last_os_error());
    }
    Ok(rc)
}

pub fn restrict() -> Result<i64> {
    // SAFETY: the version query takes no pointers.
    let abi = unsafe {
        libc::syscall(
            CREATE_RULESET,
            std::ptr::null::<u8>(),
            0,
            CREATE_RULESET_VERSION,
        )
    };
    let abi = syscall_result(abi, "Landlock is not available")?;
    // ABI 3 adds TRUNCATE; everything up to it is handled (denied unless a rule allows it).
    let all: u64 = if abi >= 3 {
        (1 << 15) - 1
    } else {
        (1 << 13) - 1
    };
    let read = EXECUTE | READ_FILE | READ_DIR;
    let attr = RulesetAttr {
        handled_access_fs: all,
    };
    // SAFETY: attr outlives the call; size matches the struct we pass.
    let ruleset = unsafe {
        libc::syscall(
            CREATE_RULESET,
            &attr as *const RulesetAttr,
            std::mem::size_of::<RulesetAttr>(),
            0,
        )
    };
    let ruleset = syscall_result(ruleset, "landlock_create_ruleset")? as i32;
    let rules: [(&str, u64); 13] = [
        ("/usr", read),
        // An app process's: resolver and certificate files, and an app
        // entry that is outside the bundle (sandbox.rs, `read_only`).
        ("/etc", READ_FILE | READ_DIR),
        ("/entry", read),
        ("/opt/bun", read),
        ("/app", read),
        ("/bundle", read),
        ("/proc", READ_FILE | READ_DIR),
        ("/dev", READ_FILE | WRITE_FILE | READ_DIR | TRUNCATE),
        ("/tmp", all),
        ("/run/cell", all),
        ("/cell", all),
        // Spike 9, the template: every slot and log. Each child it forks
        // restricts itself to its own slot beneath this (template.ts).
        ("/slots", all),
        ("/logs", all),
    ];
    for (path, access) in rules {
        let c = CString::new(path)?;
        // SAFETY: valid NUL-terminated path.
        let fd = unsafe { libc::open(c.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
        if fd < 0 {
            continue;
        }
        let rule = PathBeneath {
            allowed_access: access & all,
            parent_fd: fd,
        };
        // SAFETY: rule outlives the call.
        let rc = unsafe {
            libc::syscall(
                ADD_RULE,
                ruleset,
                RULE_PATH_BENEATH,
                &rule as *const PathBeneath,
                0,
            )
        };
        // SAFETY: fd is ours.
        unsafe { libc::close(fd) };
        syscall_result(rc, &format!("landlock_add_rule {path}"))?;
    }
    // SAFETY: plain prctl and syscall on this process.
    syscall_result(
        unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } as libc::c_long,
        "no_new_privs",
    )?;
    syscall_result(
        unsafe { libc::syscall(RESTRICT_SELF, ruleset, 0) },
        "landlock_restrict_self",
    )?;
    // SAFETY: ruleset is ours.
    unsafe { libc::close(ruleset) };
    Ok(abi as i64)
}

pub fn launch(mut args: impl Iterator<Item = String>) -> Result<()> {
    let program = args.next().context("launch <program> [args]")?;
    let abi = restrict()?;
    let error = std::process::Command::new(&program)
        .args(args)
        .env("CELL_LANDLOCK_ABI", abi.to_string())
        .exec();
    Err(error).with_context(|| format!("exec {program}"))
}
