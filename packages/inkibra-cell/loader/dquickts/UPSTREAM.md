# dquickts, vendored

The engine of the loader helper (`../README.md`): [dquickts](https://github.com/stencil-hq/dquickts),
a fork of QuickJS with heap snapshots, at commit `96a9a79` (upstream
QuickJS `2026-06-04`). MIT (`LICENSE`).

Only the engine is here: `quickjs.c` and what it includes, `dtoa.c`,
`libregexp.c`, `libunicode.c`, `cutils.c`. Left out: the `qjs` program and
its standard library (`quickjs-libc.c`), the Python front end and C API,
Intl and Temporal, `qbun`, the Rust bindings and the tests. The files are
unchanged; `python/opcode.h` is here because `quickjs.c` includes it
unconditionally.

It is built by `../build.rs` with `-D_GNU_SOURCE -DCONFIG_VERSION -fwrapv`
and neither `CONFIG_PYTHON` nor `CONFIG_TEMPORAL_INTL`.

To update: copy the same files from a newer commit, run
`cargo test -p inkibra-cell-loader`, and note that the build changes: a
snapshot written by the old build does not load into the new one.
