#!/bin/bash
# The corp fleet's GCP deployer credentials, decrypted from SOPS
# (envs/01-inkibra-cell/corp.secrets.yaml, `gcp.credentials`) into memory only
# (/dev/shm/inkibra-cell, owner-only), with gcloud activated there. Idempotent;
# nothing secret is written to disk. Prints the environment to source:
#
#   source <(packages/inkibra-cell/ops/gcp-credentials.sh)   # exports CLOUDSDK_CONFIG, GOOGLE_APPLICATION_CREDENTIALS
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
FILE="$REPO/envs/01-inkibra-cell/corp.secrets.yaml"
W=/dev/shm/inkibra-cell
umask 077
install -d -m 700 "$W"
sops -d --extract '["values"]["gcp"]["credentials"]["fn::secret"]' "$FILE" > "$W/sa.json"
PROJECT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["project_id"])' "$W/sa.json")
export CLOUDSDK_CONFIG="$W/gcloud" CLOUDSDK_CORE_DISABLE_PROMPTS=1
# (Said when it fails: an expired or deleted key is "Invalid JWT Signature".)
if ! out=$(gcloud auth activate-service-account --key-file="$W/sa.json" 2>&1); then
  echo "$out" >&2
  echo "the deployer key in $FILE was refused: replace it (deployments/01-inkibra-cell/README.md, \"The deployer's key\")" >&2
  exit 1
fi
gcloud config set project "$PROJECT" >/dev/null 2>&1
echo "export CLOUDSDK_CONFIG=$W/gcloud CLOUDSDK_CORE_DISABLE_PROMPTS=1 GOOGLE_APPLICATION_CREDENTIALS=$W/sa.json"
