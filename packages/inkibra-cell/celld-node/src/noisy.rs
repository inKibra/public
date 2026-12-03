//! Spike 10: operating Cell. Two scenarios against celld nodes whose Bun
//! executors hold up to 100 cells each, under the sharing policy
//! (`executor/src/policy.rs`):
//!
//! - **noisy neighbours**: 100 `tenant` cells in one process on one node;
//!   eight clients keep writing to 90 of them while one other cell, in turn,
//!   leaks memory, spins synchronously, burns CPU in bursts, is flooded with
//!   calls, and arms an alarm whose handler never finishes. Per phase: the
//!   neighbours' latency (p50/p99/max) and errors, and when the policy
//!   detected and contained the noisy cell (its decisions, `policy.jsonl`).
//! - **eviction round-trips**: ledger cells written, left idle until celld
//!   evicts them (`CELLD_IDLE_EVICT_S`; the executor drops them from their
//!   process), then called again: every acknowledged write must be there,
//!   and the release ledger must show nothing released outside its gate.

use super::*;

/// A neighbour's calls, each with when it finished and what it got.
#[derive(Default)]
struct Calls {
    rows: Vec<(f64, f64, Option<String>)>,
}

fn phase_summary(calls: &[(f64, f64, Option<String>)], from_us: f64, to_us: f64) -> Value {
    let inside: Vec<&(f64, f64, Option<String>)> =
        calls.iter().filter(|(at, _, _)| *at >= from_us && *at < to_us).collect();
    let ok: Vec<f64> = inside.iter().filter(|(_, _, e)| e.is_none()).map(|(_, ms, _)| *ms).collect();
    let mut errors: BTreeMap<String, usize> = BTreeMap::new();
    for (_, _, e) in &inside {
        if let Some(code) = e {
            *errors.entry(code.clone()).or_default() += 1;
        }
    }
    json!({ "calls": inside.len(), "latency_ms": summary(&ok), "errors": errors })
}

/// The node's policy decisions since `from_us` (`<run>/policy.jsonl`).
fn policy_events(fleet: &Fleet, from_us: f64) -> Vec<Value> {
    let mut out: Vec<Value> = fleet
        .runs
        .iter()
        .flat_map(|run| {
            std::fs::read_to_string(run.join("policy.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .collect::<Vec<_>>()
        })
        .filter(|e| e["t_us"].as_f64().unwrap_or(0.0) >= from_us)
        .collect();
    out.sort_by(|a, b| a["t_us"].as_f64().partial_cmp(&b["t_us"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    out
}

/// Waits until a policy event of `kind` about `cell` appears (or `within` passes); its time.
async fn await_event(fleet: &Fleet, from_us: f64, kinds: &[&str], cell: &str, within: Duration) -> Option<(f64, Value)> {
    let started = Instant::now();
    while started.elapsed() < within {
        if let Some(e) = policy_events(fleet, from_us).into_iter().find(|e| {
            kinds.iter().any(|k| e["t"] == *k)
                && (e["cell"].as_str() == Some(cell) || e["culprit"].as_str() == Some(cell))
        }) {
            return Some((e["t_us"].as_f64().unwrap_or(0.0), e));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
}

pub(crate) async fn noisy(fleet: &mut Fleet, smoke: bool) -> Result<Value> {
    println!("== noisy neighbours: 100 cells in one executor process");
    let n = 100usize;
    let neighbours = 90usize;
    // Every cell on node 0 (a cell is acquired by the node it is first called on).
    let mut activation_ms = Vec::new();
    for k in 0..n {
        let t = Instant::now();
        fleet
            .call(0, &format!("tenant:t{k}"), "ping", json!([0]))
            .await
            .map_err(|e| anyhow::anyhow!("activate t{k}: {e:?}"))?;
        activation_ms.push(ms(t));
    }
    let processes = executor_processes(fleet);
    println!("  100 cells active in {} executor processes (activation p50 {:.0} ms)", processes, p50(&activation_ms));
    // Neighbour load: eight clients, each writing to a random neighbour in turn.
    let calls = Arc::new(Mutex::new(Calls::default()));
    let stop = Arc::new(AtomicBool::new(false));
    let mut clients = Vec::new();
    for c in 0..8u64 {
        let (pool, addr, calls, stop) = (fleet.pool.clone(), fleet.addr(0), calls.clone(), stop.clone());
        clients.push(tokio::spawn(async move {
            let mut id = (c as i64 + 1) * 10_000_000;
            while !stop.load(Ordering::SeqCst) {
                id += 1;
                let k = rand::thread_rng().gen_range(0..neighbours);
                let t = Instant::now();
                let result = call(&pool, &addr, &format!("tenant:t{k}"), "ping", json!([id]), Duration::from_secs(10)).await;
                let row = (now_us(), ms(t), result.err().map(|e| e.code.to_string()));
                calls.lock().unwrap().rows.push(row);
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }));
    }
    let phase_s = if smoke { 8 } else { 20 };
    let mut phases = Vec::new();
    let mut run_phase = |name: &str, from: f64, to: f64, extra: Value, calls: &Arc<Mutex<Calls>>| {
        let rows = calls.lock().unwrap().rows.clone();
        let s = phase_summary(&rows, from, to);
        println!(
            "  [{name}] neighbours: {} calls, p50 {} ms, p99 {} ms, errors {}; {}",
            s["calls"], s["latency_ms"]["p50"], s["latency_ms"]["p99"], s["errors"], extra
        );
        let mut row = json!({ "phase": name, "neighbours": s });
        if let Value::Object(map) = extra {
            for (k, v) in map {
                row[k] = v;
            }
        }
        phases.push(row);
    };

    // Baseline.
    let t0 = now_us();
    tokio::time::sleep(Duration::from_secs(phase_s)).await;
    run_phase("baseline", t0, now_us(), json!({}), &calls);

    // 1. A cell that leaks: 8 MiB more every 200 ms until the policy acts.
    let start = now_us();
    let leaker = "tenant/t90";
    let (pool, addr) = (fleet.pool.clone(), fleet.addr(0));
    let leaking = tokio::spawn(async move {
        let mut leaked = 0u64;
        let begun = Instant::now();
        while begun.elapsed() < Duration::from_secs(60) {
            match call(&pool, &addr, "tenant:t90", "leak", json!([8]), Duration::from_secs(10)).await {
                Ok(_) => leaked += 8,
                Err(e) if e.code == "OVERLOADED" => {}
                Err(_) => {}
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        leaked
    });
    let detected = await_event(fleet, start, &["memory-fenced", "memory-killed"], leaker, Duration::from_secs(60)).await;
    tokio::time::sleep(Duration::from_secs(phase_s)).await;
    leaking.abort();
    let solo = await_event(fleet, start, &["solo"], leaker, Duration::from_secs(1)).await;
    // From the heap passing the soft size (the policy's first look) to the leaker's containment.
    let crossed = policy_events(fleet, start).into_iter().find(|e| e["t"] == "memory-check").and_then(|e| e["t_us"].as_f64());
    run_phase("leak", start, now_us(), json!({
        "cell": leaker,
        "contained_after_ms": detected.as_ref().map(|(t, _)| (t - start) / 1000.0),
        "contained_after_soft_size_ms": detected.as_ref().zip(crossed).map(|((t, _), c)| (t - c) / 1000.0),
        "decision": detected.map(|(_, e)| e),
        "reactivated_alone": solo.map(|(_, e)| e),
    }), &calls);

    // 2. A cell that spins synchronously for ten minutes.
    let start = now_us();
    let spinner = "tenant/t91";
    let (pool, addr) = (fleet.pool.clone(), fleet.addr(0));
    let spinning = tokio::spawn(async move {
        let t = Instant::now();
        let r = call(&pool, &addr, "tenant:t91", "spin", json!([600_000]), Duration::from_secs(60)).await;
        json!({ "ms": ms(t), "answer": match r { Ok(v) => v, Err(e) => json!({ "error": e }) } })
    });
    let detected = await_event(fleet, start, &["stall-killed"], spinner, Duration::from_secs(60)).await;
    let recovered = {
        // The first neighbour call that succeeds after the process died.
        let after = detected.as_ref().map_or(start, |(t, _)| *t);
        let waited = Instant::now();
        loop {
            let ok = calls.lock().unwrap().rows.iter().find(|(at, _, e)| *at > after && e.is_none()).map(|(at, _, _)| *at);
            if let Some(at) = ok {
                break Some((at - after) / 1000.0);
            }
            if waited.elapsed() > Duration::from_secs(60) {
                break None;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::sleep(Duration::from_secs(phase_s)).await;
    let spin_call = tokio::time::timeout(Duration::from_secs(60), spinning).await.ok().and_then(Result::ok);
    run_phase("hard spin", start, now_us(), json!({
        "cell": spinner,
        "spin_call": spin_call,
        "contained_after_ms": detected.as_ref().map(|(t, _)| (t - start) / 1000.0),
        "neighbours_serving_again_after_ms": recovered,
        "decision": detected.map(|(_, e)| e),
    }), &calls);
    // The neighbours activate again in another process on their next call.
    tokio::time::sleep(Duration::from_secs(3)).await;

    // 3. A cell that burns CPU in 40 ms bursts, yielding between them.
    let start = now_us();
    let burner = "tenant/t92";
    let (pool, addr) = (fleet.pool.clone(), fleet.addr(0));
    let burning = tokio::spawn(async move {
        let begun = Instant::now();
        while begun.elapsed() < Duration::from_secs(60) {
            let _ = call(&pool, &addr, "tenant:t92", "burn", json!([30_000]), Duration::from_secs(60)).await;
        }
    });
    let throttled = await_event(fleet, start, &["throttled"], burner, Duration::from_secs(30)).await;
    let fenced = await_event(fleet, start, &["cpu-fenced"], burner, Duration::from_secs(60)).await;
    let throttled_until = fenced.as_ref().map_or(now_us(), |(t, _)| *t);
    tokio::time::sleep(Duration::from_secs(phase_s / 2)).await;
    burning.abort();
    let rows = calls.lock().unwrap().rows.clone();
    let while_throttled = throttled.as_ref().map(|(t, _)| phase_summary(&rows, *t, throttled_until));
    run_phase("cpu burn", start, now_us(), json!({
        "cell": burner,
        "throttled_after_ms": throttled.as_ref().map(|(t, _)| (t - start) / 1000.0),
        "fenced_after_ms": fenced.as_ref().map(|(t, _)| (t - start) / 1000.0),
        "neighbours_while_throttled": while_throttled,
        "decisions": [throttled.map(|(_, e)| e), fenced.map(|(_, e)| e)],
    }), &calls);

    // 4. A cell flooded with calls: 200 at once, each 20 ms of work, for the phase.
    let start = now_us();
    let flooded = Arc::new(Mutex::new(BTreeMap::<String, usize>::new()));
    let stop_flood = Arc::new(AtomicBool::new(false));
    let mut flood = Vec::new();
    for _ in 0..200 {
        let (pool, addr, flooded, stop_flood) = (fleet.pool.clone(), fleet.addr(0), flooded.clone(), stop_flood.clone());
        flood.push(tokio::spawn(async move {
            while !stop_flood.load(Ordering::SeqCst) {
                let r = call(&pool, &addr, "tenant:t93", "work", json!([20]), Duration::from_secs(10)).await;
                let key = match r {
                    Ok(_) => "ok".to_string(),
                    Err(e) => e.code.to_string(),
                };
                *flooded.lock().unwrap().entry(key).or_default() += 1;
            }
        }));
    }
    tokio::time::sleep(Duration::from_secs(phase_s)).await;
    stop_flood.store(true, Ordering::SeqCst);
    for f in flood {
        let _ = f.await;
    }
    let decisions: Vec<Value> = policy_events(fleet, start).into_iter().filter(|e| e["cell"] == "tenant/t93").collect();
    run_phase("flood", start, now_us(), json!({
        "cell": "tenant/t93", "flooding_calls": 200, "flooded_cell_answers": *flooded.lock().unwrap(), "decisions": decisions,
    }), &calls);

    // 5. A cell whose alarm handler never finishes.
    let start = now_us();
    let armed = fleet.call(0, "tenant:t94", "stuck", json!([])).await.is_ok();
    tokio::time::sleep(Duration::from_secs(phase_s + 10)).await;
    let after = fleet.call(0, "tenant:t94", "ping", json!([1])).await;
    run_phase("stuck alarm", start, now_us(), json!({
        "cell": "tenant/t94", "armed": armed, "stuck_cell_still_answers": after.is_ok(),
        "decisions": policy_events(fleet, start).into_iter().filter(|e| e["cell"] == "tenant/t94").collect::<Vec<_>>(),
    }), &calls);

    stop.store(true, Ordering::SeqCst);
    for c in clients {
        let _ = c.await;
    }
    Ok(json!({
        "cells": n, "neighbours": neighbours, "clients": 8, "phase_s": phase_s,
        "activation_ms": summary(&activation_ms), "processes_at_start": processes,
        "phases": phases,
        "policy_events": policy_events(fleet, t0),
        "warm_starts": warm_starts(fleet),
    }))
}

/// Executor processes of node 0 (Bun or the bytecode executor), as `/proc` shows them.
fn executor_processes(fleet: &Fleet) -> usize {
    let root = fleet.nodes[0].pid;
    let mut count = 0;
    for entry in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else { continue };
        let Ok(cmd) = std::fs::read(format!("/proc/{pid}/cmdline")) else { continue };
        let first = cmd.split(|b| *b == 0).next().unwrap_or_default();
        if !(first.ends_with(b"/cell-executor") || first.ends_with(b"/bun")) {
            continue;
        }
        // Under this node: node -> bwrap -> bwrap (init) -> executor.
        let mut p = pid;
        for _ in 0..5 {
            let status = std::fs::read_to_string(format!("/proc/{p}/status")).unwrap_or_default();
            p = status.lines().find_map(|l| l.strip_prefix("PPid:")).and_then(|v| v.trim().parse().ok()).unwrap_or(0);
            if p == root {
                count += 1;
                break;
            }
            if p <= 1 {
                break;
            }
        }
    }
    count
}

/// How long new executor processes took to be ready (`<run>/warm_starts.jsonl`
/// is not kept; the node's events carry them).
fn warm_starts(fleet: &Fleet) -> Value {
    let rows: Vec<Value> = fleet
        .runs
        .iter()
        .flat_map(|run| {
            std::fs::read_to_string(run.join("policy.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .filter(|e| e["t"] == "process-ready")
                .collect::<Vec<_>>()
        })
        .collect();
    let ms: Vec<f64> = rows.iter().filter_map(|e| e["warm_ms"].as_f64()).collect();
    json!({ "processes": rows.len(), "ready_ms": summary(&ms) })
}

pub(crate) async fn evictions(fleet: &mut Fleet, smoke: bool) -> Result<Value> {
    println!("== eviction round-trips: idle cells handed back and restored");
    let cells = if smoke { 10 } else { 40 };
    let rounds = if smoke { 2 } else { 4 };
    let mut restore_ms = Vec::new();
    let mut rows = Vec::new();
    let from = now_us();
    for round in 0..rounds {
        let mut acked = 0usize;
        for k in 0..cells {
            let scope = format!("ledger:ev{k}");
            fleet.cells.insert(scope.clone());
            for j in 0..5i64 {
                let id = 70_000_000 + (round as i64) * 100_000 + (k as i64) * 100 + j;
                if fleet.call_until(&scope, "put", json!([id])).await.is_ok() {
                    ACKED.lock().unwrap().entry(scope.clone()).or_default().insert(id);
                    acked += 1;
                }
            }
        }
        // Idle past celld's eviction age.
        let evicted_before = fence_events(fleet, from, "evict");
        tokio::time::sleep(Duration::from_secs(idle_evict_s() + 4)).await;
        let evicted = fence_events(fleet, from, "evict") - evicted_before;
        // Each cell again: the first call restores it; every acknowledged id must be there.
        let mut missing = 0usize;
        for k in 0..cells {
            let scope = format!("ledger:ev{k}");
            let ids: Vec<i64> = ACKED.lock().unwrap().get(&scope).map(|s| s.iter().copied().collect()).unwrap_or_default();
            let t = Instant::now();
            let checked = fleet.check_ids(&scope, ids, &format!("eviction round {round}")).await?;
            restore_ms.push(ms(t));
            missing += checked["missing"].as_array().map_or(0, Vec::len);
        }
        println!("  round {}: {acked} writes acknowledged, {evicted} evictions while idle, {missing} missing after restore", round + 1);
        rows.push(json!({ "round": round + 1, "acknowledged": acked, "evicted": evicted, "missing": missing }));
    }
    Ok(json!({
        "cells": cells, "rounds": rows, "first_call_after_eviction_ms": summary(&restore_ms),
        "drops": drop_counts(fleet),
    }))
}

fn idle_evict_s() -> u64 {
    std::env::var("CELLD_IDLE_EVICT_S").ok().and_then(|v| v.parse().ok()).unwrap_or(5)
}

/// Fences celld recorded since `from_us` with `reason`.
fn fence_events(fleet: &Fleet, from_us: f64, reason: &str) -> usize {
    fleet
        .runs
        .iter()
        .flat_map(|run| std::fs::read_to_string(run.join("events.jsonl")).unwrap_or_default().lines().map(str::to_string).collect::<Vec<_>>())
        .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
        .filter(|e| e["t"] == "fence" && e["reason"] == reason && e["t_us"].as_f64().unwrap_or(0.0) >= from_us)
        .count()
}

/// How fences ended for the executor: dropped from a shared process, or the process killed.
fn drop_counts(fleet: &Fleet) -> Value {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for run in &fleet.runs {
        for l in std::fs::read_to_string(run.join("events.jsonl")).unwrap_or_default().lines() {
            if let Ok(e) = serde_json::from_str::<Value>(l) {
                if e["t"] == "fence" {
                    let key = match e["report"]["fence"]["dropped"].as_bool() {
                        Some(true) => "dropped",
                        Some(false) => "drop refused, process killed",
                        None => "process killed",
                    };
                    *counts.entry(key.to_string()).or_default() += 1;
                }
            }
        }
    }
    json!(counts)
}
