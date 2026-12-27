//! Executor spike: does a sandboxed Bun cell executor keep the guarantees
//! design v0.5 asks of it? A real Rust host, real bubblewrap sandboxes, real
//! bun:sqlite with cellguard, real celld-ltx capture and replica, and an
//! application bundle with an npm SDK.
//!
//! usage: executor-spike [--bun PATH] [--dir DIR] [--out results.json] [--smoke]
//!                       [--only isolation,ordering,shutdown,serve,cycles] [--kills N] [--ops N]
//!        executor-spike replicator <db> <replica>   (internal)
//!        executor-spike loader <socket> <dir> [cpu ms] [memory MiB]   (the Worker Loader's processes, for its tests)

// The harness is a test driver outside celld's execution boundary: it uses
// real clocks, the real filesystem and stdout directly.
#![allow(
    clippy::disallowed_methods,
    clippy::disallowed_macros,
    clippy::disallowed_types
)]

use anyhow::{bail, Context, Result};
use inkibra_cell_executor::host::{Config, Host};
use inkibra_cell_executor::scenarios::{self, Mode, World};
use inkibra_cell_executor::{
    bundle, command_output, launch, loader, ns, os_release, replicator, sink,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

struct Args {
    bun: PathBuf,
    dir: PathBuf,
    out: Option<PathBuf>,
    smoke: bool,
    only: Option<Vec<String>>,
    kills: Option<u64>,
    ops: Option<u64>,
    /// Spike 9: fork executors from the template.
    template: bool,
    /// Spike 9: cells per executor process.
    cells: usize,
    /// Spike 10: the bytecode executor.
    bytecode: bool,
}

fn parse_args() -> Result<Args> {
    let mut args = Args {
        bun: which("bun").unwrap_or_else(|| PathBuf::from("bun")),
        dir: std::env::temp_dir().join(format!("inkibra-cell-executor-{}", std::process::id())),
        out: None,
        smoke: false,
        only: None,
        kills: None,
        ops: None,
        template: false,
        cells: 1,
        bytecode: false,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().with_context(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--bun" => args.bun = PathBuf::from(value()?),
            "--dir" => args.dir = PathBuf::from(value()?),
            "--out" => args.out = Some(PathBuf::from(value()?)),
            "--smoke" => args.smoke = true,
            "--only" => args.only = Some(value()?.split(',').map(str::to_string).collect()),
            "--kills" => args.kills = Some(value()?.parse()?),
            "--ops" => args.ops = Some(value()?.parse()?),
            "--template" => args.template = true,
            "--cells-per-executor" => args.cells = value()?.parse()?,
            "--bytecode" => args.bytecode = true,
            other => bail!("unknown argument {other}"),
        }
    }
    args.bun = args
        .bun
        .canonicalize()
        .with_context(|| format!("bun at {}", args.bun.display()))?;
    Ok(args)
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH")?
        .to_str()?
        .split(':')
        .map(|dir| Path::new(dir).join(name))
        .find(|p| p.is_file())
}

fn main() -> Result<()> {
    let mut raw = std::env::args().skip(1);
    let first = raw.next();
    if first.as_deref() == Some("launch") {
        return launch::launch(raw);
    }
    if first.as_deref() == Some("replicator") {
        let db = PathBuf::from(raw.next().context("replicator <db> <replica>")?);
        let replica = PathBuf::from(raw.next().context("replicator <db> <replica>")?);
        return replicator::replicator_main(&db, &replica);
    }
    if first.as_deref() == Some("loader") {
        let mut next = |what: &'static str| raw.next().context(what);
        let socket = PathBuf::from(next("loader <socket> <dir>")?);
        let run = PathBuf::from(next("loader <socket> <dir>")?);
        let cpu = next("cpu").map_or(Ok(30_000), |ms| ms.parse())?;
        let memory: u64 = next("memory").map_or(Ok(128), |mib| mib.parse())?;
        let config = loader::Config {
            run,
            bun: which("bun").context("bun")?.canonicalize()?,
            app_dir: Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .canonicalize()?,
            launcher: std::env::current_exe()?,
            cpu: Duration::from_millis(cpu),
            memory: memory << 20,
        };
        ns::enter_host_namespace()?;
        return tokio::runtime::Runtime::new()?.block_on(loader::serve(&socket, config));
    }
    let args = parse_args()?;
    let exe = std::env::current_exe()?;
    let app_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()?;
    let guard = exe.parent().context("exe dir")?.join("libcellguard.so");
    if !guard.exists() {
        bail!(
            "{} is missing; build inkibra-cell-sqlite first",
            guard.display()
        );
    }
    let guard_in_sandbox = format!(
        "/app/{}",
        guard
            .strip_prefix(&app_dir)
            .context("the build lives under packages/inkibra-cell")?
            .display()
    );
    let launcher_in_sandbox = format!(
        "/app/{}",
        exe.strip_prefix(&app_dir)
            .context("the build lives under packages/inkibra-cell")?
            .display()
    );
    let _ = std::fs::remove_dir_all(&args.dir);
    std::fs::create_dir_all(&args.dir)?;
    let bundle_dir = args.dir.join("bundle");
    let fixtures = app_dir.join("executor/__tests__/fixtures");
    bundle(
        &args.bun,
        &[
            (fixtures.join("resources.ts"), "resources.js"),
            (fixtures.join("http.ts"), "http.js"),
        ],
        &bundle_dir,
    )?;
    let environment = json!({
        "bun": command_output(args.bun.to_str().unwrap_or("bun"), &["--revision"]),
        "kernel": command_output("uname", &["-r"]),
        "os": os_release(),
        "bubblewrap": command_output("bwrap", &["--version"]),
        "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
    });

    // Before any thread exists.
    ns::enter_host_namespace()?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let run = args.dir.clone();
    let result = runtime.block_on(async move {
        let host = Host::new(Config {
            exe,
            bun: args.bun.clone(),
            app_dir: app_dir.clone(),
            bundle_dir: bundle_dir.clone(),
            guard_in_sandbox,
            launcher_in_sandbox,
            run: run.clone(),
            gate_timeout: Duration::from_secs(2),
            default_deadline: Duration::from_secs(10),
            pool_size: 2,
            release_log: None,
            create_cells_on_demand: true,
            external_storage: false,
            interleave: false,
            db_file: "cell.db".into(),
            template: args.template,
            cells_per_executor: args.cells,
            policy: inkibra_cell_executor::policy::Policy::from_env(),
            bytecode: args.bytecode,
            inspect: false,
        });
        let sink = sink::Sink::start().await?;
        let mut world = World {
            host: host.clone(),
            sink,
            scratch: run.join("restores"),
            client_script: app_dir.join("executor/__tests__/serve-client.ts"),
            http_bundle: bundle_dir.join("http.js"),
            failures: Vec::new(),
        };
        let wants = |name: &str| {
            args.only
                .as_ref()
                .is_none_or(|only| only.iter().any(|o| o == name))
        };
        let ops = args.ops.unwrap_or(if args.smoke { 20 } else { 200 });
        let kills = args.kills.unwrap_or(if args.smoke { 6 } else { 120 });
        let mut report = serde_json::Map::new();
        report.insert("environment".into(), environment);
        if args.template {
            anyhow::ensure!(
                host.template_ready(Duration::from_secs(120)).await,
                "the template did not become ready: {:?}",
                host.template_events.lock().unwrap()
            );
            report.insert(
                "template".into(),
                json!(host.template_events.lock().unwrap().clone()),
            );
        }
        host.pool_ready().await;
        if wants("isolation") {
            report.insert("isolation".into(), scenarios::isolation(&mut world).await?);
        }
        if wants("ordering") {
            let mut modes = serde_json::Map::new();
            for (k, mode) in [Mode::Healthy, Mode::Delayed, Mode::Failing, Mode::Crashed]
                .into_iter()
                .enumerate()
            {
                let n = if mode == Mode::Healthy {
                    ops * 3 / 2
                } else {
                    ops
                };
                modes.insert(
                    mode.name().into(),
                    scenarios::ordering(&mut world, mode, n, 1_000_000 * (k as i64 + 1)).await?,
                );
            }
            report.insert("ordering".into(), Value::Object(modes));
        }
        if wants("shutdown") {
            report.insert(
                "shutdown".into(),
                scenarios::shutdown(&mut world, kills, 10_000_000).await?,
            );
        }
        if wants("serve") {
            report.insert("serve".into(), scenarios::serve(&mut world).await?);
        }
        if wants("cycles") {
            report.insert(
                "cycles".into(),
                scenarios::cycles(&mut world, if args.smoke { 3 } else { 20 }).await?,
            );
        }
        report.insert("costs".into(), scenarios::costs(&mut world).await?);
        report.insert("failures".into(), json!(world.failures));
        host.shutdown().await;
        anyhow::Ok((Value::Object(report), world.failures))
    });
    let (report, failures) = result?;
    if let Some(out) = &args.out {
        std::fs::write(out, serde_json::to_string_pretty(&report)? + "\n")?;
        println!("wrote {}", out.display());
    }
    if failures.is_empty() {
        println!("PASS");
        let _ = std::fs::remove_dir_all(&args.dir);
        Ok(())
    } else {
        println!(
            "FAIL: {} checks did not hold (run directory kept: {})",
            failures.len(),
            args.dir.display()
        );
        for failure in &failures {
            println!("  - {failure}");
        }
        std::process::exit(1);
    }
}
