/** Object paths accepted by declared scalar indexes, not SQL identifiers. */
export function scalarPathSegments(path: string): string[] {
  const segments = path.split('.');
  if (segments.some((segment) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(segment))) {
    throw new Error(`Invalid scalar field path ${path}`);
  }
  return segments;
}

/** Keep flat expressions identical so existing physical indexes remain usable. */
export function postgresScalarPath(path: string, text = false): string {
  const segments = scalarPathSegments(path);
  return `data${segments.map((segment, index) => `${text && index === segments.length - 1 ? '->>' : '->'}'${segment}'`).join('')}`;
}
