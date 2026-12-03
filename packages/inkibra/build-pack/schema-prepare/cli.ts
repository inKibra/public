// Prepares the repository's schema sources (`bun run prepare:schemas`), with
// no generators of other packages. A repository whose packages add their own
// (code mode's `.tool.ts`) runs its own entry that passes them in.
//
//   bun packages/inkibra/build-pack/schema-prepare/cli.ts [--full] [paths…]

import { resolve } from 'node:path';
import { prepareSchemas } from './prepare';

const full = process.argv.includes('--full');
const roots = process.argv
  .slice(2)
  .filter((arg) => !arg.startsWith('--'))
  .map((path) => resolve(path));
const result = await prepareSchemas({
  full,
  roots: roots.length > 0 ? roots : undefined,
  log: console.error,
});
console.log(
  JSON.stringify(
    {
      ...result,
      refusals: result.refusals.length,
      warnings: result.warnings.length,
    },
    null,
    2,
  ),
);
for (const refusal of result.refusals)
  console.error(`refused ${refusal.where}: ${refusal.message}`);
