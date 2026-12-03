# @inkibra-cell/gcp

A Cell fleet on GCP, for a Pulumi program to make: `gcpFleet(settings)`
([`fleet.ts`](fleet.ts)) creates a private VPC, the fleet's bucket, the
nodes' service account, and a regional managed instance group of spot VMs
autohealed on celld's `/healthz`; optionally a cost guard that resizes the
group to 0 past a cost ([`kill-switch/`](kill-switch)).

Each node boots with [`startup.sh`](startup.sh): it installs bubblewrap and
Docker, fetches the runtime artifact named by the template (celld, the
executor host, Bun, cloudflared) and the fleet's key from the bucket's
`secrets/`, and runs celld as a node of the fleet. With `tunnel`, it also
runs a connector of the fleet's Cloudflare Tunnel (`secrets/tunnel-token`):
nothing listens on the internet, and the tunnel's requests reach the app
listener, which routes them by `Host` to the environment they name.

The caller owns what is not GCP: the fleet's key, the tunnel and its DNS,
and the routing table (`bunx cell fleet init --key-file`).

Used by the soak ([`../soak`](../soak)) and by inKibra's fleet stack
(`deployments/01-inkibra-cell`).
