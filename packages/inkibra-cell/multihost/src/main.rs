//! Multi-host spike: do cells keep their guarantees across two hosts?
//! Ownership handoff, call forwarding, fencing across hosts, output
//! ordering across a move, and call cycles across hosts.
//!
//! usage: multihost-spike [--bun PATH] [--dir DIR] [--out results.json] [--smoke]
//!                        [--only forwarding,handoff,kill,pause,replication,cycles,ablation]
//!        multihost-spike host --name N --port P --bucket DIR --run DIR --bun PATH
//!                        --bundle DIR [--ttl-ms MS] [--no-authority]      (one node)
//!        multihost-spike launch ... | replicator <db> <replica>          (internal)

// The harness is a test driver outside celld's execution boundary: it uses
// real clocks, the real filesystem and stdout directly.
#![allow(
    clippy::disallowed_methods,
    clippy::disallowed_macros,
    clippy::disallowed_types
)]

mod bucket;
mod node;
mod orchestrator;
mod wire;

use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn app_dir() -> Result<PathBuf> {
    Ok(Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()?)
}

fn host_args(mut it: impl Iterator<Item = String>) -> Result<node::NodeArgs> {
    let mut args = node::NodeArgs {
        name: String::new(),
        port: 0,
        bucket: PathBuf::new(),
        run: PathBuf::new(),
        bun: PathBuf::new(),
        bundle_dir: PathBuf::new(),
        ttl: Duration::from_millis(2000),
        no_authority: false,
    };
    while let Some(arg) = it.next() {
        let mut value = || it.next().with_context(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--name" => args.name = value()?,
            "--port" => args.port = value()?.parse()?,
            "--bucket" => args.bucket = PathBuf::from(value()?),
            "--run" => args.run = PathBuf::from(value()?),
            "--bun" => args.bun = PathBuf::from(value()?),
            "--bundle" => args.bundle_dir = PathBuf::from(value()?),
            "--ttl-ms" => args.ttl = Duration::from_millis(value()?.parse()?),
            "--no-authority" => args.no_authority = true,
            other => bail!("unknown argument {other}"),
        }
    }
    Ok(args)
}

fn main() -> Result<()> {
    let mut raw = std::env::args().skip(1);
    let first = raw.next();
    match first.as_deref() {
        Some("launch") => return inkibra_cell_executor::launch::launch(raw),
        Some("replicator") => {
            let db = PathBuf::from(raw.next().context("replicator <db> <replica>")?);
            let replica = PathBuf::from(raw.next().context("replicator <db> <replica>")?);
            return inkibra_cell_executor::replicator::replicator_main(&db, &replica);
        }
        Some("host") => {
            let args = host_args(raw)?;
            return node::node_main(args, std::env::current_exe()?, &app_dir()?);
        }
        _ => {}
    }
    let args = orchestrator::parse_args(std::env::args().skip(1))?;
    orchestrator::run(args, std::env::current_exe()?, &app_dir()?)
}
