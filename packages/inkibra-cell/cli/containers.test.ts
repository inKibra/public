// A deploy names an image by its config digest, read from the tar `docker
// save <id>` wrote and checked against the config's bytes (cli/containers.ts).

import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { IMAGE_REFERENCE, tarConfigDigest, tarEntries } from './containers';

/** One tar entry: a ustar header and its body, padded. */
function entry(name: string, body: Uint8Array, kind = '0'): Uint8Array {
  const header = new Uint8Array(512);
  const put = (at: number, text: string) =>
    header.set(new TextEncoder().encode(text), at);
  put(0, name.slice(0, 100));
  put(100, '0000644');
  put(124, body.length.toString(8).padStart(11, '0'));
  put(156, kind);
  put(257, 'ustar');
  const padded = new Uint8Array(512 + Math.ceil(body.length / 512) * 512);
  padded.set(header);
  padded.set(body, 512);
  return padded;
}

function tar(...entries: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(
    entries.reduce((total, part) => total + part.length, 1024),
  );
  let at = 0;
  for (const part of entries) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const text = (value: string) => new TextEncoder().encode(value);
const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

describe('image tars', () => {
  const config = text('{"config":{"Env":["A=1"]}}');
  const digest = sha(config);
  const manifest = text(
    JSON.stringify([
      { Config: `blobs/sha256/${digest}`, RepoTags: null, Layers: [] },
    ]),
  );

  test("an image is named by its config's digest", () => {
    const saved = tar(
      entry(`blobs/sha256/${digest}`, config),
      entry('manifest.json', manifest),
    );
    expect(tarConfigDigest(saved)).toBe(digest);
    expect(IMAGE_REFERENCE.test(`celld-image:${digest}`)).toBe(true);
    expect(IMAGE_REFERENCE.test('alpine:3.20')).toBe(false);
    expect(IMAGE_REFERENCE.test('celld-fence:0123456789ab')).toBe(false);
  });

  test('a config that is not its digest is refused', () => {
    const saved = tar(
      entry(`blobs/sha256/${digest}`, text('{}')),
      entry('manifest.json', manifest),
    );
    expect(() => tarConfigDigest(saved)).toThrow(/does not hash/);
  });

  test('a PAX path names the entry after it, as Docker reads it', () => {
    const record = (length: number) => `${length} path=manifest.json\n`;
    let length = record(0).length;
    while (record(length).length !== length) length = record(length).length;
    const saved = tar(
      entry(`blobs/sha256/${digest}`, config),
      entry('PaxHeaders/x', text(record(length)), 'x'),
      entry('innocent', manifest),
    );
    expect([...tarEntries(saved).keys()]).toContain('manifest.json');
    expect(tarConfigDigest(saved)).toBe(digest);
  });
});
