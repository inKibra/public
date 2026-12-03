/** @jsxImportSource react */

import type { AppRouteNode } from '@inkibra/router';
import {
  type RunServerSideRenderOptions,
  type RunServerSideRenderResult,
  type RunServerSideRenderShell,
  runServerSideRender,
} from '@inkibra/router/react/server';
import {
  createContextStorageSnapshots,
  type JwtConfigRequirementForContextCodecs,
} from '../lib/context-transport';

type HydratingRouterOptions<
  TConfig,
  TTree extends AppRouteNode<any, any, any, any>,
  TRun,
> = Omit<
  Extract<
    RunServerSideRenderOptions<TConfig, TTree, TRun>,
    { hydration: 'client' }
  >,
  'hydration' | 'initialSessionStorage' | 'initialDeviceStorage'
>;

export type RunHydratingServerSideRenderOptions<
  TConfig,
  TTree extends AppRouteNode<any, any, any, any>,
  TRun = never,
> = HydratingRouterOptions<TConfig, TTree, TRun> &
  JwtConfigRequirementForContextCodecs<TTree['__contextCodecs']>;

export async function runHydratingServerSideRender<
  TConfig,
  TTree extends AppRouteNode<any, any, any, any>,
  TRun = never,
>(
  options: RunHydratingServerSideRenderOptions<TConfig, TTree, TRun>,
  shellElement: RunServerSideRenderShell<TTree>,
): Promise<RunServerSideRenderResult<TTree>> {
  const storage = await createContextStorageSnapshots({
    appName: options.preparedApp.app.appId,
    codecs: options.preparedApp.app.routes.__contextCodecs,
    session: options.sessionContext,
    device: options.deviceContext,
    jwtConfig: options.jwtConfig,
  });

  return runServerSideRender(
    {
      ...options,
      hydration: 'client',
      initialSessionStorage: storage.session,
      initialDeviceStorage: storage.device,
    },
    shellElement,
  );
}
