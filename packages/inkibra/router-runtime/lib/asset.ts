export type RuntimeAssetDescriptor = {
  readonly kind: 'denzel-asset';
  readonly url: string;
  readonly sourcePath: string;
  readonly contentType: string;
  readonly immutable: boolean;
};

export function isRuntimeAssetDescriptor(
  value: unknown,
): value is RuntimeAssetDescriptor {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RuntimeAssetDescriptor>;
  return (
    candidate.kind === 'denzel-asset' &&
    typeof candidate.url === 'string' &&
    typeof candidate.sourcePath === 'string' &&
    typeof candidate.contentType === 'string' &&
    typeof candidate.immutable === 'boolean'
  );
}
