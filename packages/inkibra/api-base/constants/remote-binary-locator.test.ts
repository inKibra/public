import { describe, expect, test } from 'bun:test';
import { MimeType } from './mime-type';
import {
  isRemoteBinaryLocatorRequestOf,
  RemoteBinaryLocatorUtil,
} from './remote-binary-locator';

const recapRequest = RemoteBinaryLocatorUtil.createRequest({
  contentType: 'nkttwrkrecap',
  bucket: 'training',
  date: '2026-01-01T00:00:00.000Z',
  ownerId: 'system',
  privacyLevel: 'private',
  contentMimeType: MimeType.AUDIO_MP4,
  contentHash: 'recap-audio-hash',
  mediaType: 'media',
});
const inconsistentRequest = {
  ...recapRequest,
  contentType: 'nkttwrkannouce',
};

describe('isRemoteBinaryLocatorRequestOf', () => {
  test('accepts matching wire and content types and rejects mismatches', () => {
    expect(isRemoteBinaryLocatorRequestOf(recapRequest, 'nkttwrkrecap')).toBe(
      true,
    );
    expect(isRemoteBinaryLocatorRequestOf(recapRequest, 'nkttwrkannouce')).toBe(
      false,
    );
    expect(
      isRemoteBinaryLocatorRequestOf(inconsistentRequest, 'nkttwrkrecap'),
    ).toBe(false);
  });
});
