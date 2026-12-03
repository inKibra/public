/**
 * Bun's CSS bundler lowers every `:is()` selector by emitting extra copies of
 * the rule using `:-webkit-any()` and `:-moz-any()` (including the `:lang()`
 * selectors it generates when lowering logical properties). Those engines
 * give the prefixed pseudo-class a pseudo-class specificity (0,1,0) instead of
 * the specificity of its most specific argument, so in Chrome and Firefox the
 * fallback copy outranks rules the authored `:is()` rule would lose to. The
 * shipped cascade then differs from the source stylesheet (and from
 * Storybook, which serves Panda's output without bundling).
 *
 * Every supported browser implements `:is()`, so the fallback copies carry no
 * compatibility value. Bun emits each copy as a standalone style rule next to
 * its `:is()` original, which lets this pass drop them without touching the
 * original rule.
 */
const legacySelectorFallback = /:-(?:webkit|moz)-any\(/;

export function removeLegacySelectorFallbacks(css: string): string {
  let output = '';
  // Start of the text not yet copied, and start of the current rule prelude.
  let copied = 0;
  let preludeStart = 0;
  let index = 0;
  while (index < css.length) {
    const skipped = skipLiteral(css, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    const character = css[index];
    if (character === '}' || character === ';') {
      index += 1;
      preludeStart = index;
      continue;
    }
    if (character !== '{') {
      index += 1;
      continue;
    }
    const prelude = css.slice(preludeStart, index);
    const blockEnd = styleBlockEnd(css, index + 1);
    if (
      blockEnd !== undefined &&
      !prelude.trimStart().startsWith('@') &&
      legacySelectorFallback.test(prelude)
    ) {
      output += css.slice(copied, preludeStart);
      copied = blockEnd + 1;
      index = blockEnd + 1;
      preludeStart = index;
      continue;
    }
    // An at-rule block or an ordinary style rule: keep scanning inside it.
    index += 1;
    preludeStart = index;
  }
  return output + css.slice(copied);
}

/** Index of the `}` closing a declaration block, or undefined if it nests. */
function styleBlockEnd(css: string, start: number): number | undefined {
  let index = start;
  while (index < css.length) {
    const skipped = skipLiteral(css, index);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    if (css[index] === '{') return undefined;
    if (css[index] === '}') return index;
    index += 1;
  }
  return undefined;
}

/** End of an escape, comment or string starting at `start`, if one does. */
function skipLiteral(css: string, start: number): number | undefined {
  const character = css[start];
  if (character === '\\') return start + 2;
  if (character === '/' && css[start + 1] === '*') {
    const end = css.indexOf('*/', start + 2);
    return end === -1 ? css.length : end + 2;
  }
  if (character !== '"' && character !== "'") return undefined;
  let index = start + 1;
  while (index < css.length) {
    if (css[index] === '\\') {
      index += 2;
      continue;
    }
    if (css[index] === character) return index + 1;
    index += 1;
  }
  return css.length;
}
