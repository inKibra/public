// celld's decisions as a library in this process (`crates/policy`,
// `CELL_POLICY_LIB`): each entry takes a JSON request and gives a JSON
// answer, synchronously, so a cell can ask inside a transaction.

import { CString, dlopen, FFIType, type Pointer, ptr } from 'bun:ffi';

export type PolicyEntry = 'cell_queue_policy' | 'cell_cron_policy';
type Library = Record<
  PolicyEntry,
  (request: Pointer, length: number) => Pointer | null
> & { cell_policy_free(answer: Pointer): void };
const libraries = new Map<string, Library>();

/** One of the library's entries: the `ok` of its answer as JSON text; its `error` thrown, after `label`. */
export function policy(
  entry: PolicyEntry,
  label: string,
  library = process.env.CELL_POLICY_LIB,
): (request: string) => string {
  if (library === undefined)
    throw new Error(
      `${label}: this process has no policy library (CELL_POLICY_LIB)`,
    );
  let symbols = libraries.get(library);
  if (symbols === undefined) {
    const call = {
      args: [FFIType.ptr, FFIType.u64],
      returns: FFIType.ptr,
    } as const;
    symbols = dlopen(library, {
      cell_queue_policy: call,
      cell_cron_policy: call,
      cell_policy_free: { args: [FFIType.ptr], returns: FFIType.void },
    }).symbols as unknown as Library;
    libraries.set(library, symbols);
  }
  const opened = symbols;
  const encoder = new TextEncoder();
  return (request) => {
    const bytes = encoder.encode(request);
    const answer = opened[entry](ptr(bytes), bytes.length);
    if (answer === null) throw new Error(`${label}: the policy gave no answer`);
    let text: string;
    try {
      text = new CString(answer).toString();
    } finally {
      opened.cell_policy_free(answer);
    }
    const parsed = JSON.parse(text) as { ok?: unknown; error?: string };
    if (parsed.error !== undefined)
      throw new Error(`${label}: ${parsed.error}`);
    return JSON.stringify(parsed.ok);
  };
}
