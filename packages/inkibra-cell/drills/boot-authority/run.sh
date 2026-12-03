#!/bin/bash
# Spike 12: reproduces spike 11's "node authority was not established before wake scan".
# One node at a 10 s lease TTL; the proxy refuses node-lease writes for 12 s from the first.
# Before the fix (a fixed 10 s wait): the node exits. After (four TTLs): it serves.
# run.sh LABEL CELLD_BINARY : one node, TTL 10 s, node-lease writes refused for 12 s from the first
L=$1; CELLD=$2; D=/tmp/s12cell/bootcut/$L; rm -rf $D; mkdir -p $D/minio $D/run $D/watch
R="$(cd "$(dirname "$0")/../.." && pwd)"
MINIO_ROOT_USER=bootcut MINIO_ROOT_PASSWORD=bootcutsecret /tmp/s9cell/bin/minio server $D/minio --address 127.0.0.1:19711 --console-address 127.0.0.1:19712 > $D/minio.log 2>&1 & MP=$!
for i in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:19711/minio/health/live && break; sleep 0.2; done
curl -s --aws-sigv4 "aws:amz:us-east-1:s3" --user bootcut:bootcutsecret -X PUT http://127.0.0.1:19711/cells-boot -o /dev/null -w "bucket %{http_code}\n"
ESB=${CELLD_ESBUILD:-$(cd "$R/../.." && bun -e 'console.log(require.resolve("@esbuild/linux-x64/bin/esbuild"))')}
AWS_ACCESS_KEY_ID=bootcut AWS_SECRET_ACCESS_KEY=bootcutsecret AWS_REGION=us-east-1 CELLD_ESBUILD=$ESB $CELLD deploy $R/celld-node/app --bucket s3://cells-boot --endpoint http://127.0.0.1:19711 > $D/deploy.log 2>&1 || { echo deploy failed; tail -3 $D/deploy.log; }
python3 /tmp/s12cell/bootcut/proxy.py 19713 19711 12 > $D/proxy.log 2>&1 & PP=$!
sleep 0.3
start=$(date +%s.%N)
AWS_ACCESS_KEY_ID=bootcut AWS_SECRET_ACCESS_KEY=bootcutsecret AWS_REGION=us-east-1 CELLD_NODE=boot-h1 CELLD_WATCH=$D/watch CELLD_MAX_RSS_MB=0 CELLD_TTL_MS=10000 \
INKIBRA_CELL_BUN=/tmp/s9cell/bun/bun INKIBRA_CELL_APP_DIR=$R INKIBRA_CELL_BUNDLE_DIR=$R/celld-node/__tests__/fixtures INKIBRA_CELL_RUN_DIR=$D/run \
timeout 60 unshare --user --map-root-user --mount $CELLD --bucket s3://cells-boot --endpoint http://127.0.0.1:19713 --listen 127.0.0.1:19714 --internal-listen 127.0.0.1:19715 --advertise 127.0.0.1:19715 > $D/node.log 2>&1 & NP=$!
for i in $(seq 1 300); do
  if ! kill -0 $NP 2>/dev/null; then wait $NP; echo "$L: node EXITED ($?) after $(echo "$(date +%s.%N) - $start" | bc) s"; break; fi
  if curl -s -m 1 -o /dev/null -w '%{http_code}' http://127.0.0.1:19714/ 2>/dev/null | grep -qv '^000$' && grep -q 'ready_gate_open\|celld listening' $D/node.log && grep -q 'outcome="applied"' $D/node.log; then echo "$L: node serving after $(echo "$(date +%s.%N) - $start" | bc) s"; break; fi
  sleep 0.2
done
echo "$L: proxy dropped $(grep -c dropped $D/proxy.log) lease writes"; grep -o "node authority was not established before wake scan" $D/node.log | head -1
grep 'attempt="acquire"' $D/node.log | grep -o 'outcome="[a-z]*"' | sort | uniq -c | tr '\n' ' '; echo
kill $NP $PP $MP 2>/dev/null; wait 2>/dev/null
