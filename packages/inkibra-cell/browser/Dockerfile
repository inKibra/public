# The browser a Browser Run session runs (docs/environments.md, "Browser"):
# Chrome for Testing, pinned to the build Cloudflare's Browser Run reports
# (Browser.getVersion: Chrome/152.0.7977.64), in new headless mode, with
# its DevTools endpoint on port 9222.
#
# Chrome only listens on loopback in this mode, so socat carries port 9222
# to it. The container ends when Chrome does: its session cell sees the
# exit (`monitor()`) and closes the session as Chromium crashed.
FROM debian:bookworm-slim

ARG CHROME_VERSION=152.0.7977.64

RUN set -eux; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates curl unzip socat \
    fonts-liberation fonts-noto-color-emoji fonts-noto-cjk tini; \
  curl -fsSL -o /tmp/chrome.zip \
    "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip"; \
  unzip -q /tmp/chrome.zip -d /opt; \
  rm /tmp/chrome.zip; \
  # The libraries Chrome links, as Chrome for Testing lists them.
  sed -e 's/ *(.*)//' -e 's/ *|.*//' /opt/chrome-linux64/deb.deps \
    | grep -v '^$' | xargs apt-get install -y --no-install-recommends; \
  rm -rf /var/lib/apt/lists/*; \
  useradd --create-home --uid 1000 chrome

COPY --chmod=755 entrypoint.sh /entrypoint.sh
USER chrome
EXPOSE 9222
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
