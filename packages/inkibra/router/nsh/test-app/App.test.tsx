/**
 * The router's NSH binding under `nsh test`: pages read the router's props,
 * a page's skeleton shows while it loads, a query follows a mutation, an
 * outlet hands down capabilities, an error view catches a page, back
 * goes up a level through the router without loading again, and a deep
 * link opens over its parent levels.
 *
 *   nsh test App.test.tsx   (after `bun nsh/test-app/build.ts`)
 */
import { expect, open, test } from 'nsh/test';

type Answer = {
  status: number;
  headers?: Record<string, string>;
  body: string;
  delay?: number;
};
type Request = { method: string; url: string };

function network(options: { readonly getDelay?: number } = {}) {
  let label = 'first';
  let reads = 0;
  const item = () =>
    JSON.stringify({
      type: 'Ok',
      statusCode: 200,
      value: { type: 'TestItem', id: 'one', label },
    });
  const answer = (request: Request): Answer => {
    const path = new URL(request.url).pathname;
    if (path !== '/api/test/item')
      return { status: 404, body: '{"type":"Err"}' };
    if (request.method === 'POST') label = 'saved';
    else reads++;
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: item(),
      ...(request.method === 'GET' && options.getDelay
        ? { delay: options.getDelay }
        : {}),
    };
  };
  return {
    reads: () => reads,
    stubs: {
      'GET https://router.test/*': answer,
      'POST https://router.test/*': answer,
    },
  };
}

test('the first page renders through the router: the shell, its outlet, the home page', async () => {
  const { stubs } = network();
  const app = await open('./App.tsx', {
    storage: { path: '/home' },
    network: stubs,
  });
  await app.waitFor('id:home', { timeout: 30_000 });
  expect(app.shows('id:shell')).toBe(true);
});

test("a page with a skeleton shows it while it loads, then the page with its loader's data", async () => {
  const { stubs } = network({ getDelay: 800 });
  const app = await open('./App.tsx', {
    storage: { path: '/home' },
    network: stubs,
  });
  await app.waitFor('id:home', { timeout: 30_000 });
  await app.press('id:open-item');
  await app.waitFor('id:item-skeleton');
  expect(app.shows('id:item')).toBe(false);
  await app.waitFor('id:item', { timeout: 10_000 });
  expect(app.shows('text:loaded: first')).toBe(true);
});

test('a query reads through the page runtime and follows a mutation', async () => {
  const { stubs, reads } = network();
  const app = await open('./App.tsx', {
    storage: { path: '/home/item' },
    network: stubs,
  });
  await app.waitFor('text:label: first', { timeout: 30_000 });
  const before = reads();
  await app.press('id:save-item');
  await app.waitFor('text:label: saved', { timeout: 10_000 });
  // The mutation invalidated the item: the query read it again.
  expect(reads()).toBe(before + 1);
});

test("an outlet hands its child the parent's capabilities", async () => {
  const { stubs } = network();
  const app = await open('./App.tsx', {
    storage: { path: '/parent/child' },
    network: stubs,
  });
  await app.waitFor('id:child', { timeout: 30_000 });
  expect(app.shows('text:greeting available')).toBe(true);
  expect(app.shows('id:parent')).toBe(true);
});

test('a page stays as it is while its outlet fills and empties; the outlet draws in place and keeps its last page', async () => {
  const { stubs } = network();
  const app = await open('./App.tsx', {
    storage: { path: '/parent' },
    network: stubs,
  });
  await app.waitFor('id:parent', { timeout: 30_000 });
  expect(app.shows('text:detail: empty')).toBe(true);
  expect(app.shows('id:child')).toBe(false);
  await app.press('id:parent-add');
  await app.press('id:parent-add');
  await app.waitFor('text:count: 2');
  // The outlet fills: its child is drawn, the parent's own state is kept.
  await app.press('id:parent-open');
  await app.waitFor('id:child', { timeout: 10_000 });
  expect(app.shows('text:detail: filled')).toBe(true);
  expect(app.shows('text:count: 2')).toBe(true);
  expect(app.shows('text:greeting available')).toBe(true);
  // It empties: the parent says so and is still itself; the outlet keeps
  // its last page (what a closing sheet shows on its way out).
  await app.press('id:parent-close');
  await app.waitFor('text:detail: empty', { timeout: 10_000 });
  expect(app.shows('text:count: 2')).toBe(true);
  expect(app.shows('id:child')).toBe(true);
});

test("a page that throws shows its module's error view", async () => {
  const { stubs } = network();
  const app = await open('./App.tsx', {
    storage: { path: '/home' },
    network: stubs,
  });
  await app.waitFor('id:home', { timeout: 30_000 });
  await app.press('id:open-broken');
  await app.waitFor('id:broken-error', { timeout: 10_000 });
  expect(app.shows('text:Failed: broken page')).toBe(true);
});

test('a native back returns to the page below, which keeps its state', async () => {
  const { stubs, reads } = network();
  const app = await open('./App.tsx', {
    storage: { path: '/home' },
    network: stubs,
  });
  await app.waitFor('id:home', { timeout: 30_000 });
  await app.press('id:open-item');
  await app.waitFor('text:label: first', { timeout: 10_000 });
  const afterItem = reads();
  await app.back();
  await app.waitFor('id:home');
  expect(app.shows('id:item')).toBe(false);
  // Home came back from the stack: nothing was read again.
  expect(reads()).toBe(afterItem);
  // And the router moved with it: the item opens again from home.
  await app.press('id:open-item');
  await app.waitFor('id:item', { timeout: 10_000 });
});

test('a deep link opens with its parent below: back goes up to it', async () => {
  const { stubs } = network();
  const app = await open('./App.tsx', {
    storage: { path: '/home/item' },
    network: stubs,
  });
  await app.waitFor('text:label: first', { timeout: 30_000 });
  // Home was never visited, but it is the item's parent level.
  await app.back();
  await app.waitFor('id:home', { timeout: 10_000 });
  expect(app.shows('id:item')).toBe(false);
});
