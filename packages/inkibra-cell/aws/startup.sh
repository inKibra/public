#!/bin/bash
# inKibra Cell: an AWS node's boot (the launch template's user data,
# `fleet.ts`; it runs on the first boot of every instance the group starts).
# The AWS counterpart of `gcp/startup.sh`.
#
# The node runs every environment its fleet's routing table lists
# (docs/environments.md), with no workload of its own. Everything it runs
# comes from the fleet's bucket: the artifact (celld, libcellguard, the
# executor's sources, Bun, cloudflared) and the node secrets, read with the
# node's role. With CELL_TUNNEL on, the node also runs a connector of the
# fleet's Cloudflare Tunnel, which hands it the internet's requests for the
# fleet's hostnames (the app listener, 7002, routes them by Host).
#
# The app listener is never the internet's first hop: the security group
# admits only the fleet's own network, so a request from outside came through
# the fleet's ingress (the tunnel; an operator's load balancer), which ends
# TLS and says so in X-Forwarded-Proto, replacing a client's own. The
# listener takes a request's scheme from it
# (INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO): a Worker's request.url names
# https, as on Workers. An ingress that passes a client's X-Forwarded-Proto
# through lets the client name its own scheme.
set -euo pipefail
exec > >(tee -a /var/log/cell-boot.log /dev/console) 2>&1
echo "cell boot: $(date -Is)"

# @settings

imds() {
  local token
  token=$(curl -sf -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' http://169.254.169.254/latest/api/token)
  curl -sf -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/$1"
}
IP=$(imds meta-data/local-ipv4)
NODE=$(imds meta-data/instance-id)

# Packages: bubblewrap (the executors' sandboxes), docker.io (the container
# engine, for cells that declare a container), git (Artifacts' git
# containers build from images, but operators want it), the AWS CLI.
export DEBIAN_FRONTEND=noninteractive
for i in $(seq 1 12); do apt-get update -q && apt-get install -yq --no-install-recommends bubblewrap docker.io unzip && break; sleep 15; done
if ! command -v aws >/dev/null; then
  curl -sSfL --retry 8 https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o /tmp/awscli.zip
  unzip -q /tmp/awscli.zip -d /tmp && /tmp/aws/install
fi
# A node without them must not join the fleet (it would claim cells it
# cannot start); the group replaces an instance that never serves.
for need in bwrap docker aws; do
  command -v "$need" >/dev/null || { echo "cell boot: $need is not installed; not joining"; exit 1; }
done
# The container engine (crates/celld/container.rs) needs a running daemon
# with nf_tables (the fence's nat and filter chains, which a container of
# the node's own image installs) and conntrack (the egress proxy reads each
# redirected connection's destination from it).
systemctl enable --now docker
for i in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 2; done
docker info >/dev/null 2>&1 || { echo "cell boot: the Docker daemon is not running; not joining"; exit 1; }
modprobe -a nf_tables nft_redir nf_conntrack 2>/dev/null || true
sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true
fetch() { # fetch KEY DEST
  aws s3 cp --only-show-errors --region "$CELL_REGION" "s3://$CELL_BUCKET/$1" "$2"
}

# The artifact and the secrets.
mkdir -p /opt/cell /etc/cell /var/lib/cell/data /var/lib/cell/run
chmod 700 /etc/cell
fetch "$CELL_ARTIFACT" /opt/cell/cell.tar.gz
# Owned by root whatever uid built it: celld runs as root mapped into its
# own user namespace, which can't execute files a builder's uid owns.
tar --no-same-owner --no-same-permissions -xzf /opt/cell/cell.tar.gz -C /opt/cell
chmod -R go-w /opt/cell
APP=/opt/cell/app
unit() { cat > "/etc/systemd/system/$1.service"; }
fetch "secrets/fleet-$CELL_FLEET.key" /etc/cell/fleet.key
chmod 600 /etc/cell/fleet.key
# The pack cache (Artifacts' git packs, linked into containers) takes up to
# a quarter of the root volume, which also holds the images.
PACK_CACHE_BYTES=$(( $(df --output=size -B1 / | tail -1) / 4 ))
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
AWS_REGION=$CELL_REGION
AWS_DEFAULT_REGION=$CELL_REGION
INKIBRA_CELL_BUN=$APP/bun
INKIBRA_CELL_APP_DIR=$APP
INKIBRA_CELL_BUNDLE_DIR=/opt/cell/bundle
INKIBRA_CELL_RUN_DIR=/var/lib/cell/run
INKIBRA_CELL_CELLS_PER_EXECUTOR=20
INKIBRA_CELL_FLEET=s3://$CELL_BUCKET
INKIBRA_CELL_FLEET_NAME=$CELL_FLEET
INKIBRA_CELL_FLEET_KEY_FILE=/etc/cell/fleet.key
INKIBRA_CELL_APP_LISTEN=0.0.0.0:7002
INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO=1
INKIBRA_CELL_IDLE_MS=$CELL_IDLE_MS
INKIBRA_CELL_WARM_EXECUTORS=$CELL_WARM_EXECUTORS
CELLD_LOG_FOLLOWERS=$CELL_LOG_FOLLOWERS
CELLD_ALARM_DEADLINE_MS=$CELL_ALARM_DEADLINE_MS
CELLD_PACK_CACHE_BYTES=$PACK_CACHE_BYTES
LOG_LEVEL=warn
EOF
# celld that ends any way (a crash, a kill, a self-fence) takes its
# containers with it at once: its cells move to peers when its lease
# lapses, and an object never has two containers. (A clean stop has
# removed them already; a restart reaps anything left before it serves.)
cat > /opt/cell/reap-containers.sh <<EOF
#!/bin/sh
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
After=network-online.target docker.service
Wants=network-online.target docker.service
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
ExecStart=/usr/bin/unshare --user --map-root-user --mount $APP/target/lab/celld --bucket s3://$CELL_BUCKET/fleets/$CELL_FLEET --listen 0.0.0.0:7000 --internal-listen 0.0.0.0:7001 --advertise $IP:7001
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
if [ "$CELL_TUNNEL" = on ]; then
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
systemctl enable --now celld
if [ "$CELL_TUNNEL" = on ]; then systemctl enable --now cell-tunnel; fi
echo "cell boot done (fleet): $(date -Is)"
