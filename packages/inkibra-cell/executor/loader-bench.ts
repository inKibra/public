// Spike 11: what `ctx.loader` costs in each mode. Runs outside the sandbox
// (the loader's own cost, not the host's): load-and-first-call latency,
// warm call latency, memory per live loaded instance, and how tightly vm's
// per-call timeout stops a spinning call.
//
// usage: bun executor/loader-bench.ts [--out FILE]

import { writeFileSync } from 'node:fs';
import { createLoader } from './loader';

const MODULES = {
  'main.js': `import { square } from 'lib.js';
    const table = Array.from({ length: 200 }, (_, i) => ({ i, s: String(i) }));
    export default {
      run(n) { return { squared: square(n), rows: table.length }; },
      spin() { for (;;) {} },
    };`,
  'lib.js': 'export const square = (n) => n * n;',
};

const summary = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return {
    n: sorted.length,
    p50: round(at(0.5)),
    p99: round(at(0.99)),
    max: round(sorted.at(-1) ?? 0),
  };
};

const rssMib = () => {
  Bun.gc(true);
  return process.memoryUsage().rss / 2 ** 20;
};

async function measure(isolation: 'vm' | 'thread') {
  const loader = createLoader({
    fetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  // Load and first call, one fresh instance each time (disposed after).
  const firstCall: number[] = [];
  for (let i = 0; i < (isolation === 'vm' ? 300 : 40); i++) {
    const t = performance.now();
    const code = loader.load({ modules: MODULES, main: 'main.js', isolation });
    await code.call('run', [i]);
    firstCall.push(performance.now() - t);
    code.dispose();
  }
  // Warm calls on one instance.
  const code = loader.load({ modules: MODULES, main: 'main.js', isolation });
  await code.call('run', [1]);
  const warm: number[] = [];
  for (let i = 0; i < 1000; i++) {
    const t = performance.now();
    await code.call('run', [i]);
    warm.push((performance.now() - t) * 1000);
  }
  code.dispose();
  // Memory per live instance.
  const live = isolation === 'vm' ? 200 : 20;
  const before = rssMib();
  const kept = [];
  for (let i = 0; i < live; i++) {
    const instance = loader.load({
      modules: MODULES,
      main: 'main.js',
      isolation,
    });
    await instance.call('run', [i]);
    kept.push(instance);
  }
  const after = rssMib();
  for (const instance of kept) instance.dispose();
  // A spin, bounded (vm only: a thread is stopped from outside, by terminate).
  let spin: {
    timeoutMs: number;
    stoppedAfterMs: number;
    error: string;
  } | null = null;
  if (isolation === 'vm') {
    const spinner = loader.load({
      modules: MODULES,
      main: 'main.js',
      isolation,
      timeoutMs: 50,
    });
    await spinner.call('run', [0]);
    const t = performance.now();
    let error = '';
    try {
      await spinner.call('spin', []);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    spin = {
      timeoutMs: 50,
      stoppedAfterMs: Math.round((performance.now() - t) * 10) / 10,
      error,
    };
  }
  return {
    isolation,
    load_and_first_call_ms: summary(firstCall),
    warm_call_us: summary(warm),
    memory: {
      live_instances: live,
      rss_mib_per_instance: Math.round(((after - before) / live) * 100) / 100,
    },
    spin,
  };
}

const results = {
  bun: `${Bun.version}+${Bun.revision.slice(0, 9)}`,
  vm: await measure('vm'),
  thread: await measure('thread'),
};
const text = JSON.stringify(results, null, 2);
console.log(text);
const out = process.argv.indexOf('--out');
if (out !== -1 && process.argv[out + 1] !== undefined)
  writeFileSync(process.argv[out + 1] as string, `${text}\n`);
process.exit(0);
