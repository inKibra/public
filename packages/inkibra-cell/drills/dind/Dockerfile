FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl docker.io docker-buildx iptables nftables iproute2 procps git unzip python3 && rm -rf /var/lib/apt/lists/*
COPY start.sh /start.sh
