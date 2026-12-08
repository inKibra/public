// The `scheme` Worker as a Cell deployment.

import { worker } from '../../../../cloudflare/worker';
import module from './scheme.worker';

worker(module, {});
