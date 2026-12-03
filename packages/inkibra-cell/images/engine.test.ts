import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import sharp from 'sharp';
import { ImagesRefusal, info, run } from './engine';
import { NOT_AN_IMAGE, NOT_SUPPORTED, type RunRequest } from './plan';

/** A 400x200 image: red on the left half, blue on the right. */
const halves = async (format: 'png' | 'jpeg' | 'webp' = 'png') => {
  const red = await sharp({
    create: { width: 200, height: 200, channels: 3, background: '#ff0000' },
  })
    .png()
    .toBuffer();
  const base = sharp({
    create: { width: 400, height: 200, channels: 3, background: '#0000ff' },
  }).composite([{ input: red, left: 0, top: 0 }]);
  return new Uint8Array(
    await (
      format === 'png'
        ? base.png()
        : format === 'jpeg'
          ? base.jpeg()
          : base.webp()
    ).toBuffer(),
  );
};
const request = (
  steps: RunRequest['plan']['steps'],
  output: Record<string, unknown> = { format: 'image/png' },
): RunRequest => ({ plan: { input: 0, steps }, output });
const meta = (bytes: Uint8Array) => sharp(bytes).metadata();
/** The colour at a point, as `[r, g, b]`. */
const pixel = async (bytes: Uint8Array, x: number, y: number) => {
  const { data, info: raw } = await sharp(bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * raw.width + x) * 3;
  return [data[at], data[at + 1], data[at + 2]];
};
const near = (
  colour: (number | undefined)[],
  [r, g, b]: [number, number, number],
  within = 40,
) =>
  Math.abs((colour[0] ?? 999) - r) <= within &&
  Math.abs((colour[1] ?? 999) - g) <= within &&
  Math.abs((colour[2] ?? 999) - b) <= within;
const refusal = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ImagesRefusal) return error.code;
    throw error;
  }
  return null;
};
const heic = () =>
  Bun.file(
    join(
      import.meta.dir,
      '../../inkibra/recordless.tempo-runtime/__tests__/fixtures/chat-photo.heic',
    ),
  ).bytes();

describe('info', () => {
  test("an image's type and size", async () => {
    const png = await halves();
    expect(await info(png)).toEqual({
      format: 'image/png',
      fileSize: png.byteLength,
      width: 400,
      height: 200,
    });
    expect((await info(await halves('jpeg'))).format).toBe('image/jpeg');
    expect(await info(await heic())).toMatchObject({
      format: 'image/heic',
      width: 32,
      height: 24,
    });
    expect(
      await info(
        new TextEncoder().encode(
          '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
        ),
      ),
    ).toEqual({ format: 'image/svg+xml' });
  });
  test("bytes that are not an image are refused with Cloudflare's code", async () => {
    expect(
      await refusal(info(new TextEncoder().encode('not an image at all'))),
    ).toBe(NOT_AN_IMAGE);
  });
});

describe('output', () => {
  test('HEIC to JPEG: what the web application asks of the binding', async () => {
    const done = await run(request([], { format: 'image/jpeg', quality: 90 }), [
      await heic(),
    ]);
    expect(done.contentType).toBe('image/jpeg');
    expect(await meta(done.bytes)).toMatchObject({
      format: 'jpeg',
      width: 32,
      height: 24,
    });
  });
  test('each format, and raw pixels', async () => {
    const png = await halves();
    for (const [format, name] of [
      ['image/jpeg', 'jpeg'],
      ['image/png', 'png'],
      ['image/webp', 'webp'],
      ['image/gif', 'gif'],
    ] as const)
      expect(
        (await meta((await run(request([], { format }), [png])).bytes)).format,
      ).toBe(name);
    const avif = await meta(
      (await run(request([], { format: 'image/avif', quality: 50 }), [png]))
        .bytes,
    );
    expect([avif.format, avif.compression]).toEqual(['heif', 'av1']);
    expect(
      (await run(request([], { format: 'rgb' }), [png])).bytes.byteLength,
    ).toBe(400 * 200 * 3);
    expect(
      (await run(request([], { format: 'rgba' }), [png])).bytes.byteLength,
    ).toBe(400 * 200 * 4);
  });
  test('quality changes the size', async () => {
    const jpeg = await halves('jpeg');
    const low = await run(
      request([{ transform: { blur: 4 } }], {
        format: 'image/jpeg',
        quality: 20,
      }),
      [jpeg],
    );
    const high = await run(
      request([{ transform: { blur: 4 } }], {
        format: 'image/jpeg',
        quality: 95,
      }),
      [jpeg],
    );
    expect(low.bytes.byteLength).toBeLessThan(high.bytes.byteLength);
  });
});

describe('transform', () => {
  const sized = async (transform: Record<string, unknown>) => {
    const done = await run(request([{ transform }]), [await halves()]);
    const { width, height } = await meta(done.bytes);
    return { width, height, bytes: done.bytes };
  };
  test("fit: each mode's size", async () => {
    expect(await sized({ width: 100 })).toMatchObject({
      width: 100,
      height: 50,
    });
    // scale-down (the default) and crop never enlarge; contain does.
    expect(await sized({ width: 800 })).toMatchObject({
      width: 400,
      height: 200,
    });
    expect(await sized({ width: 800, fit: 'contain' })).toMatchObject({
      width: 800,
      height: 400,
    });
    expect(
      await sized({ width: 100, height: 100, fit: 'contain' }),
    ).toMatchObject({ width: 100, height: 50 });
    expect(
      await sized({ width: 100, height: 100, fit: 'cover' }),
    ).toMatchObject({ width: 100, height: 100 });
    expect(
      await sized({ width: 100, height: 100, fit: 'squeeze' }),
    ).toMatchObject({ width: 100, height: 100 });
    expect(await sized({ width: 100, height: 100, fit: 'pad' })).toMatchObject({
      width: 100,
      height: 100,
    });
    expect(
      await sized({ width: 1000, height: 100, fit: 'crop' }),
    ).toMatchObject({ width: 400, height: 100 });
  });
  test('cover keeps the side gravity names; pad fills with the background', async () => {
    const left = await sized({
      width: 100,
      height: 100,
      fit: 'cover',
      gravity: 'left',
    });
    const right = await sized({
      width: 100,
      height: 100,
      fit: 'cover',
      gravity: 'right',
    });
    expect(near(await pixel(left.bytes, 50, 50), [255, 0, 0])).toBe(true);
    expect(near(await pixel(right.bytes, 50, 50), [0, 0, 255])).toBe(true);
    const padded = await sized({
      width: 100,
      height: 100,
      fit: 'pad',
      background: '#00ff00',
    });
    expect(near(await pixel(padded.bytes, 50, 5), [0, 255, 0])).toBe(true);
    expect(near(await pixel(padded.bytes, 10, 50), [255, 0, 0])).toBe(true);
  });
  test('rotate and flip', async () => {
    const turned = await sized({ rotate: 90 });
    expect(turned).toMatchObject({ width: 200, height: 400 });
    // A quarter turn clockwise: the left half is now on top.
    expect(near(await pixel(turned.bytes, 100, 50), [255, 0, 0])).toBe(true);
    const mirrored = await sized({ flip: 'h' });
    expect(near(await pixel(mirrored.bytes, 50, 100), [0, 0, 255])).toBe(true);
    // Width and height are of the turned image.
    expect(await sized({ rotate: 90, width: 100 })).toMatchObject({
      width: 100,
      height: 200,
    });
  });
  test('two transforms apply in order', async () => {
    const done = await run(
      request([
        { transform: { width: 200 } },
        {
          transform: { width: 50, height: 50, fit: 'cover', gravity: 'right' },
        },
      ]),
      [await halves()],
    );
    expect(await meta(done.bytes)).toMatchObject({ width: 50, height: 50 });
    expect(near(await pixel(done.bytes, 25, 25), [0, 0, 255])).toBe(true);
  });
  test('an animation stays one through a transform, to GIF or WebP', async () => {
    const frame = (colour: string) =>
      sharp({
        create: { width: 40, height: 20, channels: 3, background: colour },
      })
        .png()
        .toBuffer();
    const gif = new Uint8Array(
      await sharp(
        [
          await frame('#ff0000'),
          await frame('#0000ff'),
          await frame('#00ff00'),
        ],
        { join: { animated: true } },
      )
        .gif()
        .toBuffer(),
    );
    expect((await meta(gif)).pages).toBe(3);
    const smaller = await run(
      request([{ transform: { width: 20 } }], { format: 'image/webp' }),
      [gif],
    );
    expect(
      await sharp(smaller.bytes, { animated: true }).metadata(),
    ).toMatchObject({ pages: 3, width: 20, pageHeight: 10 });
    const still = await run(
      request([{ transform: { width: 20 } }], {
        format: 'image/webp',
        anim: false,
      }),
      [gif],
    );
    expect(
      (await sharp(still.bytes, { animated: true }).metadata()).pages ?? 1,
    ).toBe(1);
    expect((await info(gif)) as { height: number }).toMatchObject({
      width: 40,
      height: 20,
    });
  });
});

describe('draw', () => {
  const mark = async () =>
    new Uint8Array(
      await sharp({
        create: { width: 40, height: 40, channels: 3, background: '#00ff00' },
      })
        .png()
        .toBuffer(),
    );
  test('an image over another, where it is placed', async () => {
    const done = await run(
      {
        plan: {
          input: 0,
          steps: [
            {
              draw: {
                image: { input: 1, steps: [] },
                options: { bottom: 10, right: 10 },
              },
            },
          ],
        },
        output: { format: 'image/png' },
      },
      [await halves(), await mark()],
    );
    expect(await meta(done.bytes)).toMatchObject({ width: 400, height: 200 });
    expect(near(await pixel(done.bytes, 370, 170), [0, 255, 0])).toBe(true);
    expect(near(await pixel(done.bytes, 340, 140), [0, 0, 255])).toBe(true);
    expect(near(await pixel(done.bytes, 10, 10), [255, 0, 0])).toBe(true);
  });
  test('the drawn image may be transformed first, and half see-through', async () => {
    const done = await run(
      {
        plan: {
          input: 0,
          steps: [
            {
              draw: {
                image: { input: 1, steps: [{ transform: { width: 20 } }] },
                options: { top: 0, left: 0, opacity: 0.5 },
              },
            },
          ],
        },
        output: { format: 'image/png' },
      },
      [await halves(), await mark()],
    );
    // Green at half strength over red.
    expect(near(await pixel(done.bytes, 10, 10), [128, 128, 0], 20)).toBe(true);
    expect(near(await pixel(done.bytes, 30, 30), [255, 0, 0])).toBe(true);
  });
  test('a transform after a draw is of the drawn result', async () => {
    const done = await run(
      {
        plan: {
          input: 0,
          steps: [
            {
              draw: {
                image: { input: 1, steps: [] },
                options: { top: 0, left: 0 },
              },
            },
            {
              transform: {
                width: 40,
                height: 40,
                fit: 'cover',
                gravity: 'left',
              },
            },
          ],
        },
        output: { format: 'image/png' },
      },
      [await halves(), await mark()],
    );
    expect(await meta(done.bytes)).toMatchObject({ width: 40, height: 40 });
    expect(near(await pixel(done.bytes, 2, 2), [0, 255, 0])).toBe(true);
  });
});

describe('what the service does not do is refused, not skipped', () => {
  test('unsupported options', async () => {
    const png = await halves();
    for (const transform of [
      { trim: 'border' },
      { border: { width: 2 } },
      { segment: 'foreground' },
      { gamma: 2 },
      { gravity: 'face' },
      { gravity: { x: 0.5, y: 0.5 } },
      { fit: 'stretch' },
      { rotate: 45 },
      { width: '100' },
    ])
      expect(await refusal(run(request([{ transform }]), [png]))).toBe(
        NOT_SUPPORTED,
      );
    expect(
      await refusal(run(request([], { format: 'image/tiff' }), [png])),
    ).toBe(NOT_SUPPORTED);
    expect(
      await refusal(
        run(request([], { format: 'image/png', compression: 'fast' }), [png]),
      ),
    ).toBe(NOT_SUPPORTED);
    expect(
      await refusal(
        run(
          {
            plan: {
              input: 0,
              steps: [
                {
                  draw: {
                    image: { input: 0, steps: [] },
                    options: { repeat: 'x' },
                  },
                },
              ],
            },
            output: { format: 'image/png' },
          },
          [png],
        ),
      ),
    ).toBe(NOT_SUPPORTED);
  });
  test('bytes that are not an image', async () => {
    expect(
      await refusal(
        run(request([]), [new TextEncoder().encode('nothing like an image')]),
      ),
    ).toBe(NOT_AN_IMAGE);
    expect(await refusal(run(request([]), []))).toBe(NOT_AN_IMAGE);
  });
});
