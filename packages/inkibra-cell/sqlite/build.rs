//! Builds the SQLite extensions of a Bun cell executor (guard/cellguard.c,
//! guard/cellpager.c, and sqlite-vec) against the headers of the SQLite that
//! rusqlite bundles, and places them beside the harness binary:
//! target/<profile>/lib{cellguard,cellpager,cellvec}.{so,dylib}.

// A build script talks to cargo through stdout and writes build outputs;
// celld's execution-boundary lints do not apply to it.
#![allow(clippy::disallowed_methods, clippy::disallowed_macros)]

use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    let include = std::env::var("DEP_SQLITE3_INCLUDE").expect("libsqlite3-sys exports its headers");
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let macos = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos");
    // OUT_DIR is target/<profile>/build/<package>-<hash>/out.
    let profile_dir = out_dir.ancestors().nth(3).expect("target profile dir").to_path_buf();
    let name = |library: &str| if macos { format!("lib{library}.dylib") } else { format!("lib{library}.so") };
    let compile = |library: &str, source: &Path, defines: &[&str], extra_include: Option<&Path>| {
        let built = out_dir.join(name(library));
        let compiler = cc::Build::new().get_compiler();
        let mut command = Command::new(compiler.path());
        command
            .args(if macos { ["-dynamiclib", "-fPIC"] } else { ["-shared", "-fPIC"] })
            .arg("-O2")
            .arg(format!("-I{include}"));
        if let Some(dir) = extra_include {
            command.arg(format!("-I{}", dir.display()));
        }
        for define in defines {
            command.arg(format!("-D{define}"));
        }
        // Our own extensions build warning-free; sqlite-vec's source is upstream's.
        if extra_include.is_none() {
            command.args(["-Wall", "-Werror"]);
        }
        let status = command.arg(source).arg("-o").arg(&built).status().expect("run the C compiler");
        assert!(status.success(), "{library} failed to compile");
        let placed = profile_dir.join(name(library));
        std::fs::copy(&built, &placed).unwrap_or_else(|error| panic!("copy {library} beside the binary: {error}"));
        placed
    };
    // cellguard: the connection's policy. cellpager: the file layer for a
    // cell that is being paged in (docs/paging.md).
    for (library, variable) in [("cellguard", "CELL_GUARD_PATH"), ("cellpager", "CELL_PAGER_PATH")] {
        println!("cargo:rerun-if-changed=guard/{library}.c");
        let placed = compile(library, Path::new(&format!("guard/{library}.c")), &[], None);
        println!("cargo:rustc-env={variable}={}", placed.display());
    }
    // cellvec: sqlite-vec as a loadable extension, for a cell type that asks
    // for it (`CellOptions.sqliteVec`; docs/environments.md, "Vector
    // search"). Built from the C source of the crate celld pins
    // (`sqlite-vec = "=0.1.9"`), so a Bun cell and a V8 cell run the same
    // code. Without SQLITE_CORE it goes through the loader's API table, as
    // a Bun connection requires; SQLITE_VEC_OMIT_FS leaves out the
    // functions that read files.
    let source = sqlite_vec_source();
    println!("cargo:rerun-if-changed={}", source.join("sqlite-vec.c").display());
    let placed = compile("cellvec", &source.join("sqlite-vec.c"), &["SQLITE_VEC_OMIT_FS"], Some(&source));
    println!("cargo:rustc-env=CELL_VEC_PATH={}", placed.display());
}

/// The directory of the pinned sqlite-vec crate's source. It is a
/// build-dependency of this package, so cargo has fetched and unpacked it
/// before this script runs, whatever else the build selected; its version
/// is the one the workspace's lock file pins. (`cargo metadata` would need
/// every crate of the workspace on disk, which a CI runner that built only
/// some packages does not have, and offline it cannot fetch them.)
/// `SQLITE_VEC_SRC` names the directory instead (vendored sources).
fn sqlite_vec_source() -> PathBuf {
    println!("cargo:rerun-if-env-changed=SQLITE_VEC_SRC");
    if let Some(dir) = std::env::var_os("SQLITE_VEC_SRC") {
        return PathBuf::from(dir);
    }
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let lock_path = manifest.join("../Cargo.lock");
    println!("cargo:rerun-if-changed={}", lock_path.display());
    let lock = std::fs::read_to_string(&lock_path).expect("the workspace's Cargo.lock");
    let versions: Vec<&str> = lock
        .split("[[package]]")
        .filter(|entry| entry.lines().any(|line| line.trim() == "name = \"sqlite-vec\""))
        .filter_map(|entry| entry.lines().find_map(|line| line.trim().strip_prefix("version = \"")?.strip_suffix('"')))
        .collect();
    assert!(versions.len() == 1, "the workspace locks {} versions of sqlite-vec; it pins one", versions.len());
    let crate_dir = format!("sqlite-vec-{}", versions[0]);
    let cargo_home = std::env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cargo")))
        .expect("CARGO_HOME or HOME");
    let registries = cargo_home.join("registry/src");
    let found: Vec<PathBuf> = std::fs::read_dir(&registries)
        .unwrap_or_else(|error| panic!("{}: {error}", registries.display()))
        .filter_map(|entry| entry.ok().map(|entry| entry.path().join(&crate_dir)))
        .filter(|dir| dir.join("sqlite-vec.c").is_file())
        .collect();
    found.into_iter().next().unwrap_or_else(|| panic!("{crate_dir} is not unpacked under {} (set SQLITE_VEC_SRC)", registries.display()))
}
