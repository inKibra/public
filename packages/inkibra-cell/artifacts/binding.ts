// `env.ARTIFACTS`: Cloudflare's Artifacts binding over the repository cells
// and the namespace's index. Each call is a cell call (JSON); a failure is
// an `ArtifactsError` again on this side.

import { ArtifactsError, internalError, type Outcome, unwrap } from './errors';
import type { CreateRepoResult, RepoInfo, WireBytes } from './repo';
import { validateRepoName } from './validate';

type Call = (method: string, args: unknown[]) => Promise<unknown>;

export type ArtifactsCells = {
  /** A call to the repository cell of `name` (by its lowercased name) in `namespace`. */
  repo(namespace: string, name: string): Call;
  /** A call to the namespace's index cell. */
  index(namespace: string): Call;
};

const blob = (value: WireBytes | null): Blob | null =>
  value === null
    ? null
    : new Blob([Buffer.from(value.$bytes, 'base64')], { type: value.type });

/** `ArtifactsRepo`: a capability for one repository (one incarnation of its name). */
export class ArtifactsRepoHandle {
  readonly #call: Call;
  readonly #name: string;
  readonly #id: string;
  constructor(call: Call, name: string, id: string) {
    this.#call = call;
    this.#name = name;
    this.#id = id;
  }
  async #do<T>(method: string, ...args: unknown[]): Promise<T> {
    return unwrap(
      (await this.#call(method, [this.#name, this.#id, ...args])) as Outcome<T>,
    );
  }
  info(): Promise<RepoInfo> {
    return this.#do('info');
  }
  createToken(scope?: 'write' | 'read', ttl?: number) {
    return this.#do<{
      id: string;
      plaintext: string;
      scope: 'read' | 'write';
      expiresAt: string;
    }>('createToken', scope ?? null, ttl ?? null);
  }
  listTokens() {
    return this.#do<{ tokens: unknown[]; total: number }>('listTokens');
  }
  revokeToken(tokenOrId: string): Promise<boolean> {
    return this.#do('revokeToken', tokenOrId);
  }
  async readBlob(hash: string): Promise<Blob | null> {
    return blob(await this.#do<WireBytes | null>('readBlob', hash));
  }
  readTree(hash: string) {
    return this.#do<unknown[] | null>('readTree', hash);
  }
  readCommit(hash: string) {
    return this.#do<unknown>('readCommit', hash);
  }
  async readFile(args: { ref: string; path: string }): Promise<Blob | null> {
    return blob(await this.#do<WireBytes | null>('readFile', args ?? null));
  }
  log(options?: { ref?: string; limit?: number; offset?: number }) {
    return this.#do<unknown[]>('log', options ?? null);
  }
  fork(
    name: string,
    options?: {
      description?: string;
      readOnly?: boolean;
      defaultBranchOnly?: boolean;
    },
  ) {
    return this.#do<CreateRepoResult>('fork', name, options ?? null);
  }
  [Symbol.dispose](): void {}
}

/**
 * A cell call whose failure is not the repository's answer (no owner
 * reached, a deadline, a lost reply) reaches the Worker as Cloudflare's
 * binding reports a service failure: `ArtifactsError` `INTERNAL_ERROR`,
 * the runtime's error as its `cause`.
 */
const asService =
  (call: Call): Call =>
  async (method, args) => {
    try {
      return await call(method, args);
    } catch (error) {
      if (error instanceof ArtifactsError) throw error;
      console.error(`artifacts ${method}:`, error);
      throw Object.assign(internalError(), { cause: error });
    }
  };

export function artifactsBinding(namespace: string, cells: ArtifactsCells) {
  const repo = (name: string) =>
    asService(cells.repo(namespace, name.toLowerCase()));
  const index = asService(cells.index(namespace));
  return {
    async create(
      name: string,
      options?: {
        readOnly?: boolean;
        description?: string;
        setDefaultBranch?: string;
      },
    ): Promise<CreateRepoResult> {
      validateRepoName(name);
      return unwrap(
        (await repo(name)('create', [
          namespace,
          name,
          options ?? null,
        ])) as Outcome<CreateRepoResult>,
      );
    },
    async get(name: string): Promise<ArtifactsRepoHandle> {
      validateRepoName(name);
      const call = repo(name);
      const { id } = unwrap(
        (await call('open', [name])) as Outcome<{ id: string }>,
      );
      return new ArtifactsRepoHandle(call, name, id);
    },
    async import(params: {
      source: { url: string; branch?: string; depth?: number };
      target: {
        name: string;
        opts?: { description?: string; readOnly?: boolean };
      };
    }): Promise<CreateRepoResult> {
      const name = params?.target?.name;
      validateRepoName(name);
      return unwrap(
        (await repo(name)('importRepo', [
          namespace,
          params,
        ])) as Outcome<CreateRepoResult>,
      );
    },
    async list(options?: { limit?: number; cursor?: string }) {
      const page = unwrap(
        (await index('page', [options ?? null])) as Outcome<{
          repos: { name: string; id: string }[];
          total: number;
          cursor?: string;
        }>,
      );
      const rows = await Promise.all(
        page.repos.map(async (entry) =>
          unwrap(
            (await repo(entry.name)('listing', [entry.id])) as Outcome<unknown>,
          ),
        ),
      );
      return {
        repos: rows.filter((row) => row !== null),
        total: page.total,
        ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      };
    },
    async delete(name: string): Promise<boolean> {
      validateRepoName(name);
      return unwrap((await repo(name)('remove', [name])) as Outcome<boolean>);
    },
  };
}

export type ArtifactsBinding = ReturnType<typeof artifactsBinding>;
