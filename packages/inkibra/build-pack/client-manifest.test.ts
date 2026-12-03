import { describe, expect, test } from 'bun:test';
import { isValidElement } from 'react';
import {
  getClientAppManifestInfo,
  getClientAssetTags,
} from './client-manifest';
import type { ClientBundleInfo } from './client-stub';

function createManifest(): ClientBundleInfo {
  return {
    version: '1.0.0',
    buildNumber: 1,
    entryUrl: '/dist/app.client.js',
    entryHash: 'entry123',
    entryFullHash: 'entry-full-hash',
    bundleHash: 'bundle12',
    bundleFullHash: 'bundle-full-hash',
    chunks: [],
    outputs: [
      {
        path: 'app.client.js',
        url: '/dist/app.client.js',
        hash: 'entry123',
        fullHash: 'entry-full-hash',
        importPath: './app.client',
        kind: 'entry-point',
      },
      {
        path: 'chunks/app.client.chunk.js',
        url: '/dist/chunks/app.client.chunk.js',
        hash: 'chunk123',
        fullHash: 'chunk-full-hash',
        importPath: './chunk',
        kind: 'chunk',
      },
      {
        path: 'chunks/tiktoken_bg.wasm',
        url: '/dist/chunks/tiktoken_bg.wasm',
        hash: 'wasm1234',
        fullHash: 'wasm-full-hash',
        importPath: './tiktoken_bg',
        kind: 'asset',
      },
    ],
    chunkMap: {
      './chunk': '/dist/chunks/app.client.chunk.js',
    },
    cssUrl: '/dist/app.client.css',
    cssHash: 'css12345',
    cssFullHash: 'css-full-hash',
    format: 'esm',
  };
}

describe('client manifest asset metadata', () => {
  test('uses entry file hash for legacy OTA app manifest info', () => {
    expect(getClientAppManifestInfo(createManifest())).toEqual({
      url: '/dist/app.client.js',
      hash: 'entry123',
      fullHash: 'entry-full-hash',
    });
  });

  test('emits only the stylesheet and entry script', () => {
    const tags = getClientAssetTags(createManifest());
    const elements = tags.filter(isValidElement);

    expect(elements.map((tag) => tag.type)).toEqual(['link', 'script']);
    expect(elements[0]?.props).toMatchObject({
      rel: 'stylesheet',
      href: '/dist/app.client.css',
    });
    expect(elements[1]?.props).toMatchObject({
      type: 'module',
      src: '/dist/app.client.js',
    });
  });
});
