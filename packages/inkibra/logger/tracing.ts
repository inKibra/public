export function trace<T>(_name: string, operation: () => T): T {
  return operation();
}

export function traceAsync<T>(
  _name: string,
  operation: () => Promise<T>,
): Promise<T> {
  return operation();
}
