//! Paged restore and a plain bun:sqlite connection. celld v0.6.3 can open a
//! taken-over cell through a fault-in VFS over a sparse local file instead
//! of downloading its chain. The VFS is Rust, registered inside the host
//! process; a Bun executor opens the file without it. This scenario pages a
//! replica in exactly the way celld does (`ltx_repl.rs` activation), then
//! reads the same file from Bun before and after hydration completes.

use crate::ctx::Ctx;
use crate::scenarios::Sizes;
use crate::writer::{BunWriter, WriterConfig};
use anyhow::{Context, Result};
use crate::verify::{dump, integrity_check};
use celld_ltx::client::epochs::EpochChain;
use celld_ltx::client::file::FileReplicaClient;
use celld_ltx::client::ReplicaClient;
use celld_ltx::db::{CheckpointMode, Db};
use celld_ltx::paged::{build_page_map, EpochChainReader, FileRangeReader, PageSource, RangeReader};
use celld_ltx::paged_vfs::{self, Hydrator};
use celld_ltx::replica::{calc_restore_plan, restore, Replica};
use celld_ltx::{LtxHost, TXID};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

const PROBE: &str = "SELECT count(*), coalesce(sum(length(v)), 0) FROM items";

pub fn paged(root: &Path, writer: &WriterConfig, sizes: Sizes) -> Result<(Value, Vec<String>)> {
    println!("== paged restore");
    let mut ctx = Ctx::new(root, "paged", writer)?;
    ctx.open_capture()?;
    let mut w = ctx.spawn_writer()?;
    w.ok("schema")?;
    w.ok(&format!("big {} 1024", sizes.big_rows))?;
    w.ok("single 100 100")?;
    ctx.verify("source database", None)?;
    // More positions, and a checkpoint, so the cut spans several objects.
    w.ok("txn 10")?;
    ctx.verify("source database, more transactions", None)?;
    ctx.cap().checkpoint(celld_ltx::db::CheckpointMode::Passive)?;
    w.ok("single 50 100")?;
    ctx.verify("source database after a checkpoint", None)?;
    w.quit()?;
    let expected: (i64, i64) = Connection::open_with_flags(&ctx.db, OpenFlags::SQLITE_OPEN_READ_ONLY)?
        .query_row(PROBE, [], |row| Ok((row.get(0)?, row.get(1)?)))?;

    // The page map over the replica's chain, as celld builds it at activation.
    let replica_dir = ctx.dir.join("replica").to_string_lossy().into_owned();
    let client = ctx.cap().client().clone();
    let plan = ctx.cap().block_on(calc_restore_plan(&client, TXID(0)))?;
    let chain_bytes: u64 = plan.iter().map(|f| f.size.max(0) as u64).sum();
    let map = ctx.cap().block_on(build_page_map(&client, &plan))?;
    let source = PageSource::new(map, Box::new(FileRangeReader::new(replica_dir)));
    let dst = ctx.dir.join("paged.db");
    let name = paged_vfs::next_registration_name();
    paged_vfs::register_paged_vfs(&name, None, &dst, Arc::new(source)).context("register paged VFS")?;

    // celld opens the cell through the VFS; a point read faults a few pages.
    let conn = Connection::open_with_flags_and_vfs(&dst, OpenFlags::default(), name.as_str())?;
    let max_id: Option<i64> = conn.query_row("SELECT max(id) FROM items", [], |row| row.get(0))?;
    let after_point_read = paged_vfs::hydration(&name).context("hydration")?;
    let file_bytes = std::fs::metadata(&dst)?.len();

    // A plain bun:sqlite connection on the same file before hydration.
    let mut bun = BunWriter::spawn(writer, &dst)?;
    let early = bun.request(&format!("raw {PROBE}"))?;
    bun.kill()?;
    let early_correct = early.ok && early.result == Some(json!([[expected.0, expected.1]]));
    println!(
        "  [paged] chain {} KiB in {} objects; point read hydrated {}/{} pages; bun before hydration: ok {} correct {early_correct} {:?}",
        chain_bytes / 1024,
        plan.len(),
        after_point_read.hydrated,
        after_point_read.total,
        early.ok,
        early.error.as_deref().or(early.result.as_ref().map(|_| "returned rows"))
    );

    // Hydrate the rest the way celld's background filler does.
    let mut hydrator = Hydrator::open(&name, &dst)?;
    let mut steps = 0;
    let hydrated = loop {
        let h = hydrator.step(256)?;
        steps += 1;
        if h.complete() {
            break h;
        }
    };
    let mut bun = BunWriter::spawn(writer, &dst)?;
    let late = bun.request(&format!("raw {PROBE}"))?;
    bun.quit()?;
    let late_correct = late.ok && late.result == Some(json!([[expected.0, expected.1]]));
    println!(
        "  [paged] hydrated {}/{} pages in {steps} steps; bun after hydration: ok {} correct {late_correct}",
        hydrated.hydrated, hydrated.total, late.ok
    );
    ctx.expect(late_correct, "paged: bun:sqlite read of the hydrated file is wrong");
    ctx.expect(!early_correct, "paged: bun:sqlite read the sparse file correctly before hydration");

    drop(hydrator);
    drop(conn);
    paged_vfs::unregister_paged_vfs(&name)?;

    // Takeover: the source owner stops (epoch 1 ends), and a new owner pages
    // the cell in, continues its chain in epoch 2, and hands the file to Bun
    // once hydration completes.
    let point_in_time = ctx.point_in_time()?;
    ctx.close_capture()?;
    let handoff = handoff(&mut ctx, writer)?;

    let report = ctx.report_with(point_in_time, json!({
        "handoff": handoff,
        "chain_bytes": chain_bytes,
        "chain_objects": plan.len(),
        "celld_default_paged_min_bytes": 256u64 << 20,
        "local_file_bytes_after_open": file_bytes,
        "point_read_max_id": max_id,
        "hydration_after_point_read": { "hydrated": after_point_read.hydrated, "total": after_point_read.total, "faults": after_point_read.faults },
        "bun_before_hydration": { "ok": early.ok, "correct": early_correct, "error": early.error, "result": early.result },
        "hydration_complete": { "hydrated": hydrated.hydrated, "total": hydrated.total, "faults": hydrated.faults, "steps": steps },
        "bun_after_hydration": { "ok": late.ok, "correct": late_correct, "result": late.result },
        "expected": [expected.0, expected.1],
    }));
    Ok((report, ctx.failures))
}

/// celld's paged takeover (`LtxRepl::activate_with`), with the executor
/// assigned only after hydration completes.
fn handoff(ctx: &mut Ctx, writer: &WriterConfig) -> Result<Value> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let epoch1 = ctx.dir.join("replica").to_string_lossy().into_owned();
    let epoch2 = ctx.dir.join("replica-e2").to_string_lossy().into_owned();
    std::fs::create_dir_all(&epoch2)?;
    let source = dump(&ctx.db)?;

    // Page the cut in from epoch 1.
    let chain = rt.block_on(EpochChain::build(vec![(1, FileReplicaClient::new(epoch1.clone()))]))?;
    let cut = chain.max_txid();
    let plan = rt.block_on(calc_restore_plan(&chain, TXID(0)))?;
    let map = rt.block_on(build_page_map(&chain, &plan))?;
    let commit = map.commit;
    let readers: Vec<(TXID, Box<dyn RangeReader>)> = chain
        .spans()
        .into_iter()
        .map(|(_, lo)| (lo, Box::new(FileRangeReader::new(epoch1.clone())) as Box<dyn RangeReader>))
        .collect();
    let source_pages = PageSource::new(map, Box::new(EpochChainReader::new(readers)));
    let dst = ctx.dir.join("handoff.db");
    let name = paged_vfs::next_registration_name();
    paged_vfs::register_paged_vfs(&name, None, &dst, Arc::new(source_pages))?;

    // Capture opens through the VFS before any writer, then continues the
    // chain at the cut instead of opening epoch 2 with a whole snapshot.
    let mut db = Db::open_with_host_and_vfs(&dst, LtxHost::default(), &name)?;
    db.min_checkpoint_page_n = u32::MAX;
    db.truncate_page_n = 0;
    db.checkpoint_interval = std::time::Duration::ZERO;
    let marker_txid = TXID(cut.0 + 1);
    let marker = db.seed_continuation(marker_txid, commit)?;
    let client = FileReplicaClient::new(epoch2.clone());
    rt.block_on(client.write_ltx_file(0, marker_txid, marker_txid, &marker))?;
    let mut replica = Replica::new(db, client);
    let seeded = replica.db_mut().context("db")?.pos()?;
    replica.seed_pos(seeded);

    // Hydrate fully; only then may a plain connection open the file.
    let mut hydrator = Hydrator::open(&name, &dst)?;
    let hydrated = loop {
        let h = hydrator.step(256)?;
        if h.complete() {
            break h;
        }
    };
    drop(hydrator);

    let mut w = BunWriter::spawn(writer, &dst)?;
    let mut snapshots = 0;
    let mut sync = |replica: &mut Replica<FileReplicaClient>| -> Result<()> {
        let db = replica.db_mut().context("db")?;
        db.sync()?;
        snapshots += usize::from(db.last_sync_timing().snapshot);
        rt.block_on(replica.sync())?;
        Ok(())
    };
    w.ok("single 100 100")?;
    w.ok("txn 10")?;
    sync(&mut replica)?;
    replica.db_mut().context("db")?.checkpoint(CheckpointMode::Passive)?;
    w.ok("single 100 100")?;
    sync(&mut replica)?;
    replica.db_mut().context("db")?.checkpoint(CheckpointMode::Truncate)?;
    w.ok("big 2000 1024")?;
    sync(&mut replica)?;
    w.quit()?;
    let tip = replica.db_mut().context("db")?.pos()?.txid;

    // Restore across both epochs, the way celld's chain does.
    let chain = rt.block_on(EpochChain::build(vec![
        (1, FileReplicaClient::new(epoch1)),
        (2, FileReplicaClient::new(epoch2)),
    ]))?;
    let live = dump(&dst)?;
    let out = ctx.dir.join("restores").join("handoff-latest.db");
    rt.block_on(restore(&chain, &out, TXID(0)))?;
    let restored = dump(&out)?;
    let integrity = integrity_check(&out)?;
    let at_cut = ctx.dir.join("restores").join("handoff-cut.db");
    rt.block_on(restore(&chain, &at_cut, cut))?;
    let cut_equal = dump(&at_cut)?.app_hash == source.app_hash;
    let equal = restored == live;
    ctx.expect(equal && integrity == "ok", "handoff: the restore across epochs differs from the live database");
    ctx.expect(cut_equal, "handoff: the restore at the cut differs from the source owner's last state");
    ctx.expect(snapshots == 0, format!("handoff: {snapshots} captures in epoch 2 fell back to a whole snapshot"));
    if let Some(db) = replica.into_db() {
        db.close()?;
    }
    paged_vfs::unregister_paged_vfs(&name)?;
    println!(
        "  [paged] handoff: paged cut txid {} ({}/{} pages hydrated before Bun opened it); epoch 2 continued at {} to {}; restore across epochs == live {equal}, integrity {integrity}; restore at the cut == source {cut_equal}; whole-snapshot captures {snapshots}",
        cut.0, hydrated.hydrated, hydrated.total, marker_txid.0, tip.0
    );
    Ok(json!({
        "cut_txid": cut.0,
        "hydrated_before_executor": { "hydrated": hydrated.hydrated, "total": hydrated.total },
        "epoch2_marker_txid": marker_txid.0,
        "epoch2_tip_txid": tip.0,
        "restore_equals_live": equal,
        "integrity": integrity,
        "restore_at_cut_equals_source": cut_equal,
        "whole_snapshot_captures_in_epoch2": snapshots,
    }))
}
