import { expect, test } from 'bun:test';
import { createEventStreamBus, readEventStreamBus } from './event-stream-bus';
import { Ok } from './result';

type Events = {
  terminal: { id: string };
};

type Completion = { id: string };
type CompletionError = { message: string };

test('registers all synchronous listeners before connecting the stream', async () => {
  const events: Events['terminal'][] = [];
  const completions: Completion[] = [];
  let bus: ReturnType<
    typeof createEventStreamBus<Events, Completion, CompletionError>
  >;

  bus = createEventStreamBus<Events, Completion, CompletionError>({
    onConnect: () => {
      bus._publish('terminal', { id: 'terminal-event' });
      bus._complete(Ok({ id: 'terminal-completion' }));
    },
    onDisconnect: () => undefined,
  });

  bus.subscribe('terminal', (event) => events.push(event));
  bus.onComplete((result) => {
    if (result.type === 'Ok') completions.push(result.value);
  });

  await Promise.resolve();

  expect(events).toEqual([{ id: 'terminal-event' }]);
  expect(completions).toEqual([{ id: 'terminal-completion' }]);
});

test('readEventStreamBus yields events in order and returns the completion', async () => {
  let bus: ReturnType<
    typeof createEventStreamBus<Events, Completion, CompletionError>
  >;
  let disconnected = 0;
  bus = createEventStreamBus<Events, Completion, CompletionError>({
    onConnect: () => {
      queueMicrotask(() => {
        bus._publish('terminal', { id: 'one' });
        bus._publish('terminal', { id: 'two' });
        bus._complete(Ok({ id: 'done' }));
      });
    },
    onDisconnect: () => {
      disconnected += 1;
    },
  });
  const seen: string[] = [];
  const reading = readEventStreamBus<
    Events,
    Completion,
    CompletionError,
    'terminal'
  >(bus, ['terminal']);
  let step = await reading.next();
  while (step.done !== true) {
    seen.push(step.value.data.id);
    step = await reading.next();
  }
  expect(seen).toEqual(['one', 'two']);
  expect(step.value).toEqual({ type: 'complete', result: Ok({ id: 'done' }) });
  // A completed stream is closed by its provider; the reader does not disconnect it.
  expect(disconnected).toBe(0);
});

test('readEventStreamBus ends on an error status and on abort, disconnecting', async () => {
  let failing: ReturnType<
    typeof createEventStreamBus<Events, Completion, CompletionError>
  >;
  failing = createEventStreamBus<Events, Completion, CompletionError>({
    onConnect: () => queueMicrotask(() => failing._setStatus('error')),
    onDisconnect: () => undefined,
  });
  const failed = await readEventStreamBus<
    Events,
    Completion,
    CompletionError,
    'terminal'
  >(failing, ['terminal']).next();
  expect(failed).toEqual({ done: true, value: { type: 'error' } });

  let disconnected = 0;
  const idle = createEventStreamBus<Events, Completion, CompletionError>({
    onConnect: () => undefined,
    onDisconnect: () => {
      disconnected += 1;
    },
  });
  const controller = new AbortController();
  const reading = readEventStreamBus<
    Events,
    Completion,
    CompletionError,
    'terminal'
  >(idle, ['terminal'], controller.signal);
  const next = reading.next();
  controller.abort();
  expect(await next).toEqual({ done: true, value: { type: 'aborted' } });
  expect(disconnected).toBe(1);
});

test('readEventStreamBus disconnects on abort while its reader is not pulling', async () => {
  let disconnected = 0;
  let bus: ReturnType<
    typeof createEventStreamBus<Events, Completion, CompletionError>
  >;
  bus = createEventStreamBus<Events, Completion, CompletionError>({
    onConnect: () =>
      queueMicrotask(() => bus._publish('terminal', { id: 'a' })),
    onDisconnect: () => {
      disconnected += 1;
    },
  });
  const controller = new AbortController();
  const reading = readEventStreamBus<
    Events,
    Completion,
    CompletionError,
    'terminal'
  >(bus, ['terminal'], controller.signal);
  // The reader takes one event, then stops pulling (suspended at its yield).
  expect((await reading.next()).value).toEqual({
    event: 'terminal',
    data: { id: 'a' },
  });
  controller.abort();
  expect(disconnected).toBe(1);
});
