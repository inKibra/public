/// <reference path="./denzel-asset-modules.d.ts" />
/**
 * The value a `denzel-asset` import evaluates to.
 *
 * The assets-path plugin emits this descriptor (never a bare URL string) so
 * every consumer sees the same facts the build established: where the bytes
 * live on the serving filesystem (`sourcePath`), the public URL the build
 * published them under (`url`), the MIME type, and whether the public path
 * is content-hashed and therefore immutable. Serving layers derive headers
 * from `contentType`/`immutable` instead of re-guessing from filenames.
 */
export type DenzelAssetDescriptor = {
  readonly kind: 'denzel-asset';
  /** Public URL the asset is published under (e.g. `/dist/inkibra.com/favicon.ico`). */
  readonly url: string;
  /** Absolute path of the source bytes on the machine that loaded the module. */
  readonly sourcePath: string;
  /** MIME type derived from the source file at load time. */
  readonly contentType: string;
  /** True when the public URL embeds a content hash (bytes at that URL never change). */
  readonly immutable: boolean;
};

export function isDenzelAssetDescriptor(
  value: unknown,
): value is DenzelAssetDescriptor {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<DenzelAssetDescriptor>;
  return (
    candidate.kind === 'denzel-asset' &&
    typeof candidate.url === 'string' &&
    typeof candidate.sourcePath === 'string' &&
    typeof candidate.contentType === 'string' &&
    typeof candidate.immutable === 'boolean'
  );
}
