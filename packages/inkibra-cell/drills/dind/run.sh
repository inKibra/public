#!/bin/sh
# Runs a drill on Linux's own Docker, from a machine whose engine is Docker
# Desktop (whose bridges a node cannot reach): the drill, its nodes and a
# Docker daemon share one privileged container, so the nodes reach their
# bridges and the fence and the egress proxy are the real ones.
#
#   drills/dind/run.sh drills/containers.ts [drill args...]
#
# The repository, bun and MinIO are mounted at their own paths, and any of
# DIND_MOUNTS (space-separated directories, read-only). DIND_NAME names the
# container (cell-dind): another checkout runs its own beside it.
set -eu
name=${DIND_NAME:-cell-dind}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
bun=$(bun -e 'console.log(process.execPath)')
minio=$(readlink -f /tmp/s9cell/bin/minio)
docker build -q -t cell-dind-node:local "$here" >/dev/null
if [ -z "$(docker ps -q --filter name=^$name$)" ]; then
  docker rm -f "$name" >/dev/null 2>&1 || :
  extra=""
  for mount in ${DIND_MOUNTS:-}; do extra="$extra -v $mount:$mount:ro"; done
  # shellcheck disable=SC2086
  docker run -d --privileged --cgroupns=private --name "$name" $extra \
    -v "$name-docker":/var/lib/docker \
    -v "$repo:$repo" -v "$(dirname "$bun"):$(dirname "$bun"):ro" \
    -v "$minio:/tmp/s9cell/bin/minio:ro" \
    -e PATH="$(dirname "$bun"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    cell-dind-node:local /start.sh >/dev/null
  until docker exec "$name" docker info >/dev/null 2>&1; do sleep 1; done
  docker exec "$name" chmod 666 /var/run/docker.sock
fi
exec docker exec -u "$(id -u):$(id -g)" -e HOME=/tmp/home -w "$repo/packages/inkibra-cell" "$name" \
  sh -c 'mkdir -p /tmp/home && exec bun "$@"' bun "$@"
