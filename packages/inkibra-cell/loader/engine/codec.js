// How values cross between a caller and the code it loads (the loader
// helper, docs/environments.md, "Worker Loader"): as JSON, with what JSON
// has no form for carried under a `$` tag, so a Map, a Date or bytes arrive
// as they left. One source for both sides: the helper's prelude runs it in
// the engine, and the adapter (cloudflare/node-loader.ts) in the caller.
//
// A script (one function declaration), so each side can evaluate its text.
// It uses nothing but the language: the engine has no Buffer and no btoa.
//
// Not carried: functions and class instances other than the ones below
// (they are refused, as structured clone refuses them), and cycles.
function loaderCodec() {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const LOOKUP = new Uint8Array(128);
  for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET.charCodeAt(i)] = i;
  const VIEWS = {
    Uint8Array, Int8Array, Uint8ClampedArray, Uint16Array, Int16Array, Uint32Array, Int32Array,
    Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView,
  };

  function toBase64(bytes) {
    let out = '';
    let i = 0;
    for (; i + 2 < bytes.length; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63];
    }
    if (i + 1 === bytes.length) {
      const n = bytes[i] << 16;
      out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63] + '==';
    } else if (i + 2 === bytes.length) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + '=';
    }
    return out;
  }

  function fromBase64(text) {
    let length = text.length;
    while (length > 0 && text[length - 1] === '=') length--;
    const bytes = new Uint8Array(Math.floor((length * 3) / 4));
    let at = 0;
    for (let i = 0; i < length; i += 4) {
      const a = LOOKUP[text.charCodeAt(i)];
      const b = LOOKUP[text.charCodeAt(i + 1)];
      const c = i + 2 < length ? LOOKUP[text.charCodeAt(i + 2)] : 0;
      const d = i + 3 < length ? LOOKUP[text.charCodeAt(i + 3)] : 0;
      const n = (a << 18) | (b << 12) | (c << 6) | d;
      if (at < bytes.length) bytes[at++] = n >> 16;
      if (at < bytes.length) bytes[at++] = (n >> 8) & 255;
      if (at < bytes.length) bytes[at++] = n & 255;
    }
    return bytes;
  }

  function refuse(what) {
    const error = new TypeError(`${what} cannot be passed to or from loaded code`);
    error.name = 'DataCloneError';
    return error;
  }

  /** `capability(fn)`: what stands for a function (a host capability), or undefined to refuse it. */
  function encode(value, capability) {
    const seen = new Set();
    // (Defined, never assigned: a key may be `__proto__`.)
    const properties = (v) => Object.fromEntries(Object.keys(v).map((key) => [key, walk(v[key])]));
    const walk = (v) => {
      if (v === undefined) return { $: 'undefined' };
      if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
      if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : { $: 'number', v: Object.is(v, -0) ? '-0' : String(v) };
      if (typeof v === 'bigint') return { $: 'bigint', v: String(v) };
      if (typeof v === 'function') {
        const stand = capability === undefined ? undefined : capability(v);
        if (stand === undefined) throw refuse('A function');
        return { $: 'capability', v: stand };
      }
      if (typeof v === 'symbol') throw refuse('A symbol');
      if (seen.has(v)) throw refuse('A value that contains itself');
      if (v instanceof Date) return { $: 'date', v: v.getTime() };
      if (v instanceof RegExp) return { $: 'regexp', source: v.source, flags: v.flags };
      if (v instanceof ArrayBuffer) return { $: 'bytes', type: 'ArrayBuffer', v: toBase64(new Uint8Array(v)) };
      if (ArrayBuffer.isView(v)) {
        const type = Object.keys(VIEWS).find((name) => v.constructor === VIEWS[name]);
        if (type === undefined) throw refuse('This view of bytes');
        return { $: 'bytes', type, v: toBase64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
      }
      if (v instanceof Error) {
        return {
          $: 'error',
          name: v.name,
          message: v.message,
          ...(typeof v.stack === 'string' ? { stack: v.stack } : {}),
          ...(typeof v.code === 'string' ? { code: v.code } : {}),
          ...(v.cause === undefined ? {} : { cause: walk(v.cause) }),
        };
      }
      seen.add(v);
      try {
        if (Array.isArray(v)) return v.map(walk);
        if (v instanceof Map) return { $: 'map', v: [...v].map(([key, item]) => [walk(key), walk(item)]) };
        if (v instanceof Set) return { $: 'set', v: [...v].map(walk) };
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) {
          // A class instance crosses as its own enumerable data, as JSON would carry it.
          if (typeof v.toJSON === 'function') return walk(v.toJSON());
        }
        const out = properties(v);
        return '$' in out ? { $: 'object', v: out } : out;
      } finally {
        seen.delete(v);
      }
    };
    return walk(value);
  }

  /** `capability(stand)`: the function that stands for a capability here. */
  function decode(value, capability) {
    const properties = (v) => Object.fromEntries(Object.keys(v).map((key) => [key, walk(v[key])]));
    const walk = (v) => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return v.map(walk);
      if (!('$' in v)) {
        const out = properties(v);
        return out;
      }
      switch (v.$) {
        case 'undefined':
          return undefined;
        case 'number':
          return v.v === '-0' ? -0 : Number(v.v);
        case 'bigint':
          return BigInt(v.v);
        case 'date':
          return new Date(v.v);
        case 'regexp':
          return new RegExp(v.source, v.flags);
        case 'bytes': {
          const bytes = fromBase64(v.v);
          if (v.type === 'ArrayBuffer') return bytes.buffer;
          if (v.type === 'Uint8Array') return bytes;
          const View = VIEWS[v.type];
          return v.type === 'DataView' ? new DataView(bytes.buffer) : new View(bytes.buffer, 0, bytes.byteLength / View.BYTES_PER_ELEMENT);
        }
        case 'error': {
          const error = new Error(v.message, v.cause === undefined ? undefined : { cause: walk(v.cause) });
          error.name = v.name;
          if (v.stack !== undefined) error.stack = v.stack;
          if (v.code !== undefined) error.code = v.code;
          return error;
        }
        case 'map':
          return new Map(v.v.map(([key, item]) => [walk(key), walk(item)]));
        case 'set':
          return new Set(v.v.map(walk));
        case 'object': {
          const out = properties(v.v);
          return out;
        }
        case 'capability':
          if (capability === undefined) throw refuse('A capability');
          return capability(v.v);
        default:
          throw new TypeError(`unknown value tag ${String(v.$)}`);
      }
    };
    return walk(value);
  }

  return { encode, decode, toBase64, fromBase64 };
}
