// The loader helper's prelude: what the engine runs before any loaded code
// (docs/environments.md, "Worker Loader"). It follows codec.js in one
// module, and gives the loaded code:
//
// - the few globals the engine lacks that code written for a Worker
//   expects (console, crypto's random values, TextEncoder and TextDecoder,
//   structuredClone, performance);
// - `env`, as the caller passed it: data, and functions that are calls
//   back to the caller (a host call: the code waits, the caller answers);
// - `__dispatch`, by which the helper starts each call.
//
// Not here: fetch, timers, URL, streams, Request and Response. Loaded code
// has no network and no clock of its own; what it needs of the world it
// asks its caller for.

const codec = loaderCodec();

// ---- globals -----------------------------------------------------------------

const render = (value) => {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(codec.encode(value));
  } catch {
    return String(value);
  }
};
const log = (level) => (...args) => __log(level, args.map(render).join(' '));
// (Not frozen, nor the ones below: code takes them as prototypes of its own and sets members on those.)
globalThis.console = { log: log('log'), info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug'), trace: log('trace') };

const hex = (byte) => byte.toString(16).padStart(2, '0');
globalThis.crypto ??= {
  getRandomValues(view) {
    if (!ArrayBuffer.isView(view)) throw new TypeError('getRandomValues: a typed array');
    if (view.byteLength > 65536) throw new RangeError('getRandomValues: at most 65536 bytes');
    new Uint8Array(view.buffer, view.byteOffset, view.byteLength).set(new Uint8Array(__random(view.byteLength)));
    return view;
  },
  randomUUID() {
    const bytes = new Uint8Array(__random(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const text = [...bytes].map(hex).join('');
    return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
  },
};

// (The engine's own cannot be given other functions, as code mode does. `__now` counts from the load's start.)
globalThis.performance = { now: () => __now(), get timeOrigin() { return Date.now() - __now(); } };

globalThis.TextEncoder ??= class TextEncoder {
  get encoding() {
    return 'utf-8';
  }
  encode(text = '') {
    const string = String(text);
    const bytes = [];
    for (let i = 0; i < string.length; i++) {
      let point = string.codePointAt(i);
      if (point > 0xffff) i++;
      // A lone surrogate is written as U+FFFD.
      if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
      if (point < 0x80) bytes.push(point);
      else if (point < 0x800) bytes.push(0xc0 | (point >> 6), 0x80 | (point & 63));
      else if (point < 0x10000) bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
      else bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 63), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
    }
    return new Uint8Array(bytes);
  }
};

globalThis.TextDecoder ??= class TextDecoder {
  constructor(label = 'utf-8') {
    if (!/^utf-?8$/i.test(String(label))) throw new RangeError(`TextDecoder: only utf-8, not ${label}`);
  }
  get encoding() {
    return 'utf-8';
  }
  decode(input = new Uint8Array()) {
    const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    let out = '';
    for (let i = 0; i < bytes.length; ) {
      const first = bytes[i++];
      const more = first < 0x80 ? 0 : first >= 0xc2 && first < 0xe0 ? 1 : first >= 0xe0 && first < 0xf0 ? 2 : first >= 0xf0 && first < 0xf5 ? 3 : -1;
      if (more === -1 || i + more > bytes.length) {
        out += '\ufffd';
        continue;
      }
      let point = more === 0 ? first : first & (0x3f >> more);
      let valid = true;
      for (let k = 0; k < more; k++) {
        const next = bytes[i + k];
        if ((next & 0xc0) !== 0x80) valid = false;
        point = (point << 6) | (next & 63);
      }
      if (!valid) {
        out += '\ufffd';
        continue;
      }
      i += more;
      out += String.fromCodePoint(point);
    }
    return out;
  }
};

globalThis.structuredClone ??= (value) => codec.decode(JSON.parse(JSON.stringify(codec.encode(value))));

// ---- the caller's side ----------------------------------------------------------

const answered = (text) => {
  const answer = JSON.parse(text);
  if ('error' in answer) throw codec.decode(answer.error);
  return codec.decode(answer.ok, capability);
};
/** A capability of the caller's: a function whose calls the caller carries out. */
const capability = (id) => {
  const call = (...args) => __hostCall(JSON.stringify({ capability: id, args: codec.encode(args) })).then(answered);
  /** The same call, answered before it returns (the engine waits for the caller). */
  call.sync = (...args) => answered(__hostCallSync(JSON.stringify({ capability: id, args: codec.encode(args) })));
  return call;
};

let main;
let loaded;

const failure = (error) => ({ error: codec.encode(error instanceof Error ? error : new Error(String(error))) });

globalThis.__dispatch = (text) => {
  const request = JSON.parse(text);
  if (request.setup !== undefined) {
    main = request.setup.main;
    globalThis.env = codec.decode(request.setup.env, capability);
    globalThis.__out = JSON.stringify({ ok: null });
    return;
  }
  const { entrypoint, method, args } = request.call;
  (async () => {
    loaded ??= import(main);
    const namespace = await loaded;
    const target = namespace[entrypoint ?? 'default'];
    if (target === undefined || target === null) throw new Error(`loader: the main module has no export ${entrypoint ?? 'default'}`);
    if (typeof target[method] !== 'function') throw new TypeError(`loader: ${entrypoint ?? 'default'}.${method} is not a function`);
    return target[method](...codec.decode(args, capability));
  })().then(
    (value) => {
      try {
        globalThis.__out = JSON.stringify({ ok: codec.encode(value) });
      } catch (error) {
        globalThis.__out = JSON.stringify(failure(error));
      }
    },
    (error) => {
      globalThis.__out = JSON.stringify(failure(error));
    },
  );
};
