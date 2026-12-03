// heic-decode (libheif in WebAssembly): its default export decodes a
// file's first image to RGBA.
declare module 'heic-decode' {
  export default function decode(input: {
    buffer: Uint8Array;
  }): Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
}
