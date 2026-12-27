// Generates this model's tables (ese-build): the files of the pinned
// revision are downloaded from Hugging Face once into the workspace's
// `target/ese-cache`, or `ESE_CACHE_DIR` when set (CI keeps it between runs).

use std::{env, path::PathBuf};

const REPO: &str = "minishlab/potion-retrieval-32M";
const REVISION: &str = "6fc8051fab2a1e0ee76689cf08c853792ac285e7";

// (A build script speaks to cargo on stdout; the node's own rule is for the node.)
#[allow(clippy::disallowed_macros)]
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=ESE_CACHE_DIR");
    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let mut builder = ese_build::Builder::hub(REPO)
        .revision(REVISION)
        .dims(None)
        .truncation_points(Some(&[512]))
        .license("MIT")
        .multilingual(false)
        .quant(ese_build::Quant::U8);
    if let Some(dir) = env::var_os("ESE_CACHE_DIR").filter(|dir| !dir.is_empty()) {
        builder = builder.cache_dir(dir);
    }
    builder
        .generate(&out)
        .unwrap_or_else(|error| panic!("ese-build failed for {REPO}@{REVISION}: {error}"));
}
