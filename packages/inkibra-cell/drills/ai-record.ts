// Records Cloudflare's `AI` binding for each task GitSpace uses: deploys
// fixtures/ai/recorder.worker.ts as `cell-conf-ai` (token in
// $CELL_SECRETS_DIR/cf.token; Workers AI is billed to the account), runs
// every case and a Nova-3 stream, writes fixtures/ai/cloudflare.json and
// deletes the Worker. Cell's AI providers are tested against these shapes
// (cloudflare/ai/*.test.ts).
//
// usage: bun drills/ai-record.ts [--keep] [--only case,case]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    keep: { type: 'boolean', default: false },
    only: { type: 'string' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/ai-record' },
  },
});
const ACCOUNT = '2ed07d2f77ecb2aa43ca99a9c970597c';
const SCRIPT = 'cell-conf-ai';
const FIXTURE = join(ROOT, 'drills/fixtures/ai');
const RECORDED = join(FIXTURE, 'cloudflare.json');
const dir = values.dir as string;
mkdirSync(dir, { recursive: true });

const token = readFileSync(
  `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
  'utf8',
).trim();
const api = (path: string, init?: RequestInit) =>
  fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init?.headers as Record<string, string>),
    },
  }).then(async (response) => {
    const body = (await response.json()) as {
      success: boolean;
      errors: unknown;
      result: unknown;
    };
    if (!body.success)
      throw new Error(`${path}: ${JSON.stringify(body.errors)}`);
    return body.result;
  });

/** A one-page PDF with a text layer. */
function samplePdf(): Uint8Array {
  const text = 'BT /F1 18 Tf 72 720 Td (Cell converts this PDF.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

const built = await Bun.build({
  entrypoints: [join(FIXTURE, 'recorder.worker.ts')],
  target: 'browser',
  format: 'esm',
});
if (!built.success) throw new Error(built.logs.join('\n'));
const form = new FormData();
form.append(
  'metadata',
  JSON.stringify({
    main_module: 'worker.js',
    compatibility_date: '2026-08-27',
    compatibility_flags: ['nodejs_compat'],
    bindings: [{ type: 'ai', name: 'AI' }],
  }),
);
form.append(
  'worker.js',
  new Blob([await built.outputs[0]!.text()], {
    type: 'application/javascript+module',
  }),
  'worker.js',
);
await api(`/workers/scripts/${SCRIPT}`, { method: 'PUT', body: form });
await api(`/workers/scripts/${SCRIPT}/subdomain`, {
  method: 'POST',
  body: JSON.stringify({ enabled: true }),
  headers: { 'content-type': 'application/json' },
});
const url = `https://${SCRIPT}.inkibra.workers.dev`;
for (let attempt = 0; attempt < 60; attempt++) {
  const response = await fetch(`${url}/run/none`).catch(() => undefined);
  if ((await response?.text()) === 'no such case') break;
  await Bun.sleep(2000);
}

const recorded: Record<string, unknown> =
  values.only === undefined ? {} : JSON.parse(readFileSync(RECORDED, 'utf8'));
const run = async (name: string, body: unknown = {}) => {
  const response = await fetch(`${url}/run/${name}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { status: response.status, text: text.slice(0, 500) };
  }
};
const wanted = (name: string) =>
  values.only === undefined ||
  (values.only as string).split(',').includes(name);

/**
 * The speech as 16 kHz mono linear16 (what Nova-3 hears, and drills/fixtures/ai/speech.pcm). ffmpeg missing, failing or
 * answering nothing stops the recording: an empty fixture would let the dictation checks pass without audio.
 */
function speechPcm(mp3: string): Buffer {
  let converted: ReturnType<typeof Bun.spawnSync>;
  try {
    converted = Bun.spawnSync([
      'ffmpeg',
      '-loglevel',
      'error',
      '-i',
      mp3,
      '-f',
      's16le',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-',
    ]);
  } catch (error) {
    throw new Error(
      `ffmpeg is needed to make speech.pcm from speech.mp3: ${String(error)}`,
    );
  }
  const pcm = Buffer.from(converted.stdout ?? new Uint8Array());
  if (converted.exitCode !== 0 || pcm.length === 0)
    throw new Error(
      `ffmpeg made no audio from ${mp3} (exit ${converted.exitCode}): ${String(converted.stderr ?? '').slice(0, 500)}`,
    );
  return pcm;
}

try {
  // Speech first: its audio is what the transcription cases hear.
  const audio = (await run('auraAudio')) as { value?: { mp3: string } };
  const mp3 = Buffer.from(audio.value?.mp3 ?? '', 'base64');
  if (mp3.length === 0)
    throw new Error(
      `Aura-2 answered no audio: ${JSON.stringify(audio).slice(0, 300)}`,
    );
  writeFileSync(join(dir, 'speech.mp3'), mp3);
  writeFileSync(join(FIXTURE, 'speech.mp3'), mp3);
  const inputs: Record<string, unknown> = {
    whisper: { audio: mp3.toString('base64') },
    whisperRaw: { audio: mp3.toString('base64') },
    toMarkdownPdf: { pdf: Buffer.from(samplePdf()).toString('base64') },
  };
  for (const name of [
    'surface',
    'aura',
    'auraPlain',
    'whisper',
    'whisperRaw',
    'flux1',
    'flux2',
    'clefFlash',
    'clef',
    'jev',
    'jevBare',
    'jevLatest',
    'clefBad',
    'unknownModel',
    'badInput',
    'textGeneration',
    'textStream',
    'toMarkdownHtml',
    'toMarkdownSingle',
    'toMarkdownPdf',
    'toMarkdownBad',
    'toMarkdownSupported',
    'modelsTts',
    'modelsSearch',
    'modelsPage',
    'websearch',
    'websearchExa',
    'websearchBadGateway',
  ]) {
    if (!wanted(name)) continue;
    recorded[name] = await run(name, inputs[name]);
    log(`${name}: ${JSON.stringify(recorded[name]).slice(0, 160)}`);
  }
  if (wanted('novaStream')) {
    const pcm = speechPcm(join(dir, 'speech.mp3'));
    recorded.novaStream = await run('novaStream', {
      pcm: Buffer.from(pcm).toString('base64'),
    });
    log(`novaStream: ${JSON.stringify(recorded.novaStream).slice(0, 300)}`);
  }
  if (wanted('nova')) {
    // Nova-3's stream: the speech as 16 kHz linear16, in 100 ms frames, then Finalize and CloseStream.
    const pcm = speechPcm(join(dir, 'speech.mp3'));
    writeFileSync(join(FIXTURE, 'speech.pcm'), pcm);
    const messages: unknown[] = [];
    let closed: unknown = null;
    const socket = new WebSocket(`${url.replace('https:', 'wss:')}/nova`);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('nova did not open'));
    });
    socket.onmessage = (event) => messages.push(JSON.parse(String(event.data)));
    socket.onclose = (event) => {
      closed = { code: event.code, reason: event.reason };
    };
    for (let offset = 0; offset < pcm.length; offset += 3200) {
      socket.send(new Uint8Array(pcm.subarray(offset, offset + 3200)));
      await Bun.sleep(100);
    }
    socket.send(JSON.stringify({ type: 'Finalize' }));
    await Bun.sleep(1500);
    socket.send(JSON.stringify({ type: 'CloseStream' }));
    const until = Date.now() + 10_000;
    while (closed === null && Date.now() < until) await Bun.sleep(100);
    recorded.nova = { messages, closed };
    log(`nova: ${messages.length} messages, closed ${JSON.stringify(closed)}`);
  }
  writeFileSync(RECORDED, `${JSON.stringify(recorded, null, 2)}\n`);
  log(`recorded ${RECORDED}`);
} finally {
  if (!values.keep)
    await api(`/workers/scripts/${SCRIPT}`, { method: 'DELETE' }).catch(
      (error) => log(`delete: ${error}`),
    );
}
process.exit(0);
