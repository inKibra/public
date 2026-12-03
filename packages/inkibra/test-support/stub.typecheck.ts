import { stub } from './stub';

type Port = {
  read: (key: string) => string;
  write: (key: string, value: string) => void;
  label?: string;
};

const port = stub<Port>()({
  used: { read: (key) => key.toUpperCase() },
  unused: { write: true, label: true },
});
const text: string = port.read('key');
void text;
// @ts-expect-error the returned contract must not widen to any
const invalidResult: number = port.read('key');
void invalidResult;
// @ts-expect-error callback arguments retain the owner signature
port.read(123);

// Named and factory-produced implementations infer the same partition.
const impl: Pick<Port, 'read'> = { read: (key) => key.toUpperCase() };
stub<Port>()({ used: impl, unused: { write: true, label: true } });
function createImpl() {
  return impl;
}
stub<Port>()({ used: createImpl(), unused: { write: true, label: true } });
// Contextual typing keeps literal callback results.
type Loader = {
  load: () => Promise<{ kind: 'ready'; enabled: true }>;
  close: () => void;
};
stub<Loader>()({
  used: { load: async () => ({ kind: 'ready', enabled: true }) },
  unused: { close: true },
});
stub<Port>()({ used: {}, unused: { read: true, write: true, label: true } });
// Deliberate absence of an optional member is an implementation choice.
stub<Port>()({
  used: { label: undefined },
  unused: { read: true, write: true },
});

// @ts-expect-error the required write member is not accounted for
stub<Port>()({ used: impl, unused: { label: true } });
// @ts-expect-error optional keys also require an explicit decision
stub<Port>()({ used: impl, unused: { write: true } });
// @ts-expect-error used and unused cannot overlap
stub<Port>()({ used: impl, unused: { read: true, write: true, label: true } });
stub<Port>()({
  // @ts-expect-error a misspelled used member is not part of the owner surface
  used: { read: impl.read, typo: 1 },
  // @ts-expect-error a misspelled used member is not part of the owner surface
  unused: { write: true, label: true },
});
stub<Port>()({
  used: impl,
  // @ts-expect-error a misspelled unused member is not part of the owner surface
  unused: { write: true, label: true, typo: true },
});
// @ts-expect-error the used implementation must return the owner's type
stub<Port>()({ used: { read: () => 1 }, unused: { write: true, label: true } });
// @ts-expect-error an optional member keeps its owner type
stub<Port>()({ used: { label: 3 }, unused: { read: true, write: true } });
// @ts-expect-error unused markers are explicit true values, not absence
stub<Port>()({ used: impl, unused: { write: false, label: true } });
const partial: Partial<Port> = {};
// @ts-expect-error Partial cannot claim that all members are implemented
stub<Port>()({ used: partial, unused: {} });
type GrownPort = Port & { dispose: () => void };
// @ts-expect-error growth invalidates a previously exhaustive specification
stub<GrownPort>()({ used: impl, unused: { write: true, label: true } });

const lifecycle: unique symbol = Symbol('lifecycle');
type Keyed = { [lifecycle]: () => void; 0: string };
stub<Keyed>()({ used: { 0: 'zero' }, unused: { [lifecycle]: true } });
// @ts-expect-error unique symbol members cannot silently disappear
stub<Keyed>()({ used: { 0: 'zero' }, unused: {} });
// @ts-expect-error call signatures need a real function, not an object stub
stub<(key: string) => string>()({ used: {}, unused: {} });
// @ts-expect-error constructors need a real implementation
stub<new () => Port>()({ used: {}, unused: {} });
// @ts-expect-error an open dictionary cannot have an exhaustive unused-key list
stub<Record<string, number>>()({ used: {}, unused: {} });
// @ts-expect-error numeric index signatures cannot be exhaustively stubbed
stub<Record<number, string>>()({ used: {}, unused: {} });
// @ts-expect-error broad symbol dictionaries are not finite unique-symbol fields
stub<Record<symbol, string>>()({ used: {}, unused: {} });
type Variant =
  | { kind: 'reader'; read: () => string }
  | { kind: 'writer'; write: () => void };
// @ts-expect-error common union keys do not account for every variant's fields
stub<Variant>()({ used: { kind: 'reader' }, unused: {} });
stub<Extract<Variant, { kind: 'reader' }>>()({
  used: { kind: 'reader' },
  unused: { read: true },
});
