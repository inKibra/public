/**
 * TypeScript syntax for Bun-side tooling, from tsrs (the TypeScript 7 checker
 * the schema pipeline already runs). One API process per Bun process, started
 * on first use; source files are parsed there and read here as a
 * TypeScript-shaped AST (`SyntaxKind`, `isX`, `forEachChild`, `getText`).
 *
 * Parse inside {@link withSourceFile} so the remote file is released when the
 * caller is done; long-lived plugins parse thousands of files.
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SyntaxKind, type Node, type SourceFile } from 'tsrs/ast';
import { createFileSystemLayer } from 'tsrs/fs';
import {
  API,
  type Diagnostic,
  type Program,
  type TranspileOutput,
} from 'tsrs/sync';

/** tsrs's TypeScript-shaped AST (`ts.isIdentifier`, `ts.SyntaxKind`, …) for packages without their own tsrs dependency. */
export * as ts from 'tsrs/ast';
export type { Diagnostic, Program };

/** `compilerOptions` as written in a tsconfig file. */
type TsconfigCompilerOptions = Readonly<
  Record<string, string | number | boolean | readonly string[]>
>;

let launcher: string | null | undefined;

/** A shell word that the shell reads back literally. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Where tsrs runs from. The API server is a child process that inherits our
 * stderr and is only killed by an `exit` handler in the process that started
 * it. A process that ends any other way (a signal, a Bun macro or bundler
 * context) leaves it running, still holding the caller's stderr: a caller that
 * waits for that output to close, such as Pulumi's command:local:Command or a
 * shell pipeline, then waits forever. On Linux it runs under
 * `setpriv --pdeathsig KILL`, so the kernel ends it with its parent.
 */
function tsrsServerPath(): string | undefined {
  if (launcher !== undefined) return launcher ?? undefined;
  launcher = null;
  if (process.platform !== 'linux') return undefined;
  const setpriv = Bun.which('setpriv');
  if (setpriv === null) return undefined;
  // `import.meta.path`, not `.dir` or `.url`: a Worker build defines those as
  // the bundle's virtual root, which macros calling into this module see too.
  const load = createRequire(import.meta.path);
  const tsrs = dirname(load.resolve('tsrs/package.json'));
  const binary: string = load(join(tsrs, 'lib/getExePath.js')).default();
  // The launcher names both programs by absolute path, so it does not depend
  // on how tsrs passes the environment to its child. It lives in this user's
  // cache directory, never at a shared, predictable path in /tmp that another
  // user could have filled first, and is reused by every later process.
  const script = `#!/bin/sh\nexec ${shellWord(setpriv)} --pdeathsig KILL -- ${shellWord(binary)} "$@"\n`;
  const directory = join(
    process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'),
    'inkibra-tsrs',
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `launcher-${Bun.hash(script).toString(36)}`);
  if (!existsSync(path)) {
    const partial = `${path}.${process.pid}`;
    writeFileSync(partial, script, { mode: 0o700 });
    renameSync(partial, path);
  }
  launcher = path;
  return path;
}

/** Options for a tsrs API rooted at `cwd`; every API in this repository starts through them. */
export function tsrsApiOptions(cwd: string): {
  cwd: string;
  tsserverPath?: string;
} {
  const tsserverPath = tsrsServerPath();
  return tsserverPath === undefined ? { cwd } : { cwd, tsserverPath };
}

let api: API | undefined;

// A `tsrs --api` child left running after this process exits keeps the
// inherited stderr open, and a caller reading to EOF (a Pulumi
// `command.local` deploy step) waits forever. Neither `close()` nor tsrs's own
// exit cleanup reaches it when a Bun build plugin opened it: Bun runs plugin
// imports in a separate realm whose exit hooks never run. Whichever realm
// does see the exit kills every tsrs API child of this process.
process.once('exit', () => {
  try {
    Bun.spawnSync([
      'pkill',
      '-KILL',
      '-P',
      String(process.pid),
      '-f',
      'tsrs --api',
    ]);
  } catch {
    // No pkill: the child outlives the process, as before.
  }
});

/** The process-wide tsrs API, rooted at the current directory. */
export function tsrsApi(): API {
  api ??= new API(tsrsApiOptions(process.cwd()));
  return api;
}

type ParseOptions = {
  /** Parse as TSX (JSX allowed). Default: from the file extension. */
  jsx?: boolean;
};

function scriptKindFor(fileName: string, options: ParseOptions) {
  // tsrs ScriptKind numbering is TypeScript's: JS = 1, JSX = 2, TS = 3, TSX = 4.
  const javascript = /\.[cm]?jsx?$/.test(fileName);
  const jsx = options.jsx ?? /\.[cm]?[jt]sx$/.test(fileName);
  return (javascript ? 1 : 3) + (jsx ? 1 : 0);
}

/** Parses `text` as `fileName`, runs `use` and releases the parsed file. */
export function withSourceFile<T>(
  fileName: string,
  text: string,
  use: (file: SourceFile) => T,
  options: ParseOptions = {},
): T {
  const retained = tsrsApi().createSourceFile(fileName, text, {
    scriptKind: scriptKindFor(fileName, options),
  });
  try {
    return use(retained.sourceFile);
  } finally {
    retained.dispose();
  }
}

/**
 * Parses files that must outlive one callback (fragments spliced into a tree
 * that is printed later); `dispose` releases them all.
 */
export function createSourceFileScope(): {
  parse(fileName: string, text: string, options?: ParseOptions): SourceFile;
  dispose(): void;
} {
  const retained: Array<{ dispose(): void }> = [];
  return {
    parse(fileName, text, options = {}) {
      const file = tsrsApi().createSourceFile(fileName, text, {
        scriptKind: scriptKindFor(fileName, options),
      });
      retained.push(file);
      return file.sourceFile;
    },
    dispose() {
      for (const file of retained.splice(0)) file.dispose();
    },
  };
}

/** Prints a node (parsed or built with the tsrs factory) as TypeScript. */
export function printNode(node: Node): string {
  return tsrsApi().printer.printNode(node);
}

export type PrintedImport = {
  /** `import type …` */
  readonly typeOnly?: boolean;
  readonly defaultName?: string;
  /** Named specifiers; `[]` prints no braces. */
  readonly named?: readonly {
    readonly typeOnly?: boolean;
    readonly propertyName?: string;
    readonly name: string;
  }[];
  readonly from: string;
};

/**
 * One import declaration on a single line, as generated modules write them:
 * `import type D, { type a as b, c } from "spec";`.
 */
export function printImportDeclaration(declaration: PrintedImport): string {
  const named = (declaration.named ?? []).map(
    (specifier) =>
      `${specifier.typeOnly ? 'type ' : ''}${
        specifier.propertyName === undefined
          ? ''
          : `${specifier.propertyName} as `
      }${specifier.name}`,
  );
  const bindings = [
    ...(declaration.defaultName === undefined ? [] : [declaration.defaultName]),
    ...(named.length > 0 ? [`{ ${named.join(', ')} }`] : []),
  ].join(', ');
  return `import ${declaration.typeOnly ? 'type ' : ''}${bindings} from ${JSON.stringify(declaration.from)};`;
}

/** Calls `visit` for `node` and every descendant, depth first. */
export function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  node.forEachChild((child) => {
    walk(child, visit);
  });
}

/** Strips TypeScript syntax from a module (no type check). */
export function transpileModule(
  text: string,
  options: { fileName?: string; jsx?: boolean } = {},
): TranspileOutput {
  return tsrsApi().transpileModule(text, {
    fileName: options.fileName,
    reportDiagnostics: true,
    compilerOptions: {
      // tsrs takes numeric enum values: ModuleKind.ESNext = 99, ScriptTarget.ESNext = 99, JsxEmit.ReactJSX = 4.
      module: 99,
      target: 99,
      ...(options.jsx ? { jsx: 4 } : {}),
      verbatimModuleSyntax: false,
    },
  });
}

export { SyntaxKind };

let virtualPrograms = 0;

type VirtualProgramInput = {
  /** Absolute path -> text; may shadow or add files. */
  files: ReadonlyMap<string, string>;
  roots: readonly string[];
  compilerOptions?: TsconfigCompilerOptions;
  /** Directory for the generated tsconfig (resolution starts there). */
  directory?: string;
};

/**
 * A tsrs program over `roots`, with `files` layered over the disk (the
 * standard library and real packages resolve as usual).
 */
export function openVirtualProgram(input: VirtualProgramInput): Program {
  return openVirtualProgramOn(tsrsApi(), input);
}

/**
 * {@link openVirtualProgram} on an API of its own, closed once `use` returns.
 * For Bun macros: a macro runs in Bun's macro context, whose module instances
 * never see the process exit, so the process-wide API's checker would outlive
 * the build holding its stdio (a deploy step that reads that output never
 * finishes).
 */
export function withVirtualProgram<T>(
  input: VirtualProgramInput,
  use: (program: Program) => T,
): T {
  const api = new API({ cwd: process.cwd() });
  try {
    return use(openVirtualProgramOn(api, input));
  } finally {
    api.close();
  }
}

function openVirtualProgramOn(api: API, input: VirtualProgramInput): Program {
  const directory =
    input.directory ?? `/virtual-program-${process.pid}-${virtualPrograms++}`;
  const tsconfig = `${directory}/tsconfig.json`;
  const layer = createFileSystemLayer([
    ...input.files,
    [
      tsconfig,
      JSON.stringify({
        compilerOptions: { noEmit: true, ...input.compilerOptions },
        files: input.roots,
      }),
    ],
  ]);
  const project = api
    .createSnapshot({ openProjects: [tsconfig], fileSystem: layer })
    .getConfiguredProject(tsconfig);
  if (project === undefined) throw new Error(`tsrs did not open ${tsconfig}`);
  return project.program;
}

/**
 * Type-checks a tsconfig on disk, with `files` (absolute path -> text)
 * layered over the disk. Returns every diagnostic of the program. For
 * compiler-contract tests that check a fixture inside a real package.
 */
export function checkConfiguredProject(input: {
  tsconfig: string;
  files?: ReadonlyMap<string, string>;
}): readonly Diagnostic[] {
  const files = input.files ?? new Map();
  const project = tsrsApi()
    .createSnapshot({
      openProjects: [input.tsconfig],
      ...(files.size > 0
        ? { fileSystem: createFileSystemLayer([...files]) }
        : {}),
    })
    .getConfiguredProject(input.tsconfig);
  if (project === undefined) {
    throw new Error(`tsrs did not open ${input.tsconfig}`);
  }
  const { program } = project;
  return [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
}

/**
 * Type-checks `roots` with `files` layered over the disk. For tests that
 * check generated declarations against a consumer. Returns every diagnostic
 * of the program, standard library included.
 */
export function checkVirtualProgram(
  input: Parameters<typeof openVirtualProgram>[0],
): readonly Diagnostic[] {
  const program = openVirtualProgram(input);
  return [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
}
