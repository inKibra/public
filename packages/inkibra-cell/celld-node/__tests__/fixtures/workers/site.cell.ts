// The `site` Worker as a Cell deployment. Its files are the release's
// static assets (`cell deploy --assets`), which `ASSETS` reads.

import { worker } from '../../../../cloudflare/worker';
import module from './site.worker';

worker(module, { bindings: { ASSETS: { $binding: 'assets' } } });
