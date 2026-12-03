//! Storage handoff spike: can celld-ltx capture a SQLite database that a
//! separate Bun process writes with bun:sqlite, while the Rust host keeps
//! checkpoint control? Real celld-ltx, real bun:sqlite, real files.
//!
//! usage: capture-check --writer writer.ts [--bun bun] [--dir DIR]
//!                        [--out results.json] [--smoke] [--commits N]
//!                        [--only correctness,faults,gate,paged,contention,unguarded,measure]

// The harness is a test driver outside celld's execution boundary: it uses
// real clocks, the real filesystem and stdout directly.
#![allow(clippy::disallowed_methods, clippy::disallowed_macros, clippy::disallowed_types)]

mod ctx;
mod gate;
mod measure;
mod paged;
mod scenarios;
mod writer;

use inkibra_cell_sqlite::{capture, stats, verify};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::path::PathBuf;
use writer::WriterConfig;

struct Args {
    writer: PathBuf,
    bun: String,
    dir: PathBuf,
    out: Option<PathBuf>,
    smoke: bool,
    commits: u64,
    kills: Option<u32>,
    only: Option<Vec<String>>,
}

fn parse_args() -> Result<Args> {
    let mut args = Args {
        writer: PathBuf::from("writer.ts"),
        bun: "bun".into(),
        dir: std::env::temp_dir().join(format!("inkibra-cell-sqlite-{}", std::process::id())),
        out: None,
        smoke: false,
        commits: 5000,
        kills: None,
        only: None,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().with_context(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--writer" => args.writer = PathBuf::from(value()?),
            "--bun" => args.bun = value()?,
            "--dir" => args.dir = PathBuf::from(value()?),
            "--out" => args.out = Some(PathBuf::from(value()?)),
            "--commits" => args.commits = value()?.parse()?,
            "--kills" => args.kills = Some(value()?.parse()?),
            "--only" => args.only = Some(value()?.split(',').map(str::to_string).collect()),
            "--smoke" => args.smoke = true,
            other => bail!("unknown argument {other}"),
        }
    }
    args.writer = std::fs::canonicalize(&args.writer)
        .with_context(|| format!("writer script {}", args.writer.display()))?;
    Ok(args)
}

fn read(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

fn environment(bun: &str, dir: &std::path::Path) -> Value {
    let os_release = read("/etc/os-release");
    let pretty = os_release
        .lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .unwrap_or("")
        .trim_matches('"')
        .to_string();
    let cpu = read("/proc/cpuinfo")
        .lines()
        .find_map(|l| l.strip_prefix("model name").map(|v| v.trim_start_matches([' ', '\t', ':']).to_string()))
        .unwrap_or_default();
    let bun_revision = std::process::Command::new(bun)
        .arg("--revision")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let fs = std::process::Command::new("findmnt")
        .args(["-no", "FSTYPE,SOURCE", "-T"])
        .arg(dir)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    json!({
        "os": pretty,
        "kernel": read("/proc/sys/kernel/osrelease").trim(),
        "cpu": cpu,
        "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "filesystem": fs,
        "bun": bun_revision,
        "host_sqlite": rusqlite::version(),
        "celld_baseline": "denoland/celld v0.6.3 (8702f6d186c77698dbfb30cf29e3b1922a88f008)",
        "build": if cfg!(debug_assertions) { "debug" } else { "release" },
    })
}

fn main() -> Result<()> {
    let args = parse_args()?;
    let _ = std::fs::remove_dir_all(&args.dir);
    std::fs::create_dir_all(&args.dir)?;
    let writer = WriterConfig {
        bun: args.bun.clone(),
        script: args.writer.clone(),
        busy_timeout_ms: 5000,
        synchronous: "NORMAL",
        // Built beside this binary by build.rs.
        guard: Some(PathBuf::from(env!("CELL_GUARD_PATH"))),
    };
    let mut sizes = if args.smoke { scenarios::SMOKE } else { scenarios::FULL };
    if let Some(kills) = args.kills {
        sizes.random_kills = kills;
    }
    let wanted = |name: &str| match &args.only {
        Some(list) => list.iter().any(|n| n == name),
        None => !args.smoke || matches!(name, "correctness" | "faults" | "gate" | "paged"),
    };
    let env = environment(&args.bun, &args.dir);
    println!("environment: {env}");

    let mut scenarios_out = Vec::new();
    let mut failures = Vec::new();
    let mut run = |name: &str, result: Result<(Value, Vec<String>)>| -> Result<()> {
        let (report, mut fails) = result.with_context(|| format!("scenario {name}"))?;
        scenarios_out.push(report);
        failures.append(&mut fails);
        Ok(())
    };
    if wanted("correctness") {
        run("correctness", scenarios::correctness(&args.dir, &writer, sizes))?;
    }
    if wanted("faults") {
        run("faults", scenarios::faults(&args.dir, &writer, sizes))?;
    }
    if wanted("gate") {
        run("gate", gate::gate(&args.dir, &writer, sizes))?;
    }
    if wanted("paged") {
        run("paged", paged::paged(&args.dir, &writer, sizes))?;
    }
    if wanted("contention") {
        run("contention", scenarios::contention(&args.dir, &writer))?;
    }
    if wanted("unguarded") {
        run("unguarded", scenarios::unguarded(&args.dir, &writer))?;
    }
    if wanted("measure") {
        run("measure", measure::measure(&args.dir, &writer, args.commits))?;
    }

    let results = json!({
        "environment": env,
        "scenarios": scenarios_out,
        "failures": failures,
    });
    if let Some(out) = &args.out {
        std::fs::write(out, serde_json::to_string_pretty(&results)? + "\n")?;
        println!("results written to {}", out.display());
    }
    if failures.is_empty() {
        println!("PASS: every captured position restored equal to the live database");
        let _ = std::fs::remove_dir_all(&args.dir);
        Ok(())
    } else {
        for failure in &failures {
            eprintln!("FAIL: {failure}");
        }
        bail!("{} check(s) failed; run directory kept at {}", failures.len(), args.dir.display())
    }
}
