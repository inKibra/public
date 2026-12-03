# Protocol specifications (TLA+)

This directory is reserved for celld's TLA+ specifications. **They are not
here, because upstream does not publish them.**

celld v0.6.3 cites them by name: `CelldWriterGeneration.tla` in
`crates/logic/lib.rs`, `CelldPersistencePaged.tla` in `crates/ltx/src/db.rs`
and `crates/celld/ltx_repl.rs`, and `CelldPagedVfs.tla` in
`crates/ltx/src/paged_vfs.rs`. Upstream's `docs/testing.md` describes the
model checking: exhaustive at small size, one pinned verdict per
configuration, most of them counterexamples for past bugs. Yet no `.tla` file
exists in any public tag or commit of denoland/celld. The request to publish
the internal suite is [denoland/celld#284](https://github.com/denoland/celld/issues/284).

Once we change the protocol, its specifications are ours to keep current
(design v0.4, "What owning it costs"). Obtaining them, or writing them for the
layers we change, comes before the first protocol change. See
[UPSTREAM.md](../UPSTREAM.md).
