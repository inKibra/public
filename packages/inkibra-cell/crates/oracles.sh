#!/usr/bin/env bash
# Fetches the external oracles celld-ltx's differential tests compare against
# (tests/differential_xtool.rs): the pinned Litestream release and the sqlite3
# CLI. Both are verified by SHA-256 and placed in ../target/oracles.
set -euo pipefail

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) ;;
  *) echo "oracles.sh: only Linux x86_64 is pinned; got $(uname -s)/$(uname -m)" >&2; exit 1 ;;
esac

dir="$(cd "$(dirname "$0")/.." && pwd)/target/oracles"
mkdir -p "$dir"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fetch() { # url sha256 file
  curl -fsSL --retry 3 -o "$tmp/$3" "$1"
  echo "$2  $tmp/$3" | sha256sum -c --quiet -
}

# Litestream: PINNED_LITESTREAM_VERSION in tests/differential_xtool.rs.
if ! "$dir/litestream" version 2>/dev/null | grep -q '0\.5\.16'; then
  fetch https://github.com/benbjohnson/litestream/releases/download/v0.5.16/litestream-0.5.16-linux-x86_64.tar.gz \
    9e29112380a942e4a62ee07773684396cb8b308dc4d67e130bef41f75e937f0a litestream.tgz
  tar -xzf "$tmp/litestream.tgz" -C "$tmp" litestream
  install -m 755 "$tmp/litestream" "$dir/litestream"
fi

# sqlite3 CLI 3.54.1.
if ! "$dir/sqlite3" --version 2>/dev/null | grep -q '^3\.54\.1'; then
  fetch https://www.sqlite.org/2026/sqlite-tools-linux-x64-3540100.zip \
    a21062b333c7d66d7d8c42054c0fab1c1899729185289ad14bd4f25f9f576d14 sqlite-tools.zip
  unzip -q -o "$tmp/sqlite-tools.zip" sqlite3 -d "$tmp"
  install -m 755 "$tmp/sqlite3" "$dir/sqlite3"
fi

"$dir/litestream" version
"$dir/sqlite3" --version
