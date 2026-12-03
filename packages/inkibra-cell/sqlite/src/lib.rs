//! A Bun cell's SQLite, the host's half: capture (celld-ltx `Db` + a local
//! file `Replica` with host-chosen checkpoints), restore verification, and
//! latency summaries. The capture check is `src/main.rs`.

// Test machinery outside celld's execution boundary: real clocks and files.
#![allow(clippy::disallowed_methods, clippy::disallowed_macros, clippy::disallowed_types)]

pub mod capture;
pub mod stats;
pub mod verify;
