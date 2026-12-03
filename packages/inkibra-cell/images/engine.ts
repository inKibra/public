// The image engine: Cloudflare's Images operations over libvips
// (sharp). HEIC and HEIF are decoded by libheif in WebAssembly first:
// sharp's prebuilt libvips reads their metadata and cannot decode HEVC.
//
// What it does not do, it refuses (`NOT_SUPPORTED`) rather than skip:
// `border`, `trim`, `segment`, `gamma`, `gravity: 'face'` or a point,
// `repeat: 'x' | 'y'`, text, hosted images.
//
// An animated image (GIF, WebP) stays animated through at most one
// transform, to GIF or WebP; with a draw or a second step, its first frame
// is used.

import decodeHeif from 'heic-decode';
import sharp, { type Sharp } from 'sharp';
import {
  type Draw,
  type Info,
  NOT_AN_IMAGE,
  NOT_SUPPORTED,
  type Output,
  type Plan,
  type Refusal,
  type RunRequest,
  type Transform,
} from './plan';

export class ImagesRefusal extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
  refusal(): Refusal {
    return { code: this.code, message: this.message };
  }
}
const unsupported = (what: string) =>
  new ImagesRefusal(NOT_SUPPORTED, `${what} is not supported on a fleet`);
const notAnImage = (cause: unknown) =>
  new ImagesRefusal(
    NOT_AN_IMAGE,
    `the input is not an image the fleet reads: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)}`,
  );

/** Only the named options, each of the kind it should be: anything else is refused. */
function options<T extends object>(
  what: string,
  given: Record<string, unknown> | undefined,
  allowed: Record<keyof T & string, 'number' | 'string' | 'boolean'>,
): T {
  for (const [name, value] of Object.entries(given ?? {})) {
    if (value === undefined) continue;
    const kind = (allowed as Record<string, string | undefined>)[name];
    if (kind === undefined)
      throw unsupported(`${what} option ${JSON.stringify(name)}`);
    if (typeof value !== kind)
      throw new ImagesRefusal(
        NOT_SUPPORTED,
        `${what} option ${name} must be a ${kind}`,
      );
  }
  return (given ?? {}) as T;
}
const oneOf = <T extends string | number>(
  what: string,
  value: unknown,
  values: readonly T[],
): T | undefined => {
  if (value === undefined) return undefined;
  if (!values.includes(value as T))
    throw unsupported(`${what} ${JSON.stringify(value)}`);
  return value as T;
};

/** ISO base media brands that are HEVC stills (not AVIF, which libvips decodes). */
function isHevcHeif(bytes: Uint8Array): boolean {
  if (
    bytes.length < 16 ||
    String.fromCharCode(...bytes.subarray(4, 8)) !== 'ftyp'
  )
    return false;
  const size = Math.min(
    new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0),
    bytes.length,
    256,
  );
  const brands: string[] = [String.fromCharCode(...bytes.subarray(8, 12))];
  for (let at = 16; at + 4 <= size; at += 4)
    brands.push(String.fromCharCode(...bytes.subarray(at, at + 4)));
  if (brands.some((brand) => brand === 'avif' || brand === 'avis'))
    return false;
  return brands.some((brand) =>
    [
      'heic',
      'heix',
      'heim',
      'heis',
      'hevc',
      'hevx',
      'hevm',
      'hevs',
      'mif1',
      'msf1',
    ].includes(brand),
  );
}

type Size = { width: number; height: number };
type Image = { image: Sharp; size: Size };

async function open(bytes: Uint8Array, animated: boolean): Promise<Image> {
  try {
    if (isHevcHeif(bytes)) {
      const { width, height, data } = await decodeHeif({ buffer: bytes });
      return {
        image: sharp(
          Buffer.from(data.buffer, data.byteOffset, data.byteLength),
          { raw: { width, height, channels: 4 } },
        ),
        size: { width, height },
      };
    }
    const meta = await sharp(bytes, { animated }).metadata();
    const oriented = meta.autoOrient ?? {
      width: meta.width,
      height: meta.height,
    };
    // An animation's frames are stacked: one frame's height is the page's.
    return {
      image: sharp(bytes, { animated }).autoOrient(),
      size: {
        width: oriented.width,
        height:
          animated && meta.pageHeight !== undefined
            ? meta.pageHeight
            : oriented.height,
      },
    };
  } catch (cause) {
    throw cause instanceof ImagesRefusal ? cause : notAnImage(cause);
  }
}

/** The pixels so far, as a new image: a later resize or draw starts from them. */
async function settle({ image }: Image): Promise<Image> {
  const { data, info } = await image
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    image: sharp(data, {
      raw: { width: info.width, height: info.height, channels: info.channels },
    }),
    size: { width: info.width, height: info.height },
  };
}

const POSITIONS = {
  left: 'left',
  right: 'right',
  top: 'top',
  bottom: 'bottom',
  center: 'centre',
} as const;

function transform(
  { image, size }: Image,
  given: Record<string, unknown>,
): Image {
  const t = options<Transform>('transform', given, {
    width: 'number',
    height: 'number',
    fit: 'string',
    gravity: 'string',
    background: 'string',
    rotate: 'number',
    flip: 'string',
    blur: 'number',
    sharpen: 'number',
    brightness: 'number',
    contrast: 'number',
    saturation: 'number',
  });
  const fit =
    oneOf('fit', t.fit, [
      'scale-down',
      'contain',
      'pad',
      'squeeze',
      'cover',
      'crop',
    ] as const) ?? 'scale-down';
  const gravity = oneOf('gravity', t.gravity, [
    'left',
    'right',
    'top',
    'bottom',
    'center',
    'auto',
    'entropy',
  ] as const);
  const rotate = oneOf('rotate', t.rotate, [0, 90, 180, 270] as const) ?? 0;
  const flip = oneOf('flip', t.flip, ['h', 'v', 'hv'] as const);
  let out = image;
  let now = size;
  if (rotate !== 0) {
    out = out.rotate(rotate);
    if (rotate !== 180) now = { width: now.height, height: now.width };
  }
  if (t.width !== undefined || t.height !== undefined) {
    const box = {
      ...(t.width === undefined ? {} : { width: Math.round(t.width) }),
      ...(t.height === undefined ? {} : { height: Math.round(t.height) }),
    };
    const position =
      gravity === undefined
        ? 'centre'
        : gravity === 'auto'
          ? sharp.strategy.attention
          : gravity === 'entropy'
            ? sharp.strategy.entropy
            : POSITIONS[gravity];
    if (fit === 'pad' && t.width !== undefined && t.height !== undefined) {
      // Shrunk to fit, never enlarged, then padded to the box.
      const scale = Math.min(1, t.width / now.width, t.height / now.height);
      const inner = {
        width: Math.max(1, Math.round(now.width * scale)),
        height: Math.max(1, Math.round(now.height * scale)),
      };
      const left = Math.floor(((box.width as number) - inner.width) / 2);
      const top = Math.floor(((box.height as number) - inner.height) / 2);
      out = out.resize({ ...inner, fit: 'fill' }).extend({
        left,
        right: (box.width as number) - inner.width - left,
        top,
        bottom: (box.height as number) - inner.height - top,
        background: t.background ?? '#ffffff',
      });
    } else if (fit === 'squeeze') out = out.resize({ ...box, fit: 'fill' });
    else if (fit === 'cover')
      out = out.resize({ ...box, fit: 'cover', position });
    else if (fit === 'crop')
      out = out.resize({
        width: Math.min(box.width ?? now.width, now.width),
        height: Math.min(box.height ?? now.height, now.height),
        fit: 'cover',
        position,
      });
    else
      out = out.resize({
        ...box,
        fit: 'inside',
        withoutEnlargement: fit !== 'contain',
      });
  }
  if (flip === 'h' || flip === 'hv') out = out.flop();
  if (flip === 'v' || flip === 'hv') out = out.flip();
  // (Cloudflare gives a radius; libvips takes a sigma: half of it, about the same look.)
  if (t.blur !== undefined && t.blur > 0)
    out = out.blur(Math.min(1000, Math.max(0.3, t.blur / 2)));
  if (t.sharpen !== undefined && t.sharpen > 0)
    out = out.sharpen({ sigma: Math.min(10, Math.max(0.01, t.sharpen)) });
  if (t.brightness !== undefined || t.saturation !== undefined)
    out = out.modulate({
      ...(t.brightness === undefined ? {} : { brightness: t.brightness }),
      ...(t.saturation === undefined ? {} : { saturation: t.saturation }),
    });
  if (t.contrast !== undefined)
    out = out.linear(t.contrast, 128 * (1 - t.contrast));
  return { image: out, size: now };
}

const BLENDS = {
  over: 'over',
  in: 'in',
  out: 'out',
  atop: 'atop',
  xor: 'xor',
  lighter: 'add',
} as const;

async function draw(
  base: Image,
  overlay: Image,
  given: Record<string, unknown> | undefined,
): Promise<Image> {
  const d = options<Draw>('draw', given, {
    opacity: 'number',
    repeat: 'boolean',
    composite: 'string',
    top: 'number',
    left: 'number',
    bottom: 'number',
    right: 'number',
  });
  const blend =
    BLENDS[
      oneOf('composite', d.composite, [
        'over',
        'in',
        'out',
        'atop',
        'xor',
        'lighter',
      ] as const) ?? 'over'
    ];
  let top = await settle(overlay);
  if (d.opacity !== undefined && d.opacity < 1) {
    const { data, info } = await top.image
      .raw()
      .toBuffer({ resolveWithObject: true });
    for (let at = 3; at < data.length; at += 4)
      data[at] = Math.round((data[at] as number) * Math.max(0, d.opacity));
    top = {
      image: sharp(data, {
        raw: { width: info.width, height: info.height, channels: 4 },
      }),
      size: top.size,
    };
  }
  const input = await top.image.png().toBuffer();
  const placed =
    d.top !== undefined ||
    d.left !== undefined ||
    d.bottom !== undefined ||
    d.right !== undefined;
  const position = !placed
    ? {}
    : {
        left: Math.round(
          d.left ??
            (d.right === undefined
              ? 0
              : base.size.width - top.size.width - d.right),
        ),
        top: Math.round(
          d.top ??
            (d.bottom === undefined
              ? 0
              : base.size.height - top.size.height - d.bottom),
        ),
      };
  return {
    image: base.image.composite([
      { input, blend, tile: d.repeat === true, ...position },
    ]),
    size: base.size,
  };
}

async function render(
  plan: Plan,
  images: readonly Uint8Array[],
  animated: boolean,
): Promise<Image> {
  const bytes = images[plan.input];
  if (bytes === undefined)
    throw new ImagesRefusal(
      NOT_AN_IMAGE,
      `the request has no image ${plan.input}`,
    );
  let current = await open(bytes, animated);
  for (const [index, step] of plan.steps.entries()) {
    current =
      'transform' in step
        ? transform(current, step.transform)
        : await draw(
            current,
            await render(step.draw.image, images, false),
            step.draw.options,
          );
    // libvips resizes before it composites, whatever the order asked: each
    // step starts from the pixels the one before left.
    if (index < plan.steps.length - 1) current = await settle(current);
  }
  return current;
}

const CONTENT_TYPES = {
  rgb: 'application/octet-stream',
  rgba: 'application/octet-stream',
} as const;

/** Carries out a request: the output's bytes and content type. */
export async function run(
  request: RunRequest,
  images: readonly Uint8Array[],
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
  const output = options<Output>('output', request.output, {
    format: 'string',
    quality: 'number',
    background: 'string',
    anim: 'boolean',
  });
  const format = oneOf('output format', output.format, [
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/avif',
    'rgb',
    'rgba',
  ] as const);
  if (format === undefined)
    throw new ImagesRefusal(NOT_SUPPORTED, 'output needs a format');
  const single =
    request.plan.steps.length <= 1 &&
    request.plan.steps.every((step) => 'transform' in step);
  const animated =
    single &&
    output.anim !== false &&
    (format === 'image/gif' || format === 'image/webp');
  let { image } = await render(request.plan, images, animated);
  if (output.background !== undefined)
    image = image.flatten({ background: output.background });
  const quality =
    output.quality === undefined
      ? {}
      : { quality: Math.min(100, Math.max(1, Math.round(output.quality))) };
  try {
    const encoded =
      format === 'image/jpeg'
        ? image.jpeg(quality)
        : format === 'image/png'
          ? image.png()
          : format === 'image/gif'
            ? image.gif()
            : format === 'image/webp'
              ? image.webp(quality)
              : format === 'image/avif'
                ? image.avif(quality)
                : format === 'rgb'
                  ? image.removeAlpha().raw()
                  : image.ensureAlpha().raw();
    const bytes = await encoded.toBuffer();
    return {
      bytes: new Uint8Array(bytes),
      contentType:
        format === 'rgb' || format === 'rgba' ? CONTENT_TYPES[format] : format,
    };
  } catch (cause) {
    throw cause instanceof ImagesRefusal ? cause : notAnImage(cause);
  }
}

const MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
};

/** An image's type and size. */
export async function info(bytes: Uint8Array): Promise<Info> {
  try {
    const meta = await sharp(bytes).metadata();
    if (meta.format === 'svg') return { format: 'image/svg+xml' };
    const format =
      meta.format === 'heif'
        ? meta.compression === 'av1'
          ? 'image/avif'
          : 'image/heic'
        : MIME[meta.format];
    if (format === undefined)
      throw new Error(`an image of format ${meta.format}`);
    const oriented = meta.autoOrient ?? {
      width: meta.width,
      height: meta.height,
    };
    return {
      format,
      fileSize: bytes.byteLength,
      width: oriented.width,
      height: meta.pageHeight ?? oriented.height,
    };
  } catch (cause) {
    throw notAnImage(cause);
  }
}
