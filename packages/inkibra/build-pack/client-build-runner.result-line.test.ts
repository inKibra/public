import { expect, test } from 'bun:test';
import { buildResultLine } from './client-build-runner';
import type { ChunkOutput } from './plugins/client-build-cli-args';

test('the result line stays short however much a frontend emits (pulumi stops reading at a 64 KiB line)', () => {
  const outputs: ChunkOutput[] = Array.from({ length: 2_000 }, (_, index) => ({
    kind: 'chunk',
    path: `chunks/some-long-chunk-name-${index}.abcdefgh.js`,
    url: `/dist/tempo-partner-workspace/chunks/some-long-chunk-name-${index}.abcdefgh.js`,
    hash: 'abcdefgh',
    fullHash: 'abcdefgh'.repeat(8),
    importPath: `./routes/some-long-chunk-name-${index}`,
  }));
  const line = buildResultLine({
    success: true,
    entryUrl:
      '/dist/tempo-partner-workspace/tempo-partner-workspace.client.abcdefgh.js',
    entryHash: 'abcdefgh',
    entryFullHash: 'abcdefgh'.repeat(8),
    outputs,
    chunkMap: Object.fromEntries(
      outputs.map((output) => [output.importPath, output.url]),
    ),
  });
  expect(line.length).toBeLessThan(1_024);
  expect(JSON.parse(line)).toEqual({
    success: true,
    entryUrl:
      '/dist/tempo-partner-workspace/tempo-partner-workspace.client.abcdefgh.js',
    entryHash: 'abcdefgh',
    outputs: 2_000,
    chunks: 2_000,
  });
});
