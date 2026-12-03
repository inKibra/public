// What the Images binding (cloudflare/images.ts) asks of the node's image
// helper (helper.ts): the images of a request are its multipart files `image0`,
// `image1`, ...; `request` is this, as JSON. Cloudflare's own option names
// are kept as they are.

/** Cloudflare's `ImageTransform`, the part the helper carries out. */
export type Transform = {
  width?: number;
  height?: number;
  fit?: 'scale-down' | 'contain' | 'pad' | 'squeeze' | 'cover' | 'crop';
  gravity?: 'left' | 'right' | 'top' | 'bottom' | 'center' | 'auto' | 'entropy';
  background?: string;
  rotate?: 0 | 90 | 180 | 270;
  flip?: 'h' | 'v' | 'hv';
  blur?: number;
  sharpen?: number;
  brightness?: number;
  contrast?: number;
  saturation?: number;
};
export type Draw = {
  opacity?: number;
  repeat?: boolean;
  composite?: 'over' | 'in' | 'out' | 'atop' | 'xor' | 'lighter';
  top?: number;
  left?: number;
  bottom?: number;
  right?: number;
};
export type Output = {
  format:
    | 'image/jpeg'
    | 'image/png'
    | 'image/gif'
    | 'image/webp'
    | 'image/avif'
    | 'rgb'
    | 'rgba';
  quality?: number;
  background?: string;
  anim?: boolean;
};
export type Step =
  | { transform: Record<string, unknown> }
  | { draw: { image: Plan; options?: Record<string, unknown> } };
/** An image: one of the request's files, and what is done to it, in order. */
export type Plan = { input: number; steps: Step[] };
export type RunRequest = { plan: Plan; output: Record<string, unknown> };

export type Info =
  | { format: 'image/svg+xml' }
  | { format: string; fileSize: number; width: number; height: number };

/** A refusal, as the binding throws it (`ImagesError`: `code` and `message`). */
export type Refusal = { code: number; message: string };
/** Cloudflare's code for bytes that are not an image. */
export const NOT_AN_IMAGE = 9412;
/** The helper's code for an option it does not carry out (not one of Cloudflare's). */
export const NOT_SUPPORTED = 9400;
