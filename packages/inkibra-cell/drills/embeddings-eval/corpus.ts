// The corpus the embeddings drill and evaluation search (docs/embeddings.md):
// Cell's own documentation as it was at one commit, cut into passages. The
// text is read from git, so the cases' answers do not move when the docs
// are edited, and nothing is copied into the repository.

import { REPO } from '../fleet';

/** The commit whose docs are the corpus (develop, when the cases were written). */
export const CORPUS_COMMIT = '8d062217';
const FILES = [
  'ai-providers',
  'artifacts',
  'cell-migrations',
  'deployment-graph',
  'environments',
  'native-api',
  'paging',
  'platform',
  'warm-handoff',
  'web-compatibility',
].map((name) => `packages/inkibra-cell/docs/${name}.md`);

export type Passage = {
  /** `<file>#<n>`, n counting the file's passages from 0. */
  id: string;
  /** The headings above it, outermost first. */
  headings: string[];
  text: string;
};

/** A passage is at least this long (shorter blocks join the next) and at most about `MAX`. */
const MIN = 240;
const MAX = 1200;

function passagesOf(file: string, markdown: string): Passage[] {
  const name = file.slice(file.lastIndexOf('/') + 1, -'.md'.length);
  const passages: Passage[] = [];
  let headings: string[] = [];
  let held = '';
  const flush = () => {
    const text = held.trim();
    held = '';
    // (A stray line between headings is no passage.)
    if (text.length < 60) return;
    passages.push({ id: `${name}#${passages.length}`, headings, text });
  };
  let fenced = false;
  let block: string[] = [];
  const endBlock = () => {
    const text = block.join('\n').trim();
    block = [];
    if (text.length === 0) return;
    if (held.length > 0 && held.length + text.length > MAX) flush();
    held = held.length === 0 ? text : `${held}\n\n${text}`;
    if (held.length >= MIN) flush();
  };
  for (const line of markdown.split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      endBlock();
      flush();
      const depth = (heading[1] as string).length;
      headings = [...headings.slice(0, depth - 1), heading[2] as string];
      continue;
    }
    if (!fenced && line.trim() === '') endBlock();
    else block.push(line);
  }
  endBlock();
  flush();
  return passages;
}

/** Every passage of the corpus, in file order. */
export function corpus(): Passage[] {
  return FILES.flatMap((file) => {
    const shown = Bun.spawnSync(['git', 'show', `${CORPUS_COMMIT}:${file}`], {
      cwd: REPO,
    });
    if (shown.exitCode !== 0)
      throw new Error(
        `git show ${CORPUS_COMMIT}:${file}: ${shown.stderr.toString().trim()} (the corpus needs that commit: git fetch origin develop)`,
      );
    return passagesOf(file, shown.stdout.toString());
  });
}

/** What is embedded for a passage: its headings, then its text. */
export const embedded = (passage: Passage): string =>
  `${passage.headings.join(' > ')}\n${passage.text}`;

const collapsed = (text: string) => text.replace(/\s+/g, ' ');
/** Whether a passage holds a phrase, line breaks aside (the docs are wrapped). */
export const holds = (passage: Passage, phrase: string): boolean =>
  collapsed(passage.text).includes(collapsed(phrase));
