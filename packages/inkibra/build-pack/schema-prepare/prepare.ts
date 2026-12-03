import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { Schema, SchemaObject } from '@inkibra/schema-runtime';
import { createFileSystemLayer } from 'tsrs/fs';
import {
  isCallExpression,
  isImportDeclaration,
  isStringLiteral,
} from 'tsrs/ast';
import { API, type Project, type Type } from 'tsrs/sync';
import { expandTypeMacrosInSource } from '../plugins/type-macros';
import { tsrsApiOptions } from '../tsrs-syntax';
import { type Refusal, SchemaConverter, type Warning } from './convert';
import {
  type ModuleRecord,
  type SchemaManifest,
  getSchemaCacheDir,
  hashText,
  CACHE_PLACEHOLDER,
  MANIFEST_VERSION,
  RUNTIME_PLACEHOLDER,
  REPO_ROOT,
  schemaToolchainIdentity,
} from './manifest';

/**
 * Prepares every schema source with one long-lived tsrs checker: marker calls
 * are expanded from their `.type-macros.ts` templates (served to the checker
 * as an in-memory layer), each Typia call's type argument is converted to JSON
 * Schema, and each source is rewritten to call the schema runtime. Output
 * goes to a content-addressed cache that build plugins read; nothing is
 * committed.
 */

type Api =
  | { kind: 'factory'; runtime: string }
  | { kind: 'direct'; runtime: string }
  | { kind: 'literal'; format: 'llm' | 'json-schema' }
  | { kind: 'refused'; reason: string };

const APIS: Record<string, Api> = {
  'typia.createValidate': { kind: 'factory', runtime: 'createValidate' },
  'typia.validate': { kind: 'direct', runtime: 'createValidate' },
  'typia.createValidateEquals': {
    kind: 'factory',
    runtime: 'createValidateEquals',
  },
  'typia.validateEquals': { kind: 'direct', runtime: 'createValidateEquals' },
  'typia.createIs': { kind: 'factory', runtime: 'createIs' },
  'typia.is': { kind: 'direct', runtime: 'createIs' },
  'typia.createEquals': { kind: 'factory', runtime: 'createEqualsIs' },
  'typia.equals': { kind: 'direct', runtime: 'createEqualsIs' },
  'typia.json.createValidateParse': {
    kind: 'factory',
    runtime: 'createValidateParse',
  },
  'typia.json.validateParse': {
    kind: 'direct',
    runtime: 'createValidateParse',
  },
  'typia.json.createIsParse': { kind: 'factory', runtime: 'createIsParse' },
  'typia.json.isParse': { kind: 'direct', runtime: 'createIsParse' },
  'typia.json.createAssertParse': {
    kind: 'factory',
    runtime: 'createAssertParse',
  },
  'typia.json.assertParse': { kind: 'direct', runtime: 'createAssertParse' },
  'typia.json.createStringify': { kind: 'factory', runtime: 'createStringify' },
  'typia.json.stringify': { kind: 'direct', runtime: 'createStringify' },
  'typia.plain.createClone': { kind: 'factory', runtime: 'createClone' },
  'typia.plain.clone': { kind: 'direct', runtime: 'createClone' },
  'typia.plain.createPrune': { kind: 'factory', runtime: 'createPrune' },
  'typia.plain.prune': { kind: 'direct', runtime: 'createPrune' },
  'typia.compare.createEquals': { kind: 'factory', runtime: 'createEquals' },
  'typia.compare.equals': { kind: 'direct', runtime: 'createEquals' },
  'typia.llm.parameters': { kind: 'literal', format: 'llm' },
  'typia.json.schema': { kind: 'literal', format: 'json-schema' },
  'typia.createRandom': {
    kind: 'refused',
    reason: 'random generation is dropped; use a hand-written fixture',
  },
  'typia.random': {
    kind: 'refused',
    reason: 'random generation is dropped; use a hand-written fixture',
  },
};

/**
 * A consumer-owned generator for sources that are not schema files (codemode's
 * `.tool.ts`): given the checker over the original sources, it returns the
 * source text whose Typia calls preparation then converts. build-pack never
 * imports its consumers; they pass generators in.
 */
export type SourceGenerator = {
  readonly filter: RegExp;
  /** Changes whenever the generator's output could: a source's prepared module is stale once it differs. */
  readonly identity: string;
  /**
   * Called once per preparation with the project over the original sources.
   * Each call returns the generated text and every file (absolute path) the
   * output was derived from besides the source itself: the prepared module is
   * stale once any of them changes.
   */
  setup(project: Project): (file: string, source: string) => GeneratedSource;
};

export type GeneratedSource = {
  readonly text: string;
  readonly deps: readonly string[];
  /**
   * Modules the text uses by identifier (identifier → module text), shared
   * by content: preparation writes each once (`shared/<hash>.js`) and
   * imports it at the top of the prepared module, so a bundle holds each
   * once however many sources use it (codemode's type declarations).
   */
  readonly shared?: Readonly<Record<string, string>>;
};

export type PrepareOptions = {
  generators?: readonly SourceGenerator[];
  /** Additional sources (beyond schema files) the generators own. */
  extraRoots?: readonly string[];
  /** Regenerate every source, ignoring the existing cache. */
  full?: boolean;
  /** Only these sources (absolute paths), added to the cache; default: every schema source under packages/inkibra. */
  roots?: readonly string[];
  cacheDir?: string;
  log?: (line: string) => void;
};

export type PrepareResult = {
  roots: number;
  prepared: number;
  definitions: number;
  refusals: Array<Refusal & { file: string }>;
  warnings: Array<Warning & { file: string }>;
  timingsMs: Record<string, number>;
  checkerPeakMB: number | undefined;
};

export async function discoverSchemaSources(): Promise<string[]> {
  const glob = new Bun.Glob('packages/inkibra/**/{*.schemas.ts,schemas.ts}');
  const files: string[] = [];
  for await (const file of glob.scan({ cwd: REPO_ROOT, onlyFiles: true })) {
    if (file.includes('/node_modules/') || file.includes('/build/')) continue;
    files.push(join(REPO_ROOT, file));
  }
  return files.sort();
}

function readExistingManifest(cacheDir: string): SchemaManifest | undefined {
  try {
    const manifest: SchemaManifest = JSON.parse(
      readFileSync(join(cacheDir, 'manifest.json'), 'utf8'),
    );
    return manifest.version === MANIFEST_VERSION &&
      manifest.toolchain === schemaToolchainIdentity()
      ? manifest
      : undefined;
  } catch {
    return undefined;
  }
}

/** Sources whose own text or any declaration file their schemas depend on changed since the last preparation. */
function staleRoots(
  manifest: SchemaManifest,
  roots: readonly string[],
  generatorFor: (file: string) => SourceGenerator | undefined,
): string[] {
  const hashes = new Map<string, string>();
  const current = (rel: string) => {
    let hash = hashes.get(rel);
    if (hash === undefined) {
      try {
        hash = hashText(readFileSync(join(REPO_ROOT, rel), 'utf8'));
      } catch {
        hash = 'missing';
      }
      hashes.set(rel, hash);
    }
    return hash;
  };
  return roots.filter((file) => {
    const rel = relative(REPO_ROOT, file);
    const record = manifest.modules[rel];
    if (
      record === undefined ||
      record.sourceHash !== current(rel) ||
      record.generator !== generatorFor(file)?.identity
    )
      return true;
    return record.deps.some((dep) => manifest.depHashes[dep] !== current(dep));
  });
}

function lineOf(text: string, position: number): number {
  let line = 1;
  for (let i = 0; i < position && i < text.length; i++)
    if (text.charCodeAt(i) === 10) line++;
  return line;
}

type Splice = { start: number; end: number; text: string };

function applySplices(text: string, splices: Splice[]): string {
  let out = '';
  let cursor = 0;
  for (const splice of [...splices].sort((a, b) => a.start - b.start)) {
    out += text.slice(cursor, splice.start) + splice.text;
    cursor = splice.end;
  }
  return out + text.slice(cursor);
}

function mapRefs(schema: Schema, map: (ref: string) => string): Schema {
  if (typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$ref' && typeof value === 'string') out[key] = map(value);
    else if (Array.isArray(value))
      out[key] = value.map((v) =>
        typeof v === 'object' && v !== null ? mapRefs(v, map) : v,
      );
    else if (
      typeof value === 'object' &&
      value !== null &&
      ['properties', 'patternProperties', '$defs'].includes(key)
    ) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, mapRefs(v, map)]),
      );
    } else if (typeof value === 'object' && value !== null)
      out[key] = mapRefs(value, map);
    else out[key] = value;
  }
  return out as SchemaObject;
}

export async function prepareSchemas(
  options: PrepareOptions = {},
): Promise<PrepareResult> {
  const log = options.log ?? (() => {});
  const timings: Record<string, number> = {};
  let mark = performance.now();
  const lap = (name: string) => {
    const now = performance.now();
    timings[name] = Math.round(now - mark);
    mark = now;
  };

  const cacheDir = options.cacheDir ?? getSchemaCacheDir();
  const allRoots = options.roots
    ? [...options.roots]
    : [...(await discoverSchemaSources()), ...(options.extraRoots ?? [])];
  const generators = options.generators ?? [];
  const generatorFor = (file: string) =>
    generators.find((g) => g.filter.test(file));
  const previous = options.full ? undefined : readExistingManifest(cacheDir);
  const roots =
    previous === undefined
      ? allRoots
      : staleRoots(previous, allRoots, generatorFor);
  lap('freshness');
  if (roots.length === 0) {
    log(`all ${allRoots.length} schema sources are fresh`);
    return {
      roots: allRoots.length,
      prepared: 0,
      definitions: 0,
      refusals: [],
      warnings: [],
      timingsMs: timings,
      checkerPeakMB: undefined,
    };
  }
  mkdirSync(join(cacheDir, 'defs'), { recursive: true });
  mkdirSync(join(cacheDir, 'shared'), { recursive: true });
  mkdirSync(join(cacheDir, 'modules'), { recursive: true });

  // 1. Expand marker calls from their templates; the checker reads the expansions from a layer.
  const sources = new Map<
    string,
    {
      source: string;
      expanded: string;
      generatorDeps: readonly string[];
      shared: Readonly<Record<string, string>>;
    }
  >();
  for (const file of roots) {
    const source = readFileSync(file, 'utf8');
    const expanded =
      generatorFor(file) === undefined
        ? expandTypeMacrosInSource(file, source).code
        : source;
    sources.set(file, { source, expanded, generatorDeps: [], shared: {} });
  }
  lap('expand');

  const tsconfig = join(cacheDir, 'tsconfig.schemas.json');
  writeFileSync(
    tsconfig,
    JSON.stringify({
      extends: join(REPO_ROOT, 'tsconfig.json'),
      compilerOptions: {
        noEmit: true,
        incremental: false,
        jsx: 'react-jsx',
        lib: ['esnext', 'dom', 'dom.iterable'],
        types: ['bun'],
        plugins: [],
      },
      files: roots,
    }),
  );

  const api = new API(tsrsApiOptions(REPO_ROOT));
  let checkerPeakMB: number | undefined;
  try {
    const layer = () =>
      createFileSystemLayer(
        [...sources]
          .filter(([, s]) => s.expanded !== s.source)
          .map(([file, s]) => [file, s.expanded] as const),
      );
    // Generators read the original sources; their output is a second layer.
    const generated = roots.filter((file) => generatorFor(file) !== undefined);
    if (generated.length > 0) {
      const original = api
        .createSnapshot({ openProjects: [tsconfig], fileSystem: layer() })
        .getConfiguredProject(tsconfig);
      if (original === undefined)
        throw new Error(`tsrs did not open ${tsconfig}`);
      const ready = new Map(
        generators.map((g) => [g, g.setup(original)] as const),
      );
      for (const file of generated) {
        const entry = sources.get(file)!;
        const generated = ready.get(generatorFor(file)!)!(file, entry.source);
        entry.expanded = generated.text;
        entry.generatorDeps = generated.deps;
        entry.shared = generated.shared ?? {};
      }
      lap('generate');
    }
    const snapshot = api.createSnapshot({
      openProjects: [tsconfig],
      fileSystem: layer(),
    });
    const project = snapshot.getConfiguredProject(tsconfig);
    if (project === undefined) throw new Error(`tsrs did not open ${tsconfig}`);
    const checker = project.checker;
    const program = project.program;
    lap('program');

    const converter = new SchemaConverter(checker);
    const refusals: PrepareResult['refusals'] = [];
    const warnings: PrepareResult['warnings'] = [];
    const modules: Record<string, ModuleRecord> = {};
    const moduleBodies = new Map<string, { text: string; refs: Set<string> }>();
    const allDeps = new Set<string>();
    const depsByFile = new Map<string, Set<string>>();
    // Roots of each source's alias dependencies, resolved after conversion.
    const rootsByFile = new Map<string, Set<string>[]>();
    const refusedFiles: { file: string; refs: Set<string> }[] = [];

    for (const file of roots) {
      const { source, expanded, generatorDeps } = sources.get(file)!;
      const sf = program.getSourceFile(file);
      if (sf === undefined)
        throw new Error(`${file} is not in the schema program`);
      const rel = relative(REPO_ROOT, file);
      const refusalsBefore = converter.refusals.length;
      const warningsBefore = converter.warnings.length;
      const splices: Splice[] = [];
      const declarations: string[] = [];
      const refs = new Set<string>();
      const deps = new Set<string>([file, ...generatorDeps]);
      const rootSets: Set<string>[] = [];
      rootsByFile.set(file, rootSets);
      let counter = 0;

      const typiaNames = new Set(['typia']);
      for (const statement of sf.statements) {
        if (
          !isImportDeclaration(statement) ||
          !isStringLiteral(statement.moduleSpecifier)
        )
          continue;
        const specifier = statement.moduleSpecifier.text;
        const name = statement.importClause?.name?.text;
        if (
          (specifier === 'typia' || specifier === 'typia/lib/module') &&
          name !== undefined
        )
          typiaNames.add(name);
      }
      const visit = (node: any): void => {
        const calleeText = isCallExpression(node)
          ? node.expression.getText(sf)
          : '';
        const root = calleeText.split('.')[0] ?? '';
        if (
          isCallExpression(node) &&
          typiaNames.has(root) &&
          calleeText.includes('.')
        ) {
          const callee = `typia${calleeText.slice(root.length)}`;
          const where = `${rel}:${lineOf(expanded, node.getStart(sf))} ${callee}`;
          const api = APIS[callee];
          if (api === undefined) {
            converter.refusals.push({
              where,
              message: `unsupported Typia API ${callee}`,
            });
            return;
          }
          if (api.kind === 'refused') {
            converter.refusals.push({ where, message: api.reason });
            return;
          }
          const typeArgument = node.typeArguments?.[0];
          if (typeArgument === undefined) {
            converter.refusals.push({
              where,
              message: `${callee} needs an explicit type argument`,
            });
            return;
          }
          const type: Type = checker.getTypeFromTypeNode(typeArgument);
          const entry = converter.entry(type, where, typeArgument);
          for (const ref of entry.refs) refs.add(ref);
          for (const dep of entry.deps) deps.add(dep);
          rootSets.push(entry.roots);
          const name = `__schema_${counter++}`;
          if (api.kind === 'literal') {
            const config = node.typeArguments?.[1];
            const strict =
              config !== undefined &&
              /strict\s*:\s*true/.test(config.getText(sf));
            const literal =
              api.format === 'llm'
                ? llmParameters(
                    converter,
                    entry.schema,
                    entry.refs,
                    strict,
                    where,
                  )
                : jsonSchemaUnit(converter, entry.schema, entry.refs);
            declarations.push(`const ${name} = ${JSON.stringify(literal)};`);
            splices.push({
              start: node.getStart(sf),
              end: node.end,
              text: name,
            });
            return;
          }
          const entryLiteral = JSON.stringify({
            schema: entry.schema,
            acceptsUndefined: entry.admitsUndefined,
          });
          declarations.push(
            `const ${name} = __schemaRuntime.${api.runtime}(${entryLiteral});`,
          );
          const replacement =
            api.kind === 'direct'
              ? `${name}(${node.arguments.map((a: any) => a.getText(sf)).join(', ')})`
              : name;
          splices.push({
            start: node.getStart(sf),
            end: node.end,
            text: replacement,
          });
          return;
        }
        node.forEachChild(visit);
      };
      sf.forEachChild(visit);

      // Typia leaves the module: its value import goes, its type-only names stay type-only.
      for (const statement of sf.statements) {
        if (
          !isImportDeclaration(statement) ||
          !isStringLiteral(statement.moduleSpecifier)
        )
          continue;
        const specifier = statement.moduleSpecifier.text;
        if (specifier !== 'typia' && specifier !== 'typia/lib/module') continue;
        const clause = statement.importClause;
        if (
          clause === undefined ||
          clause.phaseModifier !== undefined ||
          clause.name === undefined
        )
          continue;
        const named = clause.namedBindings?.getText(sf);
        splices.push({
          start: statement.getStart(sf),
          end: statement.end,
          text: named
            ? `import type ${named.replace(/\btype\s+/g, '')} from 'typia/lib/module';`
            : '',
        });
      }

      const fileRefusals = converter.refusals.slice(refusalsBefore);
      for (const r of fileRefusals) refusals.push({ ...r, file: rel });
      for (const w of converter.warnings.slice(warningsBefore))
        warnings.push({ ...w, file: rel });
      depsByFile.set(file, deps);
      const sourceHash = hashText(source);
      const generator = generatorFor(file)?.identity;
      if (fileRefusals.length > 0) {
        modules[file] = {
          sourceHash,
          generator,
          module: null,
          deps: [], // after the dependency pass below
          refusals: fileRefusals.map((r) => `${r.where}: ${r.message}`),
        };
        refusedFiles.push({ file, refs });
        continue;
      }
      const body = applySplices(expanded, splices);
      if (
        /\btypia\.(?!tag\b)[a-zA-Z]+/.test(
          body.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ''),
        )
      ) {
        modules[file] = {
          sourceHash,
          generator,
          module: null,
          deps: [],
          refusals: [`${rel}: a typia call survived preparation`],
        };
        continue;
      }
      moduleBodies.set(file, {
        text: `${declarations.join('\n')}\n${body}`,
        refs,
      });
      modules[file] = {
        sourceHash,
        generator,
        module: '',
        deps: [],
        refusals: [],
      };
    }
    lap('convert');

    const declarationFiles = converter.resolveDeclarationDeps(api, program);
    for (const [file, rootSets] of rootsByFile) {
      const deps = depsByFile.get(file);
      if (deps === undefined) continue;
      for (const roots of rootSets)
        for (const dep of declarationFiles(roots)) deps.add(dep);
    }
    // A refusal can come from any reached definition: its files decide when to retry.
    for (const { file, refs } of refusedFiles) {
      const deps = depsByFile.get(file)!;
      for (const id of converter.closure(refs))
        for (const dep of converter.definitions.get(id)?.deps ?? [])
          deps.add(dep);
      modules[file]!.deps = [...deps].map((d) => relative(REPO_ROOT, d)).sort();
      for (const dep of deps) allDeps.add(dep);
    }
    lap('dependencies');

    // Definitions: one module each, so a bundle holds every definition once.
    for (const definition of converter.definitions.values()) {
      writeFileSync(
        join(cacheDir, 'defs', `${definition.id}.js`),
        `export default ${JSON.stringify(definition.schema)};\n`,
      );
    }

    // Dependencies of a source: its own, plus those of every definition it reaches.
    for (const [file, body] of moduleBodies) {
      const reachable = [...converter.closure(body.refs)].sort();
      const deps = depsByFile.get(file)!;
      for (const id of reachable)
        for (const dep of converter.definitions.get(id)!.deps) deps.add(dep);
      const imports = reachable.map(
        (id, i) =>
          `import __def_${i} from ${JSON.stringify(`${CACHE_PLACEHOLDER}/defs/${id}.js`)};`,
      );
      // Shared modules: one file per content, wherever it is used.
      for (const [identifier, moduleText] of Object.entries(
        sources.get(file)!.shared,
      )) {
        const name = `${hashText(moduleText)}.js`;
        const path = join(cacheDir, 'shared', name);
        if (!existsSync(path)) writeFileSync(path, moduleText);
        imports.push(
          `import ${identifier} from ${JSON.stringify(`${CACHE_PLACEHOLDER}/shared/${name}`)};`,
        );
      }
      const define =
        reachable.length === 0
          ? ''
          : `__schemaRuntime.define({ ${reachable.map((id, i) => `${JSON.stringify(id)}: __def_${i}`).join(', ')} });\n`;
      const text = `import * as __schemaRuntime from ${JSON.stringify(RUNTIME_PLACEHOLDER)};\n${imports.join('\n')}\n${define}${body.text}`;
      const moduleName = `${hashText(`${file}\0${text}`)}.ts`;
      writeFileSync(join(cacheDir, 'modules', moduleName), text);
      const record = modules[file]!;
      record.module = moduleName;
      record.deps = [...deps].map((d) => relative(REPO_ROOT, d)).sort();
      for (const dep of deps) allDeps.add(dep);
    }

    const depHashes: Record<string, string> = {};
    for (const dep of allDeps) {
      try {
        depHashes[relative(REPO_ROOT, dep)] = hashText(
          readFileSync(dep, 'utf8'),
        );
      } catch {
        depHashes[relative(REPO_ROOT, dep)] = 'missing';
      }
    }
    // A full discovery drops entries for deleted sources; explicit roots add to the cache.
    const kept = new Set([
      ...allRoots.map((file) => relative(REPO_ROOT, file)),
      ...(options.roots === undefined
        ? []
        : Object.keys(previous?.modules ?? {})),
    ]);
    const manifest: SchemaManifest = {
      version: MANIFEST_VERSION,
      toolchain: schemaToolchainIdentity(),
      modules: {
        ...Object.fromEntries(
          Object.entries(previous?.modules ?? {}).filter(([rel]) =>
            kept.has(rel),
          ),
        ),
        ...Object.fromEntries(
          Object.entries(modules).map(([file, record]) => [
            relative(REPO_ROOT, file),
            record,
          ]),
        ),
      },
      depHashes: { ...(previous?.depHashes ?? {}), ...depHashes },
    };
    writeFileSync(join(cacheDir, 'manifest.json'), JSON.stringify(manifest));
    lap('write');

    const pid = Number(
      Bun.spawnSync(['pgrep', '-n', '-f', '--', `--api --cwd ${REPO_ROOT}`])
        .stdout.toString()
        .trim(),
    );
    // Peak checker memory comes from Linux's /proc; macOS has none.
    if (pid > 0 && existsSync(`/proc/${pid}/status`)) {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const hwm = status.match(/VmHWM:\s+(\d+)/)?.[1];
      checkerPeakMB =
        hwm === undefined ? undefined : Math.round(Number(hwm) / 1024);
    }
    log(
      `prepared ${moduleBodies.size}/${roots.length} schema sources, ${converter.definitions.size} definitions`,
    );
    return {
      roots: roots.length,
      prepared: moduleBodies.size,
      definitions: converter.definitions.size,
      refusals,
      warnings,
      timingsMs: timings,
      checkerPeakMB,
    };
  } finally {
    api.close();
  }
}

/** Every definition `refs` reaches, as a `$defs` map (for schemas handed to other systems). */
function defsOf(
  converter: SchemaConverter,
  refs: Iterable<string>,
): Record<string, Schema> {
  const defs: Record<string, Schema> = {};
  for (const id of [...converter.closure(refs)].sort())
    defs[id] = converter.definitions.get(id)!.schema;
  return defs;
}

/** Closes every object without an index signature, as Typia's JSON schemas do. */
function closeObjects(schema: Schema): Schema {
  if (typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' || key === 'patternProperties') {
      out[key] = Object.fromEntries(
        Object.entries(value as Record<string, Schema>).map(([k, v]) => [
          k,
          closeObjects(v),
        ]),
      );
    } else if (Array.isArray(value)) {
      out[key] = value.map((v) =>
        typeof v === 'object' && v !== null ? closeObjects(v as Schema) : v,
      );
    } else if (
      typeof value === 'object' &&
      value !== null &&
      key !== 'const' &&
      key !== 'enum'
    ) {
      out[key] = closeObjects(value as Schema);
    } else out[key] = value;
  }
  if (
    out.type === 'object' &&
    out.additionalProperties === undefined &&
    out.patternProperties === undefined
  )
    out.additionalProperties = false;
  return out as SchemaObject;
}

/** Typia's IJsonSchemaUnit<'3.1'>: OpenAPI-style `components.schemas`, objects closed. */
function jsonSchemaUnit(
  converter: SchemaConverter,
  schema: Schema,
  refs: Iterable<string>,
) {
  const rewrite = (s: Schema) =>
    closeObjects(
      mapRefs(s, (ref) => ref.replace('#/$defs/', '#/components/schemas/')),
    );
  const defs = defsOf(converter, refs);
  return {
    version: '3.1',
    schema: rewrite(schema),
    components: {
      schemas: Object.fromEntries(
        Object.entries(defs).map(([id, s]) => [id, rewrite(s)]),
      ),
    },
  };
}

/**
 * Constraint keywords a strict LLM schema carries as description tags, in the
 * order and wording Typia's strict conversion wrote them. Structured outputs
 * reject keywords and formats outside a short list (`format: "url"` is one),
 * and providers differ on the rest, so none is sent as a keyword.
 */
const STRICT_DESCRIPTION_TAGS = [
  'minItems',
  'maxItems',
  'uniqueItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'format',
  'pattern',
  'contentMediaType',
  'default',
] as const;

/** Keywords structured outputs have no form of; a strict schema using one is refused. */
const STRICT_UNSUPPORTED_KEYWORDS = [
  'allOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'prefixItems',
  'contains',
  'propertyNames',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedProperties',
] as const;

/** The bound that holds when a keyword is stated more than once: the tightest. */
const TIGHTEST_BOUND: Readonly<
  Record<string, (...values: number[]) => number>
> = {
  minItems: Math.max,
  minimum: Math.max,
  exclusiveMinimum: Math.max,
  minLength: Math.max,
  maxItems: Math.min,
  maximum: Math.min,
  exclusiveMaximum: Math.min,
  maxLength: Math.min,
};

/**
 * Moves a schema's constraint keywords into `@keyword value` description
 * lines, with those of the schemas it is intersected with.
 */
function shiftConstraintsToDescription(
  schema: Record<string, unknown>,
  intersected: readonly Record<string, unknown>[] = [],
): void {
  const tags: string[] = [];
  for (const keyword of STRICT_DESCRIPTION_TAGS) {
    const stated = [schema, ...intersected]
      .map((part) => part[keyword])
      .filter((value) => value !== undefined);
    delete schema[keyword];
    const tightest = TIGHTEST_BOUND[keyword];
    const numbers = stated.filter((value) => typeof value === 'number');
    const values =
      tightest !== undefined && numbers.length === stated.length
        ? numbers.length === 0
          ? []
          : [tightest(...numbers)]
        : [...new Set(stated)];
    for (const value of values) {
      if (keyword === 'uniqueItems') {
        if (value === true) tags.push('@uniqueItems');
      } else tags.push(`@${keyword} ${String(value)}`);
    }
  }
  if (tags.length === 0) return;
  const description = schema.description;
  schema.description = [
    ...(typeof description === 'string' && description.length > 0
      ? [description, '\n']
      : []),
    ...tags,
  ].join('\n');
}

/** Vendor keywords (`x-*`, such as `x-reference`) are our own metadata; providers take none. */
function withoutVendorKeywords(schema: SchemaObject): SchemaObject {
  if (!Object.keys(schema).some((keyword) => keyword.startsWith('x-')))
    return schema;
  return Object.fromEntries(
    Object.entries(schema).filter(([keyword]) => !keyword.startsWith('x-')),
  ) as SchemaObject;
}

/**
 * ILlmSchema.IParameters: the root object with `$defs`, every object closed. In
 * strict mode (OpenAI structured outputs) optional and dynamic properties are
 * refused, as Typia refuses them, and constraint keywords become description
 * tags, as Typia wrote them.
 */
function llmParameters(
  converter: SchemaConverter,
  schema: Schema,
  refs: Iterable<string>,
  strict: boolean,
  where: string,
) {
  const defs = defsOf(converter, refs);
  const toLlm = (
    annotated: Schema,
    at: string,
    intersected: readonly SchemaObject[] = [],
  ): Schema => {
    if (typeof annotated !== 'object') return annotated;
    const s = withoutVendorKeywords(annotated);
    if (s.allOf !== undefined) {
      // A tag that only carried vendor keywords leaves nothing to intersect.
      const parts = s.allOf
        .map((part) =>
          typeof part === 'object' ? withoutVendorKeywords(part) : part,
        )
        .filter(
          (part) => typeof part !== 'object' || Object.keys(part).length > 0,
        );
      const { allOf: _allOf, ...rest } = s;
      if (parts.length === 1 && Object.keys(rest).length === 0)
        return toLlm(parts[0]!, at, intersected);
      // Recurse when stripping changed a part, not only when it emptied one.
      if (
        parts.length !== s.allOf.length ||
        parts.some((part, index) => part !== s.allOf?.[index])
      )
        return toLlm({ ...rest, allOf: parts }, at, intersected);
    }
    if ('const' in s) {
      const literal: Record<string, unknown> = {
        ...s,
        enum: [s.const],
        const: undefined,
      };
      // A literal already says all a constraint on it could.
      if (strict)
        for (const keyword of STRICT_DESCRIPTION_TAGS) delete literal[keyword];
      return literal as SchemaObject;
    }
    if (s.prefixItems !== undefined) {
      converter.refusals.push({
        where: at,
        message: 'LLM schemas have no tuple',
      });
      return s;
    }
    if (strict && s.allOf !== undefined) return strictIntersection(s, at);
    const out: Record<string, unknown> = { ...s };
    if (s.properties)
      out.properties = Object.fromEntries(
        Object.entries(s.properties).map(([k, v]) => [
          k,
          toLlm(v, `${at}.${k}`),
        ]),
      );
    if (s.anyOf) out.anyOf = s.anyOf.map((v) => toLlm(v, at));
    if (s.items !== undefined) out.items = toLlm(s.items, `${at}[]`);
    if (s.type === 'object') {
      // ILlmSchema objects always carry properties and required.
      out.properties ??= {};
      out.required ??= [];
      if (
        s.additionalProperties !== undefined ||
        s.patternProperties !== undefined
      ) {
        if (strict)
          converter.refusals.push({
            where: at,
            message: 'strict LLM schemas do not allow dynamic properties',
          });
        if (s.additionalProperties !== undefined)
          out.additionalProperties = toLlm(s.additionalProperties, `${at}[*]`);
      } else {
        out.additionalProperties = false;
      }
      if (strict) {
        const required = new Set(s.required ?? []);
        for (const key of Object.keys(s.properties ?? {})) {
          if (!required.has(key))
            converter.refusals.push({
              where: `${at}.${key}`,
              message: 'strict LLM schemas do not allow optional properties',
            });
        }
      }
    }
    if (strict) {
      shiftConstraintsToDescription(out, intersected);
      for (const keyword of STRICT_UNSUPPORTED_KEYWORDS)
        if (out[keyword] !== undefined)
          converter.refusals.push({
            where: at,
            message: `strict LLM schemas do not allow ${keyword}`,
          });
    }
    return JSON.parse(JSON.stringify(out));
  };
  /**
   * A tagged type the converter could not merge is `allOf: [base, ...tags]`:
   * a tag that restates a keyword with another value, or a tag on a named type
   * or a union. Structured outputs have no `allOf`. The base stays and the
   * tags' constraints join its description tags; a reference takes no
   * siblings, so there they are left to the prepared validator, which still
   * checks the model's answer.
   */
  const strictIntersection = (s: SchemaObject, at: string): Schema => {
    const [base, ...parts] = s.allOf ?? [];
    if (base === undefined) return s;
    const tags = parts
      .filter((part): part is SchemaObject => typeof part === 'object')
      .map(withoutVendorKeywords)
      .filter((tag) => Object.keys(tag).length > 0);
    const unsupported = tags.flatMap((tag) =>
      Object.keys(tag).filter(
        (keyword) =>
          !STRICT_DESCRIPTION_TAGS.some((known) => known === keyword),
      ),
    );
    if (unsupported.length > 0)
      converter.refusals.push({
        where: at,
        message: `strict LLM schemas do not allow allOf with ${unsupported.join(', ')}`,
      });
    return typeof base === 'object' && base.$ref === undefined
      ? toLlm(base, at, tags)
      : toLlm(base, at);
  };
  const llmDefs = Object.fromEntries(
    Object.entries(defs).map(([id, s]) => [id, toLlm(s, `${where} (${id})`)]),
  );
  const root = toLlm(schema, where);
  const resolved =
    typeof root === 'object' && root.$ref !== undefined
      ? llmDefs[root.$ref.slice('#/$defs/'.length)]
      : root;
  if (typeof resolved !== 'object' || resolved.type !== 'object') {
    converter.refusals.push({
      where,
      message: 'LLM parameters must be an object type',
    });
  }
  return {
    ...(typeof resolved === 'object' ? resolved : {}),
    $defs: llmDefs,
  };
}

if (import.meta.main) {
  const full = process.argv.includes('--full');
  const roots = process.argv
    .slice(2)
    .filter((a) => !a.startsWith('--'))
    .map((p) => resolve(p));
  const result = await prepareSchemas({
    roots: roots.length > 0 ? roots : undefined,
    full,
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
  const out = join(getSchemaCacheDir(), 'report.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
}
