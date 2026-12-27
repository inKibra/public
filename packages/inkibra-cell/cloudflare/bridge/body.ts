// Bodies of requests the internet makes (and of what they lead to), read up
// to a limit: a Worker's server takes 500 MB from anyone, and nothing is
// known of a request until its signature over the whole body was checked.
// Runs in a Cloudflare Worker, in Bun and in Node, as signature.ts does.

/** The largest message a bridge carries: SES's own limit (Email Routing's is 25 MiB). */
export const MAX_MESSAGE_BYTES = 40 * 1024 * 1024;
/**
 * The largest queue batch: a hundred messages of 128 KiB, Cloudflare's limits,
 * with every character of theirs escaped (`\u0000`), and what names them.
 */
export const MAX_BATCH_BYTES = 80 * 1024 * 1024;

/** The whole body, or null when it is longer than `limit` bytes (the rest is not read). */
export async function boundedBytes(
  from: Request | Response,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(from.headers.get('content-length') ?? 0) > limit) {
    await from.body?.cancel();
    return null;
  }
  if (from.body === null) return new Uint8Array();
  const reader = from.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.byteLength;
  }
  return whole;
}
