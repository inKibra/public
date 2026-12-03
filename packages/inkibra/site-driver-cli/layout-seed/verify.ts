// Checks a seeded build on fresh loads: what CSS selects before scripts (no
// JavaScript) against what the runtime renders after hydration, for every
// participant, plus page height and anything that never measured.
import type { Browser, Page } from '@playwright/test';

export const verifyWidths = Array.from(
  { length: 29 },
  (_, index) => 320 + index * 40,
);

/** Runs in the page; keep it self-contained. */
function read() {
  const items = [
    ...document.querySelectorAll(
      '[data-composition-profile], [data-grid-compact-columns], [data-semantic-component="metric-value"]',
    ),
  ]
    // Keep zero-width participants: a collapsed one is a failure to see.
    .filter(
      (element) =>
        !element.closest('[hidden],[aria-hidden="true"]') &&
        getComputedStyle(element).display !== 'none' &&
        element.getClientRects().length > 0,
    )
    .map((element, index) => {
      const rect = element.getBoundingClientRect();
      return {
        key: `${index}:${element.getAttribute('data-composition-profile') ?? element.getAttribute('data-semantic-component') ?? 'grid'}|${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 50)}`,
        height: Math.round(rect.height),
        width: Math.round(rect.width),
        state: element.getAttribute('data-composition-state') ?? '',
      };
    });
  return { page: document.documentElement.scrollHeight, items };
}

async function settled(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page
    .waitForFunction(
      () => !document.querySelector('[data-composition-state="unmeasured"]'),
      null,
      {
        timeout: 5000,
      },
    )
    .catch(() => {});
  // Then until a few frames pass without any DOM change.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let changes = 0;
        const observer = new MutationObserver((records) => {
          changes += records.length;
        });
        observer.observe(document.documentElement, {
          attributes: true,
          childList: true,
          characterData: true,
          subtree: true,
        });
        let quiet = 0;
        let frames = 0;
        let last = 0;
        const step = () => {
          frames += 1;
          quiet = changes === last ? quiet + 1 : 0;
          last = changes;
          if (quiet >= 3 || frames >= 60) {
            observer.disconnect();
            resolve();
          } else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

async function verifyPage(browser: Browser, baseUrl: string, path: string) {
  const contexts = {
    before: await browser.newContext({ javaScriptEnabled: false }),
    after: await browser.newContext(),
  };
  const before = await contexts.before.newPage();
  const after = await contexts.after.newPage();
  const failures: string[] = [];
  const stuck: string[] = [];
  const pageMoves: string[] = [];
  let compared = 0;
  let maxPageMove = 0;
  const url = new URL(path, baseUrl).href;
  for (const width of verifyWidths) {
    // Fresh loads: first paint is what a visitor at this width gets.
    await Promise.all(
      [before, after].map(async (page) => {
        await page.setViewportSize({ width, height: 900 });
        const response = await page.goto(url, { waitUntil: 'load' });
        if (!response?.ok())
          throw new Error(
            `${path} @${width} responded ${response?.status() ?? 'nothing'}`,
          );
      }),
    );
    await settled(after);
    const first = await before.evaluate(read);
    const hydrated = await after.evaluate(read);
    const move = hydrated.page - first.page;
    maxPageMove = Math.max(maxPageMove, Math.abs(move));
    if (move !== 0)
      pageMoves.push(
        `${path} @${width}: page ${first.page} -> ${hydrated.page}`,
      );
    for (const item of hydrated.items)
      if (item.state === 'unmeasured' || item.width === 0)
        stuck.push(
          `${path} @${width}: ${item.key} state=${item.state} width=${item.width}`,
        );
    const byKey = new Map(hydrated.items.map((item) => [item.key, item]));
    const firstKeys = new Set(first.items.map((item) => item.key));
    // A participant present on only one side is a difference, not a skip.
    for (const item of hydrated.items)
      if (!firstKeys.has(item.key))
        failures.push(
          `${path} @${width}: ${item.key} appears only after hydration`,
        );
    for (const item of first.items) {
      const other = byKey.get(item.key);
      if (!other) {
        failures.push(
          `${path} @${width}: ${item.key} disappears after hydration`,
        );
        continue;
      }
      compared += 1;
      if (Math.abs(other.height - item.height) > 1)
        failures.push(
          `${path} @${width}: ${item.key} ${item.height}px -> ${other.height}px`,
        );
    }
  }
  await contexts.before.close();
  await contexts.after.close();
  return { compared, failures, stuck, pageMoves, maxPageMove };
}

export async function verifyPages(
  browser: Browser,
  baseUrl: string,
  paths: readonly string[],
) {
  // Pages are independent: verify them side by side.
  const results = await Promise.all(
    paths.map((path) => verifyPage(browser, baseUrl, path)),
  );
  return {
    compared: results.reduce((sum, result) => sum + result.compared, 0),
    failures: results.flatMap((result) => result.failures),
    stuck: results.flatMap((result) => result.stuck),
    pageMoves: results.flatMap((result) => result.pageMoves),
    maxPageMove: Math.max(0, ...results.map((result) => result.maxPageMove)),
  };
}
