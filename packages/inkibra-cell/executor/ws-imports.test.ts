// What `ws` is asked for by, in a bundle, and what is left alone.

import { expect, test } from 'bun:test';
import { pointWsAt } from './ws-imports';

test("every way a bundle asks for ws is pointed at Cell's; nothing else is touched", () => {
  const to = (source: string) => pointWsAt(source, '/w.cjs');
  expect(to('import WebSocket from "ws";')).toBe(
    'import WebSocket from "/w.cjs";',
  );
  expect(to("import { WebSocketServer as S } from 'ws'")).toBe(
    'import { WebSocketServer as S } from "/w.cjs"',
  );
  expect(to('import*as x from"ws"')).toBe('import*as x from"/w.cjs"');
  expect(to('var { WebSocket } = __require("ws");')).toBe(
    'var { WebSocket } = __require("/w.cjs");',
  );
  expect(to("const w = require( 'ws' )")).toBe('const w = require( "/w.cjs" )');
  expect(to('await import("ws")')).toBe('await import("/w.cjs")');
  for (const untouched of [
    'import x from "ws/wrapper.mjs";',
    'import x from "wsx";',
    'import x from "./ws";',
    'const protocol = "ws";',
    'send("ws")',
    'new WebSocket("ws://host")',
  ])
    expect(to(untouched)).toBe(untouched);
});
