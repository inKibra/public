// A release's container images (docs/environments.md, "Containers"). A
// cell type names its image as a Dockerfile's path or an image reference;
// the deploy builds or pulls it with the Docker (or Podman) CLI, saves it
// by its ID (a tar that sets no name), names it by its config digest
// (`celld-image:<digest>`), and puts it in the fleet's bucket. A node loads
// it the first time a cell of that type starts a container, after checking
// the tar holds that image, and tags it itself. A node never talks to a
// registry.
//
// The content reference and the bucket key are celld's own
// (`crates/celld/container.rs`, `deploy.rs`): an image is saved once for
// every deployment that uses it.

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { Manifest } from './manifest';
import type { Store } from './store';

const engineCli = () => process.env.CELL_CONTAINER_CLI ?? 'docker';

function engine(args: string[], what: string): string {
  const done = Bun.spawnSync([engineCli(), ...args], {
    stdin: 'ignore',
    stderr: 'pipe',
  });
  if (done.exitCode !== 0)
    throw new Error(
      `${what} failed (is a Docker or Podman CLI on PATH?):\n${done.stderr.toString().trim().slice(-2000)}`,
    );
  return done.stdout.toString().trim();
}

/** A reference a release may name: `celld-image:` and the image's config digest. */
export const IMAGE_REFERENCE = /^celld-image:[0-9a-f]{64}$/u;

/**
 * The entries of a tar: their paths (PAX `path` and GNU long names applied,
 * as Docker's loader reads them) and where their bodies are.
 */
export function tarEntries(
  tar: Uint8Array,
): Map<string, { offset: number; size: number; kind: number }> {
  const entries = new Map<
    string,
    { offset: number; size: number; kind: number }
  >();
  const text = (from: number, length: number) => {
    const raw = tar.subarray(from, from + length);
    const end = raw.indexOf(0);
    return new TextDecoder().decode(end === -1 ? raw : raw.subarray(0, end));
  };
  let at = 0;
  let pending: string | undefined;
  while (
    at + 512 <= tar.length &&
    tar.subarray(at, at + 512).some((byte) => byte !== 0)
  ) {
    const size = Number.parseInt(text(at + 124, 12).trim() || '0', 8);
    const kind = tar[at + 156] as number;
    const body = at + 512;
    at = body + Math.ceil(size / 512) * 512;
    if (kind === 0x4c) {
      pending = text(body, size);
      continue;
    }
    if (kind === 0x78) {
      for (const record of new TextDecoder()
        .decode(tar.subarray(body, body + size))
        .split('\n')) {
        const path = /^\d+ path=(.*)$/u.exec(record);
        if (path !== null) pending = path[1];
      }
      continue;
    }
    const prefix = text(body - 512 + 345, 155);
    const name = text(body - 512, 100);
    const path = pending ?? (prefix === '' ? name : `${prefix}/${name}`);
    pending = undefined;
    entries.set(path.replace(/\/$/u, ''), { offset: body, size, kind });
  }
  return entries;
}

/** The config digest of a tar `docker save <id>` wrote: its one image's config, checked against its bytes. */
export function tarConfigDigest(tar: Uint8Array): string {
  const entries = tarEntries(tar);
  const read = (path: string) => {
    const entry = entries.get(path);
    if (entry === undefined) throw new Error(`the image's tar has no ${path}`);
    return tar.subarray(entry.offset, entry.offset + entry.size);
  };
  const manifest = JSON.parse(
    new TextDecoder().decode(read('manifest.json')),
  ) as {
    Config: string;
    RepoTags?: string[] | null;
  }[];
  if (manifest.length !== 1)
    throw new Error("the image's tar must hold exactly one image");
  const config = (manifest[0] as { Config: string }).Config;
  const digest = config
    .replace(/^blobs\/sha256\//u, '')
    .replace(/\.json$/u, '');
  if (createHash('sha256').update(read(config)).digest('hex') !== digest)
    throw new Error("the image's config does not hash to its name");
  return digest;
}

/**
 * Builds (a Dockerfile under `root`) or pulls (a reference) `image`, saves
 * it by its ID (a tar that sets no name: a node tags the image itself once
 * it has checked the tar), and names it by its config digest.
 */
function resolveImage(
  root: string,
  image: string,
  platform: string | undefined,
): { reference: string; tar: Uint8Array } {
  const path = isAbsolute(image) ? image : join(root, image);
  const dockerfile = existsSync(path) && statSync(path).isFile();
  const platformArgs = platform === undefined ? [] : ['--platform', platform];
  let id: string;
  if (dockerfile)
    id = engine(
      ['build', '-q', ...platformArgs, '-f', path, dirname(path)],
      `build container image ${image}`,
    );
  else {
    const inspect = ['image', 'inspect', '--format', '{{.Id}}', image];
    const held =
      platform === undefined &&
      Bun.spawnSync([engineCli(), ...inspect], { stderr: 'ignore' })
        .exitCode === 0;
    if (!held)
      engine(['pull', ...platformArgs, image], `pull container image ${image}`);
    id = engine(inspect, `inspect container image ${image}`);
  }
  const saved = Bun.spawnSync([engineCli(), 'save', id], {
    stdin: 'ignore',
    stderr: 'pipe',
    maxBuffer: 8 * 1024 * 1024 * 1024,
  });
  if (saved.exitCode !== 0)
    throw new Error(
      `save container image ${image} failed:\n${saved.stderr.toString().trim().slice(-2000)}`,
    );
  const tar = new Uint8Array(saved.stdout);
  return { reference: `celld-image:${tarConfigDigest(tar)}`, tar };
}

/** Saves the image under its content key unless it is there. */
async function saveImage(
  store: Store,
  prefix: string,
  reference: string,
  tar: Uint8Array,
): Promise<{ key: string; saved: boolean; bytes?: number }> {
  if (!IMAGE_REFERENCE.test(reference))
    throw new Error(
      `container image ${reference} is not celld-image:<its config digest>`,
    );
  const key = `${prefix}deploy/images/${reference.slice('celld-image:'.length)}.tar`;
  if (await store.has(key)) return { key, saved: false };
  await store.put(key, tar);
  return { key, saved: true, bytes: tar.length };
}

/**
 * Where a hosted fleet's nodes keep their cells, and so read container
 * images, in the fleet's bucket: `fleets/<fleet>/` (each node runs
 * `celld --bucket <store>/fleets/<fleet>`: gcp/startup.sh, aws/startup.sh).
 */
export const fleetCellsPrefix = (fleet: string): string => `fleets/${fleet}/`;

export type ContainerImages = {
  /** Where the fleet's nodes read images: their bucket, and its prefix there (`fleets/<fleet>/` on a hosted fleet). */
  store: Store;
  prefix?: string;
  /** What a Dockerfile's path is relative to (default: the working directory). */
  root?: string;
  /** The nodes' platform (`linux/amd64`), when it is not this machine's. */
  platform?: string;
};

/**
 * The manifest with each container's image resolved to its content
 * reference, the images saved, and the release named for them too.
 * A manifest that declares no container is returned as it is.
 */
export async function resolveContainers(
  manifest: Manifest,
  images: ContainerImages | undefined,
): Promise<{
  manifest: Manifest;
  images: { cell: string; reference: string; key: string; saved: boolean }[];
}> {
  const declared = Object.entries(manifest.cells).filter(
    ([, cell]) => cell.container !== undefined,
  );
  if (declared.length === 0) return { manifest, images: [] };
  if (images === undefined)
    throw new Error(
      'this release declares containers: the deploy needs the bucket the nodes read images from',
    );
  const prefix = images.prefix ?? '';
  const cells = { ...manifest.cells };
  const saved: {
    cell: string;
    reference: string;
    key: string;
    saved: boolean;
  }[] = [];
  for (const [id, cell] of declared) {
    const container = cell.container as NonNullable<typeof cell.container>;
    const { reference, tar } = resolveImage(
      images.root ?? process.cwd(),
      container.image,
      images.platform,
    );
    saved.push({
      cell: id,
      reference,
      ...(await saveImage(images.store, prefix, reference, tar)),
    });
    cells[id] = { ...cell, container: { ...container, image: reference } };
  }
  const release = createHash('sha256')
    .update(manifest.release)
    .update(
      saved
        .map((image) => image.reference)
        .sort()
        .join('\n'),
    )
    .digest('hex')
    .slice(0, 32);
  return {
    manifest: { ...manifest, release, cells },
    images: saved,
  };
}
