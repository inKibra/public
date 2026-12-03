// `ArtifactsError`, as Cloudflare's binding throws it: a string `code`, the
// REST API's `numericCode` (https://developers.cloudflare.com/artifacts/api/errors/),
// `name` 'ArtifactsError'. A failure crosses a cell call as `{ $artifactsError }`
// and is rebuilt on the caller's side, so `instanceof Error`, `code` and
// `numericCode` hold where the Worker sees it.

export const ARTIFACTS_ERROR_CODES = {
  INVALID_INPUT: 10100,
  INVALID_REPO_NAME: 10101,
  INVALID_TTL: 10103,
  INVALID_URL: 10104,
  REMOTE_AUTH_REQUIRED: 10106,
  NOT_FOUND: 10200,
  ALREADY_EXISTS: 10201,
  // Not in Cloudflare's published table; the binding's type names it.
  CREATE_IN_PROGRESS: 10301,
  IMPORT_IN_PROGRESS: 10302,
  FORK_IN_PROGRESS: 10303,
  INTERNAL_ERROR: 10400,
  UPSTREAM_UNAVAILABLE: 10401,
  MEMORY_LIMIT: 10402,
} as const;

export type ArtifactsErrorCode = keyof typeof ARTIFACTS_ERROR_CODES;

export class ArtifactsError extends Error {
  override readonly name = 'ArtifactsError' as const;
  readonly code: ArtifactsErrorCode;
  readonly numericCode: number;
  constructor(code: ArtifactsErrorCode, message: string) {
    super(message);
    this.code = code;
    this.numericCode = ARTIFACTS_ERROR_CODES[code];
  }
}

/** Cloudflare's answer to anything it did not expect. */
export const internalError = () =>
  new ArtifactsError('INTERNAL_ERROR', 'An internal error occurred.');

const WIRE = '$artifactsError';
export type WireArtifactsError = {
  [WIRE]: { code: ArtifactsErrorCode; message: string };
};

/** A call's outcome as it crosses a cell call: the value, or the error's code and message. */
export type Outcome<T> = { ok: true; value: T } | WireArtifactsError;

/** Runs `action` in a cell, answering its value or its ArtifactsError (any other failure is INTERNAL_ERROR, logged). */
export async function outcome<T>(
  action: () => Promise<T> | T,
): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await action() };
  } catch (error) {
    if (error instanceof ArtifactsError)
      return { [WIRE]: { code: error.code, message: error.message } };
    console.error('artifacts:', error);
    const failure = internalError();
    return { [WIRE]: { code: failure.code, message: failure.message } };
  }
}

/** The caller's side of `outcome`: the value, or the error thrown again. */
export function unwrap<T>(answer: Outcome<T>): T {
  if (WIRE in answer)
    throw new ArtifactsError(answer[WIRE].code, answer[WIRE].message);
  return answer.value;
}
