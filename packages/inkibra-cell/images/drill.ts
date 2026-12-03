// Cloudflare's Images binding on a local fleet of three nodes
// (docs/environments.md, "Images"): a Worker (`photos`) uses it from its
// fetch handler and from a Durable Object, and each node's image helper
// carries it out. Nothing is deployed for it.
//
//   1. HEIC to JPEG, as the web application asks: through the Worker on
//      every node, and from a Durable Object.
//   2. A resize and a draw, to WebP: sizes and pixels as asked.
//   3. An option the helper does not carry out, and bytes that are not an
//      image, reach the Worker as an `ImagesError` with its code.
//   4. Each node has one helper, started by its first request, on a socket
//      only the node reaches.
//   5. A 12-megapixel photograph: how long a resize takes, through the
//      binding.
//
// usage: bun images/drill.ts [--dir DIR] [--out FILE]

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { Fleet, log, ROOT } from '../drills/fleet';
import { NOT_AN_IMAGE, NOT_SUPPORTED } from './plan';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/images' },
    out: { type: 'string', default: '/tmp/inkibra-cell/images.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21240;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = {
  started: new Date().toISOString(),
  sharp: sharp.versions.sharp,
  libvips: sharp.versions.vips,
};
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 700)}`}`,
  );
  if (!ok) failures.push(what);
}
function build(entry: string, out: string): string {
  const file = join(fleet.dir, out);
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, entry),
    '--target',
    'bun',
    '--outfile',
    file,
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr}`);
  return file;
}

const bucket = await fleet.bucket('cell-images', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
  });

const hosts: Record<string, string> = {};
for (const [deployment, bundle] of [
  [
    'photos',
    build('celld-node/__tests__/fixtures/workers/photos.cell.ts', 'photos.js'),
  ],
] as const) {
  const made = await createEnvironment(
    bucket.store,
    FLEET,
    deployment,
    'main',
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment,
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, deployment, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  hosts[deployment] = made.route.hostnames[0] as string;
  results[`${deployment}BundleKiB`] = Math.round(Bun.file(bundle).size / 1024);
}

type Answer = {
  status: number;
  bytes: Uint8Array;
  contentType: string | null;
  info: { format?: string; width?: number; height?: number } | null;
  ms: number;
};
async function send(
  node: number,
  host: string,
  path: string,
  body?: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const started = Date.now();
  for (;;) {
    const sent = performance.now();
    const response = await fetch(
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}${path}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...headers, host },
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(120_000),
      },
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    // An environment that has just arrived on a node is retried.
    if (response.status < 502 || Date.now() - started > 30_000) {
      const info = response.headers.get('x-image-info');
      return {
        status: response.status,
        bytes,
        contentType: response.headers.get('content-type'),
        info: info === null ? null : (JSON.parse(info) as Answer['info']),
        ms: Math.round(performance.now() - sent),
      };
    }
    await Bun.sleep(300);
  }
}
const photos = (
  node: number,
  query: Record<string, string>,
  body: Uint8Array<ArrayBuffer>,
) =>
  send(
    node,
    hosts.photos as string,
    `/convert?${new URLSearchParams(query)}`,
    body,
  );
const json = (answer: Answer) =>
  JSON.parse(new TextDecoder().decode(answer.bytes)) as {
    name?: string;
    code?: number;
    message?: string;
    converted?: number;
  };
const pixel = async (bytes: Uint8Array, x: number, y: number) => {
  const { data, info } = await sharp(bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * 3;
  return [data[at] ?? -1, data[at + 1] ?? -1, data[at + 2] ?? -1];
};

/** The image helpers running for this drill's nodes. */
const helpers = () =>
  Bun.spawnSync(['ps', '-eo', 'args'])
    .stdout.toString()
    .split('\n')
    .filter((line) => line.trimEnd().endsWith('images/helper.ts')).length;
const sockets = () =>
  [0, 1, 2].filter((n) =>
    existsSync(join(fleet.dir, `n${n}-run`, 'images.sock')),
  ).length;

try {
  const before = { helpers: helpers(), sockets: sockets() };
  const heic = await Bun.file(
    join(
      ROOT,
      '../inkibra/recordless.tempo-runtime/__tests__/fixtures/chat-photo.heic',
    ),
  ).bytes();

  // ---- 1: HEIC to JPEG ------------------------------------------------------------
  const converted = await Promise.all(
    [0, 1, 2].map((node) =>
      photos(node, { format: 'image/jpeg', quality: '90' }, heic),
    ),
  );
  const isJpeg = (answer: Answer) =>
    answer.status === 200 &&
    answer.contentType === 'image/jpeg' &&
    answer.bytes[0] === 0xff &&
    answer.bytes[1] === 0xd8 &&
    answer.info?.format === 'image/jpeg' &&
    answer.info.width === 32 &&
    answer.info.height === 24;
  check(
    "1 HEIC to JPEG through the Worker's Images binding, on every node",
    converted.every(isJpeg),
    converted.map((a) => ({
      status: a.status,
      type: a.contentType,
      info: a.info,
      bytes: a.bytes.length,
    })),
  );
  const decoded = await sharp(converted[0]?.bytes ?? new Uint8Array())
    .metadata()
    .catch(() => undefined);
  check(
    "1 the JPEG is one: it decodes to the photograph's size",
    decoded?.format === 'jpeg' && decoded.width === 32 && decoded.height === 24,
    decoded,
  );
  const fromObject = await Promise.all(
    [0, 1].map((node) =>
      photos(node, { via: 'object', format: 'image/jpeg' }, heic),
    ),
  );
  const count = json(await send(2, hosts.photos as string, '/count'));
  check(
    '1 the same from a Durable Object, which records what it converted',
    fromObject.every(isJpeg) && count.converted === 2,
    { answers: fromObject.map((a) => a.status), count },
  );

  // ---- 2: a resize and a draw -------------------------------------------------------
  const red = await sharp({
    create: { width: 300, height: 200, channels: 3, background: '#ff0000' },
  })
    .png()
    .toBuffer();
  const picture = new Uint8Array(
    await sharp({
      create: { width: 600, height: 200, channels: 3, background: '#0000ff' },
    })
      .composite([{ input: red, left: 0, top: 0 }])
      .png()
      .toBuffer(),
  );
  const resized = await photos(
    1,
    {
      format: 'image/webp',
      transform: JSON.stringify({
        width: 200,
        height: 200,
        fit: 'cover',
        gravity: 'right',
      }),
    },
    picture,
  );
  check(
    '2 a cover resize to WebP keeps the side asked for',
    resized.status === 200 &&
      resized.info?.format === 'image/webp' &&
      resized.info.width === 200 &&
      resized.info.height === 200 &&
      (await pixel(resized.bytes, 100, 100)).join() === '0,0,255',
    { status: resized.status, info: resized.info },
  );
  const marked = await photos(2, { format: 'image/png', mark: '1' }, picture);
  // The picture itself, 32 wide (red on its left), drawn 4 from the bottom right: red where the picture is blue.
  const corner =
    marked.status === 200
      ? await pixel(marked.bytes, 600 - 4 - 32 + 4, 200 - 4 - 6)
      : [];
  check(
    '2 an image drawn on another, transformed first, is where it was placed',
    marked.info?.width === 600 &&
      marked.info.height === 200 &&
      corner.join() === '255,0,0' &&
      (await pixel(marked.bytes, 500, 50)).join() === '0,0,255',
    { status: marked.status, info: marked.info, corner },
  );

  // ---- 3: refusals -----------------------------------------------------------------
  const unsupported = await photos(
    0,
    { format: 'image/jpeg', transform: JSON.stringify({ trim: 'border' }) },
    picture,
  );
  const notImage = await photos(
    0,
    { via: 'object', format: 'image/jpeg' },
    new TextEncoder().encode('these bytes are not an image'),
  );
  check(
    '3 an option the helper does not carry out reaches the Worker as an ImagesError',
    unsupported.status === 422 &&
      json(unsupported).name === 'ImagesError' &&
      json(unsupported).code === NOT_SUPPORTED,
    {
      status: unsupported.status,
      body: unsupported.status === 422 ? json(unsupported) : null,
    },
  );
  check(
    "3 bytes that are not an image are refused with Cloudflare's code",
    notImage.status === 422 && json(notImage).code === NOT_AN_IMAGE,
    {
      status: notImage.status,
      body: notImage.status === 422 ? json(notImage) : null,
    },
  );

  // ---- 4: the node's helper ----------------------------------------------------------
  const after = { helpers: helpers(), sockets: sockets() };
  check(
    '4 each node started one image helper, with its first request',
    before.helpers === 0 &&
      before.sockets === 0 &&
      after.helpers === 3 &&
      after.sockets === 3,
    { before, after },
  );

  // ---- 5: a photograph ------------------------------------------------------------------
  // 12 megapixels of noise over a gradient: about what a camera's JPEG weighs.
  const noise = await sharp({
    create: {
      width: 4032,
      height: 3024,
      channels: 3,
      background: '#808080',
      noise: { type: 'gaussian', mean: 128, sigma: 20 },
    },
  })
    .jpeg({ quality: 82 })
    .toBuffer();
  const photograph = new Uint8Array(noise);
  const times: number[] = [];
  let last: Answer | undefined;
  for (let n = 0; n < 5; n++) {
    last = await photos(
      n,
      {
        format: 'image/jpeg',
        quality: '85',
        transform: JSON.stringify({ width: 1600 }),
      },
      photograph,
    );
    times.push(last.ms);
  }
  times.sort((a, b) => a - b);
  check(
    '5 a 12-megapixel photograph is resized through the binding',
    last?.status === 200 &&
      last.info?.width === 1600 &&
      last.info.height === 1200,
    { status: last?.status, info: last?.info },
  );
  results.photograph = {
    megapixels: 12.2,
    inputMiB: Math.round((photograph.length / 1024 / 1024) * 10) / 10,
    outputKiB: Math.round((last?.bytes.length ?? 0) / 1024),
    resizeMs: { median: times[2], slowest: times[4] },
  };
  log(`photograph: ${JSON.stringify(results.photograph)}`);
  results.heicMs = converted.map((a) => a.ms);
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'images: all checks passed'
    : `images: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
