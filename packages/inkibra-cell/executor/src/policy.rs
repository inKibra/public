//! Spike 10: the sharing policy for executor processes that hold several
//! cells. Its knobs, their defaults, and what the host measures to apply
//! them: each process's resident memory and CPU (from `/proc`), and each
//! cell's cost as the process reports it every second (`stats`: the wall
//! time its deliveries held the process's JavaScript thread and the heap
//! they allocated). The decisions themselves are in `Host::policy_tick`.

use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

/// The policy's knobs. Every one is an environment variable
/// (`INKIBRA_CELL_<NAME>`, upper case) with the default below.
#[derive(Clone, Debug, Serialize)]
pub struct Policy {
    /// A process holds cells of one deployment and one cell class, at most
    /// this many (`INKIBRA_CELL_CELLS_PER_EXECUTOR` sets `Config::cells_per_executor`).
    /// New cells go to another process once a process's resident memory
    /// reaches this (MiB)...
    pub proc_max_rss_mib: u64,
    /// ...or its CPU over the last 10 s reaches this many cores.
    pub proc_max_cpu: f64,
    /// A process that has held no cell for this long is stopped (the warm
    /// pool's unassigned processes excepted).
    pub proc_idle_s: u64,
    /// While its process is busy (at least this many cores over about
    /// 10 s; the throttle never slows a cell in an idle process)...
    pub proc_busy_cpu: f64,
    /// ...a cell whose deliveries held the thread for more than this many
    /// cores over 5 s is throttled...
    pub cell_cpu_soft: f64,
    /// ...to this share of each second.
    pub cell_cpu_throttle: f64,
    /// A throttled cell still using its whole share this long is fenced
    /// (dropped from the process) and quarantined.
    pub cell_cpu_evict_s: u64,
    /// A delivery that holds the thread this long (a cell spinning
    /// synchronously, which nothing in the process can interrupt): its
    /// cell is quarantined and the process killed; the other cells activate
    /// again on their next call.
    pub stall_ms: u64,
    /// A process whose JavaScript heap passes this (MiB): the cell that
    /// allocated most over the last minute is fenced and quarantined.
    pub proc_heap_soft_mib: u64,
    /// A process whose resident memory passes this (MiB) is killed.
    pub proc_rss_hard_mib: u64,
    /// A quarantined cell runs alone in a process killed past this (MiB).
    pub solo_rss_hard_mib: u64,
    /// Invocations in flight for one cell; more are refused (`OVERLOADED`).
    pub cell_max_in_flight: usize,
    /// How long a quarantined cell runs alone before it may share again.
    pub quarantine_s: u64,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            proc_max_rss_mib: 1536,
            proc_max_cpu: 0.75,
            proc_idle_s: 60,
            proc_busy_cpu: 0.6,
            // Spike 13: a Durable Object's limits, not spike 10's. A real
            // ConstructCell uses 0.5-0.6 cores through a 20-40 s impulse;
            // throttling it at 0.2 and fencing it after 15 s killed its
            // executor mid-impulse (and its work ran again), and a 3 s
            // wall-clock stall under a 2-CPU cap killed whole processes of
            // cells (spike 12's pilot, after every takeover). A DO has no
            // cross-object throttle and a 30 s CPU limit per request: throttle
            // only a cell using a whole core, fence only one pinned at its
            // throttle for five minutes, kill a process only for a 30 s stall.
            // Namespaces tighten them (`limits.cpu`, `cpuThrottle`,
            // `cpuEvictS`); spike 10's suite sets its old values explicitly.
            cell_cpu_soft: 1.0,
            cell_cpu_throttle: 0.5,
            cell_cpu_evict_s: 300,
            stall_ms: 30_000,
            proc_heap_soft_mib: 2048,
            proc_rss_hard_mib: 4096,
            solo_rss_hard_mib: 1024,
            cell_max_in_flight: 32,
            quarantine_s: 600,
        }
    }
}

impl Policy {
    /// The defaults with the memory sizes scaled to a node of `total_mib`:
    /// the fixed sizes suit a large host, and on a 4 GiB VM the hard RSS
    /// size (4096) was past the whole machine, so the kernel's OOM killer
    /// would have acted before the policy did (spike 13, e2-medium). Each
    /// size is the smaller of its default and its share of the node.
    pub fn for_node_memory(total_mib: u64) -> Self {
        let d = Self::default();
        Self {
            proc_max_rss_mib: d.proc_max_rss_mib.min(total_mib * 3 / 8),
            proc_heap_soft_mib: d.proc_heap_soft_mib.min(total_mib / 4),
            proc_rss_hard_mib: d.proc_rss_hard_mib.min(total_mib / 2),
            solo_rss_hard_mib: d.solo_rss_hard_mib.min(total_mib / 4),
            ..d
        }
    }

    /// The node's memory (MiB): its cgroup's limit when it has one, else
    /// the machine's. `None` when neither can be read (the fixed defaults).
    pub fn node_memory_mib() -> Option<u64> {
        let cgroup = std::fs::read_to_string("/sys/fs/cgroup/memory.max")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(|bytes| bytes / 1_048_576);
        let machine = std::fs::read_to_string("/proc/meminfo")
            .ok()
            .and_then(|text| {
                text.lines()
                    .find_map(|line| line.strip_prefix("MemTotal:"))
                    .and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<u64>().ok())
                    .map(|kib| kib / 1024)
            });
        match (cgroup, machine) {
            (Some(c), Some(m)) => Some(c.min(m)),
            (c, m) => c.or(m),
        }
    }

    /// The defaults (scaled to the node's memory), each overridden by
    /// `INKIBRA_CELL_<NAME>` when set.
    pub fn from_env() -> Self {
        let d = Self::node_memory_mib().map_or_else(Self::default, Self::for_node_memory);
        fn get<T: std::str::FromStr>(name: &str, default: T) -> T {
            std::env::var(format!("INKIBRA_CELL_{}", name.to_uppercase()))
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(default)
        }
        Self {
            proc_max_rss_mib: get("proc_max_rss_mib", d.proc_max_rss_mib),
            proc_max_cpu: get("proc_max_cpu", d.proc_max_cpu),
            proc_idle_s: get("proc_idle_s", d.proc_idle_s),
            proc_busy_cpu: get("proc_busy_cpu", d.proc_busy_cpu),
            cell_cpu_soft: get("cell_cpu_soft", d.cell_cpu_soft),
            cell_cpu_throttle: get("cell_cpu_throttle", d.cell_cpu_throttle),
            cell_cpu_evict_s: get("cell_cpu_evict_s", d.cell_cpu_evict_s),
            stall_ms: get("stall_ms", d.stall_ms),
            proc_heap_soft_mib: get("proc_heap_soft_mib", d.proc_heap_soft_mib),
            proc_rss_hard_mib: get("proc_rss_hard_mib", d.proc_rss_hard_mib),
            solo_rss_hard_mib: get("solo_rss_hard_mib", d.solo_rss_hard_mib),
            cell_max_in_flight: get("cell_max_in_flight", d.cell_max_in_flight),
            quarantine_s: get("quarantine_s", d.quarantine_s),
        }
    }
}

/// A throttled cell.
#[derive(Clone, Copy, Debug)]
pub struct Throttle {
    pub since: Instant,
    /// Since when it has kept using its whole share (`None`: it fell below).
    pub saturated_since: Option<Instant>,
    pub cap: f64,
}

/// The memory rule for a shared process. Nothing in JavaScriptCore says
/// which cell retains what (heap snapshots leave out array storage), so the
/// rule measures it: past the soft heap size it collects garbage and looks
/// again; still past it, it drops the cell that allocated most lately
/// (dropping costs that cell a restore on its next call) and collects
/// again. If the heap fell by at least 32 MiB the cell was the one, and it is
/// quarantined; otherwise the next cell is tried.
#[derive(Clone, Debug, Default)]
pub enum MemoryStep {
    #[default]
    Idle,
    /// A collection was asked for to see whether the heap is really past the soft size.
    Checking { probed: Vec<String> },
    /// `cell` was dropped while the heap stood at `before_mib`; a collection was asked for.
    Probing {
        cell: String,
        before_mib: f64,
        probed: Vec<String>,
        since: Instant,
    },
}

/// What the host knows of one process.
#[derive(Default)]
pub struct ProcMeter {
    pub rss_mib: f64,
    /// Cores, averaged over about 10 s.
    pub cpu_cores: f64,
    last_ticks: Option<(u64, Instant)>,
    pub heap_mib: f64,
    pub last_stats: Option<Instant>,
    /// Each cell's reports: (when, wall ms its deliveries held the thread, bytes allocated).
    pub slots: HashMap<u64, VecDeque<(Instant, f64, u64)>>,
    pub throttled: HashMap<u64, Throttle>,
    pub last_fence: Option<Instant>,
    /// A full collection was asked for; its report has not come yet.
    pub awaiting_gc: bool,
    pub last_memory_note: Option<Instant>,
    /// Where the memory rule stands (see `MemoryStep`).
    pub memory: MemoryStep,
    /// The process's last heap attribution: (slot, objects only it keeps, their bytes), most first.
    pub attribution: Option<Vec<(u64, u64, u64)>>,
    pub awaiting_attribution: bool,
    pub empty_since: Option<Instant>,
}

const KEEP: Duration = Duration::from_secs(60);

impl ProcMeter {
    /// A `stats` report from the process.
    pub fn record(&mut self, message: &Value) {
        let now = Instant::now();
        self.last_stats = Some(now);
        self.heap_mib = message["heap"].as_f64().unwrap_or(0.0) / 1_048_576.0;
        if message["gc"] == true {
            self.awaiting_gc = false;
        }
        for cell in message["cells"].as_array().into_iter().flatten() {
            let Some(slot) = cell["slot"].as_u64() else {
                continue;
            };
            let rows = self.slots.entry(slot).or_default();
            rows.push_back((
                now,
                cell["cpuMs"].as_f64().unwrap_or(0.0),
                cell["allocated"].as_u64().unwrap_or(0),
            ));
            while rows
                .front()
                .is_some_and(|(at, _, _)| now.duration_since(*at) > KEEP)
            {
                rows.pop_front();
            }
        }
    }

    /// Resident memory and CPU of the process, from `/proc`.
    pub fn sample(&mut self, pid: i32) {
        if let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status")) {
            if let Some(kib) = status
                .lines()
                .find_map(|l| l.strip_prefix("VmRSS:"))
                .and_then(|v| v.split_whitespace().next()?.parse::<f64>().ok())
            {
                self.rss_mib = kib / 1024.0;
            }
        }
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            // Fields after the command's closing parenthesis: utime is the 12th, stime the 13th.
            let fields: Vec<&str> = stat
                .rsplit_once(')')
                .map(|(_, rest)| rest.split_whitespace().collect())
                .unwrap_or_default();
            let ticks = fields
                .get(11)
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0)
                + fields
                    .get(12)
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(0);
            let now = Instant::now();
            if let Some((before, at)) = self.last_ticks {
                let secs = now.duration_since(at).as_secs_f64();
                if secs > 0.0 {
                    // 100 clock ticks per second on Linux.
                    let cores = ticks.saturating_sub(before) as f64 / 100.0 / secs;
                    let alpha = (secs / 10.0).min(1.0);
                    self.cpu_cores = self.cpu_cores * (1.0 - alpha) + cores * alpha;
                }
            }
            self.last_ticks = Some((ticks, now));
        }
    }

    /// A cell's share of the thread over the last `window`, in cores.
    pub fn cell_cores(&self, slot: u64, window: Duration) -> f64 {
        let now = Instant::now();
        let ms: f64 = self
            .slots
            .get(&slot)
            .into_iter()
            .flatten()
            .filter(|(at, _, _)| now.duration_since(*at) <= window)
            .map(|(_, ms, _)| ms)
            .sum();
        ms / window.as_millis() as f64
    }

    /// The cell that allocated most over the last `window`, how much, and
    /// how much every cell allocated together.
    pub fn top_allocator(&self, window: Duration) -> Option<(u64, u64, u64)> {
        let now = Instant::now();
        let per: Vec<(u64, u64)> = self
            .slots
            .iter()
            .map(|(slot, rows)| {
                let bytes: u64 = rows
                    .iter()
                    .filter(|(at, _, _)| now.duration_since(*at) <= window)
                    .map(|(_, _, bytes)| bytes)
                    .sum();
                (*slot, bytes)
            })
            .collect();
        let total = per.iter().map(|(_, b)| b).sum();
        per.into_iter()
            .max_by_key(|(_, bytes)| *bytes)
            .filter(|(_, bytes)| *bytes > 0)
            .map(|(slot, bytes)| (slot, bytes, total))
    }

    /// An `attribution` report from the process.
    pub fn record_attribution(&mut self, message: &Value) {
        self.awaiting_attribution = false;
        self.attribution = Some(
            message["cells"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| {
                    Some((
                        c["slot"].as_u64()?,
                        c["objects"].as_u64()?,
                        c["bytes"].as_u64().unwrap_or(0),
                    ))
                })
                .collect(),
        );
    }

    pub fn forget(&mut self, slot: u64) {
        self.slots.remove(&slot);
        self.throttled.remove(&slot);
    }
}

#[cfg(test)]
mod node_memory_tests {
    use super::Policy;

    #[test]
    fn memory_sizes_fit_a_small_node_and_keep_the_defaults_on_a_large_one() {
        let small = Policy::for_node_memory(3_930);
        assert!(
            small.proc_rss_hard_mib < 3_930 / 2 + 1,
            "hard {}",
            small.proc_rss_hard_mib
        );
        assert_eq!(small.proc_heap_soft_mib, 982);
        assert_eq!(small.proc_max_rss_mib, 1_473);
        assert!(small.proc_heap_soft_mib < small.proc_rss_hard_mib);
        let large = Policy::for_node_memory(64 * 1024);
        let d = Policy::default();
        assert_eq!(large.proc_rss_hard_mib, d.proc_rss_hard_mib);
        assert_eq!(large.proc_heap_soft_mib, d.proc_heap_soft_mib);
        assert_eq!(large.proc_max_rss_mib, d.proc_max_rss_mib);
        assert_eq!(large.solo_rss_hard_mib, d.solo_rss_hard_mib);
        assert_eq!(large.stall_ms, d.stall_ms);
    }
}
