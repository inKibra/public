// A Workers WebSocket that Cell's provider holds the other end of: what a
// `websocket` run answers when the provider's own stream speaks another
// protocol (Transcribe's), so the Worker sees Workers AI's (Nova-3's) API:
// `accept()`, `send()`, `close()`, and `message`/`close`/`error` events.

type Listener = (event: Event) => void;

export class AdaptedWebSocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 1;
  #accepted = false;
  #early: Event[] = [];
  constructor(
    private readonly handlers: {
      /** What the Worker sends. */
      send(data: string | ArrayBuffer | ArrayBufferView): void;
      /** The Worker closes it. */
      close(code: number, reason: string): void;
    },
  ) {
    super();
  }

  accept(): void {
    this.#accepted = true;
    for (const event of this.#early.splice(0)) super.dispatchEvent(event);
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (this.readyState !== 1) throw new TypeError('the WebSocket is closed');
    if (data instanceof Blob) {
      void data.arrayBuffer().then((bytes) => this.handlers.send(bytes));
      return;
    }
    this.handlers.send(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.handlers.close(code, reason);
  }

  /** The provider's side: a message for the Worker. */
  deliver(data: string): void {
    this.#emit(new MessageEvent('message', { data }));
  }

  /** The provider's side: the stream ended. */
  ended(code: number, reason: string): void {
    if (this.readyState === 3 && code !== 1000) return;
    this.readyState = 3;
    this.#emit(
      new CloseEvent('close', { code, reason, wasClean: code !== 1006 }),
    );
  }

  failed(message: string): void {
    this.#emit(Object.assign(new Event('error'), { message }));
  }

  #emit(event: Event): void {
    // (Events wait for `accept()`, as a Workers socket's do.)
    if (this.#accepted) super.dispatchEvent(event);
    else this.#early.push(event);
  }

  override addEventListener(
    type: string,
    listener: Listener | EventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    super.addEventListener(type, listener, options);
  }
}

/** A 101 carrying `socket`, as a `websocket` run answers. */
export function socketResponse(socket: unknown): Response {
  const response = new Response(null, {
    status: 101,
    webSocket: socket,
  } as unknown as ResponseInit);
  if ((response as { webSocket?: unknown }).webSocket !== socket)
    Object.defineProperty(response, 'webSocket', {
      value: socket,
      enumerable: true,
    });
  return response;
}
