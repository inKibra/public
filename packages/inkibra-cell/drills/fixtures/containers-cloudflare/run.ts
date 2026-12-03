// Runs the conformance Worker's cases against Cloudflare (worker.js, deployed
// as cell-conf-containers with a CONF_KEY written to ./key) and prints what
// Cloudflare answered; results.json is the recorded answer, and
// drills/containers.ts holds a Cell node to the same values.
//
//   bun drills/fixtures/containers-cloudflare/run.ts > results.json
const key = (await Bun.file(new URL('key', import.meta.url)).text()).trim();
const call = async (object: string, name: string, arg?: unknown) => {
  const r = await fetch('https://cell-conf-containers.inkibra.workers.dev/', {
    method: 'POST',
    headers: { 'x-conf': key },
    body: JSON.stringify({ object, name, arg }),
    signal: AbortSignal.timeout(120_000),
  });
  return r.json();
};
const out: Record<string, unknown> = {};
const obj = `o-${Date.now()}`;
out.refusals = await call(obj, 'refusals');
out.start = await call(obj, 'start');
out.memory = await call(obj, 'memory');
out.inactivity = await call(obj, 'inactivity');
for (const c of [
  'basic',
  'env',
  'stdin',
  'stdinStream',
  'combined',
  'ignore',
  'pty',
  'resize',
  'kill',
  'abort',
  'preAborted',
  'cwdUser',
  'refusals',
])
  out[`exec.${c}`] = await call(obj, 'exec', c);
out.destroy = await call(obj, 'destroy');
// interception, offline container
const o2 = `i-${Date.now()}`;
out.i_lookupBefore = await call(o2, 'start').then(() =>
  call(o2, 'lookup', 'repo.internal'),
);
out.i_reg = await call(o2, 'intercept', ['http', 'repo.internal', 'repo']);
out.i_lookup = await call(o2, 'lookup', 'repo.internal');
out.i_repo = await call(o2, 'out', [
  'http://repo.internal/info/refs?service=git-upload-pack',
  'payload',
]);
out.i_offline = await call(o2, 'out', ['http://example.com/']);
out.i_https = await call(o2, 'intercept', [
  'https',
  'secure.internal',
  'secure',
]);
out.i_secure = await call(o2, 'out', ['https://secure.internal/x']);
out.i_all = await call(o2, 'intercept', ['all', '', 'all']);
out.i_any = await call(o2, 'out', ['http://anything.example/y']);
out.i_still = await call(o2, 'out', ['http://repo.internal/z']);
out.i_rereg = await call(o2, 'intercept', ['http', 'repo.internal', 'repo2']);
out.i_replaced = await call(o2, 'out', ['http://repo.internal/']);
const fits = [];
for (let i = 0; i < 62; i++)
  fits.push(
    (await call(o2, 'intercept', ['http', `h${i}.internal`, `h${i}`])).value,
  );
out.i_fits = {
  first61null: fits.slice(0, 61).every((v) => v === null),
  last: fits[61],
  again: (await call(o2, 'intercept', ['http', 'h0.internal', 'h0'])).value,
};
out.i_destroy = await call(o2, 'destroy');
await call(o2, 'start');
out.i_gone = await call(o2, 'out', ['http://repo.internal/']);
await call(o2, 'destroy');
console.log(JSON.stringify(out, null, 1));
