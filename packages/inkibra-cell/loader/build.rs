//! Names the helper's build: a snapshot loads only into the build that wrote
//! it. What decides a load's heap is the engine (its commit, in Cargo.toml)
//! and the prelude every load starts from.

fn main() {
    // FNV-1a.
    let mut hash: u64 = 0xcbf29ce484222325;
    for path in ["Cargo.toml", "engine/codec.js", "engine/prelude.js"] {
        println!("cargo:rerun-if-changed={path}");
        for byte in std::fs::read(path).expect("source") {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    println!("cargo:rustc-env=CELL_LOADER_BUILD=djs-{hash:016x}");
}
