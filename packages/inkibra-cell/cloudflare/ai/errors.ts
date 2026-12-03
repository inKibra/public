// Workers AI's errors, as the binding throws them (recorded:
// drills/fixtures/ai/cloudflare.json): an `InferenceUpstreamError` whose
// `name` is `AiError` (the model or its input) or `AiGatewayError` (the
// gateway), and whose message is `<code>: <reason>`.

export class InferenceUpstreamError extends Error {
  constructor(message: string, name: 'AiError' | 'AiGatewayError' = 'AiError') {
    super(message);
    this.name = name;
  }
}

/** Workers AI's codes for what Cell's providers report. */
export const AI_ERROR = {
  /** `5007: No such model <id> or task` */
  noSuchModel: (model: string) =>
    new InferenceUpstreamError(`5007: No such model ${model} or task`),
  /** `8006: Invalid data …` */
  invalidInput: (reason: string) =>
    new InferenceUpstreamError(
      `8006: Invalid data for json payload - reason ${reason}`,
    ),
  /** `5006: Error: required properties …` (a schema refusal) */
  schema: (reason: string) =>
    new InferenceUpstreamError(`5006: Error: ${reason}`),
  /** An upstream provider failed: `3040` is Workers AI's "capacity temporarily exceeded"; Cell reports a provider's own failure as `3043` (internal server error). */
  upstream: (provider: string, status: number, reason: string) =>
    new InferenceUpstreamError(
      `3043: ${provider} answered ${status}: ${reason.slice(0, 300)}`,
    ),
} as const;

/** A Cloudflare REST error envelope as the binding throws it. */
export function fromEnvelope(
  status: number,
  body: unknown,
): InferenceUpstreamError {
  const errors =
    typeof body === 'object' && body !== null
      ? ((body as { errors?: unknown; error?: unknown }).errors ??
        (body as { error?: unknown }).error)
      : undefined;
  const first = Array.isArray(errors)
    ? (errors[0] as { code?: unknown; message?: unknown } | undefined)
    : undefined;
  const code = typeof first?.code === 'number' ? first.code : status;
  const message =
    typeof first?.message === 'string' ? first.message : `HTTP ${status}`;
  // (A gateway's codes are its own range, 2000s and 7000s.)
  const gateway =
    (code >= 2000 && code < 3000) || (code >= 7000 && code < 8000);
  return new InferenceUpstreamError(
    `${code}: ${message}`,
    gateway ? 'AiGatewayError' : 'AiError',
  );
}
