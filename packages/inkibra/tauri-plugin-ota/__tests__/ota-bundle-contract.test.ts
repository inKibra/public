import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const pluginRoot = join(import.meta.dir, '..');
const libSource = readFileSync(join(pluginRoot, 'src/lib.rs'), 'utf8');
function sourceBetween(startNeedle: string, endNeedle: string): string {
  const start = libSource.indexOf(startNeedle);
  const end = libSource.indexOf(endNeedle, start + startNeedle.length);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return libSource.slice(start, end);
}

describe('OTA bundle local asset contract', () => {
  test('fresh extraction rewrites entry chunks outputs chunk map and css to ota bundle URLs', () => {
    const downloadBundleAssets = sourceBetween(
      'async fn download_bundle_assets',
      'fn resolve_asset_url',
    );

    // Every downloaded asset is served through the bundle's ota:// protocol
    // (CacheRelativePath::to_ota_url, unit-tested in path_mapping.rs).
    expect(downloadBundleAssets).toContain(
      'local_manifest.entry_url = entry_url_string.clone()',
    );
    expect(downloadBundleAssets).toContain(
      'chunk.url = chunk_relative_path.to_ota_url(&bundle_identity)',
    );
    expect(downloadBundleAssets).toContain(
      'output.url = output_relative_path.to_ota_url(&bundle_identity)',
    );
    expect(downloadBundleAssets).toContain(
      '*value = chunk_relative_path.to_ota_url(&bundle_identity)',
    );
    expect(downloadBundleAssets).toContain(
      'local_manifest.css_url = Some(css_relative_path.to_ota_url(&bundle_identity))',
    );
    // No remote asset URL survives into the local manifest.
    expect(downloadBundleAssets).not.toContain(
      'chunk.url = chunk_url.to_string()',
    );
    expect(downloadBundleAssets).not.toContain(
      'local_manifest.css_url = Some(resolved_css_url.to_string())',
    );
  });

  test('cache hits and fallback normalize legacy relative manifests before returning them', () => {
    const prepareBundleInner = sourceBetween(
      'async fn prepare_bundle_inner',
      'fn bundle_error_with_fallback',
    );
    const fallbackBranch = sourceBetween(
      'fn bundle_error_with_fallback',
      'async fn fetch_bundle_manifest',
    );
    const normalizeHelper = sourceBetween(
      'fn normalize_cached_bundle_manifest',
      'fn resolve_asset_url',
    );

    expect(prepareBundleInner).toContain(
      'self.normalize_cached_bundle_manifest(&bundle_id, local_manifest)',
    );
    expect(fallbackBranch).toContain(
      'self.normalize_cached_bundle_manifest(&version, manifest)',
    );
    expect(normalizeHelper).toContain('manifest.entry_url =');
    expect(normalizeHelper).toContain(
      'for chunk in manifest.chunks.iter_mut()',
    );
    expect(normalizeHelper).toContain('chunk_map.values_mut()');
    expect(normalizeHelper).toContain(
      'if let Some(css_url) = manifest.css_url.as_mut()',
    );
    expect(normalizeHelper).toContain('path.is_absolute()');
    expect(normalizeHelper).toContain(
      'canonical_local_path.starts_with(&canonical_version_dir)',
    );
  });
});
