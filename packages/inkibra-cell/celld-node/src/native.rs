//! Spike 11: the native Bun Cell API on celld nodes. Two deployments, each
//! a fleet of two nodes on its own bucket, written against
//! `@inkibra-cell/cell` only (fixtures/native-*.ts):
//!
//! - `web`: `agent` cells (namespace `agents`: outbound to the sink only,
//!   the `billing` service, the `app` database, `onDeploy` on `agent:main`)
//!   and `vault` cells (namespace `restricted`: called by `agents` only, four
//!   calls in flight, nothing outbound).
//! - `billing`: `account` cells (namespace `ledger`: called by `web`'s cells
//!   and the ingress) and an app process.
//!
//! What it checks: `onDeploy` runs once per release however many nodes ask,
//! and arms a self-re-arming alarm; named alarms commit and roll back with
//! their transaction, fire once each by name, retry alone, and survive an
//! owner's death; the manifest's policy (outbound hosts, callers, in-flight
//! limits, configuration per environment) is enforced by the host;
//! `service()` calls cross deployments with the caller's writes durable
//! first, refused signatures, cycles and deadlines across the boundary, and
//! the app process told who called; through owner kills and drains on both
//! sides, every acknowledged charge is in both ledgers; the host-pooled
//! database takes Bun's own SQL driver and loses nothing a cell
//! acknowledged; and `ctx.loader` runs code in a vm and a thread.

use super::*;

const SERVICE_KEY: &str = "spike-11-service-key";

fn value(reply: &Value) -> Value {
    reply["invoked"]["value"].clone()
}

/// Nodes that exited on their own (a lease renewal lost to the machine's
/// load: celld fences itself and halts) are restarted, as a supervisor
/// would, and recorded.
static SELF_EXITS: Mutex<Vec<Value>> = Mutex::new(Vec::new());

async fn supervise(fleet: &mut Fleet) -> Result<()> {
    for i in 0..fleet.nodes.len() {
        let exited = fleet.nodes[i].child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))));
        if exited {
            fleet.nodes[i].child = None;
            SELF_EXITS.lock().unwrap().push(json!({ "node": fleet.nodes[i].name, "at_us": now_us() }));
            eprintln!("  supervisor: {} exited on its own; restarting it", fleet.nodes[i].name);
            fleet.start(i).await?;
        }
    }
    Ok(())
}

async fn call(fleet: &mut Fleet, scope: &str, method: &str, args: Value) -> Result<Value> {
    let started = Instant::now();
    loop {
        supervise(fleet).await?;
        match fleet.call_until(scope, method, args.clone()).await {
            Ok((reply, _)) => return Ok(value(&reply)),
            Err(e) if started.elapsed() > Duration::from_secs(120) => {
                return Err(anyhow::anyhow!("{scope}.{method}: {e:?}"));
            }
            Err(_) => {}
        }
    }
}

/// A direct call on node `i`, its error code if it failed.
async fn try_call(fleet: &Fleet, i: usize, scope: &str, method: &str, args: Value) -> std::result::Result<Value, String> {
    match fleet.call(i, scope, method, args).await {
        Ok(reply) => Ok(value(&reply)),
        Err(e) => Err(e.code.to_string()),
    }
}

fn manifest(bun: &Path, app_dir: &Path, bundle: &Path, deployment: &str, environment: &str, out: &Path, env: &[(&str, &str)]) -> Result<Value> {
    let output = std::process::Command::new(bun)
        .arg(app_dir.join("cli/manifest.ts"))
        .args(["--bundle"])
        .arg(bundle)
        .args(["--deployment", deployment, "--environment", environment, "--out"])
        .arg(out)
        .envs(env.iter().copied())
        .output()?;
    anyhow::ensure!(output.status.success(), "manifest: {}", String::from_utf8_lossy(&output.stderr));
    Ok(serde_json::from_slice(&std::fs::read(out)?)?)
}

/// Engine events of `kind` from every run of `fleet` (`events.jsonl`).
fn engine_events(fleet: &Fleet, kind: &str) -> Vec<Value> {
    fleet
        .runs
        .iter()
        .flat_map(|run| {
            std::fs::read_to_string(run.join("events.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .filter(|e| e["t"] == kind)
                .collect::<Vec<_>>()
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn native(
    args: &Args,
    celld: &Path,
    app_dir: &Path,
    endpoint: &str,
    esbuild: &Path,
    smoke: bool,
    failures: &mut Vec<String>,
) -> Result<Value> {
    println!("== the native API: two deployments (web, billing), two nodes each");
    let mut report = serde_json::Map::new();
    let fixtures = app_dir.join("celld-node/__tests__/fixtures");
    let web_dir = args.dir.join("bundle-web");
    let billing_dir = args.dir.join("bundle-billing");
    bundle(&args.bun, &[(fixtures.join("native-web.ts"), "native-web.js")], &web_dir)?;
    bundle(
        &args.bun,
        &[
            (fixtures.join("native-billing.ts"), "native-billing.js"),
            (fixtures.join("native-billing-app.ts"), "billing-app.js"),
        ],
        &billing_dir,
    )?;
    // The outside world the agents may reach, named in the manifest.
    let sink = Sink::start().await?;
    let sink_host = sink.url.trim_start_matches("http://").to_string();
    let web_manifest_path = args.dir.join("web-manifest.json");
    let web_manifest = manifest(&args.bun, app_dir, &web_dir.join("native-web.js"), "web", "test", &web_manifest_path, &[("SPIKE_SINK_HOST", &sink_host)])?;
    let preview = manifest(&args.bun, app_dir, &web_dir.join("native-web.js"), "web", "preview", &args.dir.join("web-preview-manifest.json"), &[("SPIKE_SINK_HOST", &sink_host)])?;
    let billing_manifest_path = args.dir.join("billing-manifest.json");
    let billing_manifest = manifest(&args.bun, app_dir, &billing_dir.join("native-billing.js"), "billing", "test", &billing_manifest_path, &[])?;
    let per_environment = json!({
        "test": web_manifest["namespaces"]["agents"]["outbound"],
        "preview": preview["namespaces"]["agents"]["outbound"],
        "release_test": web_manifest["release"], "release_preview": preview["release"],
    });
    println!("  manifests: web {} (agents outbound {}), preview outbound {}, billing {}", web_manifest["release"], per_environment["test"], per_environment["preview"], billing_manifest["release"]);
    let mut expect = |ok: bool, what: String| {
        if !ok {
            eprintln!("  FAIL {what}");
            failures.push(what);
        }
        ok
    };
    expect(
        preview["namespaces"]["agents"]["outbound"]["hosts"] == json!([])
            && web_manifest["namespaces"]["agents"]["outbound"]["hosts"] == json!([sink_host]),
        format!("native: configuration resolved per environment: {per_environment}"),
    );
    report.insert("manifests".into(), json!({ "web": web_manifest, "billing": billing_manifest, "per_environment": per_environment }));

    // The database, when the harness has one (SPIKE_DATABASE_URL).
    let database_url = std::env::var("SPIKE_DATABASE_URL").ok();
    let secrets_path = args.dir.join("web-secrets.json");
    std::fs::write(&secrets_path, json!({ "APP_DATABASE_URL": database_url.clone().unwrap_or_default() }).to_string())?;
    let base: u16 = std::env::var("SPIKE_NATIVE_PORT_BASE").ok().and_then(|v| v.parse().ok()).unwrap_or(19900);
    let web_ports = base;
    let billing_ports = base + 40;
    // The release store: `bunx cell deploy` writes the release, its pointer
    // and (later) the live values here; the web nodes poll the live values.
    let releases = "cell-releases";
    let created = std::process::Command::new("curl")
        .args(["-sf", "-X", "PUT", "--aws-sigv4", "aws:amz:us-east-1:s3", "--user"])
        .arg(format!("{ACCESS_KEY}:{SECRET_KEY}"))
        .arg(format!("{endpoint}/{releases}"))
        .status()?;
    anyhow::ensure!(created.success(), "create bucket {releases}");
    let args_bun = args.bun.clone();
    let cli = |args: &[&str], vars: &[(&str, &str)]| -> Result<(bool, String)> {
        let output = std::process::Command::new(&args_bun)
            .arg(app_dir.join("cli/cell.ts"))
            .args(args)
            .args(["--deployment", "web", "--env", "test", "--store", &format!("s3://{releases}"), "--endpoint", endpoint])
            .env("AWS_ACCESS_KEY_ID", ACCESS_KEY)
            .env("AWS_SECRET_ACCESS_KEY", SECRET_KEY)
            .env("CELL_ACTOR", "spike-11-harness")
            .envs(vars.iter().copied())
            .output()?;
        Ok((output.status.success(), format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))))
    };
    let (deployed, deploy_out) = cli(&["deploy", "--bundle", &web_dir.join("native-web.js").display().to_string()], &[("SPIKE_SINK_HOST", &sink_host)])?;
    anyhow::ensure!(deployed, "cell deploy: {deploy_out}");
    // The web nodes run a configured bundle and take the environment's flags,
    // settings and limits from its state.
    let state_source = format!("s3://{releases}/deployments/web");
    let web_nodes = json!({ "billing": [format!("127.0.0.1:{}", billing_ports + 10), format!("127.0.0.1:{}", billing_ports + 11)] }).to_string();
    let billing_nodes = json!({ "web": [format!("127.0.0.1:{}", web_ports + 10), format!("127.0.0.1:{}", web_ports + 11)] }).to_string();
    let web_manifest_file = web_manifest_path.display().to_string();
    let billing_manifest_file = billing_manifest_path.display().to_string();
    let secrets_file = secrets_path.display().to_string();
    let billing_app = billing_dir.join("billing-app.js").display().to_string();
    let cells_per_executor = std::env::var("SPIKE_CELLS_PER_EXECUTOR").unwrap_or_else(|_| "100".into());
    let web_env: Vec<(&str, &str)> = vec![
        ("INKIBRA_CELL_STATE", &state_source),
        ("INKIBRA_CELL_STATE_ENDPOINT", endpoint),
        ("INKIBRA_CELL_ENVIRONMENT", "test"),
        ("INKIBRA_CELL_STATE_POLL_MS", "500"),
        ("INKIBRA_CELL_BUNDLE", "native-web.js"),
        ("INKIBRA_CELL_MANIFEST", &web_manifest_file),
        ("INKIBRA_CELL_SECRETS_FILE", &secrets_file),
        ("INKIBRA_CELL_SERVICES", &web_nodes),
        ("INKIBRA_CELL_SERVICE_KEY", SERVICE_KEY),
        ("INKIBRA_CELL_CELLS_PER_EXECUTOR", &cells_per_executor),
        ("INKIBRA_CELL_BYTECODE", "1"),
    ];
    let billing_env: Vec<(&str, &str)> = vec![
        ("INKIBRA_CELL_BUNDLE", "native-billing.js"),
        ("INKIBRA_CELL_MANIFEST", &billing_manifest_file),
        ("INKIBRA_CELL_SERVICES", &billing_nodes),
        ("INKIBRA_CELL_SERVICE_KEY", SERVICE_KEY),
        ("INKIBRA_CELL_CELLS_PER_EXECUTOR", &cells_per_executor),
        ("INKIBRA_CELL_BYTECODE", "1"),
        ("INKIBRA_CELL_APP_ENTRY", &billing_app),
        ("INKIBRA_CELL_APP_LISTEN", "127.0.0.1:0"),
    ];
    let mut billing = new_fleet(args, "native-billing", "fleet", billing_ports, celld, app_dir, &billing_dir, endpoint, esbuild, &billing_env).await?;
    let mut web = new_fleet(args, "native-web", "fleet", web_ports, celld, app_dir, &web_dir, endpoint, esbuild, &web_env).await?;

    // ---- onDeploy -----------------------------------------------------------------
    println!("== onDeploy and named alarms");
    let started = Instant::now();
    let mut beats = Vec::new();
    while started.elapsed() < Duration::from_secs(30) {
        let fired = call(&mut web, "agent:main", "fired", json!([])).await?;
        beats = fired.as_array().cloned().unwrap_or_default().into_iter().filter(|f| f["name"] == "heartbeat").collect();
        if beats.len() >= 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let deploys = call(&mut web, "agent:main", "deploys", json!([])).await?;
    let deploy_events = engine_events(&web, "deploy");
    let ran = deploy_events.iter().filter(|e| e["value"]["ran"] == json!(true)).count();
    let asked = deploy_events.iter().filter(|e| e["ok"] == json!(true)).count();
    println!(
        "  onDeploy: {} nodes asked, ran {} time(s), recorded {:?}; heartbeat fired {} times (self-re-armed)",
        asked,
        ran,
        deploys.as_array().map(|d| d.len()),
        beats.len()
    );
    expect(
        deploys.as_array().map(Vec::len) == Some(1) && deploys[0]["release"] == web_manifest["release"] && ran == 1 && asked >= 2,
        format!("native: onDeploy ran once for the release (asked {asked}, ran {ran}, recorded {deploys})"),
    );
    expect(beats.len() == 3, format!("native: the alarm onDeploy armed re-armed itself to 3 firings: {}", beats.len()));
    report.insert("on_deploy".into(), json!({ "nodes_asked": asked, "ran": ran, "recorded": deploys, "heartbeats": beats, "events": deploy_events }));

    // ---- named alarms --------------------------------------------------------------
    let alarms = json!([{ "name": "x", "inMs": 900 }, { "name": "y", "inMs": 500 }, { "name": "flaky", "inMs": 200 }]);
    let rolled_back = call(&mut web, "agent:a1", "arm", json!([alarms, true, 1])).await?;
    let missing = call(&mut web, "agent:a1", "missing", json!([[1]])).await?;
    expect(
        rolled_back == json!([]) && missing == json!([1]),
        format!("native: a rolled-back transaction leaves neither its alarms nor its write: {rolled_back} {missing}"),
    );
    let armed = call(&mut web, "agent:a1", "arm", json!([alarms, false, 2])).await?;
    let armed_at = Instant::now();
    let mut fired = Vec::new();
    while armed_at.elapsed() < Duration::from_secs(15) {
        fired = call(&mut web, "agent:a1", "fired", json!([])).await?.as_array().cloned().unwrap_or_default();
        if fired.len() >= 5 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let names: Vec<String> = fired.iter().map(|f| f["name"].as_str().unwrap_or("").to_string()).collect();
    let retries: Vec<i64> = fired.iter().filter(|f| f["name"] == "flaky").map(|f| f["retry"].as_i64().unwrap_or(-1)).collect();
    let late_ms: Vec<f64> = fired.iter().map(|f| (f["at"].as_f64().unwrap_or(0.0) - f["scheduled"].as_f64().unwrap_or(0.0)).max(0.0)).collect();
    println!("  named alarms: armed {armed}; fired in order {names:?}; flaky retries {retries:?}; late p50 {:.0} ms", p50(&late_ms));
    expect(
        names.iter().filter(|n| *n == "x").count() == 1
            && names.iter().filter(|n| *n == "y").count() == 1
            && retries == vec![0, 1, 2]
            && names.first().map(String::as_str) == Some("flaky")
            && names.iter().position(|n| n == "y") < names.iter().position(|n| n == "x"),
        format!("native: each named alarm fired once, in time order, the failing one retried alone: {names:?} {retries:?}"),
    );
    // An alarm armed on one owner fires on its successor after a kill.
    call(&mut web, "agent:k1", "arm", json!([[{ "name": "after-kill", "inMs": 2500 }], false, 3])).await?;
    let owner = web.owner("agent:k1").await.map(|(i, _)| i).unwrap_or(0);
    web.kill(owner).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    web.start(owner).await?;
    let killed_at = Instant::now();
    let mut after_kill = Vec::new();
    while killed_at.elapsed() < Duration::from_secs(30) {
        after_kill = call(&mut web, "agent:k1", "fired", json!([])).await?.as_array().cloned().unwrap_or_default();
        if !after_kill.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    println!("  an alarm through its owner's kill: fired {} time(s)", after_kill.len());
    tokio::time::sleep(Duration::from_secs(2)).await;
    let after_kill = call(&mut web, "agent:k1", "fired", json!([])).await?;
    expect(
        after_kill.as_array().map(Vec::len) == Some(1),
        format!("native: an alarm fired once on the successor after its owner was killed: {after_kill}"),
    );
    report.insert("named_alarms".into(), json!({ "armed": armed, "fired": fired, "late_ms": summary(&late_ms), "after_owner_kill": after_kill }));

    // ---- the manifest's policy -------------------------------------------------------------
    println!("== policy: outbound hosts, callers, limits");
    let before = sink.arrivals().len();
    let allowed = call(&mut web, "agent:p1", "post", json!([10, sink.url])).await?;
    let refused = call(&mut web, "agent:p1", "postTo", json!(["http://127.0.0.1:9/elsewhere"])).await?;
    let arrived = sink.arrivals().len() - before;
    println!("  outbound: allowed host {allowed}; other host {refused}; {arrived} arrival(s) at the sink");
    expect(
        allowed["status"] == json!(200) && refused["sent"] == json!(false) && refused["error"].as_str().is_some_and(|e| e.starts_with("CapabilityError")) && arrived == 1,
        format!("native: outbound only to the namespace's hosts: {allowed} {refused} arrivals {arrived}"),
    );
    let through_agent = call(&mut web, "agent:p1", "vault", json!([])).await?;
    let direct = try_call(&web, 0, "vault:v1", "secret", json!([])).await;
    let lifecycle = try_call(&web, 0, "agent:p1", "onDeploy", json!([{}])).await;
    println!("  callers: vault through an agent {through_agent}; directly {direct:?}; a lifecycle handler called directly {lifecycle:?}");
    expect(
        through_agent["value"] == json!(42) && direct == Err("CAPABILITY".into()) && lifecycle == Err("CAPABILITY".into()),
        format!("native: callers enforced: {through_agent} {direct:?} {lifecycle:?}"),
    );
    let flood = call(&mut web, "agent:p1", "flood", json!([12, 400])).await?;
    println!("  limits: 12 concurrent calls to a vault (inFlight 4): {flood}");
    expect(
        flood["OVERLOADED"].as_u64().unwrap_or(0) > 0 && flood["ok"].as_u64().unwrap_or(0) >= 4,
        format!("native: the namespace's in-flight limit refuses the excess: {flood}"),
    );
    // Unsigned and forged service requests at billing's /svc/ route.
    let svc = format!("127.0.0.1:{}", billing_ports + 10);
    let chain = json!({ "id": "forged", "stack": [], "deadline": now_us() / 1000.0 + 5000.0 });
    let forged_body = json!({ "method": "charge", "args": [999_999, 1], "chain": chain }).to_string().into_bytes();
    let unsigned = inkibra_cell_executor::service::post(&svc, "POST", "/svc/call/account:main", &[("content-type".into(), "application/json".into())], forged_body.clone(), Duration::from_secs(5)).await;
    let wrong_key = inkibra_cell_executor::service::sign(
        "not-the-key",
        &inkibra_cell_executor::service::signing_input("web", "account:main", &serde_json::from_value(chain.clone())?),
    );
    let forged = inkibra_cell_executor::service::post(
        &svc,
        "POST",
        "/svc/call/account:main",
        &[
            ("content-type".into(), "application/json".into()),
            (inkibra_cell_executor::service::FROM_HEADER.into(), "web".into()),
            (inkibra_cell_executor::service::SIGNATURE_HEADER.into(), wrong_key),
        ],
        forged_body,
        Duration::from_secs(5),
    )
    .await;
    let unsigned_status = unsigned.as_ref().map(|(s, _, _)| *s).ok();
    let forged_status = forged.as_ref().map(|(s, _, _)| *s).ok();
    let forged_landed = call(&mut billing, "account:main", "has", json!([[999_999]])).await?;
    println!("  service entry: unsigned {unsigned_status:?}, forged {forged_status:?}, forged charge landed {forged_landed}");
    expect(
        unsigned_status == Some(403) && forged_status == Some(403) && forged_landed == json!([]),
        format!("native: unsigned and forged service calls refused: {unsigned_status:?} {forged_status:?} {forged_landed}"),
    );
    report.insert(
        "policy".into(),
        json!({ "outbound": { "allowed": allowed, "refused": refused, "arrivals": arrived }, "callers": { "through_agent": through_agent, "direct": format!("{direct:?}"), "lifecycle": format!("{lifecycle:?}") }, "flood": flood, "service_entry": { "unsigned": unsigned_status, "forged": forged_status } }),
    );

    // ---- services ----------------------------------------------------------------------
    println!("== service() between the deployments");
    let bounce = call(&mut web, "agent:s1", "bounce", json!([])).await?;
    let deadline = call(&mut web, "agent:s1", "slowCall", json!([2000, 300])).await?;
    let echo = call(&mut web, "agent:s1", "appEcho", json!(["/echo?x=1"])).await?;
    println!("  cycle across deployments {bounce}; deadline {deadline}; the app process saw {}", echo["body"]["caller"]);
    expect(bounce["code"] == "CALL_CYCLE" && bounce["cycle"] == json!(true), format!("native: a cycle across deployments is refused: {bounce}"));
    expect(
        deadline["code"] == "DEADLINE_EXCEEDED" && deadline["ms"].as_f64().unwrap_or(9e9) < 1500.0,
        format!("native: a call's deadline crosses the boundary: {deadline}"),
    );
    expect(
        echo["status"] == json!(200) && echo["body"]["caller"] == "deployment:web" && echo["body"]["path"] == "/echo",
        format!("native: the app process is told who called: {echo}"),
    );
    // Charges under load, with owners killed and drained on both sides.
    let agents = if smoke { 4 } else { 16 };
    let per_agent = if smoke { 10 } else { 40 };
    let acked: Arc<Mutex<Vec<(String, i64)>>> = Arc::new(Mutex::new(Vec::new()));
    let attempted: Arc<Mutex<Vec<(String, i64)>>> = Arc::new(Mutex::new(Vec::new()));
    let errors: Arc<Mutex<BTreeMap<String, usize>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let latencies: Arc<Mutex<Vec<f64>>> = Arc::new(Mutex::new(Vec::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let mut tasks = Vec::new();
    let pool = web.pool.clone();
    let web_addrs: Vec<String> = (0..2).map(|i| web.addr(i)).collect();
    for a in 0..agents {
        let (pool, addrs, acked, attempted, errors, latencies, stop) =
            (pool.clone(), web_addrs.clone(), acked.clone(), attempted.clone(), errors.clone(), latencies.clone(), stop.clone());
        tasks.push(tokio::spawn(async move {
            let scope = format!("agent:c{a}");
            for k in 0..per_agent {
                let id = (a * 100_000 + k) as i64;
                attempted.lock().unwrap().push((scope.clone(), id));
                let mut tries = 0;
                loop {
                    tries += 1;
                    let t = Instant::now();
                    match super::call(&pool, &addrs[(k + tries) % 2], &scope, "charge", json!([id, 1]), Duration::from_secs(8)).await {
                        Ok(_) => {
                            latencies.lock().unwrap().push(ms(t));
                            acked.lock().unwrap().push((scope.clone(), id));
                            break;
                        }
                        Err(e) => {
                            *errors.lock().unwrap().entry(e.code.to_string()).or_default() += 1;
                            if tries > 40 || stop.load(Ordering::SeqCst) {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }
                }
            }
        }));
    }
    // Faults while the charges run: billing's owner of the account killed,
    // a web node drained (a planned move), billing's owner drained.
    let mut faults = Vec::new();
    tokio::time::sleep(Duration::from_millis(800)).await;
    if let Some((i, _)) = billing.owner("account:main").await {
        billing.kill(i).await;
        faults.push(format!("billing owner {i} killed"));
        tokio::time::sleep(Duration::from_millis(300)).await;
        billing.start(i).await?;
    }
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let drained = web.drain(1).await;
    faults.push(format!("web node 1 drained ({drained:?} ms)"));
    web.start(1).await?;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    if let Some((i, _)) = billing.owner("account:main").await {
        let drained = billing.drain(i).await;
        faults.push(format!("billing owner {i} drained ({drained:?} ms)"));
        billing.start(i).await?;
    }
    for task in tasks {
        let _ = tokio::time::timeout(Duration::from_secs(120), task).await;
    }
    stop.store(true, Ordering::SeqCst);
    let acked = acked.lock().unwrap().clone();
    let attempted = attempted.lock().unwrap().clone();
    let errors = errors.lock().unwrap().clone();
    let latencies = latencies.lock().unwrap().clone();
    // Every acknowledged charge is in billing's ledger, and every charge
    // billing holds was preceded by its durable `charging` row in web.
    let ids: Vec<i64> = attempted.iter().map(|(_, id)| *id).collect();
    let on_billing: Vec<i64> = serde_json::from_value(call(&mut billing, "account:main", "has", json!([ids])).await?)?;
    let on_billing: BTreeSet<i64> = on_billing.into_iter().collect();
    let mut on_web = BTreeSet::new();
    for a in 0..agents {
        let rows = call(&mut web, &format!("agent:c{a}"), "charges", json!([])).await?;
        for row in rows.as_array().cloned().unwrap_or_default() {
            on_web.insert(row["id"].as_i64().unwrap_or(-1));
        }
    }
    let acked_missing: Vec<i64> = acked.iter().map(|(_, id)| *id).filter(|id| !on_billing.contains(id)).collect();
    let billed_without_local: Vec<i64> = on_billing.iter().copied().filter(|id| !on_web.contains(id)).collect();
    let unexpected: Vec<&String> = errors.keys().filter(|k| !["UNAVAILABLE", "UNKNOWN_OUTCOME", "FENCED", "DEADLINE_EXCEEDED", "OUTPUT_GATE", "STALE_EPOCH"].contains(&k.as_str())).collect();
    println!(
        "  charges: {} attempted, {} acknowledged, p50 {:.1} ms; faults {:?}; errors {:?}; acknowledged missing in billing {}; billed without the caller's durable write {}",
        attempted.len(), acked.len(), p50(&latencies), faults, errors, acked_missing.len(), billed_without_local.len()
    );
    expect(acked_missing.is_empty(), format!("native: acknowledged charges missing in billing: {acked_missing:?}"));
    expect(billed_without_local.is_empty(), format!("native: billed without the caller's durable write: {billed_without_local:?}"));
    expect(unexpected.is_empty(), format!("native: unexpected errors on service calls: {unexpected:?}"));
    report.insert(
        "services".into(),
        json!({
            "bounce": bounce, "deadline": deadline, "app_echo": echo,
            "charges": { "attempted": attempted.len(), "acknowledged": acked.len(), "latency_ms": summary(&latencies), "errors": errors,
                         "faults": faults, "acknowledged_missing_in_billing": acked_missing, "billed_without_caller_write": billed_without_local },
        }),
    );

    // ---- the database ----------------------------------------------------------------
    if database_url.is_some() {
        println!("== database(): Bun's SQL driver through the host's pool");
        let cells = if smoke { 4 } else { 20 };
        let per_cell = if smoke { 5 } else { 20 };
        call(&mut web, "agent:d0", "dbInit", json!([])).await?;
        let mut writes = Vec::new();
        let mut db_errors: BTreeMap<String, usize> = BTreeMap::new();
        let mut acked_db: Vec<(String, i64)> = Vec::new();
        let mut killed = None;
        for k in 0..per_cell {
            if k == per_cell / 2 {
                if let Some((i, _)) = web.owner("agent:d0").await {
                    web.kill(i).await;
                    killed = Some(i);
                }
            }
            if k == per_cell / 2 + 2 {
                if let Some(i) = killed.take() {
                    web.start(i).await?;
                }
            }
            let mut handles = Vec::new();
            for c in 0..cells {
                let (pool, addrs) = (web.pool.clone(), web_addrs.clone());
                handles.push(tokio::spawn(async move {
                    let scope = format!("agent:d{c}");
                    let id = (c * 10_000 + k) as i64 + 5_000_000;
                    let t = Instant::now();
                    let result = super::call(&pool, &addrs[(c + k) % 2], &scope, "dbWrite", json!([id]), Duration::from_secs(8)).await;
                    (scope, id, ms(t), result.map_err(|e| e.code.to_string()))
                }));
            }
            for handle in handles {
                if let Ok((scope, id, t, result)) = handle.await {
                    match result {
                        Ok(_) => {
                            writes.push(t);
                            acked_db.push((scope, id));
                        }
                        Err(code) => *db_errors.entry(code).or_default() += 1,
                    }
                }
            }
        }
        if let Some(i) = killed {
            web.start(i).await?;
        }
        // Every acknowledged write is in Postgres; every row in Postgres was
        // preceded by the cell's durable local write.
        let mut missing_pg = 0;
        let mut pg_without_local = 0;
        for c in 0..cells {
            let scope = format!("agent:d{c}");
            let pg: Vec<i64> = serde_json::from_value(call(&mut web, &scope, "dbIds", json!([])).await?)?;
            let pg: BTreeSet<i64> = pg.into_iter().collect();
            missing_pg += acked_db.iter().filter(|(s, id)| *s == scope && !pg.contains(id)).count();
            let local_missing: Vec<i64> = serde_json::from_value(call(&mut web, &scope, "missing", json!([pg.iter().collect::<Vec<_>>()])).await?)?;
            pg_without_local += local_missing.len();
        }
        println!(
            "  {} writes acknowledged (p50 {:.1} ms), errors {:?}; acknowledged missing in Postgres {missing_pg}; in Postgres without the cell's durable write {pg_without_local}",
            acked_db.len(), p50(&writes), db_errors
        );
        expect(missing_pg == 0, format!("native: acknowledged database writes missing: {missing_pg}"));
        expect(pg_without_local == 0, format!("native: database rows without the cell's durable write: {pg_without_local}"));
        report.insert("database".into(), json!({ "cells": cells, "acknowledged": acked_db.len(), "latency_ms": summary(&writes), "errors": db_errors, "missing_in_postgres": missing_pg, "postgres_without_local_write": pg_without_local }));
    } else {
        println!("  database(): skipped (no SPIKE_DATABASE_URL)");
        report.insert("database".into(), json!("skipped: no SPIKE_DATABASE_URL"));
    }

    // ---- changes without a release ------------------------------------------------------
    println!("== changes without a release: flags, settings, namespace limits");
    let before = call(&mut web, "agent:v1", "live", json!(["tenant-7"])).await?;
    let mut changes = Vec::new();
    let timed = |label: &str, args: &[&str]| -> Result<(String, Instant)> {
        let at = Instant::now();
        let (ok, out) = cli(args, &[])?;
        anyhow::ensure!(ok, "cell {label}: {out}");
        Ok((out, at))
    };
    // Tier 1, a flag: how soon a cell's next call sees it.
    let (_, at) = timed("flags set", &["flags", "set", "fast-lane", "--rollout", "100"])?;
    let mut seen_flag = Value::Null;
    while at.elapsed() < Duration::from_secs(20) {
        seen_flag = call(&mut web, "agent:v1", "live", json!(["tenant-7"])).await?;
        if seen_flag["flag"]["enabled"] == json!(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    changes.push(json!({ "change": "flag fast-lane rollout 100", "visible_after_ms": ms(at), "seen": seen_flag }));
    // Tier 1, a setting: a value that does not validate is refused; one that does is seen.
    let (bad_ok, bad_out) = cli(&["settings", "set", "follow-up-hours", "value=500"], &[])?;
    let (_, at) = timed("settings set", &["settings", "set", "follow-up-hours", "value=6"])?;
    let mut seen_setting = Value::Null;
    while at.elapsed() < Duration::from_secs(20) {
        seen_setting = call(&mut web, "agent:v1", "live", json!(["tenant-7"])).await?;
        if seen_setting["setting"]["value"] == json!(6) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    changes.push(json!({ "change": "setting follow-up-hours = 6", "visible_after_ms": ms(at), "seen": seen_setting, "invalid_refused": !bad_ok }));
    // Tier 2, a namespace limit: the vault's in-flight cap 4 -> 8, then rolled back.
    let (_, at) = timed("namespace set", &["namespace", "set", "restricted", "limits.inFlight=8"])?;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let raised = call(&mut web, "agent:p1", "flood", json!([12, 400])).await?;
    changes.push(json!({ "change": "restricted limits.inFlight = 8", "after_ms": ms(at), "flood_12": raised }));
    let (_, at) = timed("live rollback", &["live", "rollback"])?;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let restored = call(&mut web, "agent:p1", "flood", json!([12, 400])).await?;
    changes.push(json!({ "change": "rollback", "after_ms": ms(at), "flood_12": restored }));
    // Tier 3, permissions: no runtime override.
    let (widen_ok, widen_out) = cli(&["namespace", "set", "agents", "outbound.hosts=evil.example"], &[])?;
    let (_, status) = cli(&["status"], &[])?;
    println!(
        "  before: flag {} setting {}; flag on after {:.0} ms, setting after {:.0} ms (invalid refused: {}); inFlight 8: {}; rolled back: {}; widening outbound refused: {}",
        before["flag"]["enabled"], before["setting"]["value"],
        changes[0]["visible_after_ms"].as_f64().unwrap_or(0.0), changes[1]["visible_after_ms"].as_f64().unwrap_or(0.0),
        !bad_ok, raised, restored, !widen_ok
    );
    expect(
        before["flag"]["enabled"] == json!(false) && before["setting"]["value"] == json!(24),
        format!("native: live values start at the code's defaults: {before}"),
    );
    expect(seen_flag["flag"]["enabled"] == json!(true), format!("native: a flag change reaches a cell's next call: {seen_flag}"));
    expect(seen_setting["setting"]["value"] == json!(6) && !bad_ok, format!("native: a setting is validated and reaches cells: {seen_setting} {bad_out}"));
    expect(
        raised["ok"].as_u64() == Some(8) && raised["OVERLOADED"].as_u64() == Some(4),
        format!("native: a namespace limit override applies without a release: {raised}"),
    );
    expect(
        restored["ok"].as_u64() == Some(4) && restored["OVERLOADED"].as_u64() == Some(8),
        format!("native: rolling the live values back restores the limit: {restored}"),
    );
    expect(!widen_ok && widen_out.contains("permissions change with a deploy"), format!("native: permissions have no runtime override: {widen_out}"));
    report.insert(
        "live_changes".into(),
        json!({ "before": before, "changes": changes, "invalid_setting_refused": !bad_ok, "permission_override_refused": !widen_ok,
                "status": serde_json::from_str::<Value>(&status).unwrap_or(Value::String(status)), "deploy": serde_json::from_str::<Value>(&deploy_out).unwrap_or(Value::Null) }),
    );

    // ---- the loader -------------------------------------------------------------------
    println!("== ctx.loader");
    let vm = call(&mut web, "agent:l1", "loaded", json!(["vm", 7])).await?;
    let thread = call(&mut web, "agent:l1", "loaded", json!(["thread", 7])).await?;
    println!("  vm {vm}\n  thread {thread}");
    expect(
        vm["squared"] == json!(49)
            && vm["label"] == "from agent"
            && vm["reach"].as_str().is_some_and(|r| r.starts_with("refused"))
            && vm["spin"].as_str().is_some_and(|s| s.contains("timed out")),
        format!("native: vm-loaded code ran with only its capabilities, bounded: {vm}"),
    );
    expect(
        thread["squared"] == json!(49) && thread["reach"].as_str().is_some_and(|r| r.starts_with("refused")),
        format!("native: thread-loaded code ran with no network: {thread}"),
    );
    report.insert("loader".into(), json!({ "vm": vm, "thread": thread }));

    report.insert("self_exits".into(), json!(SELF_EXITS.lock().unwrap().clone()));
    web.shutdown().await;
    billing.shutdown().await;
    failures.extend(web.failures.clone());
    failures.extend(billing.failures.clone());
    Ok(Value::Object(report))
}
