// The evaluation's tasks (docs/embeddings.md), as lists of texts and what
// is right: every model embeds the same texts, and a lexical ranking
// (BM25) reads the same texts for comparison.

import { join } from 'node:path';
import { corpus, embedded, holds } from './corpus';

const CASES = join(import.meta.dir, 'cases');
const read = async <T>(name: string) =>
  (await Bun.file(join(CASES, name)).json()) as T;

/** A search: each query ranks the documents; `gains` says how right a document is (absent: not at all). */
export type Retrieval = {
  kind: 'retrieval';
  name: string;
  documents: string[];
  queries: { text: string; gains: Record<number, number> }[];
};
/** Pairs among their distractors: text `i`'s duplicate is text `pair[i]`. */
export type Duplicates = {
  kind: 'duplicates';
  name: string;
  texts: string[];
  pair: number[];
};
/** A message belongs to the label whose description is nearest. */
export type Routing = {
  kind: 'routing';
  name: string;
  labels: string[];
  messages: { text: string; label: number }[];
};
export type Task = Retrieval | Duplicates | Routing;

export async function tasks(): Promise<Task[]> {
  const passages = corpus();
  const recall = await read<{ cases: { q: string; anchor: string }[] }>(
    'recall.json',
  );
  const ranking = await read<{
    candidates: { id: string; topic: string; text: string }[];
    queries: { q: string; recent?: string; topic: string; direct: string[] }[];
  }>('context-ranking.json');
  const other = await read<{
    duplicates: [string, string][];
    routing: { intents: Record<string, string>; messages: [string, string][] };
  }>('dedup-routing.json');

  const docsRecall: Retrieval = {
    kind: 'retrieval',
    name: 'docs-recall',
    documents: passages.map(embedded),
    queries: recall.cases.map(({ q, anchor }) => {
      const gains: Record<number, number> = {};
      passages.forEach((passage, n) => {
        if (holds(passage, anchor)) gains[n] = 1;
      });
      if (Object.keys(gains).length === 0)
        throw new Error(`recall.json: no passage holds "${anchor}"`);
      return { text: q, gains };
    }),
  };
  const index = new Map(ranking.candidates.map((c, n) => [c.id, n]));
  const contextRanking: Retrieval = {
    kind: 'retrieval',
    name: 'context-ranking',
    documents: ranking.candidates.map((candidate) => candidate.text),
    queries: ranking.queries.map(({ q, recent, topic, direct }) => {
      const gains: Record<number, number> = {};
      ranking.candidates.forEach((candidate, n) => {
        if (candidate.topic === topic) gains[n] = 1;
      });
      for (const id of direct) {
        const n = index.get(id);
        if (n === undefined)
          throw new Error(`context-ranking.json: no candidate ${id}`);
        gains[n] = 2;
      }
      return { text: recent === undefined ? q : `${recent}\n${q}`, gains };
    }),
  };
  const texts = other.duplicates.flat();
  const intents = Object.keys(other.routing.intents);
  return [
    docsRecall,
    contextRanking,
    {
      kind: 'duplicates',
      name: 'duplicates',
      texts,
      pair: texts.map((_, n) => (n % 2 === 0 ? n + 1 : n - 1)),
    },
    {
      kind: 'routing',
      name: 'routing',
      labels: Object.values(other.routing.intents),
      messages: other.routing.messages.map(([text, intent]) => {
        const label = intents.indexOf(intent);
        if (label === -1)
          throw new Error(`dedup-routing.json: no intent ${intent}`);
        return { text, label };
      }),
    },
  ];
}

/** What a model embeds for a task: what is searched (`documents`) and what asks (`queries`). */
export function textsOf(task: Task): {
  documents: string[];
  queries: string[];
} {
  switch (task.kind) {
    case 'retrieval':
      return {
        documents: task.documents,
        queries: task.queries.map((query) => query.text),
      };
    case 'duplicates':
      return { documents: task.texts, queries: [] };
    case 'routing':
      return {
        documents: task.labels,
        queries: task.messages.map((message) => message.text),
      };
  }
}
