#!/bin/bash
# Builds a fleet node's runtime artifact, the tarball the
# boot script unpacks into /opt/cell:
#   app/target/lab/{celld,libcellguard.so,libcellpager.so,libcellvec.so}   the node (built with --profile lab)
#   app/target/lab/cell-loaderd              the loader helper the node starts
#   app/target/lab/cell-embedd               the embeddings helper (its models compiled in) the AI catalog starts
#   app/target/lab/workerd                   the Worker Loader's engine for releases built before loader/bun (pinned in cloudflare/package.json)
#   app/{executor,cell,sqlite,cloudflare}/*.ts   the executor's sources (no tests), executor/ws.cjs and template-fork.c
#   app/loader/bun/loader.js                 the process a loaded Worker runs in, as one file
#   app/bun, app/cloudflared                 the runtimes
#   app/images/                              the node's image helper and its modules (libvips, libheif)
#
# A node has no workload of its own: it runs its fleet's environments,
# whose releases carry their bundles.
#
# usage: ops/artifact.sh OUT.tar.gz   (env BUN, CLOUDFLARED)
set -euo pipefail
OUT=$(realpath -m "$1")
ROOT=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$ROOT/../.." && pwd)
BUN=${BUN:-$(command -v bun)}
# The node runs the Bun it is given, so it must be the binary itself, not a
# machine's wrapper script that points at that machine's paths (the first
# runtime roll caught one: inKibra/core#1480). A wrapper's real binary is
# found through its `exec` line.
BUN_BINARY=$BUN
if ! head -c4 "$BUN" | grep -q $'\x7fELF'; then
  REAL=$(grep -oE '[^ "]+/bun-[0-9.]+/bun' "$BUN" | head -1 || true)
  REAL=${REAL//\$HOME/$HOME}
  if [ -n "$REAL" ] && head -c4 "$REAL" 2>/dev/null | grep -q $'\x7fELF'; then BUN_BINARY=$REAL
  else echo "artifact: $BUN is not a Bun binary (set BUN to the binary)" >&2; exit 1; fi
fi
CLOUDFLARED=${CLOUDFLARED:-$(command -v cloudflared)}
STAGE=$(mktemp -d /tmp/inkibra-cell-artifact.XXXXXX)
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/app/target/lab"
# CELLD_TARGET: another build of the node (a profiling build with frame
# pointers, for one), in place of the workspace's lab build. Without it the
# lab build is made here, from this checkout: a runtime never carries
# binaries left from an older build (the first AWS roll published a celld
# a day older than the checkout, which crash-looped on nodes the old one
# ran on).
if [ -z "${CELLD_TARGET:-}" ]; then
  # (embed/native-env.sh: where the embeddings helper's build finds OpenSSL's headers.)
  (cd "$ROOT" && . embed/native-env.sh && PATH=$HOME/.cargo/bin:$PATH cargo build --profile lab --locked \
    -p celld -p cellpolicy -p inkibra-cell-sqlite -p inkibra-cell-loader -p inkibra-cell-embed) >&2
fi
CELLD_TARGET=${CELLD_TARGET:-$ROOT/target/lab}
cp "$CELLD_TARGET/celld" "$CELLD_TARGET/libcellguard.so" "$CELLD_TARGET/libcellpager.so" "$CELLD_TARGET/libcellpolicy.so" "$CELLD_TARGET/libcellvec.so" "$CELLD_TARGET/cell-loaderd" "$CELLD_TARGET/cell-embedd" "$STAGE/app/target/lab/"
for dir in executor cell sqlite cloudflare images; do
  (cd "$ROOT" && find "$dir" -path '*/node_modules' -prune -o -path '*/__tests__' -prune -o -name '*.ts' ! -name '*.test.ts' -print) | while read -r f; do
    mkdir -p "$STAGE/app/$(dirname "$f")"
    cp "$ROOT/$f" "$STAGE/app/$f"
  done
done
# What application code gets for `ws` (executor/ws-imports.ts).
cp "$ROOT/executor/ws.cjs" "$STAGE/app/executor/"
# The template's fork loop (executor/template.ts compiles it as it starts).
cp "$ROOT/executor/template-fork.c" "$STAGE/app/executor/"
# The Worker Loader's process (executor/src/loader.rs), with all it imports.
"$BUN" build "$ROOT/loader/bun/entry.ts" --target bun --outfile "$STAGE/app/loader/bun/loader.js" >&2
# celld's services the Cloudflare adapter hosts (KV, Queues, Cron Triggers, Workflows).
mkdir -p "$STAGE/app/crates/celld/js/services"
cp "$ROOT"/crates/celld/js/services/*.js "$STAGE/app/crates/celld/js/services/"
cp "$BUN_BINARY" "$STAGE/app/bun"
# The node's image helper (images/helper.ts) and what it loads: libvips
# for the node's platform, and libheif.
mkdir -p "$STAGE/app/images"
"$BUN" -e 'console.log(JSON.stringify({ private: true, dependencies: require(process.argv[1]).dependencies }))' "$ROOT/images/package.json" > "$STAGE/app/images/package.json"
(cd "$STAGE/app/images" && "$BUN" install --production --no-save > "$STAGE/images.log" 2>&1) || { tail -20 "$STAGE/images.log"; exit 1; }
rm -f "$STAGE/app/images/bun.lock" "$STAGE/app/images/bun.lockb" "$STAGE/images.log"
cp "$CLOUDFLARED" "$STAGE/app/cloudflared"
# The Worker Loader's engine: workerd, pinned in cloudflare/package.json
# (@cloudflare/workerd-linux-64), beside celld, which starts it.
WORKERD=${WORKERD:-$ROOT/cloudflare/node_modules/@cloudflare/workerd-linux-64/bin/workerd}
[ -x "$WORKERD" ] || { echo "artifact: no workerd at $WORKERD (bun install in packages/inkibra-cell/cloudflare)" >&2; exit 1; }
cp "$WORKERD" "$STAGE/app/target/lab/workerd"
rm -f "$STAGE/warm.log" "$STAGE/build.log"
tar -czf "$OUT" -C "$STAGE" app
echo "$OUT $(du -h "$OUT" | cut -f1) $(sha256sum "$OUT" | cut -c1-16)"
