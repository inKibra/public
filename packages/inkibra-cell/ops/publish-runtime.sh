#!/bin/bash
# Publishes a fleet runtime (inKibra/core#1480): builds the artifact (celld,
# executor host, shim, pinned Bun, node scripts), stores it content-addressed
# in the fleet's bucket, and never overwrites one: a runtime is immutable once
# published. Prints the key, and how to roll the fleet to it.
#
#   ops/publish-runtime.sh
#
# BUCKET is the fleet's store:
#   gs://NAME or NAME   a GCP fleet's bucket (inkibra-cell-corp by default),
#                       with the corp credentials (gcp-credentials.sh)
#   s3://NAME           an AWS fleet's bucket, with the aws CLI's own
#                       credentials (AWS_PROFILE, AWS_* or the instance's);
#                       AWS_ENDPOINT_URL points it elsewhere (a MinIO stand-in)
# ARTIFACT=FILE publishes a runtime already built instead of building one.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
export PATH=$HOME/.config/gitspace/machine/lifecycle-runs/tools/bin:$HOME/.local/bin:$PATH
BUCKET=${BUCKET:-inkibra-cell-corp}
case "$BUCKET" in
  s3://*) STORE=s3 NAME=${BUCKET#s3://} ;;
  gs://*) STORE=gs NAME=${BUCKET#gs://} ;;
  *://*) echo "BUCKET: gs://NAME or s3://NAME, not $BUCKET" >&2; exit 2 ;;
  *) STORE=gs NAME=$BUCKET ;;
esac
NAME=${NAME%/}
[ "$STORE" = gs ] && source <("$HERE/gcp-credentials.sh")

if [ -n "${ARTIFACT:-}" ]; then
  OUT=$ARTIFACT
else
  OUT=$(mktemp -d /tmp/inkibra-cell-runtime.XXXXXX)/runtime.tar.gz
  BUN=${BUN:-$(command -v bun)} CLOUDFLARED=${CLOUDFLARED:-/usr/local/bin/cloudflared} "$HERE/artifact.sh" "$OUT" >&2
fi
SHA=$(sha256sum "$OUT" | cut -c1-12)
KEY=artifacts/cell-$SHA.tar.gz

if [ "$STORE" = gs ]; then
  if gcloud storage objects describe "gs://$NAME/$KEY" >/dev/null 2>&1; then
    echo "runtime $KEY already published" >&2
  else
    gcloud storage cp --if-generation-match=0 -q "$OUT" "gs://$NAME/$KEY" >&2
  fi
  echo "$KEY"
  echo "roll the fleet: set cellFleet.artifact to $KEY in envs/01-inkibra-cell/corp.yaml, run scripts/deploy-inkibra-cell.sh corp, then ops/roll.sh (deployments/01-inkibra-cell/README.md)" >&2
else
  if aws s3api head-object --bucket "$NAME" --key "$KEY" >/dev/null 2>&1; then
    echo "runtime $KEY already published" >&2
  else
    # Written only if absent (S3's conditional write): two publishers of one
    # runtime write it once, and a published runtime is never replaced.
    if ! err=$(aws s3api put-object --bucket "$NAME" --key "$KEY" --body "$OUT" \
      --content-type application/gzip --if-none-match '*' 2>&1 >/dev/null); then
      case "$err" in
        *PreconditionFailed*|*412*) echo "runtime $KEY already published" >&2 ;;
        *) echo "$err" >&2; exit 1 ;;
      esac
    fi
  fi
  echo "$KEY"
  echo "roll the fleet: set cellFleet.artifact to $KEY in envs/01-inkibra-cell-aws/<stack>.yaml, run scripts/deploy-inkibra-cell-aws.sh <stack>, then ops/roll-aws.sh" >&2
fi
