// OTA manifest URL normalization — framework-owned so every producer of an OTA
// manifest (the deploy-time alias build and each app's dev-time runtime handler)
// rewrites asset URLs identically.
//
// The native OTA plugin caches every asset by its resolved local path and
// rejects a manifest where two *different* URL strings map to the same cache
// path ("Duplicate OTA asset cache path"). A single-file bundle lists the same
// file in `entryUrl` and `outputs[0]`, so ALL asset URLs must be rewritten to
// the same absolute form; rewriting only some (e.g. `entryUrl` but not
// `outputs`) produces that collision.
//
// Typed structurally rather than against `ClientBundleInfo` so it also accepts
// the deploy build's looser manifest (which still carries a legacy top-level
// `url`). Fields not listed here are preserved verbatim by the spreads.

export type OtaAssetManifest = {
  entryUrl?: string;
  url?: string;
  cssUrl?: string;
  chunks?: Array<{ url: string }>;
  outputs?: Array<{ url: string }>;
  chunkMap?: Record<string, string>;
} & Record<string, unknown>;

function toAbsoluteUrl(baseUrl: string, maybeUrl: string): string {
  if (maybeUrl.startsWith('http://') || maybeUrl.startsWith('https://')) {
    return maybeUrl;
  }
  return new URL(maybeUrl, baseUrl).toString();
}

export function withAbsoluteAssetUrls(
  manifest: OtaAssetManifest,
  baseUrl: string,
): OtaAssetManifest {
  const next: OtaAssetManifest = { ...manifest };

  if (manifest.entryUrl) {
    next.entryUrl = toAbsoluteUrl(baseUrl, manifest.entryUrl);
  }
  if (manifest.url) {
    next.url = toAbsoluteUrl(baseUrl, manifest.url);
  }
  if (manifest.cssUrl) {
    next.cssUrl = toAbsoluteUrl(baseUrl, manifest.cssUrl);
  }
  if (manifest.chunks) {
    next.chunks = manifest.chunks.map((chunk) => ({
      ...chunk,
      url: toAbsoluteUrl(baseUrl, chunk.url),
    }));
  }
  if (manifest.outputs) {
    next.outputs = manifest.outputs.map((output) => ({
      ...output,
      url: toAbsoluteUrl(baseUrl, output.url),
    }));
  }
  if (manifest.chunkMap) {
    next.chunkMap = Object.fromEntries(
      Object.entries(manifest.chunkMap).map(([key, value]) => [
        key,
        toAbsoluteUrl(baseUrl, value),
      ]),
    );
  }

  return next;
}
