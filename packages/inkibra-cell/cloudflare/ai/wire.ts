// How `env.AI`'s calls travel between an app process and the node's AI
// (node.ts, capabilities/handler.ts): the routes, a run's inputs as JSON
// with their binary values marked, and a failure as the binding throws it.
//
//   POST /ai/run                 { model, inputs, options } -> the model's raw response
//   GET  /ai/run?run=<base64url> (a WebSocket upgrade)      -> the model's socket
//   POST /ai/models              params                     -> rows
//   POST /ai/markdown            multipart: `options`, `file<n>` -> conversions
//   GET  /ai/markdown/supported                             -> formats
//   POST /ai/websearch           request                    -> the gateway's response
//
// A failure is a response with `x-cell-error: 1` and `{ name, message }`.

import { InferenceUpstreamError } from './errors';
import type { RunOptions } from './types';

export const ERROR_HEADER = 'x-cell-error';

/** What a run carries to the node: `signal` stays in the app (its abort ends the request). */
export type RunCall = {
  model: string;
  inputs: Record<string, unknown>;
  options: Omit<RunOptions, 'signal'>;
};

const MARK = '$cell-bytes';
type Kind = 'bytes' | 'buffer' | 'blob' | 'stream';
type Marked = { [MARK]: Kind; data: string; type?: string };

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const marked = (kind: Kind, bytes: Uint8Array, type?: string): Marked => ({
  [MARK]: kind,
  data: base64(bytes),
  ...(type === undefined || type === '' ? {} : { type }),
});

/**
 * A run's inputs as JSON: an audio body, an image's bytes or a multipart
 * form travel as base64, marked with what they were (a stream is read
 * whole: a run's input is one request's body).
 */
export async function encodeInputs(value: unknown): Promise<unknown> {
  if (value instanceof Uint8Array) return marked('bytes', value);
  if (ArrayBuffer.isView(value))
    return marked(
      'bytes',
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    );
  if (value instanceof ArrayBuffer)
    return marked('buffer', new Uint8Array(value));
  if (value instanceof Blob)
    return marked(
      'blob',
      new Uint8Array(await value.arrayBuffer()),
      value.type,
    );
  if (value instanceof ReadableStream)
    return marked(
      'stream',
      new Uint8Array(await new Response(value).arrayBuffer()),
    );
  if (Array.isArray(value)) return await Promise.all(value.map(encodeInputs));
  if (typeof value === 'object' && value !== null) {
    const entries = await Promise.all(
      Object.entries(value).map(
        async ([key, item]) => [key, await encodeInputs(item)] as const,
      ),
    );
    return Object.fromEntries(entries);
  }
  return value;
}

const isMarked = (value: object): value is Marked =>
  MARK in value && 'data' in value;

/** The inputs as the app gave them (`encodeInputs` undone). */
export function decodeInputs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeInputs);
  if (typeof value !== 'object' || value === null) return value;
  if (isMarked(value)) {
    const bytes = new Uint8Array(Buffer.from(value.data, 'base64'));
    switch (value[MARK]) {
      case 'buffer':
        return bytes.buffer;
      case 'blob':
        return new Blob([bytes], { type: value.type ?? '' });
      case 'stream':
        return new Response(bytes).body;
      default:
        return bytes;
    }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, decodeInputs(item)]),
  );
}

/** A WebSocket run's call, in its upgrade's URL (`run`). */
export const runParameter = (call: RunCall): string =>
  Buffer.from(JSON.stringify(call)).toString('base64url');
export const runFromParameter = (text: string): string =>
  Buffer.from(text, 'base64url').toString('utf8');

/** A failure as the node answers it. */
export function failure(error: unknown, status = 500): Response {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  return Response.json(
    { name, message, ...(code === undefined ? {} : { code }) },
    { status, headers: { [ERROR_HEADER]: '1' } },
  );
}

type Failure = { name?: string; message?: string; code?: string };

/** The error a failure answer stands for, as the binding throws it (Workers AI's `InferenceUpstreamError` for its own). */
export async function failed(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as Failure;
  const message = body.message ?? `the node answered ${response.status}`;
  if (body.name === 'AiError' || body.name === 'AiGatewayError')
    return new InferenceUpstreamError(message, body.name);
  const error =
    body.name === 'TypeError' ? new TypeError(message) : new Error(message);
  if (body.code !== undefined) Object.assign(error, { code: body.code });
  return error;
}

/** Whether a node answer is a failure (`failed` reads it). */
export const isFailure = (response: Response): boolean =>
  response.headers.get(ERROR_HEADER) === '1';
