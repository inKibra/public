import type { Result } from './result';
import type { TransportLevelError } from './transport';

/** A wire codec preserves a webhook's actual body and response protocol. */
export type WebhookClientCodec<TInput, TOutput, TError> = Readonly<{
  encode: (
    input: TInput,
  ) =>
    | Result<Pick<RequestInit, 'body' | 'headers'>, TError>
    | Promise<Result<Pick<RequestInit, 'body' | 'headers'>, TError>>;
  decode: (
    response: Response,
  ) => Result<TOutput, TError> | Promise<Result<TOutput, TError>>;
}>;

export type ClientWebhookHandler<TRoute, TInput, TOutput, TError> = Readonly<{
  route: TRoute;
  execute: (
    input: TInput,
    options?: { signal?: AbortSignal },
  ) => Promise<Result<TOutput, TError | TransportLevelError>>;
}>;
