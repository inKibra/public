// A client outside the node, driving the Bun.serve() adapter through the
// host's public port. Prints one JSON line per scenario.
//
// usage: bun serve-client.ts <base-url> <scenario...>
//   scenarios: stream sse upload ws cancel orders shutdown

const [baseArg, ...scenarios] = process.argv.slice(2);
if (baseArg === undefined)
  throw new Error('usage: serve-client.ts <base-url> <scenario...>');
const base: string = baseArg;

const emit = (scenario: string, result: Record<string, unknown>) =>
  console.log(JSON.stringify({ scenario, ...result }));

const decoder = new TextDecoder();
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[
      Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
    ] ?? 0
  );
};

/** Reads an NDJSON stream, recording when each line arrived. */
async function readLines(
  response: Response,
  stopAfter = Number.POSITIVE_INFINITY,
  abort?: () => void,
) {
  const lines: { i: number; sent: number; arrived: number }[] = [];
  const reader = response.body?.getReader();
  if (reader === undefined) return lines;
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const { i, t } = JSON.parse(buffer.slice(0, end)) as {
        i: number;
        t: number;
      };
      buffer = buffer.slice(end + 1);
      lines.push({ i, sent: t, arrived: Date.now() });
    }
    if (lines.length >= stopAfter) {
      abort?.();
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return lines;
}

async function stream() {
  const n = 25;
  const gap = 40;
  const response = await fetch(`${base}/stream?n=${n}&gap=${gap}`);
  const lines = await readLines(response);
  const lags = lines.map((line) => line.arrived - line.sent);
  const first = lines[0];
  const last = lines.at(-1);
  emit('stream', {
    ok: lines.length === n && lines.every((line, index) => line.i === index),
    chunks: lines.length,
    expected: n,
    content_type: response.headers.get('content-type'),
    lag_ms_p50: percentile(lags, 50),
    lag_ms_max: Math.max(...lags),
    // Incremental delivery: the first chunk arrived long before the last was sent.
    first_arrival_before_last_send_ms:
      first && last ? last.sent - first.arrived : null,
  });
}

async function sse() {
  const response = await fetch(`${base}/sse?n=10`);
  const text = await response.text();
  const events = text.split('\n\n').filter((block) => block.startsWith('id: '));
  emit('sse', {
    ok:
      events.length === 10 &&
      response.headers.get('content-type') === 'text/event-stream',
    events: events.length,
    content_type: response.headers.get('content-type'),
  });
}

async function upload() {
  const chunks = 32;
  const size = 16 * 1024;
  const hash = new Bun.CryptoHasher('sha256');
  let lastSentAt = 0;
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i === chunks) {
        lastSentAt = Date.now();
        controller.close();
        return;
      }
      const chunk = crypto.getRandomValues(new Uint8Array(size));
      hash.update(chunk);
      controller.enqueue(chunk);
      i++;
      await Bun.sleep(10);
    },
  });
  const response = await fetch(`${base}/upload`, {
    method: 'POST',
    body,
    duplex: 'half',
  } as RequestInit);
  const result = (await response.json()) as {
    bytes: number;
    chunks: number;
    sha256: string;
    firstChunkAt: number;
  };
  const sent = hash.digest('hex');
  emit('upload', {
    ok: result.bytes === chunks * size && result.sha256 === sent,
    bytes: result.bytes,
    server_chunks: result.chunks,
    sha256_match: result.sha256 === sent,
    // Streamed through: the app saw the first bytes before the client finished sending.
    first_server_chunk_before_client_end_ms: lastSentAt - result.firstChunkAt,
  });
}

async function ws() {
  const url = `${base.replace(/^http/, 'ws')}/ws`;
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const texts = 500;
  const binaries = 50;
  const received: (string | number)[] = [];
  const opened = performance.now();
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error('websocket error'));
  });
  const openMs = performance.now() - opened;
  const done = new Promise<void>((resolve) => {
    socket.onmessage = (event) => {
      received.push(
        typeof event.data === 'string'
          ? event.data
          : (event.data as ArrayBuffer).byteLength,
      );
      if (received.length === texts + binaries) resolve();
    };
  });
  const t0 = performance.now();
  for (let k = 0; k < texts; k++) socket.send(`m${k}`);
  for (let k = 0; k < binaries; k++) socket.send(new Uint8Array(1024 + k));
  await Promise.race([done, Bun.sleep(10_000)]);
  const roundTripMs = performance.now() - t0;
  const closed = new Promise<number>((resolve) => {
    socket.onclose = (event) => resolve(event.code);
  });
  socket.close(1000, 'done');
  const code = await Promise.race([closed, Bun.sleep(2000).then(() => -1)]);
  const inOrder =
    received.slice(0, texts).every((m, k) => m === `m${k}`) &&
    received.slice(texts).every((m, k) => m === 1024 + k);
  emit('ws', {
    ok: received.length === texts + binaries && inOrder && code === 1000,
    messages: received.length,
    expected: texts + binaries,
    in_order: inOrder,
    close_code: code,
    open_ms: openMs,
    round_trip_ms: roundTripMs,
  });
}

async function cancel() {
  const before = (await (await fetch(`${base}/stats`)).json()) as {
    cancelled: number;
    aborted: number;
  };
  const controller = new AbortController();
  let abortedAt = 0;
  const response = await fetch(`${base}/stream?n=500&gap=10`, {
    signal: controller.signal,
  });
  const lines = await readLines(response, 3, () => {
    abortedAt = Date.now();
    controller.abort();
  }).catch(() => []);
  // Wait for the app to notice.
  let after = before;
  let afterAt = 0;
  for (let k = 0; k < 100; k++) {
    await Bun.sleep(20);
    const stats = (await (
      await fetch(`${base}/stats`)
    ).json()) as typeof before & { lastCancelAt: number };
    if (stats.cancelled > before.cancelled) {
      after = stats;
      afterAt = stats.lastCancelAt;
      break;
    }
  }
  emit('cancel', {
    ok: after.cancelled === before.cancelled + 1,
    chunks_read: lines.length,
    app_stream_cancelled: after.cancelled - before.cancelled,
    app_signal_aborted: after.aborted - before.aborted,
    cancel_seen_by_app_ms: afterAt > 0 ? afterAt - abortedAt : null,
  });
}

async function orders() {
  const ids = Array.from({ length: 20 }, (_, k) => 900_000 + k);
  const results = await Promise.all(
    ids.map(async (id) => {
      const response = await fetch(`${base}/orders?id=${id}&key=web`);
      return {
        id,
        status: response.status,
        body: (await response.json()) as { id: number },
      };
    }),
  );
  emit('orders', {
    ok: results.every((r) => r.status === 200 && r.body.id === r.id),
    responses: results.length,
    ids,
    received_at: Date.now(),
  });
}

/** Starts in-flight work, says so, and waits: the harness begins shutdown meanwhile. */
async function shutdown() {
  const slow = fetch(`${base}/slow?ms=800`).then(async (r) => ({
    status: r.status,
    body: await r.json(),
  }));
  const streamed = fetch(`${base}/stream?n=30&gap=20`).then((r) =>
    readLines(r),
  );
  await Bun.sleep(100);
  emit('shutdown-started', { ok: true });
  const [slowResult, lines] = await Promise.all([
    slow.catch((error: unknown) => ({ status: 0, body: String(error) })),
    streamed.catch(() => []),
  ]);
  const after = await fetch(`${base}/stats`).then(
    (r) => `status ${r.status}`,
    (error: unknown) =>
      `refused: ${error instanceof Error ? error.message : String(error)}`,
  );
  emit('shutdown', {
    ok:
      slowResult.status === 200 &&
      lines.length === 30 &&
      after.startsWith('refused'),
    in_flight_slow_status: slowResult.status,
    in_flight_stream_chunks: lines.length,
    new_request_after_shutdown: after,
  });
}

const all: Record<string, () => Promise<void>> = {
  stream,
  sse,
  upload,
  ws,
  cancel,
  orders,
  shutdown,
};
for (const name of scenarios) {
  const run = all[name];
  if (run === undefined) throw new Error(`unknown scenario ${name}`);
  try {
    await run();
  } catch (error) {
    emit(name, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
