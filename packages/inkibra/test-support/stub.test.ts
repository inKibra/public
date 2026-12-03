import { describe, expect, test } from 'bun:test';
import { stub } from './stub';

describe('exhaustive collaborator stubs', () => {
  test('executes supplied behavior and fails on unused dependency access', () => {
    const port = stub<{
      read: (key: string) => string;
      write: (value: string) => void;
    }>()({
      used: { read: (key) => `stored:${key}` },
      unused: { write: true },
    });
    expect(port.read('document')).toBe('stored:document');
    expect(() => port.write('value')).toThrow(
      'cannot read write; it was declared unused',
    );
    expect(() => {
      port.write = () => undefined;
    }).toThrow('cannot write write; it was declared unused');
    expect(() => 'write' in port).toThrow(
      'cannot inspect write; it was declared unused',
    );
    expect(() => Object.hasOwn(port, 'write')).toThrow(
      'cannot inspect write; it was declared unused',
    );
    expect(() => Object.getOwnPropertyDescriptor(port, 'write')).toThrow(
      'cannot inspect write; it was declared unused',
    );
    expect(() =>
      Object.defineProperty(port, 'write', { value: () => undefined }),
    ).toThrow('cannot define write; it was declared unused');
    expect(() => Reflect.deleteProperty(port, 'write')).toThrow(
      'cannot delete write; it was declared unused',
    );
  });

  test('preserves getters, setters and prototype behavior without invoking them during construction', () => {
    let reads = 0;
    let value = 'before';
    class Supplied {
      get current() {
        reads += 1;
        return value;
      }
      set current(next: string) {
        value = next;
      }
      read() {
        return this.current;
      }
    }
    const supplied = new Supplied();
    const port = stub<Supplied & { close: () => void }>()({
      used: supplied,
      unused: { close: true },
    });
    expect(reads).toBe(0);
    expect(Object.getPrototypeOf(port)).toBe(Supplied.prototype);
    expect(port.read()).toBe('before');
    expect(reads).toBe(1);
    port.current = 'after';
    expect(port.read()).toBe('after');
    expect(() => port.close).toThrow('declared unused');
  });

  test('preserves non-enumerable descriptors and leaves the supplied object unmodified', () => {
    const supplied = { secret: 'value' };
    Object.defineProperty(supplied, 'secret', {
      enumerable: false,
      writable: false,
    });
    const port = stub<typeof supplied & { unused: number }>()({
      used: supplied,
      unused: { unused: true },
    });
    expect(Object.getOwnPropertyDescriptor(port, 'secret')).toEqual(
      Object.getOwnPropertyDescriptor(supplied, 'secret'),
    );
    expect(Object.keys(port)).toEqual([]);
    expect(port.secret).toBe('value');
    expect(Object.hasOwn(supplied, 'unused')).toBe(false);
  });

  test('guards numeric and symbol keys while allowing deliberately absent optional members', () => {
    const close = Symbol('close');
    const port = stub<{ [close]: () => void; 0: string; label?: string }>()({
      used: { label: undefined },
      unused: { [close]: true, 0: true },
    });
    expect(port.label).toBeUndefined();
    expect(() => port[close]).toThrow('Symbol(close)');
    expect(() => port[0]).toThrow('cannot read 0; it was declared unused');
  });

  test('rejects overlapping declarations from an untyped caller', () => {
    const factory = stub<{ value: number }>();
    expect(() =>
      Reflect.apply(factory, undefined, [
        { used: { value: 1 }, unused: { value: true } },
      ]),
    ).toThrow('value is both used and unused');
  });
});
