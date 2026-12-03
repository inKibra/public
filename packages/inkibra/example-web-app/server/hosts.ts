import { defineHost, defineHosts, mount } from '@inkibra/denzel-bun';
import favicon from '../frontend/assets/favicon.ico' with { type: 'denzel-asset' };
import { exampleFrontendDecl } from '../frontend/example.server';
import {
  authBackendDecl,
  blogBackendDecl,
  boardBackendDecl,
  channelFactory,
  chatBackendDecl,
  redis,
} from './backends';

export type ExampleHostInfra = {
  readonly redis: typeof redis;
  readonly channelFactory: typeof channelFactory;
};

export const exampleHostInfra: ExampleHostInfra = { redis, channelFactory };

export const exampleHostGraph = defineHosts({
  hosts: {
    localhost: defineHost({
      assets: { 'favicon.ico': favicon },
      mounts: {
        '/app': mount.app(exampleFrontendDecl),
        '/apis/auth': mount.apis(authBackendDecl),
        '/apis/blog': mount.apis(blogBackendDecl),
        '/apis/board': mount.apis(boardBackendDecl),
        '/apis/chat': mount.apis(chatBackendDecl),
      },
    }),
    '127.0.0.1': defineHost({
      assets: { 'favicon.ico': favicon },
      mounts: {
        '/app': mount.app(exampleFrontendDecl),
        '/apis/auth': mount.apis(authBackendDecl),
        '/apis/blog': mount.apis(blogBackendDecl),
        '/apis/board': mount.apis(boardBackendDecl),
        '/apis/chat': mount.apis(chatBackendDecl),
      },
    }),
  },
  trustForwardedHost: { mode: 'never' },
});
