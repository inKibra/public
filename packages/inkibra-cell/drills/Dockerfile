# Spike 12: the pilot's node image. The host's own distribution (the nodes
# run this checkout's binaries, mounted), with what celld's executors need:
# bubblewrap for their sandboxes, CA certificates for R2 and other TLS peers.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl && rm -rf /var/lib/apt/lists/*
