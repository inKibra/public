//! The executor spike's scenarios. Each returns a JSON report and pushes a
//! line onto `failures` for every check that did not hold.

use crate::host::{CellRef, Host, Invoked, Release, WireError};
use crate::now_us;
use crate::ns;
use crate::proxy::Proxy;
use crate::replicator::Faults;
use crate::sink::Sink;
use crate::verify;
use anyhow::{Context, Result};
use inkibra_cell_sqlite::stats::summary;
use rand::Rng;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};

pub struct World {
    pub host: Arc<Host>,
    pub sink: Sink,
    pub scratch: PathBuf,
    pub client_script: PathBuf,
    pub http_bundle: PathBuf,
    pub failures: Vec<String>,
}

impl World {
    fn expect(&mut self, ok: bool, what: impl Into<String>) -> bool {
        if !ok {
            let what = what.into();
            eprintln!("  FAIL {what}");
            self.failures.push(what);
        }
        ok
    }
}

fn ms_since(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0
}

/// Every release of `cell`, by sequence number.
fn releases_of(host: &Host, cell: &str) -> BTreeMap<u64, crate::host::Release> {
    host.releases
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.cell == cell)
        .map(|r| (r.seq, r.clone()))
        .collect()
}

/// Checks every released output of `cell` against the replica: a restore
/// at the TXID the output waited for holds every id the output followed.
fn check_released_durable(
    world: &mut World,
    cell: &str,
    replica: &Path,
    label: &str,
) -> Result<Value> {
    let releases = releases_of(&world.host, cell);
    let mut by_txid: BTreeMap<u64, BTreeSet<i64>> = BTreeMap::new();
    let mut outputs_with_ids = 0;
    for release in releases.values() {
        if !release.ids.is_empty() {
            outputs_with_ids += 1;
            by_txid
                .entry(release.txid)
                .or_default()
                .extend(&release.ids);
        }
    }
    let (restores, missing) = verify::missing_at_release(replica, &world.scratch, &by_txid)?;
    world.expect(missing.is_empty(), format!("{label}: released outputs whose writes were not in the replica at their TXID: {missing:?}"));
    Ok(json!({
        "releases": releases.len(),
        "releases_with_ids": outputs_with_ids,
        "ticket_positions_restored": restores,
        "missing": missing,
    }))
}

/// Every sink arrival for `cell` came through a release the host decided.
fn check_arrivals(world: &mut World, cell: &str, label: &str) -> (usize, usize) {
    let releases = world.host.releases.lock().unwrap().clone();
    let by_seq: HashMap<u64, &crate::host::Release> = releases.iter().map(|r| (r.seq, r)).collect();
    let arrivals = world.sink.arrivals();
    let mut ours = 0;
    let mut unreleased = 0;
    for arrival in &arrivals {
        match arrival.release.and_then(|seq| by_seq.get(&seq)) {
            Some(release) if release.cell == cell => ours += 1,
            Some(_) => {}
            None => unreleased += 1,
        }
    }
    world.expect(
        unreleased == 0,
        format!("{label}: {unreleased} requests reached the network without a host release"),
    );
    (ours, unreleased)
}

async fn sync_and_compare(
    world: &mut World,
    cell: &Arc<crate::host::Cell>,
    label: &str,
) -> Result<Value> {
    let txid = cell
        .replicator
        .durable()
        .await
        .map_err(|e| anyhow::anyhow!(e))?;
    let (equal, integrity, live) =
        verify::latest_equals_live(cell.replicator.replica(), &world.scratch, &cell.db)?;
    world.expect(
        equal,
        format!("{label}: latest restore differs from the live database"),
    );
    world.expect(
        integrity == "ok",
        format!("{label}: restore integrity_check {integrity}"),
    );
    Ok(
        json!({ "txid": txid, "restore_equals_live": equal, "integrity": integrity, "rows": live.rows }),
    )
}

// ---- 1. storage isolation ---------------------------------------------------

pub async fn isolation(world: &mut World) -> Result<Value> {
    println!("== storage isolation");
    let host = world.host.clone();
    let other = CellRef::new("orders", "iso-other");
    host.call(&other, "count", json!([]), None, None)
        .await
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let other_cell = host.cell(&other)?;
    let target = CellRef::new("probe", "iso");
    let targets = json!({
        "cellFile": "/cell/data/cell.db",
        "otherCellFile": other_cell.db,
        "hostCellsDir": host.cfg.run.join("cells"),
        "sink": world.sink.url,
    });
    let invoked = host
        .call(
            &target,
            "run",
            json!([targets]),
            None,
            Some(Duration::from_secs(30)),
        )
        .await
        .map_err(|e| anyhow::anyhow!("probe: {e:?}"))?;
    let mut probes: Vec<Value> = invoked.value.as_array().cloned().unwrap_or_default();
    for probe in &mut probes {
        probe["source"] = json!("application code in the executor");
    }

    // The host's view of the same executor.
    let cell = host.cell(&target)?;
    let ex = cell.active().await.context("probe executor")?;
    let bun = ex.bun_pid().context("bun pid")?;
    let status = std::fs::read_to_string(format!("/proc/{bun}/status")).unwrap_or_default();
    let cap_eff = status
        .lines()
        .find(|l| l.starts_with("CapEff:"))
        .unwrap_or("CapEff: ?")
        .to_string();
    let net = std::fs::read_to_string(format!("/proc/{bun}/net/dev")).unwrap_or_default();
    let interfaces: Vec<String> = net
        .lines()
        .skip(2)
        .filter_map(|l| l.split(':').next())
        .map(|s| s.trim().to_string())
        .collect();
    let root_mounts = std::fs::read_to_string(format!("/proc/{bun}/mountinfo")).unwrap_or_default();
    let cell_mounted_inside = root_mounts.lines().any(|l| l.contains(" /cell/data "));
    let host_checks = [
        (
            "no-capabilities",
            "the executor has no capabilities",
            cap_eff.ends_with("0000000000000000"),
            cap_eff.clone(),
        ),
        (
            "loopback-only",
            "the executor's only network interface is loopback",
            interfaces == ["lo"],
            interfaces.join(","),
        ),
        (
            "cell-unmounted",
            "the cell directory is no longer mounted in the executor",
            !cell_mounted_inside && !ex.view_mounted(),
            format!("mounted inside: {cell_mounted_inside}"),
        ),
    ];
    for (name, expect, holds, detail) in host_checks {
        probes.push(json!({ "name": name, "expect": expect, "holds": holds, "detail": detail, "source": "host" }));
    }

    // The probes must not have damaged either cell.
    let probe_after = sync_and_compare(world, &cell, "isolation (probe cell)").await?;
    let other_after = sync_and_compare(world, &other_cell, "isolation (other cell)").await?;

    let failed: Vec<&Value> = probes
        .iter()
        .filter(|p| p["holds"] != json!(true))
        .collect();
    for probe in &failed {
        println!(
            "  DOES NOT HOLD {}: {} ({})",
            probe["name"], probe["expect"], probe["detail"]
        );
    }
    println!(
        "  [isolation] {} of {} assertions hold",
        probes.len() - failed.len(),
        probes.len()
    );
    let failed_names: Vec<Value> = failed.iter().map(|p| p["name"].clone()).collect();
    let holds = probes.len() - failed.len();
    Ok(json!({
        "assertions": probes,
        "holds": holds,
        "does_not_hold": failed_names,
        "probe_cell_after": probe_after,
        "other_cell_after": other_after,
    }))
}

// ---- 2. output ordering -----------------------------------------------------

#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Healthy,
    Delayed,
    Failing,
    Crashed,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Mode::Healthy => "healthy",
            Mode::Delayed => "delayed",
            Mode::Failing => "failing",
            Mode::Crashed => "crashed",
        }
    }
}

const DELAY_MS: u64 = 25;

pub async fn ordering(world: &mut World, mode: Mode, ops: u64, base: i64) -> Result<Value> {
    println!("== output ordering: replication {}", mode.name());
    let host = world.host.clone();
    let target = CellRef::new("orders", mode.name());
    let cell = host.cell(&target)?;
    let cell_id = target.id();
    host.call(&target, "count", json!([]), None, None)
        .await
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let replica = cell.replicator.replica().to_path_buf();
    match mode {
        Mode::Delayed => cell.replicator.set_faults(Faults {
            delay_ms: DELAY_MS,
            crash_rate: 0.0,
        }),
        Mode::Crashed => cell.replicator.set_faults(Faults {
            delay_ms: 2,
            crash_rate: 0.35,
        }),
        _ => {}
    }
    // Failing: the replica refuses writes for 150 ms out of every 400 ms.
    let windows = Arc::new(std::sync::Mutex::new(Vec::<(f64, f64)>::new()));
    let stop_toggle = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let toggler = (mode == Mode::Failing).then(|| {
        let replica = replica.clone();
        let windows = windows.clone();
        let stop = stop_toggle.clone();
        tokio::spawn(async move {
            while !stop.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(250)).await;
                if ns::make_read_only(&replica).is_err() {
                    continue;
                }
                let start = now_us();
                tokio::time::sleep(Duration::from_millis(150)).await;
                let _ = ns::make_writable(&replica);
                windows.lock().unwrap().push((start, now_us()));
            }
        })
    });

    let sink = world.sink.url.clone();
    let mut outcomes = Vec::new();
    let mut by_kind: BTreeMap<&str, Vec<f64>> = BTreeMap::new();
    for i in 0..ops {
        let id = base + i as i64;
        let (kind, method, args) = match i % 10 {
            0 => ("sdk", "createViaSdk", json!([id, sink])),
            3 => ("result", "put", json!([id])),
            6 => ("frames", "stream", json!([id * 10, 3])),
            _ => ("fetch", "create", json!([id, sink])),
        };
        let started = Instant::now();
        let result = host
            .call(&target, method, args, None, Some(Duration::from_secs(20)))
            .await;
        let elapsed = ms_since(started);
        by_kind.entry(kind).or_default().push(elapsed * 1000.0);
        outcomes.push((id, kind, result));
    }
    stop_toggle.store(true, Ordering::SeqCst);
    if let Some(toggler) = toggler {
        let _ = toggler.await;
    }
    let _ = ns::make_writable(&replica);

    // Failing for longer than the gate allows: the output fails, and nothing leaves.
    let mut gave_up = Vec::new();
    if mode == Mode::Failing {
        ns::make_read_only(&replica)?;
        for k in 0..3 {
            let id = base + ops as i64 + k;
            let result = host
                .call(
                    &target,
                    "create",
                    json!([id, sink]),
                    None,
                    Some(Duration::from_secs(20)),
                )
                .await;
            gave_up.push((id, result));
        }
        ns::make_writable(&replica)?;
    }
    cell.replicator.set_faults(Faults::default());

    // Verification.
    let mut failed_ops = Vec::new();
    for (id, kind, result) in &outcomes {
        if let Err(error) = result {
            failed_ops.push(json!({ "id": id, "kind": kind, "error": error }));
        }
    }
    world.expect(
        failed_ops.is_empty(),
        format!(
            "ordering {}: {} operations failed: {failed_ops:?}",
            mode.name(),
            failed_ops.len()
        ),
    );
    let frames_ok = outcomes.iter().all(|(_, kind, r)| {
        *kind != "frames" || r.as_ref().is_ok_and(|i: &Invoked| i.frames.len() == 3)
    });
    world.expect(
        frames_ok,
        format!(
            "ordering {}: a stream did not deliver its 3 frames",
            mode.name()
        ),
    );

    let durability = check_released_durable(
        world,
        &cell_id,
        &replica,
        &format!("ordering {}", mode.name()),
    )?;
    let (arrived, _) = check_arrivals(world, &cell_id, &format!("ordering {}", mode.name()));
    let releases = releases_of(&host, &cell_id);
    // Arrivals during a failing window were all decided before it began or
    // waited for a pass that completed after it ended.
    let windows = windows.lock().unwrap().clone();
    let arrivals = world.sink.arrivals();
    // Spike 10: the window opens when the replica is already read-only, so
    // a pass that started before it can still finish inside it, having
    // written its LTX before the remount. A release inside a window is a
    // violation only if no pass that started before the window proved its
    // TXID by the time it was decided.
    let passes = cell.replicator.stats().ok_passes;
    let justified = |r: &&Release, a: f64| {
        passes
            .iter()
            .any(|(started, ended, txid)| *started < a && *ended <= r.decided_us && *txid >= r.txid)
    };
    let inside: Vec<&Release> = releases
        .values()
        .filter(|r| !r.ids.is_empty())
        .filter(|r| {
            windows
                .iter()
                .any(|(a, b)| r.requested_us > *a && r.decided_us < *b && !justified(r, *a))
        })
        .collect();
    let released_in_window = inside.len();
    let proven_before_window = releases
        .values()
        .filter(|r| !r.ids.is_empty())
        .filter(|r| {
            windows
                .iter()
                .any(|(a, b)| r.requested_us > *a && r.decided_us < *b)
        })
        .count()
        - released_in_window;
    world.expect(released_in_window == 0, format!("ordering failing: {released_in_window} outputs requested and released inside a failure window"));

    let mut gave_up_report = Vec::new();
    for (id, result) in &gave_up {
        let code = result
            .as_ref()
            .err()
            .map(|e: &WireError| e.code.to_string());
        let arrived = arrivals.iter().any(|a| a.id == Some(*id));
        let released = releases.values().any(|r| r.ids.contains(id));
        world.expect(
            code.as_deref() == Some("APPLICATION") || code.as_deref() == Some("OUTPUT_GATE"),
            format!("ordering failing: persistent failure for id {id} returned {result:?}"),
        );
        world.expect(
            !arrived && !released,
            format!("ordering failing: id {id} left although replication never succeeded"),
        );
        gave_up_report.push(json!({ "id": id, "error": result.as_ref().err(), "arrived": arrived, "released": released }));
    }

    let gate_wait: Vec<f64> = releases
        .values()
        .filter(|r| r.kind == "fetch")
        .map(|r| r.decided_us - r.requested_us)
        .collect();
    let stats = cell.replicator.stats();
    let after = sync_and_compare(world, &cell, &format!("ordering {}", mode.name())).await?;
    let latency: serde_json::Map<String, Value> = by_kind
        .iter()
        .map(|(k, v)| (k.to_string(), summary(v)))
        .collect();
    println!(
        "  [{}] {} ops ({} failed), {} releases, {} arrivals; durable at release: {}; replicator passes {} ok {} failed {} crashes {}",
        mode.name(),
        outcomes.len(),
        failed_ops.len(),
        releases.len(),
        arrived,
        durability["missing"].as_array().is_some_and(Vec::is_empty),
        stats.passes,
        stats.ok,
        stats.failed,
        stats.crashes,
    );
    Ok(json!({
        "mode": mode.name(),
        "operations": outcomes.len(),
        "failed_operations": failed_ops,
        "arrivals": arrived,
        "durability": durability,
        "gate_wait_us": summary(&gate_wait),
        "call_latency_us_by_kind": latency,
        "failure_windows": windows.len(),
        "released_inside_failure_window": released_in_window,
        "released_inside_failure_window_proven_before_it": proven_before_window,
        "persistent_failure": gave_up_report,
        "replicator": {
            "passes": stats.passes, "ok": stats.ok, "failed": stats.failed, "crashes": stats.crashes,
            "process_starts": stats.starts,
            "batch_size": summary(&stats.batch_sizes.iter().map(|&b| b as f64).collect::<Vec<_>>()),
            "pass_us": summary(&stats.pass_us),
            "errors": stats.errors,
        },
        "after": after,
    }))
}

// ---- 3. executor shutdown ---------------------------------------------------

fn files_hash(db: &Path) -> String {
    use std::io::Read;
    let mut text = String::new();
    for suffix in ["", "-wal"] {
        let mut path = db.as_os_str().to_owned();
        path.push(suffix);
        let mut bytes = Vec::new();
        let _ = std::fs::File::open(&path).and_then(|mut f| f.read_to_end(&mut bytes));
        text.push_str(&format!(
            "{}:{:x};",
            bytes.len(),
            bytes.iter().fold(0u64, |h, &b| h
                .wrapping_mul(1099511628211)
                .wrapping_add(b as u64))
        ));
    }
    text
}

pub async fn shutdown(world: &mut World, kills: u64, base: i64) -> Result<Value> {
    println!("== executor shutdown: {kills} fences");
    let host = world.host.clone();
    let target = CellRef::new("orders", "fence");
    let cell = host.cell(&target)?;
    let cell_id = target.id();
    host.call(&target, "count", json!([]), None, None)
        .await
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
    host.pool_ready().await;
    let sink = world.sink.url.clone();

    let mut next_id = base;
    let mut acknowledged: BTreeSet<i64> = BTreeSet::new();
    let mut never_released: BTreeSet<i64> = BTreeSet::new();
    let mut uncommitted: BTreeSet<i64> = BTreeSet::new();
    let mut fences = Vec::new();
    let mut fenced_at: HashMap<u64, f64> = HashMap::new();
    let mut kinds: BTreeMap<&str, u64> = BTreeMap::new();
    let mut storage_quiet = 0u64;
    let mut recovery_failures = Vec::new();
    let mut recovery_ms = Vec::new();
    let mut caller_errors: BTreeMap<String, u64> = BTreeMap::new();

    for k in 0..kills {
        let ex = cell.active().await.context("active executor")?;
        let kind = ["fetch-in-gate", "open-transaction", "burst"][(k % 3) as usize];
        *kinds.entry(kind).or_default() += 1;
        let mut tasks = Vec::new();
        let spawn_call = |method: &'static str, args: Value| {
            let host = host.clone();
            let target = target.clone();
            tokio::spawn(async move {
                host.call(&target, method, args, None, Some(Duration::from_secs(20)))
                    .await
            })
        };
        match kind {
            "fetch-in-gate" => {
                // A write, then a fetch the gate is still holding.
                cell.replicator.set_faults(Faults {
                    delay_ms: 80,
                    crash_rate: 0.0,
                });
                let id = next_id;
                next_id += 1;
                tasks.push((id, spawn_call("create", json!([id, sink]))));
                let until = Instant::now() + Duration::from_secs(2);
                while ex.fetches_in_gate.load(Ordering::SeqCst) == 0 && Instant::now() < until {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
                tokio::time::sleep(Duration::from_millis(rand::thread_rng().gen_range(0..20)))
                    .await;
            }
            "open-transaction" => {
                let id = next_id;
                next_id += 1;
                uncommitted.insert(id);
                tasks.push((id, spawn_call("openTransaction", json!([id, 2000]))));
                tokio::time::sleep(Duration::from_millis(
                    40 + rand::thread_rng().gen_range(0..40),
                ))
                .await;
            }
            _ => {
                for _ in 0..4 {
                    let id = next_id;
                    next_id += 1;
                    tasks.push((id, spawn_call("create", json!([id, sink]))));
                }
                tokio::time::sleep(Duration::from_millis(rand::thread_rng().gen_range(0..40)))
                    .await;
            }
        }
        let record = host.fence(&ex).await;
        cell.replicator.set_faults(Faults::default());
        fenced_at.insert(ex.eid, record["fenced_us"].as_f64().unwrap_or(0.0));
        world.expect(
            record["bun_process_gone"] == json!(true),
            format!("fence {k}: the Bun process survived SIGKILL"),
        );
        for (id, task) in tasks {
            match task.await? {
                Ok(_) => {
                    acknowledged.insert(id);
                }
                Err(error) => {
                    *caller_errors.entry(error.code.to_string()).or_default() += 1;
                    if kind == "fetch-in-gate" {
                        never_released.insert(id);
                    }
                }
            }
        }
        // Nothing writes the cell's files once the executor is gone (the
        // host is idle here: no output of the fenced executor is gated).
        tokio::time::sleep(Duration::from_millis(30)).await;
        let before = files_hash(&cell.db);
        tokio::time::sleep(Duration::from_millis(60)).await;
        if files_hash(&cell.db) == before {
            storage_quiet += 1;
        }
        // The next activation recovers and serves.
        let id = next_id;
        next_id += 1;
        let started = Instant::now();
        match host
            .call(
                &target,
                "create",
                json!([id, sink]),
                None,
                Some(Duration::from_secs(20)),
            )
            .await
        {
            Ok(_) => {
                acknowledged.insert(id);
                recovery_ms.push(ms_since(started) * 1000.0);
            }
            Err(error) => recovery_failures.push(json!({ "fence": k, "error": error })),
        }
        fences.push(record);
        if (k + 1) % 20 == 0 {
            println!("  [shutdown] {} fences", k + 1);
        }
    }
    world.expect(
        recovery_failures.is_empty(),
        format!(
            "shutdown: {} activations after a fence failed: {recovery_failures:?}",
            recovery_failures.len()
        ),
    );
    world.expect(
        storage_quiet == kills,
        format!(
            "shutdown: the cell's files changed after {} of {kills} fences",
            kills - storage_quiet
        ),
    );

    // Nothing left after its executor was fenced.
    let releases = host.releases.lock().unwrap().clone();
    let after_fence: Vec<Value> = releases
        .iter()
        .filter(|r| r.cell == cell_id)
        .filter(|r| {
            fenced_at
                .get(&r.executor)
                .is_some_and(|f| r.decided_us >= *f)
        })
        .map(|r| json!({ "seq": r.seq, "executor": r.executor }))
        .collect();
    world.expect(
        after_fence.is_empty(),
        format!(
            "shutdown: {} outputs released after their executor's fence",
            after_fence.len()
        ),
    );
    let arrivals = world.sink.arrivals();
    let leaked: Vec<i64> = never_released
        .iter()
        .copied()
        .filter(|id| arrivals.iter().any(|a| a.id == Some(*id)))
        .collect();
    world.expect(
        leaked.is_empty(),
        format!("shutdown: fetches held in the gate at the fence reached the network: {leaked:?}"),
    );
    let (_, unreleased) = check_arrivals(world, &cell_id, "shutdown");

    // Storage: acknowledged writes survived; the open transactions did not.
    let after = sync_and_compare(world, &cell, "shutdown").await?;
    let live_has_uncommitted = verify::ids_in(&cell.db, &uncommitted)?;
    world.expect(
        live_has_uncommitted.is_empty(),
        format!("shutdown: uncommitted ids visible after recovery: {live_has_uncommitted:?}"),
    );
    let live_ack = verify::ids_in(&cell.db, &acknowledged)?;
    let lost: Vec<i64> = acknowledged.difference(&live_ack).copied().collect();
    world.expect(
        lost.is_empty(),
        format!("shutdown: acknowledged ids lost: {lost:?}"),
    );
    let replica_latest =
        verify::ids_at(cell.replicator.replica(), &world.scratch, 0, &acknowledged)?;
    let lost_replica: Vec<i64> = acknowledged.difference(&replica_latest).copied().collect();
    world.expect(
        lost_replica.is_empty(),
        format!("shutdown: acknowledged ids missing from the replica: {lost_replica:?}"),
    );
    let durability =
        check_released_durable(world, &cell_id, cell.replicator.replica(), "shutdown")?;

    let reaped: Vec<f64> = fences
        .iter()
        .filter_map(|f| f["kill_to_reaped_ms"].as_f64())
        .map(|v| v * 1000.0)
        .collect();
    println!(
        "  [shutdown] {kills} fences: released after fence {}, held fetches leaked {}, uncommitted visible {}, acknowledged lost {}, recoveries failed {}",
        after_fence.len(),
        leaked.len(),
        live_has_uncommitted.len(),
        lost.len(),
        recovery_failures.len()
    );
    Ok(json!({
        "fences": kills,
        "by_kind": kinds,
        "acknowledged": acknowledged.len(),
        "held_fetches_fenced": never_released.len(),
        "held_fetches_leaked": leaked,
        "open_transactions_killed": uncommitted.len(),
        "uncommitted_visible_after_recovery": live_has_uncommitted,
        "acknowledged_lost": lost,
        "acknowledged_missing_from_replica": lost_replica,
        "released_after_fence": after_fence,
        "arrivals_without_release": unreleased,
        "storage_quiet_after_fence": storage_quiet,
        "recovery_failures": recovery_failures,
        "caller_errors": caller_errors,
        "kill_to_reaped_us": summary(&reaped),
        "recovery_call_us": summary(&recovery_ms),
        "durability": durability,
        "after": after,
    }))
}

// ---- 5. call cycles ---------------------------------------------------------

pub async fn cycles(world: &mut World, repeats: u32) -> Result<Value> {
    println!("== cross-cell call cycles");
    let host = world.host.clone();
    let alpha = CellRef::new("alpha", "a");
    let mut cases = Vec::new();
    for (method, path) in [
        ("cycle", "alpha -> beta -> alpha"),
        ("longCycle", "alpha -> beta -> gamma -> alpha"),
        ("self", "alpha -> alpha"),
    ] {
        let mut host_ms = Vec::new();
        let mut caller_ms = Vec::new();
        let mut typed = 0;
        let mut seen = Value::Null;
        for _ in 0..repeats {
            let started = Instant::now();
            let result = host
                .call(
                    &alpha,
                    method,
                    json!([]),
                    None,
                    Some(Duration::from_secs(10)),
                )
                .await;
            host_ms.push(ms_since(started) * 1000.0);
            if let Ok(invoked) = &result {
                let outcome = &invoked.value;
                if outcome["ok"] == json!(false)
                    && outcome["name"] == "CallCycleError"
                    && outcome["code"] == "CALL_CYCLE"
                {
                    typed += 1;
                }
                caller_ms.push(outcome["ms"].as_f64().unwrap_or(0.0) * 1000.0);
                seen = outcome.clone();
            }
        }
        world.expect(
            typed == repeats,
            format!("cycles: {path}: {typed} of {repeats} calls received CallCycleError ({seen})"),
        );
        cases.push(
            json!({ "path": path, "calls": repeats, "typed_cycle_errors": typed, "received": seen,
            "caller_saw_error_after_us": summary(&caller_ms), "whole_call_us": summary(&host_ms) }),
        );
    }
    // A shared callee is not a cycle.
    let diamond = host.call(&alpha, "diamond", json!([]), None, None).await;
    let diamond_ok = diamond.as_ref().is_ok_and(|i| {
        i.value
            .as_array()
            .is_some_and(|a| a.iter().all(|o| o["ok"] == json!(true)))
    });
    world.expect(
        diamond_ok,
        format!("cycles: alpha -> beta, alpha -> gamma -> beta failed: {diamond:?}"),
    );

    // A busy cell: a short deadline expires, a long one waits its turn.
    let beta = CellRef::new("beta", "b");
    let hold = {
        let host = host.clone();
        let beta = beta.clone();
        tokio::spawn(async move { host.call(&beta, "hold", json!([800]), None, None).await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    let started = Instant::now();
    let short = host
        .call(
            &beta,
            "leaf",
            json!([]),
            None,
            Some(Duration::from_millis(300)),
        )
        .await;
    let short_ms = ms_since(started);
    let long = host
        .call(&beta, "leaf", json!([]), None, Some(Duration::from_secs(5)))
        .await;
    let long_ms = ms_since(started);
    let _ = hold.await;
    let short_code = short.as_ref().err().map(|e| e.code.to_string());
    world.expect(
        short_code.as_deref() == Some("DEADLINE_EXCEEDED"),
        format!("cycles: a call to a busy cell with a 300 ms deadline returned {short:?}"),
    );
    world.expect(
        long.is_ok(),
        format!("cycles: a call that waited its turn failed: {long:?}"),
    );

    // Without detection, the same cycle can only end at the deadline.
    host.cycle_detection.store(false, Ordering::SeqCst);
    let started = Instant::now();
    let undetected = host
        .call(
            &CellRef::new("alpha", "a2"),
            "cycle",
            json!([]),
            None,
            Some(Duration::from_millis(1500)),
        )
        .await;
    let undetected_ms = ms_since(started);
    host.cycle_detection.store(true, Ordering::SeqCst);
    let undetected_code = match &undetected {
        Err(error) => error.code.to_string(),
        Ok(invoked) => invoked.value["code"].as_str().unwrap_or("none").to_string(),
    };
    world.expect(
        undetected_code == "DEADLINE_EXCEEDED",
        format!("cycles: with detection off the cycle ended with {undetected:?}"),
    );
    println!("  [cycles] cycle errors typed in every case; busy-cell short deadline {short_ms:.0} ms, waited turn {long_ms:.0} ms; undetected cycle ends at deadline after {undetected_ms:.0} ms");
    Ok(json!({
        "cases": cases,
        "diamond_not_a_cycle": diamond_ok,
        "busy_cell": { "short_deadline": short_code, "short_deadline_ms": short_ms, "waited_turn_ok": long.is_ok(), "waited_turn_ms": long_ms },
        "detection_off": { "result": undetected_code, "ms": undetected_ms, "deadline_ms": 1500 },
    }))
}

// ---- 4. the Bun.serve() adapter ---------------------------------------------

async fn run_client(world: &World, url: &str, scenarios: &[&str]) -> Result<tokio::process::Child> {
    Ok(tokio::process::Command::new(&world.host.cfg.bun)
        .arg(&world.client_script)
        .arg(url)
        .args(scenarios)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?)
}

pub async fn serve(world: &mut World) -> Result<Value> {
    println!("== Bun.serve() adapter");
    let host = world.host.clone();
    let app_socket = host.cfg.run.join("app.sock");
    let app = host.spawn_app(&app_socket, &world.http_bundle).await?;
    let proxy = Proxy::start(&app_socket).await?;
    let mut results = serde_json::Map::new();

    let child = run_client(
        world,
        &proxy.url,
        &["stream", "sse", "upload", "ws", "cancel", "orders"],
    )
    .await?;
    let output = tokio::time::timeout(Duration::from_secs(60), child.wait_with_output()).await??;
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if let Ok(value) = serde_json::from_str::<Value>(line) {
            let name = value["scenario"].as_str().unwrap_or("?").to_string();
            world.expect(
                value["ok"] == json!(true),
                format!("serve: {name}: {value}"),
            );
            results.insert(name, value);
        }
    }
    // The cell responses behind /orders left through the gate.
    let orders_cell = host.cell(&CellRef::new("orders", "web"))?;
    let durability = check_released_durable(
        world,
        "orders/web",
        orders_cell.replicator.replica(),
        "serve /orders",
    )?;

    // Graceful shutdown with requests in flight.
    let mut child = run_client(world, &proxy.url, &["shutdown"]).await?;
    let mut lines = BufReader::new(child.stdout.take().context("client stdout")?).lines();
    let started = lines.next_line().await?.unwrap_or_default();
    world.expect(
        started.contains("shutdown-started"),
        format!("serve: shutdown client did not start: {started}"),
    );
    let t0 = Instant::now();
    proxy.begin_shutdown();
    let mut app_child = host.take_child(&app).context("app child")?;
    // SAFETY: signalling our own child.
    unsafe { libc::kill(app.pid, libc::SIGTERM) };
    let app_status = tokio::time::timeout(Duration::from_secs(10), app_child.wait())
        .await
        .ok()
        .and_then(Result::ok);
    let app_exit_ms = ms_since(t0);
    let drained = proxy.drained(Duration::from_secs(10)).await;
    let last = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .unwrap_or_default();
    let _ = child.wait().await;
    let shutdown: Value =
        serde_json::from_str(&last).unwrap_or(json!({ "ok": false, "raw": last }));
    world.expect(
        shutdown["ok"] == json!(true),
        format!("serve: graceful shutdown: {shutdown}"),
    );
    world.expect(
        app_status.is_some_and(|s| s.success()),
        format!("serve: app process exit {app_status:?}"),
    );
    world.expect(drained, "serve: proxy connections did not drain");
    results.insert(
        "shutdown".into(),
        json!({
            "client": shutdown,
            "app_exit": app_status.map(|s| s.to_string()),
            "app_exit_after_sigterm_ms": app_exit_ms,
            "proxy_drained": drained,
        }),
    );
    results.insert(
        "websocket_upgrades_joined".into(),
        json!(proxy.upgraded.load(Ordering::SeqCst)),
    );
    results.insert("orders_durability".into(), durability);
    println!(
        "  [serve] {}",
        results.keys().cloned().collect::<Vec<_>>().join(", ")
    );
    Ok(Value::Object(results))
}

// ---- costs ------------------------------------------------------------------

pub async fn costs(world: &mut World) -> Result<Value> {
    let host = world.host.clone();
    host.pool_ready().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut rss = Vec::new();
    let mut pss = Vec::new();
    for ex in host.pool() {
        if let Some(pid) = ex.bun_pid() {
            let (r, p) = crate::sandbox::memory_kib(pid);
            rss.extend(r.map(|v| v as f64));
            pss.extend(p.map(|v| v as f64));
        }
    }
    let warm: Vec<f64> = host
        .warm_starts
        .lock()
        .unwrap()
        .iter()
        .filter_map(|w| w["warm_ms"].as_f64())
        .map(|v| v * 1000.0)
        .collect();
    let import: Vec<f64> = host
        .warm_starts
        .lock()
        .unwrap()
        .iter()
        .filter_map(|w| w["import_ms"].as_f64())
        .map(|v| v * 1000.0)
        .collect();
    let activations = host.activations.lock().unwrap().clone();
    let pooled: Vec<f64> = activations
        .iter()
        .filter(|a| a["from_pool"] == json!(true))
        .filter_map(|a| a["activation_ms"].as_f64())
        .map(|v| v * 1000.0)
        .collect();
    let cold: Vec<f64> = activations
        .iter()
        .filter(|a| a["from_pool"] == json!(false))
        .filter_map(|a| a["activation_ms"].as_f64())
        .map(|v| v * 1000.0)
        .collect();
    Ok(json!({
        "warm_start_us": summary(&warm),
        "bundle_import_us": summary(&import),
        "activation_from_pool_us": summary(&pooled),
        "activation_without_pool_us": summary(&cold),
        "idle_executor_rss_kib": summary(&rss),
        "idle_executor_pss_kib": summary(&pss),
        "executors_started": warm.len(),
    }))
}
