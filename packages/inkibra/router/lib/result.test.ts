import { describe, expect, test } from 'bun:test';
import { StatusCode } from '../constants/status-code';
import { SerializableResult } from './result';

type RedirectPayload = Readonly<{ type: 'RedirectPayload'; id: string }>;
type RedirectFailure = Readonly<{ code: 'REDIRECT_FAILURE' }>;

describe('SerializableResult redirect metadata', () => {
  test('classifies only Ok redirect-status results with non-empty owner redirect metadata', () => {
    const redirect = SerializableResult.toRedirect(
      { type: 'RedirectPayload', id: 'asset-1' },
      StatusCode.MOVED_TEMPORARILY,
      { location: '/signed-object' },
    );

    expect(SerializableResult.isRedirectOkResult(redirect)).toBe(true);

    if (SerializableResult.isRedirectOkResult(redirect)) {
      const location: SerializableResult.RedirectMetadata['location'] =
        redirect.meta.location;
      expect(location).toBe('/signed-object');
    }
  });

  test('rejects Err results even when they carry redirect-shaped metadata', () => {
    const err = {
      ...SerializableResult.toErr<
        RedirectFailure,
        StatusCode.MOVED_TEMPORARILY
      >({ code: 'REDIRECT_FAILURE' }, StatusCode.MOVED_TEMPORARILY),
      meta: {
        location: '/should-not-leak',
      } satisfies SerializableResult.RedirectMetadata,
    };

    expect(SerializableResult.isRedirectOkResult(err)).toBe(false);
  });

  test('rejects non-redirect statuses with redirect metadata', () => {
    const ok = SerializableResult.toOkWithMetadata<
      RedirectPayload,
      StatusCode.OK,
      SerializableResult.RedirectMetadata
    >({ type: 'RedirectPayload', id: 'manual-client' }, StatusCode.OK, {
      location: '/json-only-location',
    });

    expect(SerializableResult.isRedirectOkResult(ok)).toBe(false);
  });

  test('rejects malformed or empty redirect metadata', () => {
    const cases = [
      SerializableResult.toOkWithMetadata(
        {
          type: 'RedirectPayload',
          id: 'empty-location',
        } satisfies RedirectPayload,
        StatusCode.MOVED_TEMPORARILY,
        { location: '' },
      ),
      SerializableResult.toOkWithMetadata(
        {
          type: 'RedirectPayload',
          id: 'missing-location',
        } satisfies RedirectPayload,
        StatusCode.MOVED_TEMPORARILY,
        { signedRequest: '/not-location' },
      ),
      SerializableResult.toOkWithMetadata(
        {
          type: 'RedirectPayload',
          id: 'numeric-location',
        } satisfies RedirectPayload,
        StatusCode.MOVED_TEMPORARILY,
        { location: 302 },
      ),
    ];

    for (const candidate of cases) {
      expect(SerializableResult.isRedirectOkResult(candidate)).toBe(false);
    }
  });
});
