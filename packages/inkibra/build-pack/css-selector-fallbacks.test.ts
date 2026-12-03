import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeLegacySelectorFallbacks } from './css-selector-fallbacks';

async function bundleCss(source: string, minify: boolean) {
  const directory = await mkdtemp(path.join(tmpdir(), 'css-fallbacks-'));
  try {
    await Bun.write(path.join(directory, 'styles.css'), source);
    await Bun.write(
      path.join(directory, 'entry.ts'),
      "import './styles.css';\n",
    );
    const result = await Bun.build({
      entrypoints: [path.join(directory, 'entry.ts')],
      outdir: path.join(directory, 'out'),
      target: 'browser',
      minify: minify
        ? { whitespace: true, syntax: true, identifiers: false }
        : false,
    });
    const css = result.outputs.find((output) => output.path.endsWith('.css'));
    if (!css) throw new Error('Bun emitted no stylesheet');
    return await css.text();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const source = [
  '.doc :is(h1, h2) { margin-block-start: 24px }',
  '.doc > :first-child { margin-block-start: 0 }',
  ".content_\\'\\' :is(p) { color: red }",
  '.link:is(:hover, [data-hover]) { color: blue }',
  '.quote::before { content: "{:-webkit-any(}" }',
  '@media (min-width: 10px) { .wide :is(p) { color: green } }',
  '.flat :where(h1) { margin: 0 }',
].join('\n');

for (const minify of [false, true]) {
  test(`bundled CSS keeps the source cascade (minify=${minify})`, async () => {
    const bundled = await bundleCss(source, minify);
    // Guard the premise: Bun still emits prefixed copies of :is() rules.
    expect(bundled).toMatch(/:-webkit-any\(/);

    const css = removeLegacySelectorFallbacks(bundled);
    expect(css).not.toMatch(/\.doc :-(webkit|moz)-any/);
    expect(css).not.toMatch(/\.link:-(webkit|moz)-any/);
    expect(css).not.toMatch(/\.wide :-(webkit|moz)-any/);
    expect(css).not.toMatch(/content_\\'\\' :-(webkit|moz)-any/);
    expect(css).toMatch(/content_\\'\\' :is\(p\)/);
    // Authored rules, strings, at-rules and :where() survive in order.
    expect(css).toMatch(/\.doc :is\(h1,\s?h2\)\s?\{/);
    expect(css).toMatch(/\.link:is\(:hover,\s?\[data-hover\]\)\s?\{/);
    expect(css).toContain('{:-webkit-any(}');
    expect(css).toMatch(/@media \(min-width:\s?10px\)\s?\{\s*\.wide :is\(p\)/);
    expect(css).toMatch(/\.flat :where\(h1\)/);
    expect(css.indexOf('.doc :is(')).toBeLessThan(
      css.search(/\.doc\s?>\s?:first-child/),
    );
  });
}
