/**
 * createRouter - Unified Server Entry Point
 *
 * The ONE composition path: a host graph (defineHosts) plus the constructed
 * infra its backend declarations consume. Routing dispatch, route-policy
 * projection, edge cache rules, CORS, and dev hostnames all derive from the
 * graph - see ./host-graph/.
 *
 * The legacy config router (RouterConfig.frontends/backends arrays,
 * allowedDomains matching, staticDirs, origin resources) was deleted in the
 * host-graph cutover (Phase 7): membership, precedence, and asset serving
 * are declared per host, never scanned from arrays.
 */

import {
  createHostGraphRouter,
  type HostGraphFor,
  type HostRouter,
  type HostRouterOptions,
  isHostGraph,
} from '@inkibra/router-runtime';
import { bunHostRouterRuntime } from './bun-assets';

/**
 * `infra` is REQUIRED and the graph is checked against it: `NoInfer` fixes
 * `TInfra` from the value the composition root actually constructed, then
 * every mounted backend's `handlers` parameter is checked against it. A
 * backend needing something the root does not supply fails here, naming the
 * mount path and the missing property.
 */
export function createRouter<TInfra>(
  hosts: NoInfer<HostGraphFor<TInfra>>,
  infra: TInfra,
  options?: HostRouterOptions,
): HostRouter {
  if (!isHostGraph(hosts)) {
    throw new TypeError(
      'createRouter requires a host graph (defineHosts). The legacy ' +
        'RouterConfig entry point was removed in the host-graph cutover.',
    );
  }
  return createHostGraphRouter(hosts, infra, bunHostRouterRuntime, options);
}
