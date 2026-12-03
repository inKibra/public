// What `ws` is to application code on Cell: Bun's own (the built-in that
// the name means in Bun), with each WebSocket's connection carried by the
// node (cell/ws-carry.ts) and its events delivered as the code that made
// it. Servers and the rest of the module are Bun's, untouched.
//
// CommonJS, so that `require('ws')` is the class itself, as the package's is.

const Native = require('ws');

const CARRY = Symbol.for('inkibra-cell.ws');
const CARRIED = Symbol('carried');
const WRAPPED = Symbol('wrapped');
const WAITING = Symbol('waiting');

class WebSocket extends Native {
  constructor(address, protocols, options) {
    if (
      protocols !== undefined &&
      protocols !== null &&
      typeof protocols === 'object' &&
      !Array.isArray(protocols)
    ) {
      options = protocols;
      protocols = undefined;
    }
    const carrier = globalThis[CARRY];
    const carried =
      carrier === undefined ? undefined : carrier.open(String(address));
    super(
      address,
      protocols,
      carried === undefined ? options : { ...options, proxy: carried.proxy },
    );
    this[CARRIED] = carried;
  }

  emit(event, ...args) {
    const carried = this[CARRIED];
    if (carried === undefined) return super.emit(event, ...args);
    const deliver = carried.resume((...values) => super.emit(event, ...values));
    // A refusal is the node's, and says why; Bun's client knows only that
    // the proxy said no. (What follows an error waits its turn behind it.)
    if (event === 'error')
      this[WAITING] = carried.why().then(
        (reason) => deliver(reason ?? args[0]),
        () => deliver(...args),
      );
    else if (this[WAITING] !== undefined)
      this[WAITING] = this[WAITING].then(() => deliver(...args));
    else deliver(...args);
    return true;
  }

  // (The DOM-style listeners go to Bun's client directly, not through `emit`.)
  addEventListener(type, listener, options) {
    const carried = this[CARRIED];
    if (carried === undefined || typeof listener !== 'function')
      return super.addEventListener(type, listener, options);
    listener[WRAPPED] ??= carried.resume((event) => listener.call(this, event));
    return super.addEventListener(type, listener[WRAPPED], options);
  }

  removeEventListener(type, listener, options) {
    return super.removeEventListener(
      type,
      (typeof listener === 'function' && listener[WRAPPED]) || listener,
      options,
    );
  }
}

for (const name of ['onopen', 'onmessage', 'onclose', 'onerror']) {
  const native = Object.getOwnPropertyDescriptor(Native.prototype, name);
  if (native === undefined || native.set === undefined) continue;
  const KEPT = Symbol(name);
  Object.defineProperty(WebSocket.prototype, name, {
    configurable: true,
    enumerable: true,
    get() {
      return this[KEPT] ?? null;
    },
    set(listener) {
      this[KEPT] = listener;
      const carried = this[CARRIED];
      native.set.call(
        this,
        carried === undefined || typeof listener !== 'function'
          ? listener
          : carried.resume((event) => listener.call(this, event)),
      );
    },
  });
}

// The module, as the package's: the class, with the rest hung on it.
for (const name of Object.getOwnPropertyNames(Native)) {
  if (['length', 'name', 'prototype', 'WebSocket'].includes(name)) continue;
  Object.defineProperty(
    WebSocket,
    name,
    Object.getOwnPropertyDescriptor(Native, name),
  );
}
WebSocket.WebSocket = WebSocket;
WebSocket.default = WebSocket;

module.exports = WebSocket;
