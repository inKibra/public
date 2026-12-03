// The hostnames GitSpace gives an install's account and relay, from the GitSpace checkout's own rule
// (`packages/protocol-environment/src/domains.ts`), so the drills follow it rather than a copy: on an install whose
// account and service domains are one domain, the relay is `<handle>-relay.<domain>` (inKibra/gitspace.sh, after #253).
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export type InstallDomains = {
  readonly account: string;
  readonly service: string;
};

type DomainsModule = {
  relayHostname?: (domains: InstallDomains, handle: string) => string;
};

/** The relay hostname of `handle` at `domains`. A checkout from before install domains has no rule, and only GitSpace's
 * own domains: `<handle>.<service>`. */
export async function relayHostname(
  gitspace: string,
  domains: InstallDomains,
  handle: string,
): Promise<string> {
  const source = join(gitspace, 'packages/protocol-environment/src/domains.ts');
  if (!existsSync(source)) return `${handle}.${domains.service}`;
  const module = (await import(source)) as DomainsModule;
  return (
    module.relayHostname?.(domains, handle) ?? `${handle}.${domains.service}`
  );
}
