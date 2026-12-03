#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const manifestPath = path.join(
  pluginRoot,
  'apple-extension',
  'upstream',
  'VoltraSourceManifest.json',
);
const pluginSwiftRoot = path.join(
  pluginRoot,
  'apple-extension',
  'upstream',
  'voltra',
  'ios',
);
const expectedIdentity = {
  package: '@use-voltra/ios-client',
  version: '2.1.1',
  commit: 'e060701f167dd82fa2fc075e55252a622396026d',
};

function fail(message) {
  throw new Error(message);
}
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function sha512(bytes) {
  return createHash('sha512').update(bytes).digest('hex');
}
function integritySha512(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}
function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (result.status !== 0)
    fail(
      `${command} ${args.join(' ')} failed\n${result.stdout}${result.stderr}`,
    );
  return `${result.stdout}${result.stderr}`;
}
async function listSwiftFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory())
      files.push(...(await listSwiftFiles(absolute, base)));
    else if (entry.name.endsWith('.swift'))
      files.push(path.relative(base, absolute).replaceAll(path.sep, '/'));
  }
  return files.sort();
}
function parseTar(buffer) {
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const name = buffer
      .subarray(offset, offset + 100)
      .toString('utf8')
      .replace(/\0.*$/, '');
    if (!name) break;
    const sizeOctal = buffer
      .subarray(offset + 124, offset + 136)
      .toString('utf8')
      .replace(/\0.*$/, '')
      .trim();
    const size = Number.parseInt(sizeOctal || '0', 8);
    const contentStart = offset + 512;
    files.set(name, buffer.subarray(contentStart, contentStart + size));
    offset = contentStart + Math.ceil(size / 512) * 512;
  }
  return files;
}
function derivePodspecGlobs(podspec) {
  const match = podspec.match(/s\.source_files\s*=\s*\[([\s\S]*?)\]/);
  if (!match) fail('VoltraWidget.podspec missing s.source_files');
  return [
    ...match[1].matchAll(/"(?:ios\/)?([^"]+\.swift|[^"]+\*\*\/\*\.swift)"/g),
  ].map((glob) => glob[1]);
}
function matchesGlob(relativePath, glob) {
  if (glob === relativePath) return true;
  if (glob.endsWith('/**/*.swift'))
    return (
      relativePath.startsWith(glob.slice(0, -'**/*.swift'.length)) &&
      relativePath.endsWith('.swift')
    );
  if (glob.endsWith('*.swift'))
    return (
      relativePath.startsWith(glob.slice(0, -'*.swift'.length)) &&
      relativePath.endsWith('.swift')
    );
  return false;
}
function rejectForbiddenSelectedPaths(files) {
  const forbidden = files.filter((file) =>
    /(^|\/)(react|react-native|rn|expo|app)(\/|$)/i.test(file),
  );
  if (forbidden.length > 0)
    fail(
      `Podspec selected forbidden RN/Expo/app paths: ${forbidden.join(',')}`,
    );
}
async function verifyRoot(label, root, selectedUpstream) {
  const files = await listSwiftFiles(root);
  const expected = [...selectedUpstream.keys()].sort();
  const missing = expected.filter((file) => !files.includes(file));
  const extras = files.filter((file) => !selectedUpstream.has(file));
  if (files.length !== 98 || missing.length > 0 || extras.length > 0)
    fail(
      `${label} Swift set mismatch: count=${files.length}, missing=${missing.join(',') || 'none'}, extras=${extras.join(',') || 'none'}`,
    );
  const changed = [];
  for (const file of expected)
    if (
      sha256(await readFile(path.join(root, file))) !==
      sha256(selectedUpstream.get(file))
    )
      changed.push(file);
  if (changed.length > 0)
    fail(
      `${label} bytes differ from verified upstream tarball: ${changed.join(',')}`,
    );
  return root;
}

async function acquireVerifiedUpstream(manifest) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'voltra-upstream-'));
  try {
    const output = run(
      'npm',
      ['pack', `${expectedIdentity.package}@${expectedIdentity.version}`],
      tmp,
    );
    const tgz = output.match(/(^|\n)([A-Za-z0-9_.-]+\.tgz)(\n|$)/)?.[2];
    if (!tgz) fail('npm pack did not produce tgz');
    const tarball = await readFile(path.join(tmp, tgz));
    if (sha512(tarball) !== manifest.voltra.tarballSha512)
      fail('Downloaded Voltra tarball sha512 does not match manifest');
    if (integritySha512(tarball) !== manifest.voltra.tarballIntegrity)
      fail('Downloaded Voltra tarball integrity does not match manifest');
    const tarFiles = parseTar(gunzipSync(tarball));
    const packageJson = JSON.parse(
      tarFiles.get('package/package.json')?.toString('utf8') ?? '{}',
    );
    if (
      packageJson.name !== expectedIdentity.package ||
      packageJson.version !== expectedIdentity.version
    )
      fail('Downloaded package identity mismatch');
    const podspec = tarFiles
      .get('package/ios/VoltraWidget.podspec')
      ?.toString('utf8');
    if (!podspec) fail('Downloaded package missing ios/VoltraWidget.podspec');
    const globs = derivePodspecGlobs(podspec);
    const selected = new Map();
    for (const [tarPath, bytes] of tarFiles) {
      if (!tarPath.startsWith('package/ios/') || !tarPath.endsWith('.swift'))
        continue;
      const relative = tarPath.slice('package/ios/'.length);
      if (globs.some((glob) => matchesGlob(relative, glob)))
        selected.set(relative, bytes);
    }
    rejectForbiddenSelectedPaths([...selected.keys()]);
    if (selected.size !== 98)
      fail(
        `Verified upstream podspec selected ${selected.size} Swift files, expected 98`,
      );
    return {
      selected,
      source: `${expectedIdentity.package}@${expectedIdentity.version}`,
      integrity: manifest.voltra.tarballIntegrity,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (
    manifest.voltra.package !== expectedIdentity.package ||
    manifest.voltra.version !== expectedIdentity.version ||
    manifest.voltra.commit !== expectedIdentity.commit
  )
    fail('Voltra manifest identity changed');
  const upstream = await acquireVerifiedUpstream(manifest);
  const manifestFiles = new Map(
    manifest.files.map((file) => [file.path, file]),
  );
  if (manifestFiles.size !== 98)
    fail(
      `Manifest file list must contain exactly 98 Swift files, got ${manifestFiles.size}`,
    );
  for (const [file, bytes] of upstream.selected) {
    const metadata = manifestFiles.get(file);
    if (!metadata)
      fail(`Manifest missing verified upstream selected file ${file}`);
    if (metadata.sha256 !== sha256(bytes))
      fail(`Manifest sha256 differs from verified upstream for ${file}`);
  }
  const roots = [
    await verifyRoot('plugin authority', pluginSwiftRoot, upstream.selected),
  ];
  const consumerRoot = process.argv[2] ? path.resolve(process.argv[2]) : null;
  if (consumerRoot)
    roots.push(
      await verifyRoot(
        'generated consumer copy',
        path.join(consumerRoot, 'src-tauri', 'apple', 'voltra', 'ios'),
        upstream.selected,
      ),
    );
  console.log(
    `Voltra source verified from ${upstream.source} (${upstream.integrity}): exactly 98 podspec-selected Swift files byte-match across verified upstream tarball | ${roots.join(' | ')}`,
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
