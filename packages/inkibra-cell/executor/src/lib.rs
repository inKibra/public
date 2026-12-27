//! The executor spike's host as a library: a Rust host that runs Bun cell
//! executors in bubblewrap sandboxes, with celld-ltx capture, the output
//! gate, the broker, call routing and fencing. `executor-spike` (spike 2)
//! drives it on one host; `multihost-spike` (spike 3) runs two of them.

// The harness is a test driver outside celld's execution boundary: it uses
// real clocks, the real filesystem and stdout directly.
#![allow(
    clippy::disallowed_methods,
    clippy::disallowed_macros,
    clippy::disallowed_types
)]

pub mod child_cgroup;
pub mod dbproxy;
pub mod egress;
pub mod host;
pub mod http;
pub mod launch;
pub mod loader;
pub mod manifest;
pub mod ns;
pub mod policy;
pub mod protocol;
pub mod proxy;
pub mod replicator;
pub mod sandbox;
pub mod scenarios;
pub mod service;
pub mod sink;
pub mod template;
pub mod verify;

use anyhow::{bail, Result};
use std::path::{Path, PathBuf};

pub use inkibra_cell_sqlite::capture::now_us;

pub fn command_output(program: &str, args: &[&str]) -> String {
    std::process::Command::new(program)
        .args(args)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

pub fn os_release() -> String {
    std::fs::read_to_string("/etc/os-release")
        .unwrap_or_default()
        .lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .unwrap_or("?")
        .trim_matches('"')
        .to_string()
}

/// Bundles an application's entries the way a deployment would:
/// `(source, output file name)` pairs into `out_dir`.
pub fn bundle(bun: &Path, entries: &[(PathBuf, &str)], out_dir: &Path) -> Result<()> {
    std::fs::create_dir_all(out_dir)?;
    for (source, out) in entries {
        let status = std::process::Command::new(bun)
            .arg("build")
            .arg(source)
            .args(["--target", "bun", "--outfile"])
            .arg(out_dir.join(out))
            .stdout(std::process::Stdio::null())
            .status()?;
        if !status.success() {
            bail!("bun build {} failed", source.display());
        }
    }
    Ok(())
}
