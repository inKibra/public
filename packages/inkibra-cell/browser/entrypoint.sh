#!/bin/sh
# Chrome, and port 9222 carried to its DevTools endpoint on loopback. The
# first of them to exit ends the container with its status.
set -u

/opt/chrome-linux64/chrome \
  --headless=new \
  --no-sandbox \
  --remote-debugging-port=9223 \
  --remote-allow-origins=* \
  --user-data-dir=/tmp/chrome-profile \
  --disable-dev-shm-usage \
  --disable-gpu \
  --no-first-run \
  --no-default-browser-check \
  --disable-background-networking \
  --disable-component-update \
  --hide-scrollbars \
  --mute-audio \
  about:blank &
chrome=$!

# Port 9222 opens once Chrome's endpoint is up, so a client that comes
# early is refused (and tries again) rather than reaching nothing. A Chrome
# that has not opened it in CHROME_READY_S (30 s; it takes about 0.5 s) is
# not going to: the container ends, and its session fails at once rather
# than at the start timeout.
ready_by=$(( $(date +%s) + ${CHROME_READY_S:-30} ))
until socat -u OPEN:/dev/null TCP:127.0.0.1:9223 2>/dev/null; do
  kill -0 "$chrome" 2>/dev/null || break
  if [ "$(date +%s)" -ge "$ready_by" ]; then
    echo "Chrome did not open its DevTools endpoint in ${CHROME_READY_S:-30} s" >&2
    kill -9 "$chrome" 2>/dev/null
    exit 1
  fi
  sleep 0.05
done
socat TCP-LISTEN:9222,fork,reuseaddr TCP:127.0.0.1:9223 &
relay=$!

# (POSIX sh has no `wait -n`: poll for the first to end.)
while kill -0 "$chrome" 2>/dev/null && kill -0 "$relay" 2>/dev/null; do
  sleep 0.5
done
if ! kill -0 "$chrome" 2>/dev/null; then
  wait "$chrome"
  status=$?
  kill "$relay" 2>/dev/null
else
  wait "$relay"
  status=$?
  kill "$chrome" 2>/dev/null
fi
exit "$status"
