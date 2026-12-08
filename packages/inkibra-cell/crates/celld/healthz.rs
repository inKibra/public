// inKibra Cell spike 13.

//! `GET /healthz`: a node's own health, for an instance group's autohealer.
//!
//! Only what this node alone decides counts: its event loop answering (a
//! ticker it runs every second), its executors starting (the Bun engine's
//! consecutive start failures), its disk taking a write. A slow or failing
//! bucket, lease store or database is the same for every node, so it is
//! reported as `degraded` in the body and never fails the check: a shared
//! outage must not make the group recreate every node at once, which would
//! turn a slow dependency into a fleet-wide restart. A draining node
//! answers healthy (`draining: true`): it is leaving on its own.

use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

static LAST_TICK_MS: AtomicU64 = AtomicU64::new(0);

/// The event loop's lag past which the node is unhealthy.
const MAX_TICK_LAG_MS: u64 = 15_000;
/// Executor starts failing in a row past which the node is unhealthy.
const MAX_SPAWN_FAILURES: u32 = 3;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Starts the ticker the check reads (once, in the node's runtime).
pub fn start_ticker() {
    LAST_TICK_MS.store(now_ms(), Ordering::Relaxed);
    crate::asyncrt::spawn(async {
        loop {
            crate::asyncrt::sleep(Duration::from_secs(1)).await;
            LAST_TICK_MS.store(now_ms(), Ordering::Relaxed);
        }
    })
    .detach();
}

/// Writes and syncs a small file in the node's data directory.
async fn disk_writable() -> Result<(), String> {
    let Some(dir) = std::env::var_os("CELLD_WATCH") else {
        return Ok(());
    };
    let path = std::path::PathBuf::from(dir).join(".healthz");
    let write = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        use std::io::Write;
        let mut file = std::fs::File::create(&path)?;
        file.write_all(now_ms().to_string().as_bytes())?;
        file.sync_all()
    });
    match tokio::time::timeout(Duration::from_secs(5), write).await {
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(Ok(Err(error))) => Err(error.to_string()),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("a 5 s write did not finish".into()),
    }
}

/// The check: `(healthy, body)`. `node_authority` and `draining` are the
/// caller's (shared state, reported only).
pub async fn check(node_authority: bool, draining: bool) -> (bool, serde_json::Value) {
    let lag_ms = now_ms().saturating_sub(LAST_TICK_MS.load(Ordering::Relaxed));
    let event_loop = lag_ms <= MAX_TICK_LAG_MS;
    let disk = disk_writable().await;
    let executors = crate::bun_engine::engine().map(|engine| engine.executor_health());
    let executors_ok = executors
        .as_ref()
        .is_none_or(|(_, failures, _)| *failures < MAX_SPAWN_FAILURES);
    let healthy = event_loop && disk.is_ok() && executors_ok;
    let body = json!({
        "ok": healthy,
        "draining": draining,
        "checks": {
            "event_loop": { "ok": event_loop, "lag_ms": lag_ms },
            "disk": { "ok": disk.is_ok(), "error": disk.err() },
            "executors": executors.map(|(processes, failures, releases)| json!({
                "ok": executors_ok, "live_processes": processes, "spawn_failures_in_a_row": failures, "releases": releases,
            })),
        },
        // Shared dependencies: reported, never a health failure.
        "degraded": { "node_authority": !node_authority },
    });
    (healthy, body)
}
