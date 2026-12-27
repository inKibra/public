// Generates this model's tables (ese-build): the files of the pinned
// revision are downloaded from Hugging Face once into the workspace's
// `target/ese-cache`, or `ESE_CACHE_DIR` when set (CI keeps it between runs).

use std::{env, path::PathBuf};

const REPO: &str = "flowercomputers/bekko-static-v1-slim-32k";
const REVISION: &str = "c4ce4db02b1e50d858745b40cb80da627e26ee4c";

// (A build script speaks to cargo on stdout; the node's own rule is for the node.)
#[allow(clippy::disallowed_macros)]
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=ESE_CACHE_DIR");
    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let mut builder = ese_build::Builder::hub(REPO)
        .revision(REVISION)
        .dims(Some(256))
        .truncation_points(Some(&[1024, 512, 256, 128, 64, 32]))
        .license("MIT")
        .multilingual(true)
        .quant(ese_build::Quant::U8);
    if let Some(dir) = env::var_os("ESE_CACHE_DIR").filter(|dir| !dir.is_empty()) {
        builder = builder.cache_dir(dir);
    }
    builder
        .generate(&out)
        .unwrap_or_else(|error| panic!("ese-build failed for {REPO}@{REVISION}: {error}"));
}
