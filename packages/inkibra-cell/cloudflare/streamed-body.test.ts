import { describe, expect, test } from 'bun:test';
import { fromBase64 } from '../executor/protocol';
import {
  BODY_HANDLE_HEADER,
  BODY_LENGTH_HEADER,
  IncomingBodies,
  outgoingBody,
  pulledBody,
  pulledHeaders,
  StreamedBodies,
} from './streamed-body';

const text = (parts: readonly string[]) =>
  parts.map((part) => new TextDecoder().decode(fromBase64(part))).join('');

/** A body the test writes to as it goes. */
function writable() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    body,
    write: (value: string) =>
      controller.enqueue(new TextEncoder().encode(value)),
    end: () => controller.close(),
    fail: (error: Error) => controller.error(error),
  };
}

describe('StreamedBodies', () => {
  test('a body that ends at once is answered whole', async () => {
    const bodies = new StreamedBodies();
    const answer = await bodies.respond(new Response('whole'), true);
    expect(answer.headers.some(([name]) => name === BODY_HANDLE_HEADER)).toBe(
      false,
    );
    expect(new TextDecoder().decode(fromBase64(answer.body))).toBe('whole');
  });

  test('a body still being written is answered with what it holds and a handle; pulls take the rest as it is written', async () => {
    const bodies = new StreamedBodies();
    const stream = writable();
    stream.write('first ');
    const answer = await bodies.respond(
      new Response(stream.body, {
        headers: { 'content-type': 'text/event-stream', 'content-length': '9' },
      }),
      true,
    );
    const handle = answer.headers.find(
      ([name]) => name === BODY_HANDLE_HEADER,
    )?.[1];
    expect(handle).toBeDefined();
    // The answer carries only the start: its length travels beside it, and
    // the caller's response names it again.
    expect(
      answer.headers.some(([name]) => name.toLowerCase() === 'content-length'),
    ).toBe(false);
    expect(
      answer.headers.find(([name]) => name === BODY_LENGTH_HEADER)?.[1],
    ).toBe('9');
    const caller = new Headers(pulledHeaders(answer.headers));
    expect(caller.get('content-length')).toBe('9');
    expect(caller.get('content-type')).toBe('text/event-stream');
    expect(caller.has(BODY_HANDLE_HEADER)).toBe(false);
    expect(new TextDecoder().decode(fromBase64(answer.body))).toBe('first ');
    if (handle === undefined) throw new Error('no handle');

    // Nothing written yet: the pull waits, then answers with nothing.
    expect(await bodies.read(handle, 20)).toEqual({ parts: [], done: false });
    // Written while a pull waits: it is answered at once, with all written.
    const waiting = bodies.read(handle, 5_000);
    stream.write('second ');
    stream.write('third');
    const pulled = await waiting;
    expect(text(pulled.parts)).toBe('second third');
    stream.end();
    expect(await bodies.read(handle, 1_000)).toEqual({ parts: [], done: true });
    // Ended: the handle is gone.
    expect((await bodies.read(handle, 10)).error).toBe('the body is gone');
  });

  test('a caller that cannot pull is answered whole, however long the body takes', async () => {
    const bodies = new StreamedBodies();
    const stream = writable();
    const answering = bodies.respond(new Response(stream.body), false);
    stream.write('slow ');
    await Bun.sleep(20);
    stream.write('body');
    stream.end();
    const answer = await answering;
    expect(answer.headers.some(([name]) => name === BODY_HANDLE_HEADER)).toBe(
      false,
    );
    expect(new TextDecoder().decode(fromBase64(answer.body))).toBe('slow body');
  });

  test('cancelling a handle cancels the body', async () => {
    const bodies = new StreamedBodies();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const answer = await bodies.respond(new Response(body), true);
    const handle = answer.headers.find(
      ([name]) => name === BODY_HANDLE_HEADER,
    )?.[1];
    if (handle === undefined) throw new Error('no handle');
    bodies.cancel(handle);
    await Bun.sleep(0);
    expect(cancelled).toBe(true);
  });
});

describe('pulledBody', () => {
  test('reads the answer, then each pull, until the body ends; cancelling tells the object', async () => {
    const bodies = new StreamedBodies();
    const stream = writable();
    stream.write('a');
    const answer = await bodies.respond(new Response(stream.body), true);
    const handle = answer.headers.find(
      ([name]) => name === BODY_HANDLE_HEADER,
    )?.[1];
    if (handle === undefined) throw new Error('no handle');
    const calls: string[] = [];
    const call = async (method: 'readBody' | 'cancelBody', args: unknown[]) => {
      calls.push(method);
      return method === 'readBody'
        ? bodies.read(String(args[0]), 1_000)
        : bodies.cancel(String(args[0]));
    };
    const reader = pulledBody(
      fromBase64(answer.body),
      handle,
      call,
    ).getReader();
    const decoded = async () =>
      new TextDecoder().decode((await reader.read()).value);
    expect(await decoded()).toBe('a');
    const next = decoded();
    stream.write('b');
    expect(await next).toBe('b');
    stream.end();
    expect((await reader.read()).done).toBe(true);
    expect(calls.every((method) => method === 'readBody')).toBe(true);

    // A reader that goes away cancels the object's body.
    const other = writable();
    const second = await bodies.respond(new Response(other.body), true);
    const secondHandle = second.headers.find(
      ([name]) => name === BODY_HANDLE_HEADER,
    )?.[1];
    if (secondHandle === undefined) throw new Error('no handle');
    await pulledBody(new Uint8Array(), secondHandle, call).cancel();
    expect(calls.at(-1)).toBe('cancelBody');
  });
});

describe('request bodies (IncomingBodies, outgoingBody)', () => {
  test('a body that ends at once goes whole', async () => {
    const outgoing = await outgoingBody(new Response('whole').body!);
    expect(outgoing.type).toBe('whole');
    if (outgoing.type === 'whole')
      expect(new TextDecoder().decode(outgoing.bytes)).toBe('whole');
  });

  test('a body still being sent reaches the object as it is written, whichever of the fetch and the first write arrives first', async () => {
    const stream = writable();
    stream.write('first ');
    const outgoing = await outgoingBody(stream.body);
    expect(outgoing.type).toBe('streaming');
    if (outgoing.type !== 'streaming') return;
    const incoming = new IncomingBodies();
    const calls: string[] = [];
    // The writes reach the object before its fetch does.
    const sending = outgoing.send(async (method, args) => {
      calls.push(method);
      if (method === 'writeBody')
        incoming.write(args[0] as string, args[1] as string);
      else if (method === 'endBody') incoming.end(args[0] as string);
      else incoming.abort(args[0] as string, args[1] as string);
    });
    await Bun.sleep(5);
    const reader = incoming.body(outgoing.handle).getReader();
    const decode = async () =>
      new TextDecoder().decode((await reader.read()).value);
    expect(await decode()).toBe('first ');
    stream.write('second');
    expect(await decode()).toBe('second');
    stream.end();
    await sending;
    expect((await reader.read()).done).toBe(true);
    expect(calls).toEqual(['writeBody', 'writeBody', 'endBody']);
  });

  test("a body that fails while being sent fails the object's request", async () => {
    const stream = writable();
    stream.write('part');
    const outgoing = await outgoingBody(stream.body);
    if (outgoing.type !== 'streaming') throw new Error('expected streaming');
    const incoming = new IncomingBodies();
    const reader = incoming.body(outgoing.handle).getReader();
    const sending = outgoing.send(async (method, args) => {
      if (method === 'writeBody')
        incoming.write(args[0] as string, args[1] as string);
      else if (method === 'abortBody')
        incoming.abort(args[0] as string, args[1] as string);
    });
    expect((await reader.read()).done).toBe(false);
    stream.fail(new Error('the client went away'));
    await sending;
    expect(reader.read()).rejects.toThrow('request body: the client went away');
  });
});
