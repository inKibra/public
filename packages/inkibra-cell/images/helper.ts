// The node's image helper: the process behind the Images binding
// (cloudflare/images.ts). A node starts one, with the first request any of
// its environments makes, and it leaves when it has been idle; the image
// work (engine.ts: libvips, and libheif for HEIC) happens here, in no
// cell's and no Worker's memory.
//
//   POST /info   an image's bytes                      -> its type and size
//   POST /run    multipart: `request` (plan.ts) and    -> the output's bytes
//                the images, `image0`, `image1`, ...
//
// A refusal is `422 { code, message }`.
//
// It listens on a socket in the node's run directory, which only the node
// reaches: requests arrive from the node, on behalf of the code it runs.
//
// env: CELL_IMAGES_SOCKET

import { rmSync } from 'node:fs';
import { ImagesRefusal, info, run } from './engine';
import type { RunRequest } from './plan';

const socket = process.env.CELL_IMAGES_SOCKET;
if (socket === undefined) throw new Error('CELL_IMAGES_SOCKET is required');
/** What one request may hold. */
const MAX_BYTES = 64 * 1024 * 1024;
/** How long the helper stays with nothing to do. */
const IDLE_MS = 5 * 60_000;

const refuse = (status: number, message: string) =>
  Response.json({ code: status, message }, { status });
let busy = 0;
let last = Date.now();

async function handle(request: Request): Promise<Response> {
  if (request.method !== 'POST') return refuse(405, 'POST');
  const path = new URL(request.url).pathname;
  busy += 1;
  try {
    if (path === '/info')
      return Response.json(
        await info(new Uint8Array(await request.arrayBuffer())),
      );
    if (path === '/run') {
      const form = await request.formData();
      const plan = form.get('request');
      if (typeof plan !== 'string')
        return refuse(400, 'a run needs its request');
      const images: Uint8Array[] = [];
      for (let n = 0; ; n++) {
        const image = form.get(`image${n}`);
        if (!(image instanceof Blob)) break;
        images.push(new Uint8Array(await image.arrayBuffer()));
      }
      const done = await run(JSON.parse(plan) as RunRequest, images);
      return new Response(done.bytes, {
        headers: { 'content-type': done.contentType },
      });
    }
    return refuse(404, 'no such operation');
  } catch (error) {
    if (error instanceof ImagesRefusal)
      return Response.json(error.refusal(), { status: 422 });
    console.error('images:', error);
    return refuse(500, 'the image helper failed');
  } finally {
    busy -= 1;
    last = Date.now();
  }
}

rmSync(socket, { force: true });
const server = Bun.serve({
  unix: socket,
  maxRequestBodySize: MAX_BYTES,
  fetch: handle,
});
const leave = () => {
  void server.stop(true);
  rmSync(socket, { force: true });
  process.exit(0);
};
// It leaves when idle, and with the node (whose child it is).
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent || (busy === 0 && Date.now() - last > IDLE_MS))
    leave();
}, 5000);
process.on('SIGTERM', leave);
