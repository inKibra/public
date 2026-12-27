// A text-embedding run's input, as Workers AI's embedding models take it
// (the published input schema of `@cf/baai/bge-*`,
// drills/fixtures/ai/schemas): `{ text: string | string[], pooling? }`, a
// text at least one character and an array at most 100 (`MAX_TEXTS`); or
// `{ requests: [{ text, pooling? }, …] }`, whose texts are embedded in
// order into one answer. Every provider that embeds without Cloudflare
// reads its input here, so that they refuse the same things.
//
// `pooling` may only be `mean` here: Cloudflare's bge models also take
// `cls`, which the other providers' models cannot offer (a static model
// has no `[CLS]` token; Bedrock's models pool as they were trained).

import { AI_ERROR } from './errors';

/** Workers AI's limit on one request's texts; here also on a run's `requests`, and on their texts together. */
export const MAX_TEXTS = 100;
/**
 * One text's limit, in characters. Workers AI's models read 512 tokens of a
 * text and no more; nothing longer than this is worth a run, and without a
 * limit one run could ask the node to hold any amount.
 */
export const MAX_TEXT_CHARACTERS = 32_768;

const where = (path: string) => (path === '' ? "'/'" : `'${path}'`);

/** One request's texts, checked as Workers AI's input schema checks them. */
function textsOf(request: unknown, path: string): string[] {
  if (typeof request !== 'object' || request === null || Array.isArray(request))
    throw AI_ERROR.schema(
      `Type mismatch of ${where(path)}, 'object' not in 'object'`,
    );
  const { text, pooling } = request as { text?: unknown; pooling?: unknown };
  if (text === undefined)
    throw AI_ERROR.schema(`required properties at ${where(path)} are 'text'`);
  const texts = Array.isArray(text) ? text : [text];
  // (Cloudflare's schema names no minimum; there is nothing to embed.)
  if (texts.length === 0) throw AI_ERROR.schema(`'${path}/text' has no items`);
  if (Array.isArray(text) && text.length > MAX_TEXTS)
    throw AI_ERROR.schema(
      `'${path}/text' has ${text.length} items, more than the ${MAX_TEXTS} allowed`,
    );
  for (const [n, item] of texts.entries()) {
    const at = Array.isArray(text) ? `${path}/text/${n}` : `${path}/text`;
    if (typeof item !== 'string')
      throw AI_ERROR.schema(`Type mismatch of '${at}', 'string' expected`);
    if (item.length === 0)
      throw AI_ERROR.schema(`'${at}' is shorter than 1 character`);
    if (item.length > MAX_TEXT_CHARACTERS)
      throw AI_ERROR.schema(
        `'${at}' is ${item.length} characters, more than the ${MAX_TEXT_CHARACTERS} allowed`,
      );
  }
  if (pooling !== undefined && pooling !== 'mean')
    throw AI_ERROR.schema(
      pooling === 'cls'
        ? `'${path}/pooling' is 'cls': this model pools by mean only (cls pooling is Cloudflare's bge models')`
        : `'${path}/pooling' must be one of 'mean', 'cls'`,
    );
  return texts as string[];
}

/** Every text an embedding run asks for, in order (`text`, or each of `requests`). */
export function embeddingTexts(inputs: Record<string, unknown>): string[] {
  const { requests } = inputs;
  if (requests === undefined) return textsOf(inputs, '');
  if (!Array.isArray(requests))
    throw AI_ERROR.schema("Type mismatch of '/requests', 'array' expected");
  if (requests.length === 0)
    throw AI_ERROR.schema("required properties at '/requests/0' are 'text'");
  if (requests.length > MAX_TEXTS)
    throw AI_ERROR.schema(
      `'/requests' has ${requests.length} items, more than the ${MAX_TEXTS} allowed`,
    );
  const texts: string[] = [];
  for (const [n, request] of requests.entries()) {
    texts.push(...textsOf(request, `/requests/${n}`));
    // (Checked as it grows: a run never holds more than it may embed.)
    if (texts.length > MAX_TEXTS)
      throw AI_ERROR.schema(
        `'/requests' asks for more than ${MAX_TEXTS} texts in all`,
      );
  }
  return texts;
}
