// `readFile()`'s content type: by extension for the types Cloudflare names,
// otherwise UTF-8 text unless the bytes say binary (a NUL, or invalid UTF-8,
// in the first 8 KiB).

const KNOWN: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

export function contentType(path: string, bytes: Uint8Array): string {
  const extension = /\.[^./]+$/.exec(path.toLowerCase())?.[0];
  if (extension !== undefined && KNOWN[extension] !== undefined)
    return KNOWN[extension];
  const sample = bytes.subarray(0, 8192);
  if (sample.includes(0)) return 'application/octet-stream';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample, {
      stream: sample.length < bytes.length,
    });
    return 'text/plain;charset=utf-8';
  } catch {
    return 'application/octet-stream';
  }
}
