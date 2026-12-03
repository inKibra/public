// The other Worker the conformance Worker reaches through a service binding
// (`SVC`, its default entrypoint; `SVC_NAMED`, its `Named` entrypoint): Workers
// RPC between two deployments, on Cloudflare (cell-conf-do-svc) and on Cell
// (the deployment conformance-svc, svc-cell.ts).

import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';

/** Disposers that ran in this isolate, by label (a caller asks `disposedTargets`). */
const disposed = new Set<string>();

class Box extends RpcTarget {
  #value: number;
  constructor(
    value: number,
    readonly label: string,
  ) {
    super();
    this.#value = value;
  }
  add(by: number) {
    this.#value += by;
    return this.#value;
  }
  get value() {
    return this.#value;
  }
  [Symbol.dispose]() {
    disposed.add(this.label);
  }
}

export default class Svc extends WorkerEntrypoint {
  hello(name: string) {
    return `hello ${name} from the other Worker`;
  }
  get region() {
    return 'svc-region';
  }
  async apply(fn: (n: number) => unknown, n: number) {
    return await fn(n);
  }
  box(value: number, label: string) {
    return new Box(value, label);
  }
  disposedTargets(label: string) {
    return disposed.has(label);
  }
  stream(parts: string[]) {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const part = parts.shift();
        if (part === undefined) return controller.close();
        await new Promise((resolve) => setTimeout(resolve, 5));
        controller.enqueue(encoder.encode(part));
      },
    });
  }
  async consume(stream: ReadableStream<Uint8Array>) {
    return await new Response(stream).text();
  }
  fail(): never {
    throw new RangeError('out of range in the other Worker');
  }
  structured(value: unknown) {
    return { value, when: new Date(4), map: new Map([['k', 1]]) };
  }
  override fetch(request: Request) {
    return new Response(
      `svc fetch ${request.method} ${new URL(request.url).pathname}`,
    );
  }
}

export class Named extends WorkerEntrypoint {
  who() {
    return 'the Named entrypoint';
  }
}
