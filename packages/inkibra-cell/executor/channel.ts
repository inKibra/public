// One line-delimited JSON channel to the host over the process's Unix socket.

import { connect, type Socket } from 'node:net';
import type { HostMessage, ProcessMessage } from './protocol';

type Handler = (message: HostMessage) => void;
/** Runs a reply's continuation for the invocation that sent the request (the input gate). */
type Deliver = (
  invocation: number | null,
  run: () => void,
  slot?: number,
) => void;

export class Channel {
  private buffer = '';
  private nextId = 1;
  private readonly waiting = new Map<
    number,
    {
      invocation: number | null;
      slot?: number;
      kind: string;
      since: number;
      resolve: (message: HostMessage) => void;
    }
  >();
  private handler: Handler = () => {};
  private deliver: Deliver = (_invocation, run) => run();

  private constructor(private readonly socket: Socket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (
        let end = this.buffer.indexOf('\n');
        end >= 0;
        end = this.buffer.indexOf('\n')
      ) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (line.length > 0) this.dispatch(JSON.parse(line) as HostMessage);
      }
    });
    // The host closing the channel ends this process: it is the host's.
    socket.on('close', () => process.exit(0));
  }

  static open(path: string): Promise<Channel> {
    return new Promise((resolve, reject) => {
      const socket = connect({ path });
      socket.once('connect', () => resolve(new Channel(socket)));
      socket.once('error', reject);
    });
  }

  /** Requests waiting for the host's reply (diagnostics). */
  pending(): {
    id: number;
    invocation: number | null;
    kind: string;
    ms: number;
  }[] {
    return [...this.waiting].map(([id, waiter]) => ({
      id,
      invocation: waiter.invocation,
      kind: waiter.kind,
      ms: Date.now() - waiter.since,
    }));
  }

  onMessage(handler: Handler): void {
    this.handler = handler;
  }

  /** Routes every reply through `deliver` (the shim's input gate). */
  onReply(deliver: Deliver): void {
    this.deliver = deliver;
  }

  send(message: ProcessMessage): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  id(): number {
    return this.nextId++;
  }

  /**
   * Sends a message carrying `id` and resolves with the host's reply to it.
   * `invocation` is the invocation the reply resumes.
   */
  request(
    id: number,
    message: ProcessMessage,
    invocation: number | null = null,
  ): Promise<HostMessage> {
    return new Promise((resolve) => {
      this.waiting.set(id, {
        invocation,
        slot: message.slot,
        kind: message.t,
        since: Date.now(),
        resolve,
      });
      this.send(message);
    });
  }

  private dispatch(message: HostMessage): void {
    if (
      message.t === 'fetch-result' ||
      message.t === 'call-result' ||
      message.t === 'socket-result' ||
      message.t === 'container-result'
    ) {
      const waiter = this.waiting.get(message.id);
      if (waiter !== undefined) {
        this.waiting.delete(message.id);
        this.deliver(
          waiter.invocation,
          () => waiter.resolve(message),
          waiter.slot,
        );
        return;
      }
    }
    this.handler(message);
  }
}
