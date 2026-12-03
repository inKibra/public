// inKibra/core#1479: the Bun side's protocol types are generated from the
// Rust definition's schema; this fails when protocol.gen.ts is stale (run
// `bun executor/gen-protocol.ts`). The Rust test `the_checked_in_schema_is_current`
// guards the schema itself.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generate } from './gen-protocol';
import { PROTOCOL_VERSION } from './protocol';

test('protocol.gen.ts is generated from the current schema', () => {
  const schema = JSON.parse(
    readFileSync(join(import.meta.dir, 'protocol.schema.json'), 'utf8'),
  );
  expect(readFileSync(join(import.meta.dir, 'protocol.gen.ts'), 'utf8')).toBe(
    generate(schema),
  );
  expect(PROTOCOL_VERSION).toBe(schema['x-protocol-version']);
});
