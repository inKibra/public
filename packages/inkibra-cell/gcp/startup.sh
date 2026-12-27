#!/bin/bash
# inKibra Cell: a GCP node's boot (the instance template's startup-script,
# `fleet.ts`; it runs on every boot of a fresh spot VM).
#
# The node runs every environment its fleet's routing table lists
# (docs/environments.md), with no workload of its own. Everything it runs
# comes from the fleet's bucket, through Private Google Access: the artifact
# (celld, libcellguard, the executor's sources, Bun, cloudflared) and the
# node secrets. Packages come through Cloud NAT. With `cell-tunnel` on, the
# node also runs a connector of the fleet's Cloudflare Tunnel, which hands it
# the internet's requests for the fleet's hostnames (the app listener, 7002,
# routes them by Host).
#
# The app listener is never the internet's first hop: the firewall admits
# only the fleet's own network, so a request from outside came through the
# fleet's ingress (the tunnel; an operator's load balancer), which ends TLS
# and says so in X-Forwarded-Proto, replacing a client's own (Cloudflare's
# edge does). The listener takes a request's scheme from it
# (INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO): a Worker's request.url names
# https, as on Workers.
set -euo pipefail
exec > >(tee -a /var/log/cell-boot.log /dev/ttyS0) 2>&1
echo "cell boot: $(date -Is)"

md() { curl -sf -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/$1"; }
BUCKET=$(md instance/attributes/cell-bucket)
ARTIFACT=$(md instance/attributes/cell-artifact)
FLEET=$(md instance/attributes/cell-fleet || echo envs)
TUNNEL=$(md instance/attributes/cell-tunnel || echo off)
IP=$(md instance/network-interfaces/0/ip)
NODE=$(hostname -s)
token() { md instance/service-accounts/default/token | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])'; }
fetch() { # fetch OBJECT DEST
  local o; o=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1")
  curl -sf --retry 8 --retry-all-errors -H "Authorization: Bearer $(token)" -o "$2" "https://storage.googleapis.com/storage/v1/b/$BUCKET/o/$o?alt=media"
}

# Packages: bubblewrap (the executors' sandboxes), docker.io (the container
# engine, for cells that declare a container).
export DEBIAN_FRONTEND=noninteractive
for i in $(seq 1 12); do apt-get update -q && apt-get install -yq --no-install-recommends bubblewrap docker.io && break; sleep 15; done
# A node without them must not join the fleet: it would claim cells it
# cannot start (a zone's package mirror answered 404 for three minutes once,
# and the node went on to serve without bwrap). The boot ends here; the
# group replaces a node that never becomes healthy.
for need in bwrap docker; do
  command -v "$need" >/dev/null || { echo "cell boot: $need is not installed; not joining"; exit 1; }
done
# celld runs as root in a user namespace of its own; the executors' bwrap too.
sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true

# The artifact and the secrets.
mkdir -p /opt/cell /etc/cell /var/lib/cell/data /var/lib/cell/run
chmod 700 /etc/cell
fetch "$ARTIFACT" /opt/cell/cell.tar.gz
# Owned by root whatever uid built it: celld runs as root mapped into its
# own user namespace, which can't execute files a builder's uid owns.
tar --no-same-owner --no-same-permissions -xzf /opt/cell/cell.tar.gz -C /opt/cell
chmod -R go-w /opt/cell
APP=/opt/cell/app
unit() { cat > "/etc/systemd/system/$1.service"; }
# The fleet's private key, which opens its environments' sealed secrets.
# (Delivered as every node secret is: from the bucket's `secrets/`,
# readable by the nodes' service account only.)
fetch "secrets/fleet-$FLEET.key" /etc/cell/fleet.key
chmod 600 /etc/cell/fleet.key
# celld keeps this much memory for itself (crates/celld/memory_split.rs).
CELLD_FLOOR_MB=192
cat > /etc/cell/celld.env <<EOF
CELLD_NODE=$NODE
CELLD_WATCH=/var/lib/cell/data
CELLD_MAX_RSS_MB=0
CELLD_TTL_MS=10000
CELLD_SHUTDOWN_TOTAL_MS=25000
CELLD_MEMORY_SPLIT=on
CELLD_MEMORY_FLOOR_MB=$CELLD_FLOOR_MB
INKIBRA_CELL_BUN=$APP/bun
INKIBRA_CELL_APP_DIR=$APP
INKIBRA_CELL_BUNDLE_DIR=/opt/cell/bundle
INKIBRA_CELL_RUN_DIR=/var/lib/cell/run
INKIBRA_CELL_CELLS_PER_EXECUTOR=20
INKIBRA_CELL_FLEET=gs://$BUCKET
INKIBRA_CELL_FLEET_NAME=$FLEET
INKIBRA_CELL_FLEET_KEY_FILE=/etc/cell/fleet.key
INKIBRA_CELL_APP_LISTEN=0.0.0.0:7002
INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO=1
INKIBRA_CELL_IDLE_MS=$(md instance/attributes/cell-idle-ms || echo 300000)
INKIBRA_CELL_WARM_EXECUTORS=$(md instance/attributes/cell-warm-executors || echo 2)
CELLD_LOG_FOLLOWERS=$(md instance/attributes/cell-log-followers || echo 2)
CELLD_ALARM_DEADLINE_MS=$(md instance/attributes/cell-alarm-deadline-ms || echo 900000)
LOG_LEVEL=warn
EOF
# celld that ends any way (a crash, a kill, a self-fence) takes its
# containers with it at once: its cells move to peers when its lease
# lapses, and an object never has two containers. (A clean stop has
# removed them already; a restart reaps anything left before it serves.)
cat > /opt/cell/reap-containers.sh <<EOF
#!/bin/sh
command -v docker >/dev/null || exit 0
ids=\$(docker ps -aq --filter label=celld.node=$NODE)
[ -z "\$ids" ] || docker rm -f \$ids
EOF
chmod 755 /opt/cell/reap-containers.sh
# celld's memory floor (memory_split.rs), protected up its cgroup's ancestors:
# the kernel bounds a cgroup's memory.min by its parent's.
mkdir -p /etc/systemd/system/system.slice.d
cat > /etc/systemd/system/system.slice.d/celld-floor.conf <<EOF
[Slice]
MemoryMin=${CELLD_FLOOR_MB}M
EOF
unit celld <<EOF
[Unit]
StartLimitIntervalSec=0
Description=inKibra Cell: celld (a fleet's environments)
After=network-online.target
Wants=network-online.target
[Service]
EnvironmentFile=/etc/cell/celld.env
WorkingDirectory=$APP
# celld keeps its own memory apart from its Workers' (crates/celld/memory_split.rs):
# it splits this cgroup into celld (memory.min) and workers (memory.high), and the
# kernel's OOM killer picks a Worker before celld (children are set back to 0).
Delegate=yes
OOMScoreAdjust=-900
# The floor holds only if each ancestor protects it as well (system.slice below).
MemoryMin=${CELLD_FLOOR_MB}M
ExecStart=/usr/bin/unshare --user --map-root-user --mount $APP/target/lab/celld --bucket gs://$BUCKET/fleets/$FLEET --listen 0.0.0.0:7000 --internal-listen 0.0.0.0:7001 --advertise $IP:7001
ExecStopPost=/opt/cell/reap-containers.sh
StandardOutput=append:/var/lib/cell/celld.log
StandardError=append:/var/lib/cell/celld.log
KillSignal=SIGTERM
TimeoutStopSec=28
Restart=on-failure
RestartSec=2
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
EOF
if [ "$TUNNEL" = on ]; then
  fetch secrets/tunnel-token /etc/cell/tunnel-token
  printf 'TUNNEL_TOKEN=%s\n' "$(cat /etc/cell/tunnel-token)" > /etc/cell/tunnel.env
  chmod 600 /etc/cell/tunnel-token /etc/cell/tunnel.env
  unit cell-tunnel <<EOF
[Unit]
StartLimitIntervalSec=0
Description=inKibra Cell: the fleet's Cloudflare Tunnel connector
After=celld.service
[Service]
EnvironmentFile=/etc/cell/tunnel.env
ExecStart=$APP/cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:7003 run
StandardOutput=append:/var/lib/cell/tunnel.log
StandardError=append:/var/lib/cell/tunnel.log
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF
fi
systemctl daemon-reload
# celld and the tunnel append to their logs for the node's whole life; rotate
# them (copytruncate: the units keep their file open), as aws/startup.sh does.
cat > /etc/logrotate.d/celld <<EOF
/var/lib/cell/celld.log /var/lib/cell/tunnel.log {
  daily
  maxsize 256M
  rotate 3
  compress
  delaycompress
  missingok
  notifempty
  copytruncate
}
EOF
systemctl enable --now celld
if [ "$TUNNEL" = on ]; then systemctl enable --now cell-tunnel; fi
echo "cell boot done (fleet): $(date -Is)"
