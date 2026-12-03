type IsUnion<T, Whole = T> = T extends Whole
  ? [Whole] extends [T]
    ? false
    : true
  : never;

// Exhaustiveness requires a finite, single object surface. Use complete owner
// fixtures for records/unions and real typed callbacks for callable values.
type FiniteObject<T> =
  IsUnion<T> extends true
    ? never
    : string extends keyof T
      ? never
      : number extends keyof T
        ? never
        : symbol extends keyof T
          ? never
          : T extends (...args: never[]) => unknown
            ? never
            : T extends abstract new (...args: never[]) => unknown
              ? never
              : unknown;

/**
 * Exhaustive test collaborator. Every public key, including optional and
 * symbol keys, must be implemented in `used` or explicitly marked `unused`.
 *
 * ```ts
 * const port = stub<Port>()({
 *   used: { read: async (key) => contents.get(key) },
 *   unused: { write: true, close: true },
 * });
 * ```
 *
 * Adding a member to Port invalidates the fixture at compile time. Reading,
 * writing, probing, defining or deleting an unused member throws at runtime.
 * To model an optional member's absence deliberately, put `key: undefined`
 * in `used`; `unused` means the scenario must not inspect that member at all.
 *
 * This is not a domain-data constructor or a substitute for real owned
 * machinery. Callable/indexed surfaces need real callbacks/complete records;
 * narrow unions to the intended owner variant or use its real fixture.
 */
export function stub<T extends object>() {
  // Infer the partition from `used` only. Inferring it from `unused` leaves
  // `used` contextually typed against an unresolved partition, which widens
  // literal callback results (`kind: 'ready'` becomes `string`).
  return <UsedKey extends keyof T>(
    spec: {
      used: Pick<T, UsedKey> & Record<UsedKey, unknown>;
      unused: Record<Exclude<keyof T, NoInfer<UsedKey>>, true> &
        Partial<Record<NoInfer<UsedKey>, never>>;
    } & FiniteObject<T>,
  ): T => {
    // Copy descriptors, not values: constructing a stub must not invoke a
    // getter, drop a non-enumerable member or discard the supplied prototype.
    const target: object = Object.create(
      Object.getPrototypeOf(spec.used),
      Object.getOwnPropertyDescriptors(spec.used),
    );
    const unused = new Set<PropertyKey>(Reflect.ownKeys(spec.unused));
    for (const key of unused) {
      if (Object.hasOwn(target, key)) {
        throw new Error(`stub: ${String(key)} is both used and unused`);
      }
    }
    function guard(key: PropertyKey, operation: string): void {
      if (unused.has(key)) {
        throw new Error(
          `stub: cannot ${operation} ${String(key)}; it was declared unused`,
        );
      }
    }
    // This assertion belongs only here, at the producer. The exhaustive input
    // proves the used members; the proxy makes every unused operation fail.
    return new Proxy(target, {
      get(object, key, receiver) {
        guard(key, 'read');
        return Reflect.get(object, key, receiver);
      },
      set(object, key, value, receiver) {
        guard(key, 'write');
        return Reflect.set(object, key, value, receiver);
      },
      has(object, key) {
        guard(key, 'inspect');
        return Reflect.has(object, key);
      },
      getOwnPropertyDescriptor(object, key) {
        guard(key, 'inspect');
        return Reflect.getOwnPropertyDescriptor(object, key);
      },
      defineProperty(object, key, descriptor) {
        guard(key, 'define');
        return Reflect.defineProperty(object, key, descriptor);
      },
      deleteProperty(object, key) {
        guard(key, 'delete');
        return Reflect.deleteProperty(object, key);
      },
    }) as T;
  };
}
