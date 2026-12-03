#!/bin/bash
# Pushes an AWS fleet onto its current runtime now, one node at a time: the
# Auto Scaling group's twin of ops/roll.sh (a GCP managed instance group).
# The group launches from its launch template's latest version (the stack
# writes a new version for a new runtime), so a new runtime otherwise
# reaches nodes only as they are replaced.
#
# While a node launched from an older template version is left:
#   1. add a node (desired + 1: it boots on the latest version);
#   2. wait until it serves (`/healthz` 200), then until the fleet is calm;
#   3. terminate an old node in the new node's availability zone (any old
#      one when that zone has none): its celld drains (SIGTERM as the
#      instance shuts down), handing its cells to warm peers; then until
#      calm again. (The group puts a new node in the zone it chooses;
#      retiring one elsewhere leaves the zones uneven, and the group's own
#      rebalancing, resumed after, replaces a node outside the roll.)
# Calm is ops/roll.sh's: every node answers `/healthz` 200, `lag_ms` under
# 2000, 1-minute load under its CPU count, three checks in a row after at
# least SETTLE_S; not calm within CALM_S stops the roll where it is. A new
# node not serving within READY_S is terminated and the roll stops: the
# fleet stays on the runtime it has. Rerunning resumes with the nodes left.
# The group's AZ rebalancing is suspended while it runs (it would terminate
# nodes of its own choosing), and resumed after.
#
# Nodes are reached through SSM (they have no SSH and no public address).
# With KEEP_LOGS=DIR each old node's celld is stopped first (it drains), its
# log is put in the fleet's bucket under roll-logs/ and fetched to DIR.
#
#   ops/roll-aws.sh [--dry-run]
# env: STACK (aws-trial: GROUP, REGION and BUCKET from its outputs), or
#      GROUP, REGION, BUCKET themselves; SETTLE_S (60), CALM_S (900),
#      READY_S (900), KEEP_LOGS. The aws CLI's credentials: AWS_PROFILE,
#      AWS_* or the instance's.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
# (Appended: an aws or pulumi already on PATH is the one used.)
export PATH=$PATH:$HOME/.local/bin:$HOME/.pulumi/bin
SETTLE_S=${SETTLE_S:-60} CALM_S=${CALM_S:-900} READY_S=${READY_S:-900} POLL_S=${POLL_S:-15}
DRY=${1:-}

output() { # NAME -> the stack's output
  (cd "$REPO" && source scripts/pulumi-backend.sh >/dev/null &&
    cd deployments/01-inkibra-cell-aws &&
    pulumi stack output "$1" -s "organization/01-inkibra-cell-aws/${STACK:-aws-trial}")
}
GROUP=${GROUP:-$(output groupName)}
REGION=${REGION:-$(output region)}
BUCKET=${BUCKET:-$(output bucket)}
export AWS_REGION=$REGION
log() { echo "$(date -u +%FT%TZ) roll: $*"; }

group() { aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$GROUP" --output json; }
template_id() {
  group | jq -r '.AutoScalingGroups[0] | (.MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateId // .LaunchTemplate.LaunchTemplateId)'
}
latest_version() {
  aws ec2 describe-launch-templates --launch-template-ids "$(template_id)" --output json |
    jq -r '.LaunchTemplates[0].LatestVersionNumber'
}
# The group's live nodes, each with the template version it was launched
# from (EC2 tags every instance a template launches with its version).
zone_of() { # INSTANCE -> its availability zone
  group | jq -r --arg id "$1" '.AutoScalingGroups[0].Instances[] | select(.InstanceId == $id) | .AvailabilityZone'
}
nodes() { # -> "INSTANCE VERSION" lines
  local ids
  ids=$(group | jq -r '.AutoScalingGroups[0].Instances[] | select(.LifecycleState | test("^(Pending|InService)")) | .InstanceId')
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  aws ec2 describe-instances --instance-ids $ids --output json |
    jq -r '.Reservations[].Instances[] | "\(.InstanceId) \((.Tags // []) | map(select(.Key == "aws:ec2launchtemplate:version")) | .[0].Value // "?")"'
}
in_service() { # INSTANCE -> exit 0 once the group has it InService
  group | jq -e --arg id "$1" '.AutoScalingGroups[0].Instances[] | select(.InstanceId == $id and .LifecycleState == "InService")' >/dev/null
}

ssm() { # INSTANCE SCRIPT -> its stdout; exit status is the command's
  local id status out
  id=$(aws ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript \
    --parameters "$(jq -cn --arg s "$2" '{commands: [$s]}')" --timeout-seconds 120 \
    --query Command.CommandId --output text) || return 1
  for _ in $(seq 60); do
    sleep "${SSM_POLL_S:-2}"
    out=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$1" --output json 2>/dev/null) || continue
    status=$(jq -r .Status <<<"$out")
    case "$status" in
      Pending|InProgress|Delayed) continue ;;
      Success) jq -r .StandardOutputContent <<<"$out"; return 0 ;;
      *) jq -r .StandardOutputContent <<<"$out"; return 1 ;;
    esac
  done
  return 1
}
healthz() { ssm "$1" 'curl -s -o /dev/null -w "%{http_code}" -m 5 localhost:7000/healthz' 2>/dev/null | tr -d '[:space:]' | tail -c 3 || true; }
node_calm() {
  ssm "$1" '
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
    [ "$streak" -lt 3 ] && sleep "$POLL_S"
  done
  log "fleet calm"
}
gone() { # INSTANCE -> wait until the group no longer lists it
  for _ in $(seq 120); do
    group | jq -e --arg id "$1" '.AutoScalingGroups[0].Instances[] | select(.InstanceId == $id)' >/dev/null || return 0
    sleep 5
  done
  return 1
}

TARGET=$(latest_version)
mapfile -t OLD < <(nodes | awk -v t="$TARGET" '$2!=t{print $1}')
log "group $GROUP: launch template version $TARGET; ${#OLD[@]} node(s) to roll: ${OLD[*]:-none}"
[ "$DRY" = "--dry-run" ] && exit 0
[ "${#OLD[@]}" -eq 0 ] && exit 0

aws autoscaling suspend-processes --auto-scaling-group-name "$GROUP" --scaling-processes AZRebalance
trap 'aws autoscaling resume-processes --auto-scaling-group-name "$GROUP" --scaling-processes AZRebalance' EXIT

while :; do
  mapfile -t OLD < <(nodes | awk -v t="$TARGET" '$2!=t{print $1}')
  [ "${#OLD[@]}" -gt 0 ] || break
  before=$(nodes | awk '{print $1}' | sort)
  size=$(group | jq -r '.AutoScalingGroups[0].DesiredCapacity')
  log "adding a node ($size -> $((size + 1))); ${#OLD[@]} old node(s) left"
  aws autoscaling set-desired-capacity --auto-scaling-group-name "$GROUP" --desired-capacity $((size + 1)) --no-honor-cooldown
  new=""
  for _ in $(seq 60); do
    new=$(comm -13 <(echo "$before") <(nodes | awk '{print $1}' | sort) | head -1)
    [ -n "$new" ] && break; sleep 5
  done
  [ -n "$new" ] || { log "no new node appeared; stopping"; exit 1; }
  log "new node $new; waiting for it to serve (up to ${READY_S}s)"
  deadline=$(( $(date +%s) + READY_S ))
  until in_service "$new" && [ "$(healthz "$new")" = "200" ]; do
    if [ "$(date +%s)" -gt "$deadline" ]; then
      log "$new never served: terminating it; the fleet stays on its runtime"
      aws autoscaling terminate-instance-in-auto-scaling-group --instance-id "$new" --should-decrement-desired-capacity >/dev/null
      exit 1
    fi
    sleep "$POLL_S"
  done
  log "$new serves; waiting for the fleet to settle"
  settle
  # The old node to retire: one in the new node's zone, so the zones stay even.
  zone=$(zone_of "$new")
  old=${OLD[0]}
  for candidate in "${OLD[@]}"; do
    if [ "$(zone_of "$candidate")" = "$zone" ]; then old=$candidate; break; fi
  done
  if [ -n "${KEEP_LOGS:-}" ]; then
    mkdir -p "$KEEP_LOGS"
    key=roll-logs/celld-$old-$(date -u +%Y%m%dT%H%M%SZ).log.gz
    if ssm "$old" "systemctl stop celld; grep -v log_ship_loop /var/lib/cell/celld.log | gzip -c | aws s3 cp - s3://$BUCKET/$key" >/dev/null &&
      aws s3 cp "s3://$BUCKET/$key" "$KEEP_LOGS/celld-$old.log.gz" >/dev/null; then
      aws s3 rm "s3://$BUCKET/$key" >/dev/null || true
    else
      log "could not save $old's log"
    fi
  fi
  log "terminating $old (it drains to its peers)"
  aws autoscaling terminate-instance-in-auto-scaling-group --instance-id "$old" --should-decrement-desired-capacity >/dev/null
  gone "$old" || { log "$old is still in the group; stopping"; exit 1; }
  log "$old gone; waiting for the fleet to settle"
  settle
done
log "done: every node on launch template version $TARGET"
