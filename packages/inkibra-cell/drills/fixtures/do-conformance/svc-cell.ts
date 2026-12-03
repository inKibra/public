// The other Worker (svc.ts) as a Cell deployment: its entrypoints, which the
// conformance Worker's service bindings reach.

import { worker } from '../../../cloudflare/worker';
import module, * as exports from './svc';

worker(module as never, { exports });
