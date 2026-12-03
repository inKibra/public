/**
 * Development error overlay.
 *
 * Shows uncaught errors, unhandled rejections and `console.error` calls on the
 * page itself, in development builds only. Native hosts (an iOS WKWebView)
 * never surface the page console anywhere a developer or agent can read it;
 * this panel puts the failure on screen, in screenshots and in the
 * accessibility tree.
 *
 * It renders in a shadow root with its own styles so it works before an
 * application's stylesheet has loaded (a native shell's boot) and no
 * application style can hide or restyle it. It has no dependencies.
 *
 * The router's client mount installs it whenever the build is not
 * production; a host that fails before the router exists (a native shell)
 * installs it itself.
 */

export type DevErrorSource = 'error' | 'unhandled rejection' | 'console.error';

export type DevErrorEntry = {
  source: DevErrorSource;
  /** The first line: what failed. */
  summary: string;
  /** Stack traces and causes, already formatted for reading. */
  detail: string;
  at: number;
};

type InstalledOverlay = {
  doc: Document;
  report: (source: DevErrorSource, values: readonly unknown[]) => void;
  uninstall: () => void;
};

const MAX_ENTRIES = 20;
const MAX_DEPTH = 4;
let installed: InstalledOverlay | undefined;

function isErrorLike(value: unknown): value is {
  name?: unknown;
  message: unknown;
  stack?: unknown;
  cause?: unknown;
} {
  return (
    value instanceof Error ||
    (typeof value === 'object' &&
      value !== null &&
      'message' in value &&
      typeof (value as { message: unknown }).message === 'string')
  );
}

/**
 * Text for any thrown or logged value. An `Error` keeps its name, message,
 * stack and `cause` chain, including inside plain objects (`{ error }`), which
 * `JSON.stringify` would print as `{}`.
 */
export function describeValue(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) return '…';
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  )
    return String(value);
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function')
    return `[function ${value.name || 'anonymous'}]`;
  if (isErrorLike(value)) {
    const name = typeof value.name === 'string' ? value.name : 'Error';
    const head = `${name}: ${String(value.message)}`;
    const stack =
      typeof value.stack === 'string' && value.stack.length > 0
        ? value.stack.startsWith(head)
          ? value.stack
          : `${head}\n${value.stack}`
        : head;
    return value.cause === undefined
      ? stack
      : `${stack}\nCaused by: ${describeValue(value.cause, depth + 1)}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => describeValue(item, depth + 1)).join(', ')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) {
    const tag = Object.prototype.toString.call(value);
    return tag === '[object Object]' ? '{}' : tag;
  }
  return `{ ${entries
    .map(([key, item]) => {
      const text = describeValue(item, depth + 1);
      return text.includes('\n')
        ? `${key}:\n${text.replace(/^/gm, '  ')}`
        : `${key}: ${text}`;
    })
    .join(', ')} }`;
}

/** The overlay entry for one report: a one-line summary and its detail. */
export function describeReport(
  source: DevErrorSource,
  values: readonly unknown[],
): DevErrorEntry {
  const text = values.map((value) => describeValue(value)).join(' ');
  const newline = text.indexOf('\n');
  return {
    source,
    summary: newline < 0 ? text : text.slice(0, newline),
    detail: newline < 0 ? '' : text.slice(newline + 1),
    at: Date.now(),
  };
}

const styles = `
:host { all: initial; }
.panel {
  position: fixed; inset-inline: 8px; inset-block-end: 8px;
  padding-block-end: env(safe-area-inset-bottom, 0px);
  z-index: 2147483647; max-block-size: 55vh; display: flex; flex-direction: column;
  background: #16100f; color: #f7ede6; border-radius: 16px;
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.08), 0 18px 48px rgb(0 0 0 / 0.55);
  font: 13px/1.45 ui-sans-serif, -apple-system, system-ui, sans-serif;
  overflow: hidden;
}
.panel[hidden] { display: none; }
header {
  display: flex; align-items: center; gap: 10px; padding: 10px 10px 10px 14px;
  border-block-end: 1px solid rgb(255 255 255 / 0.08);
}
.dot { inline-size: 8px; block-size: 8px; border-radius: 999px; background: #ff5a4a; flex: none; }
h2 { margin: 0; font-size: 13px; font-weight: 600; flex: 1; }
.count { color: #ffb4a8; font-weight: 500; }
button {
  font: inherit; font-weight: 500; color: inherit; cursor: pointer;
  background: rgb(255 255 255 / 0.08); border: 0; border-radius: 999px;
  padding: 5px 12px; min-block-size: 30px;
}
button:hover { background: rgb(255 255 255 / 0.14); }
button:focus-visible { outline: 2px solid #ffb4a8; outline-offset: 2px; }
ol { list-style: none; margin: 0; padding: 0; overflow: auto; }
li { padding: 10px 14px; border-block-end: 1px solid rgb(255 255 255 / 0.06); }
li:last-child { border-block-end: 0; }
.source {
  display: inline-block; margin-block-end: 4px; padding: 1px 8px; border-radius: 999px;
  background: rgb(255 90 74 / 0.16); color: #ffb4a8; font-size: 11px; font-weight: 500;
}
.summary { display: block; font-weight: 600; overflow-wrap: anywhere; }
pre {
  margin: 6px 0 0; padding: 8px 10px; border-radius: 10px;
  background: rgb(0 0 0 / 0.35); color: #e8d9cf; overflow: auto; max-block-size: 30vh;
  font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap;
  overflow-wrap: anywhere;
}
`;

function render(root: ShadowRoot, entries: readonly DevErrorEntry[]) {
  const panel = root.querySelector('.panel');
  const list = root.querySelector('ol');
  const count = root.querySelector('.count');
  if (!(panel instanceof HTMLElement) || !list || !count) return;
  panel.hidden = entries.length === 0;
  count.textContent = `${entries.length}`;
  list.replaceChildren(
    ...[...entries].reverse().map((entry) => {
      const item = root.ownerDocument.createElement('li');
      const source = root.ownerDocument.createElement('span');
      source.className = 'source';
      source.textContent = entry.source;
      const summary = root.ownerDocument.createElement('span');
      summary.className = 'summary';
      summary.textContent = entry.summary;
      item.appendChild(source);
      item.appendChild(summary);
      if (entry.detail) {
        const detail = root.ownerDocument.createElement('pre');
        detail.textContent = entry.detail;
        item.appendChild(detail);
      }
      return item;
    }),
  );
}

/**
 * Install the overlay on `target` (the current document by default). Returns
 * an uninstall function. Installing twice on one document keeps the first
 * overlay; a different document (a replaced page) gets its own.
 */
export function installDevErrorOverlay(
  options: { target?: Document; captureConsoleErrors?: boolean } = {},
): () => void {
  const doc =
    options.target ?? (typeof document === 'undefined' ? undefined : document);
  if (!doc?.defaultView) return () => undefined;
  if (installed?.doc === doc) return installed.uninstall;
  try {
    installed?.uninstall();
  } catch {
    // The previous page may already be gone.
  }
  installed = undefined;
  const view = doc.defaultView;
  const entries: DevErrorEntry[] = [];

  const host = doc.createElement('inkibra-dev-errors');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${styles}</style>
<section class="panel" role="alert" aria-label="Development errors" hidden>
  <header>
    <span class="dot" aria-hidden="true"></span>
    <h2>Development errors · <span class="count">0</span></h2>
    <button type="button" data-action="copy">Copy</button>
    <button type="button" data-action="dismiss">Dismiss</button>
  </header>
  <ol></ol>
</section>`;
  root.addEventListener('click', (event) => {
    const action =
      event.target instanceof Element
        ? event.target.closest('button')?.getAttribute('data-action')
        : undefined;
    if (action === 'dismiss') {
      entries.length = 0;
      render(root, entries);
    } else if (action === 'copy') {
      const text = entries
        .map((entry) =>
          [`[${entry.source}] ${entry.summary}`, entry.detail]
            .filter(Boolean)
            .join('\n'),
        )
        .join('\n\n');
      void view.navigator.clipboard?.writeText(text).catch(() => undefined);
    }
  });
  const attach = () => {
    if (!host.isConnected) (doc.body ?? doc.documentElement).appendChild(host);
  };

  const report = (source: DevErrorSource, values: readonly unknown[]) => {
    try {
      entries.push(describeReport(source, values));
      if (entries.length > MAX_ENTRIES) entries.shift();
      attach();
      render(root, entries);
    } catch {
      // The overlay must never become a second failure.
    }
  };
  const onError = (event: ErrorEvent) =>
    report('error', [event.error ?? event.message]);
  const onRejection = (event: PromiseRejectionEvent) =>
    report('unhandled rejection', [event.reason]);
  view.addEventListener('error', onError);
  view.addEventListener('unhandledrejection', onRejection);
  const consoleError = view.console.error;
  const capturingError = (...values: unknown[]) => {
    report('console.error', values);
    consoleError.apply(view.console, values);
  };
  if (options.captureConsoleErrors !== false)
    view.console.error = capturingError;

  const uninstall = () => {
    if (installed?.uninstall !== uninstall) return;
    view.removeEventListener('error', onError);
    view.removeEventListener('unhandledrejection', onRejection);
    // Restore only our own wrapper: whoever replaced it since keeps theirs.
    if (view.console.error === capturingError)
      view.console.error = consoleError;
    host.remove();
    installed = undefined;
  };
  installed = { doc, report, uninstall };
  return uninstall;
}

/** Add a failure to an installed overlay; a no-op when none is installed. */
export function reportDevError(error: unknown, ...context: unknown[]): void {
  installed?.report('error', [error, ...context]);
}
