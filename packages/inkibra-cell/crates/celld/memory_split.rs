// Copyright 2026 Deno Land Inc. Apache-2.0 license.

//! A node's own memory, kept apart from its Workers'.
//!
//! celld and every process it starts (Bun apps, executor hosts, sandboxes,
//! workerd) begin in one cgroup. Under memory pressure the kernel stalls them
//! alike, and a stalled celld misses its node lease and fences itself: on the
//! corp fleet (2026-11-28) an e2-small node self-fenced in the middle of a
//! release while its Workers held the memory. When the supervisor delegates
//! celld its cgroup (systemd `Delegate=yes`, with `CELLD_MEMORY_SPLIT=on`),
//! celld splits it:
//!
//! ```text
//! <cgroup>/celld    celld itself: memory.min, a floor the kernel protects
//! <cgroup>/workers  every process celld starts: memory.high, a ceiling the
//!                   kernel enforces by reclaiming and throttling, not killing
//! ```
//!
//! A child joins `workers` between fork and exec, before it allocates
//! (`inkibra_cell_executor::child_cgroup`): memory is charged to the cgroup a
//! process allocated it in, and moving it later does not move those charges.
//! It also takes OOM score 0: the unit gives celld `OOMScoreAdjust=-900`, which
//! children inherit, and the kernel should pick a Worker before celld. A sweep
//! moves any child started some other way within a second. The node's memory
//! readings (`memory::sample`) read `<cgroup>`, so they still count the Workers.
//!
//! The floor only holds if every ancestor protects it too: the units give
//! `celld.service` and `system.slice` a `MemoryMin=` of the same floor.
//!
//! Off (the default), or without a writable cgroup v2 with the memory
//! controller, nothing changes.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

/// The floor celld keeps for itself unless `CELLD_MEMORY_FLOOR_MB` says otherwise.
pub const DEFAULT_FLOOR_MB: u64 = 192;
/// What the rest of the machine keeps (the kernel, cloudflared, the system's
/// own services) unless `CELLD_MEMORY_RESERVE_MB` says otherwise.
pub const DEFAULT_RESERVE_MB: u64 = 256;
/// How often a new child is moved to `workers`.
const SWEEP: Duration = Duration::from_secs(1);

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// The split cgroup (`<cgroup>`), when celld split it: the node's memory is read there.
pub fn root() -> Option<&'static Path> {
    ROOT.get().map(PathBuf::as_path)
}

/// The cgroup v2 path in `/proc/self/cgroup` (`0::<path>`).
pub fn cgroup_path(proc_self_cgroup: &str) -> Option<&str> {
    proc_self_cgroup
        .lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(str::trim)
        .filter(|path| path.starts_with('/'))
}

/// The cgroup to split for a process at `path`: its own, or, for a celld that
/// already sits in a split's `celld` (a restart that kept the cgroup), that
/// split's root.
pub fn split_root(path: &str) -> &str {
    match path.strip_suffix("/celld") {
        Some("") => "/",
        Some(parent) => parent,
        None => path,
    }
}

/// `(memory.min for celld, memory.high for workers)` in bytes, for `total`
/// bytes the cgroup may use: celld keeps `floor`, the machine keeps
/// `reserve`, and the Workers may use the rest, never less than `floor`.
pub fn limits(total: u64, floor: u64, reserve: u64) -> (u64, u64) {
    (
        floor,
        total
            .saturating_sub(floor.saturating_add(reserve))
            .max(floor),
    )
}

/// The memory the split cgroup may use: the smallest of the machine's memory
/// and every finite `memory.max` from the cgroup up through its ancestors (an
/// ancestor's limit binds all its descendants).
pub fn memory_total(
    limits: impl IntoIterator<Item = Option<u64>>,
    machine: Option<u64>,
) -> Option<u64> {
    limits.into_iter().flatten().chain(machine).min()
}

/// Splits celld's cgroup when `CELLD_MEMORY_SPLIT=on`, and moves its children
/// to `workers` from then on. Every failure leaves the node as it was, and says why.
#[cfg(target_os = "linux")]
pub fn start() {
    match crate::env_vars::value("CELLD_MEMORY_SPLIT") {
        Ok(Some(value)) if value == "on" => {}
        _ => return,
    }
    match split() {
        Ok((root, min, high)) => {
            tracing::info!(
                event = "memory_split",
                cgroup = %root.display(),
                celld_min_bytes = min,
                workers_high_bytes = high,
                "celld's memory is kept apart from its Workers'"
            );
            let _ = ROOT.set(root.clone());
            inkibra_cell_executor::child_cgroup::set_workers(&root.join("workers/cgroup.procs"));
            let swept = std::thread::Builder::new()
                .name("memory-split".into())
                .spawn(move || loop {
                    sweep(&root);
                    std::thread::sleep(SWEEP);
                });
            if let Err(error) = swept {
                tracing::warn!(event = "memory_split_sweep_failed", %error, "children stay in celld's cgroup");
            }
        }
        Err(error) => tracing::warn!(
            event = "memory_split_unavailable",
            error = %format!("{error:#}"),
            "celld's memory is not kept apart from its Workers'"
        ),
    }
}

#[cfg(not(target_os = "linux"))]
pub fn start() {}

#[cfg(target_os = "linux")]
#[allow(clippy::disallowed_methods)] // cgroup and `/proc` files are the kernel's interface.
fn split() -> anyhow::Result<(PathBuf, u64, u64)> {
    use anyhow::Context as _;
    let own = std::fs::read_to_string("/proc/self/cgroup").context("reading /proc/self/cgroup")?;
    let path = cgroup_path(&own).context("no cgroup v2 path in /proc/self/cgroup")?;
    let root = Path::new("/sys/fs/cgroup").join(split_root(path).trim_start_matches('/'));
    let controllers = std::fs::read_to_string(root.join("cgroup.controllers"))
        .with_context(|| format!("{}: no cgroup v2 here", root.display()))?;
    anyhow::ensure!(
        controllers.split_whitespace().any(|name| name == "memory"),
        "{}: the memory controller is not delegated (controllers: {})",
        root.display(),
        controllers.trim()
    );
    for leaf in ["celld", "workers"] {
        match std::fs::create_dir(root.join(leaf)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => {
                return Err(error).with_context(|| format!("{}: creating {leaf}", root.display()))
            }
        }
    }
    // cgroup v2 enables a controller for children only once the parent holds
    // no process: every process here moves to `celld` first.
    let procs = std::fs::read_to_string(root.join("cgroup.procs")).unwrap_or_default();
    for pid in procs.split_whitespace() {
        // A process that exited meanwhile is gone either way.
        let _ = std::fs::write(root.join("celld/cgroup.procs"), pid);
    }
    std::fs::write(root.join("cgroup.subtree_control"), "+memory")
        .with_context(|| format!("{}: enabling memory for celld and workers", root.display()))?;
    let total = memory_total(
        root.ancestors()
            .take_while(|dir| *dir != Path::new("/sys/fs/cgroup"))
            .map(finite_max),
        machine_memory(),
    )
    .context("no memory size")?;
    let floor = mb("CELLD_MEMORY_FLOOR_MB", DEFAULT_FLOOR_MB)?;
    let reserve = mb("CELLD_MEMORY_RESERVE_MB", DEFAULT_RESERVE_MB)?;
    let (min, high) = limits(total, floor, reserve);
    std::fs::write(root.join("celld/memory.min"), min.to_string()).context("celld's memory.min")?;
    std::fs::write(root.join("workers/memory.high"), high.to_string())
        .context("workers' memory.high")?;
    sweep(&root);
    Ok((root, min, high))
}

/// Moves every process in `celld` but celld itself to `workers`, OOM score 0.
#[cfg(target_os = "linux")]
#[allow(clippy::disallowed_methods)] // cgroup and `/proc` files are the kernel's interface.
fn sweep(root: &Path) {
    let me = std::process::id().to_string();
    let Ok(procs) = std::fs::read_to_string(root.join("celld/cgroup.procs")) else {
        return;
    };
    for pid in procs.split_whitespace().filter(|pid| *pid != me) {
        // Children start in `workers` (child_cgroup); one found here was
        // started another way, or its placement failed: its memory so far
        // stays charged to celld, so say so.
        let command = std::fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default();
        tracing::warn!(
            event = "memory_split_child_misplaced",
            pid,
            command = command.trim(),
            "a child started in celld's cgroup; moving it to workers (its memory so far stays charged to celld)"
        );
        if std::fs::write(root.join("workers/cgroup.procs"), pid).is_ok() {
            // Raising a score needs no privilege; a process gone meanwhile is fine.
            let _ = std::fs::write(format!("/proc/{pid}/oom_score_adj"), "0");
        }
    }
}

#[cfg(target_os = "linux")]
#[allow(clippy::disallowed_methods)]
fn finite_max(root: &Path) -> Option<u64> {
    std::fs::read_to_string(root.join("memory.max"))
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
}

#[cfg(target_os = "linux")]
#[allow(clippy::disallowed_methods)]
fn machine_memory() -> Option<u64> {
    let meminfo = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb = meminfo
        .lines()
        .find(|line| line.starts_with("MemTotal:"))?
        .split_whitespace()
        .nth(1)?
        .parse::<u64>()
        .ok()?;
    Some(kb.saturating_mul(1024))
}

#[cfg(target_os = "linux")]
fn mb(name: &str, default: u64) -> anyhow::Result<u64> {
    Ok(crate::env_vars::positive::<u64>(name)?
        .unwrap_or(default)
        .saturating_mul(1024 * 1024))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_cgroup_v2_path() {
        assert_eq!(
            cgroup_path("0::/system.slice/celld.service\n"),
            Some("/system.slice/celld.service")
        );
        assert_eq!(cgroup_path("12:memory:/x\n0::/\n"), Some("/"));
        assert_eq!(cgroup_path("12:memory:/x\n"), None);
    }

    #[test]
    fn a_restarted_celld_splits_the_same_cgroup() {
        assert_eq!(
            split_root("/system.slice/celld.service"),
            "/system.slice/celld.service"
        );
        assert_eq!(
            split_root("/system.slice/celld.service/celld"),
            "/system.slice/celld.service"
        );
        assert_eq!(split_root("/celld"), "/");
        assert_eq!(split_root("/"), "/");
    }

    #[test]
    fn the_smallest_limit_up_the_hierarchy_bounds_the_split() {
        const GB: u64 = 1024 * 1024 * 1024;
        // The service unlimited, its slice limited to 2 GB, an 8 GB machine.
        assert_eq!(
            memory_total([None, Some(2 * GB)], Some(8 * GB)),
            Some(2 * GB)
        );
        // No finite limit: the machine's memory.
        assert_eq!(memory_total([None, None], Some(8 * GB)), Some(8 * GB));
        // A limit above the machine's memory does not raise it.
        assert_eq!(memory_total([Some(16 * GB)], Some(8 * GB)), Some(8 * GB));
        assert_eq!(memory_total([], None), None);
    }

    #[test]
    fn workers_get_the_memory_celld_and_the_machine_do_not_keep() {
        const MB: u64 = 1024 * 1024;
        // An e2-small: 2 GB.
        assert_eq!(limits(1960 * MB, 192 * MB, 256 * MB), (192 * MB, 1512 * MB));
        // A machine smaller than floor + reserve still lets Workers use the floor.
        assert_eq!(limits(300 * MB, 192 * MB, 256 * MB), (192 * MB, 192 * MB));
    }
}
