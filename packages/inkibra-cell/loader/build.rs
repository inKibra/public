//! Builds the engine (dquickts and engine/engine.c) into the helper, and
//! names the build: a snapshot loads only into the build that wrote it.

use std::path::Path;

const ENGINE: &[&str] = &["quickjs.c", "dtoa.c", "libregexp.c", "libunicode.c", "cutils.c"];
const FLAGS: &[&str] = &["-fwrapv", "-fno-strict-overflow", "-ffunction-sections", "-fdata-sections"];

fn main() {
    let version = std::fs::read_to_string("dquickts/VERSION").expect("dquickts/VERSION");
    let version = version.trim();
    let mut engine = cc::Build::new();
    engine
        .warnings(false)
        .opt_level(2)
        .define("_GNU_SOURCE", None)
        .define("CONFIG_VERSION", Some(format!("\"{version}\"").as_str()));
    for flag in FLAGS {
        engine.flag(flag);
    }
    for file in ENGINE {
        engine.file(Path::new("dquickts").join(file));
    }
    engine.compile("dquickts");
    cc::Build::new()
        .opt_level(2)
        // -Wall, not cc's -Wextra: the engine's header has unused parameters.
        .warnings(false)
        .flag("-Wall")
        .flag("-Werror")
        .include("dquickts")
        .file("engine/engine.c")
        .compile("cellloaderengine");
    println!("cargo:rustc-link-lib=m");

    // FNV-1a over what decides a snapshot's layout: the engine's sources,
    // the prelude the heap starts from, the target and the flags.
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut feed = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    };
    let mut sources: Vec<_> = std::fs::read_dir("dquickts")
        .expect("dquickts")
        .chain(std::fs::read_dir("dquickts/python").expect("dquickts/python"))
        .chain(std::fs::read_dir("engine").expect("engine"))
        .map(|entry| entry.expect("entry").path())
        .filter(|path| path.is_file())
        .collect();
    sources.sort();
    for path in &sources {
        println!("cargo:rerun-if-changed={}", path.display());
        feed(path.to_string_lossy().as_bytes());
        feed(&std::fs::read(path).expect("source"));
    }
    feed(std::env::var("TARGET").expect("TARGET").as_bytes());
    feed(FLAGS.join(" ").as_bytes());
    println!("cargo:rustc-env=CELL_LOADER_BUILD={version}-{hash:016x}");
}
