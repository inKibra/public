// Spike 13: loaded code nothing references is collected while its cell
// lives (ConstructCell's script sandbox loads once per replay step; holding
// each load until the cell was dropped grew a soak executor 13 MB a minute).
import { expect, test } from 'bun:test';
import { heapStats } from 'bun:jsc';
import { createLoader } from './loader';

const host = { fetch, setTimeout, clearTimeout, setInterval, clearInterval };
const ALLOCATING =
  'export default { run(n) { const a = []; for (let i = 0; i < 2000; i++) a.push({ i, s: "x" + i }); globalThis.kept = a; return n + a.length; } };';
const heapMiB = () => {
  Bun.gc(true);
  return heapStats().heapSize / 2 ** 20;
};

test('loads nothing references are collected while the cell lives; what it holds is disposed with the cell', async () => {
  const loader = createLoader(host);
  const held = loader.load({
    modules: { 'main.js': 'export default { ping() { return "pong"; } };' },
    main: 'main.js',
  });
  for (let i = 0; i < 200; i++)
    await loader
      .load({ modules: { 'main.js': ALLOCATING }, main: 'main.js' })
      .call('run', [i]);
  await Bun.sleep(10);
  const before = heapMiB();
  // 1000 more loads held until the cell ended took about 180 MiB.
  for (let i = 0; i < 1000; i++)
    await loader
      .load({ modules: { 'main.js': ALLOCATING }, main: 'main.js' })
      .call('run', [i]);
  await Bun.sleep(10);
  expect(heapMiB() - before).toBeLessThan(20);
  expect(await held.call('ping', [])).toBe('pong');
  loader.disposeAll();
  await expect(held.call('ping', [])).rejects.toThrow('disposed');
});
