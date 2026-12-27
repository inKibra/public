// Whether an inbound message may reach a Worker's `email()` at all. On
// Cloudflare, Email Routing refuses a message before the Worker sees it when
// neither SPF nor DKIM passes, or when its From domain's DMARC policy says so;
// a Worker written for it counts on that. SES and Resend take the message in
// and only report what they found, so their adapters refuse it here.
//
// The results are the receiving server's own. What the message says of itself
// (an `Authentication-Results` line it arrived with) is the sender's to write.

export type Authentication = { spf: string; dkim: string; dmarc: string };

/** Why the message is refused, or null. A result counts by its word, `pass` or `fail`, in any case. */
export function unauthenticated(results: Authentication): string | null {
  const [spf, dkim, dmarc] = [results.spf, results.dkim, results.dmarc].map(
    (result) => result.toLowerCase(),
  );
  if (dmarc === 'fail') return 'it failed DMARC';
  if (spf !== 'pass' && dkim !== 'pass' && dmarc !== 'pass')
    return 'neither SPF nor DKIM passed';
  return null;
}

/** What `dmarcPolicy` asks DNS. */
export type MailDns = {
  /** A name's TXT records, each in its parts (`resolveTxt` of node:dns). */
  txt(name: string): Promise<string[][]>;
  /** Whether a domain exists, as far as its MX, address and TXT records tell. */
  exists(domain: string): Promise<boolean>;
};

/** Whether a lookup's error says that there is no such record, not that DNS did not answer. */
export function noSuchRecord(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOTFOUND' || error.code === 'ENODATA')
  );
}

/**
 * What a domain's DMARC record asks for (`none`, `quarantine`, `reject`), as
 * RFC 9989 finds it (4.10.1): its own record, or its organizational domain's,
 * or its public suffix's; null when none has one. Throws when DNS does not
 * answer.
 */
export async function dmarcPolicy(
  domain: string,
  dns: MailDns,
): Promise<string | null> {
  const labels = domain.toLowerCase().split('.').filter(Boolean);
  // (The sender chose the name: no more than eight are asked for.)
  const parents = labels.length > 8 ? labels.length - 7 : 1;
  // The organizational domain's is the last found on the way up, unless a
  // record's `psd` tag says where that domain is.
  let found: { at: number; tags: Map<string, string> } | null = null;
  for (let at = 0; at < labels.length; at = at === 0 ? parents : at + 1) {
    let answers: string[][];
    try {
      answers = await dns.txt(`_dmarc.${labels.slice(at).join('.')}`);
    } catch (error) {
      if (noSuchRecord(error)) continue;
      throw error;
    }
    const records = answers
      .map((parts) => parts.join(''))
      .filter((text) => /^v\s*=\s*DMARC1\s*(;|$)/.test(text));
    // (Of more than one, none counts.)
    if (records.length !== 1) continue;
    const tags = new Map(
      records[0]!.split(';').map((tag): [string, string] => {
        const [name = '', value = ''] = tag.split('=', 2);
        return [name.trim().toLowerCase(), value.trim().toLowerCase()];
      }),
    );
    if (at === 0) return tags.get('p') ?? 'none';
    const psd = tags.get('psd');
    // Right below a public suffix is the organizational domain: its record goes first.
    if (psd !== 'y' || found?.at !== at - 1) found = { at, tags };
    if (psd === 'y' || psd === 'n') break;
  }
  if (found === null) return null;
  const { tags } = found;
  const absent = tags.get('np');
  if (absent !== undefined && !(await dns.exists(domain))) return absent;
  return tags.get('sp') ?? tags.get('p') ?? 'none';
}
