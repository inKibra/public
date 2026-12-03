import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createInMemoryStorageDriver,
  webStorageDriver,
} from './storage-driver';

class RecordingStorage {
  private readonly storage = new Map<string, string>();
  readonly operations: string[] = [];

  get length(): number {
    return this.storage.size;
  }

  clear(): void {
    this.operations.push('clear');
    this.storage.clear();
  }

  getItem(key: string): string | null {
    this.operations.push(`get:${key}`);
    return this.storage.get(key) ?? null;
  }

  key(index: number): string | null {
    this.operations.push(`key:${index}`);
    return Array.from(this.storage.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.operations.push(`remove:${key}`);
    this.storage.delete(key);
  }

  setItem(key: string, value: string): void {
    this.operations.push(`set:${key}`);
    this.storage.set(key, value);
  }

  values(): string[] {
    return Array.from(this.storage.values());
  }
}

const originalSessionStorageDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  'sessionStorage',
);
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
);

let controlledSessionStorage: RecordingStorage;
let controlledLocalStorage: RecordingStorage;

function restoreGlobalStorage(
  property: 'sessionStorage' | 'localStorage',
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(globalThis, property, descriptor);
    return;
  }

  Reflect.deleteProperty(globalThis, property);
}

describe('createInMemoryStorageDriver', () => {
  test('keeps session and device values independent while response scope remains ephemeral', async () => {
    const driver = createInMemoryStorageDriver();

    await driver.set('session', 'auth', 'session-token');
    await driver.set('device', 'auth', 'device-id');
    await driver.set('response', 'auth', 'response-token');

    expect(await driver.get('session', 'auth')).toBe('session-token');
    expect(await driver.get('device', 'auth')).toBe('device-id');
    expect(await driver.get('response', 'auth')).toBeNull();

    await driver.remove('response', 'auth');
    await driver.clearScope('response');

    expect(await driver.get('session', 'auth')).toBe('session-token');
    expect(await driver.get('device', 'auth')).toBe('device-id');

    await driver.clearScope('session');

    expect(await driver.get('session', 'auth')).toBeNull();
    expect(await driver.get('device', 'auth')).toBe('device-id');

    await driver.remove('device', 'auth');

    expect(await driver.get('device', 'auth')).toBeNull();
  });
});

describe('webStorageDriver', () => {
  beforeEach(() => {
    controlledSessionStorage = new RecordingStorage();
    controlledLocalStorage = new RecordingStorage();

    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: controlledSessionStorage,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: controlledLocalStorage,
    });
  });

  afterEach(() => {
    restoreGlobalStorage('sessionStorage', originalSessionStorageDescriptor);
    restoreGlobalStorage('localStorage', originalLocalStorageDescriptor);
  });

  test('maps session values to sessionStorage and device values to localStorage', async () => {
    await webStorageDriver.set('session', 'auth', 'session-token');
    await webStorageDriver.set('device', 'auth', 'device-id');

    expect(controlledSessionStorage.values()).toEqual(['session-token']);
    expect(controlledLocalStorage.values()).toEqual(['device-id']);
    expect(await webStorageDriver.get('session', 'auth')).toBe('session-token');
    expect(await webStorageDriver.get('device', 'auth')).toBe('device-id');

    await webStorageDriver.clearScope('session');

    expect(await webStorageDriver.get('session', 'auth')).toBeNull();
    expect(await webStorageDriver.get('device', 'auth')).toBe('device-id');

    await webStorageDriver.remove('device', 'auth');

    expect(await webStorageDriver.get('device', 'auth')).toBeNull();
  });

  test('treats response scope as non-persistent without touching web storage', async () => {
    await webStorageDriver.set('session', 'auth', 'session-token');
    await webStorageDriver.set('device', 'auth', 'device-id');

    const sessionOperationsBeforeResponse = [
      ...controlledSessionStorage.operations,
    ];
    const localOperationsBeforeResponse = [
      ...controlledLocalStorage.operations,
    ];

    expect(await webStorageDriver.get('response', 'auth')).toBeNull();
    await webStorageDriver.set('response', 'auth', 'response-token');
    await webStorageDriver.remove('response', 'auth');
    await webStorageDriver.clearScope('response');

    expect(controlledSessionStorage.operations).toEqual(
      sessionOperationsBeforeResponse,
    );
    expect(controlledLocalStorage.operations).toEqual(
      localOperationsBeforeResponse,
    );
    expect(await webStorageDriver.get('session', 'auth')).toBe('session-token');
    expect(await webStorageDriver.get('device', 'auth')).toBe('device-id');
  });
});
