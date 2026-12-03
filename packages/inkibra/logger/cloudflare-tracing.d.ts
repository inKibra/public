declare module 'cloudflare:workers' {
  export namespace tracing {
    function enterSpan<T, A extends unknown[]>(
      name: string,
      callback: (span: Span, ...args: A) => T,
      ...args: A
    ): T;
  }
  export class Span {
    readonly isTraced: boolean;
    setAttribute(
      key: string,
      value: string | number | boolean | undefined,
    ): void;
    end(): void;
  }
}
