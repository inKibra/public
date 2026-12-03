/** @jsxImportSource react */

import { afterEach, describe, expect, test, vi } from 'bun:test';
import '@inkibra/test-support/dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { IValidation } from 'typia/lib/module';
import type { BaseEventStreamEventTypes } from '../constants/event-stream';
import { createEventStreamBus } from './event-stream-bus';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from './event-stream-route';
import { Ok } from './result';
import {
  type EventStreamHandler,
  useEventStream,
  useLive,
} from './use-event-stream-hooks';

type TestEvents = BaseEventStreamEventTypes & {
  progress: { percent: number };
};

type TestCompletion = { outputId: string };
type TestCompletionError = { code: string };

function valid<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function invalid<T>(data: unknown): IValidation<T> {
  return {
    success: false,
    data,
    errors: [{ path: '$input', expected: 'valid test payload', value: data }],
  };
}

const route = createEventStreamRoute({
  name: 'hookProgress',
  path: '/events/:jobId',
  schema: defineEventStreamSchema({
    pathParams: (input) =>
      typeof input === 'object' &&
      input !== null &&
      'jobId' in input &&
      typeof input.jobId === 'string'
        ? valid({ jobId: input.jobId })
        : invalid<{ jobId: string }>(input),
    pathQuery: (input) =>
      typeof input === 'object' &&
      input !== null &&
      'cursor' in input &&
      typeof input.cursor === 'number'
        ? valid({ cursor: input.cursor })
        : invalid<{ cursor: number }>(input),
    eventTypes: (input) =>
      typeof input === 'object' &&
      input !== null &&
      'progress' in input &&
      typeof input.progress === 'object' &&
      input.progress !== null &&
      'percent' in input.progress &&
      typeof input.progress.percent === 'number'
        ? valid<Partial<TestEvents>>({
            progress: { percent: input.progress.percent },
          })
        : invalid<Partial<TestEvents>>(input),
    completionData: (input) =>
      typeof input === 'object' &&
      input !== null &&
      'outputId' in input &&
      typeof input.outputId === 'string'
        ? valid({ outputId: input.outputId })
        : invalid<TestCompletion>(input),
    completionError: (input) =>
      typeof input === 'object' &&
      input !== null &&
      'code' in input &&
      typeof input.code === 'string'
        ? valid({ code: input.code })
        : invalid<TestCompletionError>(input),
  }),
});

const bus = createEventStreamBus<
  TestEvents,
  TestCompletion,
  TestCompletionError
>({
  onConnect() {},
  onDisconnect() {},
});

const handler: EventStreamHandler<typeof route> = {
  name: route.name,
  getBus: () => bus,
};

let root: Root | undefined;

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => root?.unmount());
    root = undefined;
  }
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('useEventStream', () => {
  test('receives validated named events, status, and completion from the shared bus', async () => {
    const progress: number[] = [];
    const completions: TestCompletion[] = [];

    function Probe(): React.ReactNode {
      const stream = useEventStream(
        handler,
        {
          pathParams: { jobId: 'job-1' },
          pathQuery: { cursor: 0 },
        },
        {
          handlers: {
            progress: (event) => progress.push(event.percent),
          },
          onComplete: (result) => {
            if (result.type === 'Ok') completions.push(result.value);
          },
        },
      );
      return <output>{stream.status}</output>;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root?.render(<Probe />));

    await act(async () => {
      bus._setStatus('connected');
      bus._publish('progress', { percent: 42 });
      bus._complete(Ok({ outputId: 'output-1' }));
    });

    expect(progress).toEqual([42]);
    expect(completions).toEqual([{ outputId: 'output-1' }]);
    expect(container.textContent).toBe('completed');
  });

  test('does not reconnect when an equivalent handler object is recreated on render', async () => {
    let connections = 0;

    function Probe({ tick }: { tick: number }): React.ReactNode {
      const changingHandler: EventStreamHandler<typeof route> = {
        name: route.name,
        getBus: () => {
          connections++;
          return bus;
        },
      };
      useLive(
        0,
        changingHandler,
        { pathParams: { jobId: 'job-1' }, pathQuery: { cursor: 0 } },
        {},
        undefined,
        { retry: false },
      );
      return <output>{tick}</output>;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root?.render(<Probe tick={0} />));
    await act(async () => root?.render(<Probe tick={1} />));

    expect(connections).toBe(1);
  });

  test('a pending retry cannot replace the newly selected job subscription', async () => {
    vi.useFakeTimers();
    const oldJob = createEventStreamBus<
      TestEvents,
      TestCompletion,
      TestCompletionError
    >({
      onConnect() {},
      onDisconnect() {},
    });
    const newJob = createEventStreamBus<
      TestEvents,
      TestCompletion,
      TestCompletionError
    >({
      onConnect() {},
      onDisconnect() {},
    });
    const jobs: EventStreamHandler<typeof route> = {
      name: route.name,
      getBus: ({ pathParams }) =>
        pathParams.jobId === 'old' ? oldJob : newJob,
    };
    function Probe({ jobId }: { jobId: string }): React.ReactNode {
      const live = useLive(
        0,
        jobs,
        { pathParams: { jobId }, pathQuery: { cursor: 0 } },
        {},
        { progress: (_state, event) => event.percent },
        { retryDelay: 1000 },
      );
      return <output>{live.data}</output>;
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root?.render(<Probe jobId="old" />));
    await act(async () => oldJob._setStatus('error'));
    await act(async () => root?.render(<Probe jobId="new" />));
    await act(async () => newJob._publish('progress', { percent: 42 }));
    expect(container.textContent).toBe('42');

    await act(async () => vi.advanceTimersByTime(1000));
    await act(async () => oldJob._publish('progress', { percent: 99 }));
    expect(container.textContent).toBe('42');
    await act(async () => newJob._publish('progress', { percent: 80 }));
    expect(container.textContent).toBe('80');
  });
});
