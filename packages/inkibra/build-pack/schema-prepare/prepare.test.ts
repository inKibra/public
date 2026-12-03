import { afterAll, describe, expect, test } from 'bun:test';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  CACHE_PLACEHOLDER,
  REPO_ROOT,
  RUNTIME_PLACEHOLDER,
  readPreparedModule,
} from './manifest';
import type { SourceGenerator } from './prepare';
import { withPreparedSchemas } from './testing';

const directory = mkdtempSync(join(import.meta.dir, 'tmp-prepare-'));
const contract = join(directory, 'contract.ts');
const unrelated = join(directory, 'unrelated.ts');
const schema = join(directory, 'payload.schemas.ts');
const schemaSource =
  "import typia from 'typia'; import type { Payload } from './contract'; export const validatePayload = typia.createValidate<Payload>();";

writeFileSync(contract, 'export type Payload = { value: string };');
writeFileSync(unrelated, 'export const unrelated = 1;');
writeFileSync(schema, schemaSource);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe('prepared schema cache', () => {
  test('a consumer reads only prepared output, and names the command when there is none', async () => {
    const empty = mkdtempSync(join(directory, 'empty-cache-'));
    const previous = process.env.INKIBRA_SCHEMA_CACHE_DIR;
    process.env.INKIBRA_SCHEMA_CACHE_DIR = empty;
    try {
      expect(() => readPreparedModule(schema, schemaSource)).toThrow(
        'bun run prepare:schemas',
      );
    } finally {
      if (previous === undefined) delete process.env.INKIBRA_SCHEMA_CACHE_DIR;
      else process.env.INKIBRA_SCHEMA_CACHE_DIR = previous;
    }
    await withPreparedSchemas(directory, async () => {
      const prepared = readPreparedModule(schema, schemaSource);
      expect(prepared).toContain('validatePayload');
      expect(prepared).not.toContain('typia.createValidate');
    });
  });

  test('a cache prepared in one place is readable from another', async () => {
    // CI prepares the cache in a container and restores it on a runner whose
    // checkout and cache live at other paths.
    const moved = mkdtempSync(join(directory, 'moved-cache-'));
    await withPreparedSchemas(directory, async () => {
      const prepared = process.env.INKIBRA_SCHEMA_CACHE_DIR!;
      for (const name of readdirSync(join(prepared, 'modules'))) {
        const stored = readFileSync(join(prepared, 'modules', name), 'utf8');
        expect(stored).not.toContain(REPO_ROOT);
        expect(stored).not.toContain(prepared);
      }
      cpSync(prepared, moved, { recursive: true });
      const here = readPreparedModule(schema, schemaSource);
      process.env.INKIBRA_SCHEMA_CACHE_DIR = moved;
      try {
        const there = readPreparedModule(schema, schemaSource);
        expect(there).toContain(
          JSON.stringify(
            join(REPO_ROOT, 'packages/inkibra/schema-runtime/index.ts'),
          ),
        );
        expect(there).not.toContain(prepared);
        expect(there).toBe(here.replaceAll(prepared, moved));
      } finally {
        process.env.INKIBRA_SCHEMA_CACHE_DIR = prepared;
      }
    });
  });

  test('only the generated imports are rewritten; the same text in the source is kept', async () => {
    const literal = join(directory, 'literal.schemas.ts');
    const literalSource = `import typia from 'typia'; import type { Payload } from './contract'; export const runtimeName = ${JSON.stringify(RUNTIME_PLACEHOLDER)}; export const cacheName = ${JSON.stringify(`${CACHE_PLACEHOLDER}/defs/x.js`)}; export const validateLiteral = typia.createValidate<Payload>();`;
    writeFileSync(literal, literalSource);
    try {
      await withPreparedSchemas(directory, async () => {
        const prepared = readPreparedModule(literal, literalSource);
        expect(prepared).toContain(
          `runtimeName = ${JSON.stringify(RUNTIME_PLACEHOLDER)}`,
        );
        expect(prepared).toContain(
          `cacheName = ${JSON.stringify(`${CACHE_PLACEHOLDER}/defs/x.js`)}`,
        );
        expect(prepared.split('\n')[0]).toBe(
          `import * as __schemaRuntime from ${JSON.stringify(join(REPO_ROOT, 'packages/inkibra/schema-runtime/index.ts'))};`,
        );
      });
    } finally {
      rmSync(literal, { force: true });
    }
  });

  test('an unrelated edit keeps the entry; an edit to the source or a type it reaches makes it stale', async () => {
    await withPreparedSchemas(directory, async () => {
      writeFileSync(unrelated, 'export const unrelated = 2;');
      expect(readPreparedModule(schema, schemaSource)).toContain(
        'validatePayload',
      );

      expect(() => readPreparedModule(schema, `${schemaSource}\n`)).toThrow(
        'stale (source changed)',
      );

      writeFileSync(contract, 'export type Payload = { value: number };');
      expect(() => readPreparedModule(schema, schemaSource)).toThrow(
        /stale \(.*contract\.ts changed\)/,
      );
    });
    writeFileSync(contract, 'export type Payload = { value: string };');
  });

  test('a same-size rewrite that keeps the timestamp is still a change', async () => {
    // A rewrite inside one timestamp tick keeps mtime and size; pinning the
    // timestamp makes that deterministic.
    const tick = new Date(Date.now() + 60_000);
    writeFileSync(contract, 'export type Payload = { value: string };');
    utimesSync(contract, tick, tick);
    await withPreparedSchemas(directory, async () => {
      expect(readPreparedModule(schema, schemaSource)).toContain(
        'validatePayload',
      );
      writeFileSync(contract, 'export type Payload = { value: number };');
      utimesSync(contract, tick, tick);
      expect(() => readPreparedModule(schema, schemaSource)).toThrow(
        /stale \(.*contract\.ts changed\)/,
      );
    });
    writeFileSync(contract, 'export type Payload = { value: string };');
  });

  test('an edit to a primitive or template alias it names makes it stale', async () => {
    // Aliases that reduce to plain strings have no symbol in the converted
    // type: the dependency comes from the declarations' type references.
    const ids = join(directory, 'ids.ts');
    const record = join(directory, 'record.ts');
    const idSchema = join(directory, 'ids.schemas.ts');
    const idSource =
      "import typia from 'typia'; import type { CallId } from './ids'; import type { Call } from './record'; export const validateCallId = typia.createValidate<CallId>(); export const validateCall = typia.createValidate<Call>();";
    writeFileSync(ids, 'export type CallId = `call:${string}`;');
    writeFileSync(
      record,
      "import type { CallId } from './ids'; export type Call = { id: CallId };",
    );
    writeFileSync(idSchema, idSource);
    try {
      await withPreparedSchemas([idSchema], async () => {
        expect(readPreparedModule(idSchema, idSource)).toContain('call:');
        writeFileSync(ids, 'export type CallId = `voice-call:${string}`;');
        expect(() => readPreparedModule(idSchema, idSource)).toThrow(
          /stale \(.*ids\.ts changed\)/,
        );
      });
    } finally {
      for (const file of [ids, record, idSchema]) rmSync(file, { force: true });
    }
  });

  test('a nested alias reached through another file makes its users stale', async () => {
    const ids = join(directory, 'nested-ids.ts');
    const record = join(directory, 'nested-record.ts');
    const recordSchema = join(directory, 'nested.schemas.ts');
    const recordSource =
      "import typia from 'typia'; import type { Call } from './nested-record'; export const validateCall = typia.createValidate<Call>();";
    writeFileSync(ids, 'export type CallId = `call:${string}`;');
    writeFileSync(
      record,
      "import type { CallId } from './nested-ids'; export type Call = { id: CallId };",
    );
    writeFileSync(recordSchema, recordSource);
    try {
      await withPreparedSchemas([recordSchema], async () => {
        expect(readPreparedModule(recordSchema, recordSource)).toContain(
          'validateCall',
        );
        writeFileSync(ids, 'export type CallId = `voice-call:${string}`;');
        expect(() => readPreparedModule(recordSchema, recordSource)).toThrow(
          /stale \(.*nested-ids\.ts changed\)/,
        );
      });
    } finally {
      for (const file of [ids, record, recordSchema])
        rmSync(file, { force: true });
    }
  });

  test('a generated module goes stale when a file its generator copied from changes', async () => {
    const copied = join(directory, 'copied.ts');
    const tool = join(directory, 'widget.gen.ts');
    const toolSource = 'export const widget = 1;';
    writeFileSync(copied, 'export type Copied = { value: string };');
    writeFileSync(tool, toolSource);
    // Like codemode: the output embeds another file's declaration text.
    const copying: SourceGenerator = {
      filter: /\.gen\.ts$/,
      identity: 'copying-generator',
      setup: () => (_file, source) => ({
        text: `${readFileSync(copied, 'utf8')}\n${source}`,
        deps: [copied],
      }),
    };
    await withPreparedSchemas(
      [],
      async () => {
        expect(readPreparedModule(tool, toolSource)).toContain('value: string');
        writeFileSync(copied, 'export type Copied = { value: number };');
        expect(() => readPreparedModule(tool, toolSource)).toThrow(
          /stale \(.*copied\.ts changed\)/,
        );
      },
      { extraRoots: [tool], generators: [copying] },
    );
  });

  test("a generator's shared modules are written once per content and imported where used", async () => {
    const one = join(directory, 'one.gen.ts');
    const two = join(directory, 'two.gen.ts');
    writeFileSync(one, 'export const one = 1;');
    writeFileSync(two, 'export const two = 2;');
    // Like codemode's type declarations: two sources use the same text.
    const sharing: SourceGenerator = {
      filter: /\.gen\.ts$/,
      identity: 'sharing-generator',
      setup: () => (_file, source) => ({
        text: `${source}\nexport const declared = __declaration;`,
        deps: [],
        shared: {
          __declaration: `export default ${JSON.stringify('declared by both')};\n`,
        },
      }),
    };
    await withPreparedSchemas(
      [],
      async () => {
        const cache = process.env.INKIBRA_SCHEMA_CACHE_DIR!;
        expect(readdirSync(join(cache, 'shared'))).toHaveLength(1);
        const loaded = await Promise.all(
          [
            [one, 'export const one = 1;'],
            [two, 'export const two = 2;'],
          ].map(async ([file, source], i) => {
            const prepared = readPreparedModule(file!, source!);
            const at = join(directory, `shared-${i}.prepared.ts`);
            writeFileSync(at, prepared);
            try {
              return await import(at);
            } finally {
              rmSync(at, { force: true });
            }
          }),
        );
        expect(loaded.map((module) => module.declared)).toEqual([
          'declared by both',
          'declared by both',
        ]);
      },
      { extraRoots: [one, two], generators: [sharing] },
    );
  });

  test('the prepared validator checks the contract it was prepared from', async () => {
    await withPreparedSchemas(directory, async () => {
      const modulePath = join(directory, 'payload.prepared.ts');
      writeFileSync(modulePath, readPreparedModule(schema, schemaSource));
      const { validatePayload } = await import(modulePath);
      expect(validatePayload({ value: 'x' }).success).toBe(true);
      expect(validatePayload({ value: 1 }).success).toBe(false);
    });
  });

  test('a record keyed by a union of ID formats admits every one of them', async () => {
    // `Record<A | B, V>` has an index signature per key type; a key of either
    // format is valid (ToneTempo's recap IDs: training or distance).
    const keyed = join(directory, 'keyed.schemas.ts');
    const keyedSource =
      "import typia from 'typia'; type WorkoutId = `workout_${string}`; type RunId = `run_${string}`; export const validateNotes = typia.createValidate<Record<WorkoutId | RunId, { audio: string }>>();";
    writeFileSync(keyed, keyedSource);
    try {
      await withPreparedSchemas([keyed], async () => {
        const modulePath = join(directory, 'keyed.prepared.ts');
        writeFileSync(modulePath, readPreparedModule(keyed, keyedSource));
        const { validateNotes } = await import(modulePath);
        expect(
          validateNotes({ workout_1: { audio: 'a' }, run_2: { audio: 'b' } })
            .success,
        ).toBe(true);
        expect(validateNotes({ walk_3: { audio: 'c' } }).success).toBe(false);
        expect(validateNotes({ run_2: { audio: 2 } }).success).toBe(false);
      });
    } finally {
      rmSync(keyed, { force: true });
    }
  });

  test('a strict LLM schema carries constraints as description tags, never as keywords a provider rejects', async () => {
    // Production 10.1.x: `format: "url"` in the reply schema made every
    // structured-output request fail with `'url' is not a valid format`.
    const types = join(directory, 'reply.ts');
    const source = join(directory, 'reply.schemas.ts');
    writeFileSync(
      types,
      `import type { tags } from 'typia/lib/module';
      export type Reply = {
        link: string & tags.Format<'url'>;
        name: string & tags.MinLength<1> & tags.MaxLength<80>;
        score: number & tags.Minimum<0> & tags.Maximum<10>;
        labels: Array<string & tags.Pattern<'^[a-z]+$'>> & tags.MinItems<1>;
        count: number & tags.Type<'uint32'> & tags.Minimum<1> & tags.Maximum<100>;
        choice: ('a' | Named) & tags.MaxLength<10>;
      };
      export type Named = { name: string };`,
    );
    const schemaText =
      "import typia from 'typia'; import type { Reply } from './reply'; export const strictReply = typia.llm.parameters<Reply, { strict: true }>(); export const looseReply = typia.llm.parameters<Reply>();";
    writeFileSync(source, schemaText);
    await withPreparedSchemas([source], async () => {
      const modulePath = join(directory, 'reply.prepared.ts');
      writeFileSync(modulePath, readPreparedModule(source, schemaText));
      const { strictReply, looseReply } = await import(modulePath);
      const strict = JSON.stringify(strictReply);
      for (const keyword of [
        'format',
        'pattern',
        'minLength',
        'maxLength',
        'minimum',
        'maximum',
        'minItems',
      ])
        expect(strict).not.toContain(`"${keyword}":`);
      expect(strictReply.properties.link).toEqual({
        type: 'string',
        description: '@format url',
      });
      expect(strictReply.properties.name.description).toBe(
        '@minLength 1\n@maxLength 80',
      );
      expect(strictReply.properties.score.description).toBe(
        '@minimum 0\n@maximum 10',
      );
      expect(strictReply.properties.labels).toEqual({
        type: 'array',
        items: { type: 'string', description: '@pattern ^[a-z]+$' },
        description: '@minItems 1',
      });
      // Tags that restate a bound, or sit on a union, are an intersection.
      // Structured outputs have no allOf: the tightest bound is described.
      expect(strict).not.toContain('"allOf":');
      expect(strictReply.properties.count).toEqual({
        type: 'integer',
        description: '@minimum 1\n@maximum 100',
      });
      expect(strictReply.properties.choice.anyOf).toHaveLength(2);
      // Outside strict mode the keywords stay: the caller chose a provider
      // that takes them.
      expect(looseReply.properties.link.format).toBe('url');
    });
  });

  test('a model reference tag marks its position with x-reference, and LLM schemas drop it', async () => {
    // The model-context boundary finds references from the schema, never by
    // guessing from data: the keyword must survive scalars, named objects,
    // lists and unions, and must never reach a provider.
    const types = join(directory, 'view.ts');
    const source = join(directory, 'view.schemas.ts');
    writeFileSync(
      types,
      `import type { tags } from 'typia/lib/module';
      type Ref<K extends string> = tags.TagBase<{ target: 'string' | 'object'; kind: 'modelReference'; value: K; exclusive: true; schema: { 'x-reference': K } }>;
      export type PersonId = string & { readonly __brand?: 'person' } & tags.Pattern<'^person_[a-z0-9]{26}$'> & Ref<'person'>;
      export type Manifest = { ingestionId: string; size: number } & Ref<'blob'>;
      export type Plain = { ingestionId: string };
      export type View = {
        person: PersonId;
        people: PersonId[];
        manifest: Manifest;
        tagged: Plain & Ref<'blob'>;
        either: { kind: 'a'; m: Manifest } | { kind: 'b'; p: PersonId };
        // Two patterns cannot merge: the marked part keeps a constraint.
        narrowed: string & Ref<'person'> & tags.Pattern<'^a'> & tags.Pattern<'^ab'>;
      };`,
    );
    const schemaText =
      "import typia from 'typia'; import type { View } from './view'; export const viewSchema = typia.json.schema<View, '3.1'>(); export const strictView = typia.llm.parameters<View, { strict: true }>(); export const looseView = typia.llm.parameters<View>(); export const validateView = typia.createValidate<View>();";
    writeFileSync(source, schemaText);
    await withPreparedSchemas([source], async () => {
      const modulePath = join(directory, 'view.prepared.ts');
      writeFileSync(modulePath, readPreparedModule(source, schemaText));
      const { viewSchema, strictView, looseView, validateView } = await import(
        modulePath
      );
      const defs = viewSchema.components.schemas;
      const named = (prefix: string) =>
        defs[Object.keys(defs).find((key) => key.startsWith(`${prefix}__`))!];
      expect(named('PersonId')).toEqual({
        type: 'string',
        pattern: '^person_[a-z0-9]{26}$',
        'x-reference': 'person',
      });
      expect(named('Manifest')['x-reference']).toBe('blob');
      const view = named('View');
      expect(view.properties.tagged.allOf[1]).toEqual({
        'x-reference': 'blob',
      });
      expect(view.properties.people.items.$ref).toContain('PersonId');
      for (const llm of [strictView, looseView])
        expect(JSON.stringify(llm)).not.toContain('x-reference');
      expect(
        validateView({
          person: `person_${'a'.repeat(26)}`,
          people: [],
          manifest: { ingestionId: 'x', size: 1 },
          tagged: { ingestionId: 'y' },
          either: { kind: 'b', p: `person_${'b'.repeat(26)}` },
          narrowed: 'abc',
        }).success,
      ).toBe(true);
    });
  });
});
