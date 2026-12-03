import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import worker from './worker';

afterEach(() => {
  mock.restore();
});

describe('legacy CDN worker', () => {
  test('translates legacy paths without forwarding credentials', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('asset'),
    );

    const response = await worker.fetch(
      new Request('https://cdn.recordless.app/path/to/file.mp3?download=1', {
        headers: {
          Accept: 'audio/mpeg',
          Authorization: 'Bearer secret',
          Cookie: 'session=secret',
          Range: 'bytes=0-99',
        },
      }),
    );

    expect(await response.text()).toBe('asset');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.toString()).toBe(
      'https://c.inkibra.com/recordless-public-assets/media/public/legacy/path/to/file.mp3?download=1',
    );
    expect(init.method).toBe('GET');
    const headers = new Headers(init.headers);
    expect(headers.get('Accept')).toBe('audio/mpeg');
    expect(headers.get('Range')).toBe('bytes=0-99');
    expect(headers.has('Authorization')).toBe(false);
    expect(headers.has('Cookie')).toBe(false);
  });

  test('translates supported image options and drops unsupported options', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('image'),
    );

    await worker.fetch(
      new Request(
        'https://cdn.tonetempo.com/cdn-cgi/image/width=320,format=webp,dpr=2/covers/album.jpg',
      ),
    );

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.toString()).toBe(
      'https://c.inkibra.com/tonetempo-public-assets/media/public/legacy/covers/album.jpg?width=320&format=webp',
    );
  });

  test('rejects unsupported hosts, methods, and malformed image paths', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('unexpected'),
    );

    expect(
      (await worker.fetch(new Request('https://cdn.example.com/file.png')))
        .status,
    ).toBe(404);
    expect(
      (
        await worker.fetch(
          new Request('https://cdn.recordless.app/file.png', {
            method: 'POST',
          }),
        )
      ).status,
    ).toBe(405);
    expect(
      (
        await worker.fetch(
          new Request('https://cdn.recordless.app/cdn-cgi/image/width=320'),
        )
      ).status,
    ).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
