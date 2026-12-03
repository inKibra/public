const POSTGRES_IDENTIFIER_BYTES = 63;
const DIGEST_LENGTH = 8;

/**
 * Postgres silently truncates identifiers to 63 bytes, so two long index
 * names sharing a prefix collide. Names that fit are unchanged; longer names
 * keep a readable prefix and end in a stable digest of the full name.
 */
export function postgresIndexName(name: string): string {
  const bytes = new TextEncoder().encode(name);
  if (bytes.length <= POSTGRES_IDENTIFIER_BYTES) return name;
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  const digest = (hash >>> 0).toString(16).padStart(DIGEST_LENGTH, '0');
  // ASCII prefix: generated names come from identifiers and type tags.
  const prefix = name.slice(0, POSTGRES_IDENTIFIER_BYTES - DIGEST_LENGTH - 1);
  return `${prefix}_${digest}`;
}
