#!/bin/bash
# Pushes the fleet onto its current runtime now, one node at a time
# (inKibra/core#1480). Optional: the group's updates are opportunistic, so
# without this a new runtime reaches nodes only as they are recreated.
#
# For each node still on an older template:
#   1. add a node (it boots on the current template, the new runtime);
#   2. wait until it serves (`/healthz` 200), then until the fleet is calm;
#   3. delete the old node: its celld drains (SIGTERM), handing its cells to
#      warm peers, as in spike 13's stop drill; then until calm again.
# Calm: every node answers `/healthz` 200, its 1 s ticker is not stalled
# (`lag_ms` under 2000: the field is the time since the last tick, so up to
# 1000 is normal), and its 1-minute load is under its CPU count, for three
# checks in a row after at least SETTLE_S. Not calm within CALM_S: the roll
# stops where it is.
# A new node not serving within READY_S is deleted and the roll stops: the
# fleet stays on the runtime it has. Rerunning resumes with the nodes left.
#
# With KEEP_LOGS=DIR, each old node's celld is stopped first (SIGTERM: it
# drains, as deleting the VM would make it), its log, drain included, is saved
# there, and then the node is deleted. A drain's handoff timings live only on
# the node being deleted.
#
# (A GCP managed instance group; ops/roll-aws.sh is the same for an AWS
# Auto Scaling group.)
#   ops/roll.sh [--dry-run]        env: GROUP (cell-corp), SETTLE_S (60), CALM_S (900), READY_S (900), KEEP_LOGS
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source <("$HERE/gcp-credentials.sh")
# GROUP and REGION: the fleet's instance group.
GROUP=${GROUP:-cell-corp} REGION=${REGION:-us-central1}
SETTLE_S=${SETTLE_S:-60} CALM_S=${CALM_S:-900} READY_S=${READY_S:-900}
DRY=${1:-}
mig() { gcloud compute instance-groups managed "$@" "$GROUP" --region "$REGION"; }
log() { echo "$(date -u +%FT%TZ) roll: $*"; }
nodes() { mig list-instances --format="value(instance.basename(),version.instanceTemplate.basename(),instance.scope().segment(0))"; }
zone_of() { nodes | awk -v n="$1" '$1==n{print $3}'; }
healthz() { # NODE -> the HTTP status of its celld's /healthz
  timeout 90 gcloud compute ssh "$1" --zone "$(zone_of "$1")" --tunnel-through-iap --quiet \
    --strict-host-key-checking=no --command 'curl -s -o /dev/null -w "%{http_code}" -m 5 localhost:7000/healthz' 2>/dev/null | tail -c 3 || true
}

node_calm() { # NODE -> exit 0 when calm
  timeout 90 gcloud compute ssh "$1" --zone "$(zone_of "$1")" --tunnel-through-iap --quiet \
    --strict-host-key-checking=no --command '
      h=$(curl -s -m 5 -w " %{http_code}" localhost:7000/healthz) || exit 1
      [ "${h##* }" = 200 ] || exit 1
      lag=$(printf "%s" "$h" | grep -oE "\"lag_ms\":[0-9]+" | cut -d: -f2)
      [ "${lag:-99999}" -lt 2000 ] || exit 1
      awk -v n="$(nproc)" "{ exit !(\$1 < n) }" /proc/loadavg' >/dev/null 2>&1
}
settle() { # wait SETTLE_S, then until every node is calm three checks in a row
  sleep "$SETTLE_S"
  local deadline=$(( $(date +%s) + CALM_S )) streak=0 node calm
  while [ "$streak" -lt 3 ]; do
    calm=1
    for node in $(nodes | awk '{print $1}'); do node_calm "$node" || { calm=0; log "  $node not calm"; break; }; done
    if [ "$calm" = 1 ]; then streak=$((streak + 1)); else streak=0; fi
    if [ "$(date +%s)" -gt "$deadline" ]; then log "the fleet did not settle within ${CALM_S}s; stopping"; exit 1; fi
    [ "$streak" -lt 3 ] && sleep 15
  done
  log "fleet calm"
}

TARGET=$(mig describe --format="value(versions[0].instanceTemplate.basename())")
mapfile -t OLD < <(nodes | awk -v t="$TARGET" '$2!=t{print $1}')
log "current template $TARGET; ${#OLD[@]} node(s) to roll: ${OLD[*]:-none}"
[ "$DRY" = "--dry-run" ] && exit 0

for old in "${OLD[@]}"; do
  before=$(nodes | awk '{print $1}' | sort)
  size=$(mig describe --format="value(targetSize)")
  log "adding a node ($size -> $((size + 1))) to replace $old"
  mig resize --size $((size + 1)) --format=none
  new=""
  for _ in $(seq 60); do
    new=$(comm -13 <(echo "$before") <(nodes | awk '{print $1}' | sort) | head -1)
    [ -n "$new" ] && break; sleep 5
  done
  [ -n "$new" ] || { log "no new node appeared; stopping"; exit 1; }
  log "new node $new; waiting for it to serve (up to ${READY_S}s)"
  deadline=$(( $(date +%s) + READY_S ))
  until [ "$(healthz "$new")" = "200" ]; do
    if [ "$(date +%s)" -gt "$deadline" ]; then
      log "$new never served: deleting it; the fleet stays on its runtime"
      mig delete-instances --instances "$new" --format=none
      exit 1
    fi
    sleep 20
  done
  log "$new serves; waiting for the fleet to settle"
  settle
  if [ -n "${KEEP_LOGS:-}" ]; then
    mkdir -p "$KEEP_LOGS"
    timeout 120 gcloud compute ssh "$old" --zone "$(zone_of "$old")" --tunnel-through-iap --quiet \
      --strict-host-key-checking=no --command 'sudo systemctl stop celld; sudo sh -c "for f in \$(ls -1 /var/lib/cell/celld.log.*.gz 2>/dev/null | sort -t. -k3,3nr); do zcat \$f; done; [ -f /var/lib/cell/celld.log.1 ] && cat /var/lib/cell/celld.log.1; cat /var/lib/cell/celld.log" | grep -v log_ship_loop | gzip -c' \
      2>/dev/null > "$KEEP_LOGS/celld-$old.log.gz" || log "could not save $old's log"
  fi
  log "deleting $old (it drains to its peers)"
  mig delete-instances --instances "$old" --format=none
  timeout 600 gcloud compute instance-groups managed wait-until "$GROUP" --region "$REGION" --stable --format=none || true
  log "$old gone; waiting for the fleet to settle"
  settle
done
log "done: every node on $TARGET"
