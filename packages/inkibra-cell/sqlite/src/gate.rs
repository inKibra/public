//! The storage half of the output gate. The executor finishes its work and
//! asks to publish an output, carrying the write-position fingerprint; the
//! host takes a ticket by running an on-demand capture pass (skipped when the
//! fingerprint has not moved since its last pass) and releases the output at
//! the captured position. Replication proof and the ownership check, which a
//! real release also waits for, belong to the next spikes.
//!
//! The invariant: every released output's preceding writes are in a restore
//! of the replica at the output's ticket.

use crate::capture::now_us;
use crate::ctx::Ctx;
use crate::scenarios::Sizes;
use crate::stats::summary;
use crate::writer::{BunWriter, Reply, WriterConfig};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;

struct Release {
    kind: String,
    ids: Vec<i64>,
    txid: u64,
    delay_us: f64,
    captured: bool,
}

/// The host's side of the gate for one executor at a time.
struct GateHost {
    /// The fingerprint at the last capture pass for the current executor.
    /// Per connection: a new executor starts from scratch, so the baseline
    /// resets whenever one is assigned.
    last_fingerprint: Option<i64>,
    releases: Vec<Release>,
}

impl GateHost {
    fn assign_executor(&mut self) {
        self.last_fingerprint = None;
    }

    fn handle(&mut self, ctx: &mut Ctx, request: &Reply) -> Result<()> {
        let fingerprint = request.fingerprint.context("output request without a fingerprint")?;
        let captured = self.last_fingerprint != Some(fingerprint);
        if captured {
            ctx.cap().sync()?;
            self.last_fingerprint = Some(fingerprint);
        }
        let txid = ctx.cap().txid()?;
        self.releases.push(Release {
            kind: request.kind.clone().unwrap_or_default(),
            ids: request.ids.clone(),
            txid,
            delay_us: now_us() - request.t_us.unwrap_or(0.0),
            captured,
        });
        Ok(())
    }
}

pub fn gate(root: &Path, writer: &WriterConfig, sizes: Sizes) -> Result<(Value, Vec<String>)> {
    println!("== output gate (storage half)");
    let mut ctx = Ctx::new(root, "gate", writer)?;
    ctx.open_capture()?;
    let mut host = GateHost { last_fingerprint: None, releases: Vec::new() };
    let mut w = spawn(&ctx, &mut host)?;
    w.ok("schema")?;
    ctx.verify("baseline", None)?;

    // A handler mix: writes, read-only outputs, and outputs behind a
    // RETURNING cursor that must be refused until the cursor finishes.
    let pattern = ["write", "read", "write", "write", "read", "returning", "read", "write"];
    let mut refused_while_open = 0;
    let mut returning = 0;
    for round in 0..sizes.gate_rounds {
        let kind = pattern[round as usize % pattern.len()];
        let request = w.ok(&format!("output {kind}"))?;
        if kind == "returning" {
            returning += 1;
            refused_while_open += usize::from(request.refused_while_open);
        }
        host.handle(&mut ctx, &request)?;
    }
    ctx.expect(
        refused_while_open == returning,
        format!("unfinished-write refusal: {refused_while_open} of {returning} outputs behind an open RETURNING cursor were refused"),
    );
    ctx.verify("after the handler mix", None)?;

    // G1: the executor dies between its commit and its request. No request
    // arrives, so nothing is released; the orphan commit is still captured.
    let died = w.request("output die-after-commit");
    ctx.expect(died.is_err(), "G1: the writer answered after killing itself");
    drop(w);
    ctx.verify("G1 executor died between commit and output request", None)?;
    let mut w = spawn(&ctx, &mut host)?;

    // G2: the executor dies after its request arrived, before the release.
    // The host settles the pending request: capture, then release.
    let request = w.ok("output write")?;
    w.kill()?;
    host.handle(&mut ctx, &request)?;
    let g2_txid = host.releases.last().map(|r| r.txid);
    ctx.verify("G2 executor died between output request and release", None)?;

    // G3: a new executor right after a kill must not inherit the old
    // fingerprint baseline: its first write must still be captured.
    let mut w = spawn(&ctx, &mut host)?;
    let request = w.ok("output write")?;
    host.handle(&mut ctx, &request)?;
    let g3 = host.releases.last().map(|r| r.captured).unwrap_or(false);
    ctx.expect(g3, "G3: a new executor's first output skipped its capture pass");
    w.quit()?;
    ctx.verify("after the gate faults", None)?;

    // The invariant, checked against the replica: restore each ticket's
    // position and look for every write its outputs covered.
    let mut by_txid: BTreeMap<u64, Vec<i64>> = BTreeMap::new();
    for release in &host.releases {
        by_txid.entry(release.txid).or_default().extend(&release.ids);
    }
    let mut missing = Vec::new();
    for (txid, ids) in &by_txid {
        if ids.is_empty() {
            continue;
        }
        let present = ctx.restored_ids_at(*txid, ids)?;
        if present != ids.len() as i64 {
            missing.push(json!({ "txid": txid, "covered": ids.len(), "present": present }));
        }
    }
    ctx.expect(missing.is_empty(), format!("released outputs whose writes were not captured at their ticket: {missing:?}"));

    let captured: Vec<f64> = host.releases.iter().filter(|r| r.captured).map(|r| r.delay_us).collect();
    let skipped: Vec<f64> = host.releases.iter().filter(|r| !r.captured).map(|r| r.delay_us).collect();
    let reads_skipped = host.releases.iter().filter(|r| r.kind == "read" && !r.captured).count();
    let reads = host.releases.iter().filter(|r| r.kind == "read").count();
    println!(
        "  [gate] {} outputs released at {} ticket positions; every covered write present: {}; capture passes {} (gate delay {}), skipped {} ({} of {} read-only outputs); RETURNING refused {}/{}",
        host.releases.len(),
        by_txid.len(),
        missing.is_empty(),
        captured.len(),
        summary(&captured),
        skipped.len(),
        reads_skipped,
        reads,
        refused_while_open,
        returning
    );
    let report = ctx.report(json!({
        "outputs": host.releases.len(),
        "ticket_positions": by_txid.len(),
        "covered_writes_missing": missing,
        "capture_passes": captured.len(),
        "skipped_passes": skipped.len(),
        "read_only_outputs": reads,
        "read_only_outputs_skipped": reads_skipped,
        "gate_delay_with_capture_us": summary(&captured),
        "gate_delay_skipped_us": summary(&skipped),
        "returning_refused_while_open": refused_while_open,
        "returning_outputs": returning,
        "g2_released_at_txid": g2_txid,
        "g3_new_executor_captured": g3,
    }))?;
    ctx.close_capture()?;
    Ok((report, ctx.failures))
}

fn spawn(ctx: &Ctx, host: &mut GateHost) -> Result<BunWriter> {
    host.assign_executor();
    ctx.spawn_writer()
}
