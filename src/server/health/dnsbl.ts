import { lookup, type Check, type DnsResolver } from './dns-checks.js';

export interface DnsblList {
  /** DNSBL zone, e.g. `bl.spamcop.net`. */
  zone: string;
  /** `ip` lists are queried with the reversed IPv4; `domain` lists with the domain name. */
  type: 'ip' | 'domain';
}

/**
 * Default lists. Usage terms must be verified before relying on each
 * (verificare condizioni d'uso): most public DNSBLs restrict commercial or
 * high-volume use and may block queries from large public resolvers.
 */
export const DEFAULT_LISTS: readonly DnsblList[] = [
  // SpamCop: free for low-volume queries; verificare condizioni d'uso.
  { zone: 'bl.spamcop.net', type: 'ip' },
  // Barracuda Reputation Block List: free but requires registration of the querying resolver; verificare condizioni d'uso.
  { zone: 'b.barracudacentral.org', type: 'ip' },
  // SORBS: verificare condizioni d'uso (service has been reported as winding down/changing ownership).
  { zone: 'dnsbl.sorbs.net', type: 'ip' },
];

/**
 * Spamhaus: NOT in DEFAULT_LISTS. Free use is limited to low-volume non-commercial
 * traffic and public resolvers get 127.255.255.x refusals; verificare condizioni d'uso
 * and opt in explicitly with `listsWithSpamhaus()`.
 */
export const SPAMHAUS_LISTS: readonly DnsblList[] = [
  { zone: 'zen.spamhaus.org', type: 'ip' },
  { zone: 'dbl.spamhaus.org', type: 'domain' },
];

export function listsWithSpamhaus(base: readonly DnsblList[] = DEFAULT_LISTS): DnsblList[] {
  return [...base, ...SPAMHAUS_LISTS];
}

type Verdict = 'listed' | 'clean' | 'unknown';

async function query(name: string, resolver: DnsResolver): Promise<{ verdict: Verdict; detail: string }> {
  const r = await lookup(() => resolver.resolve4(name));
  if (r.kind === 'error') return { verdict: 'unknown', detail: `lookup failed (${r.code})` };
  if (r.kind === 'none') return { verdict: 'clean', detail: '' };
  // 127.255.255.x are operational error codes (refused, open resolver, ...), not listings.
  const real = r.value.filter((a) => a.startsWith('127.') && !a.startsWith('127.255.255.'));
  if (real.length > 0) return { verdict: 'listed', detail: `listed (${real.join(', ')})` };
  return { verdict: 'unknown', detail: `refused or unusable answer (${r.value.join(', ')})` };
}

const reverseIp = (ip: string): string => ip.split('.').reverse().join('.');

export async function checkDnsbl(
  domain: string,
  ips: string[],
  resolver: DnsResolver,
  lists: readonly DnsblList[] = DEFAULT_LISTS,
): Promise<Check[]> {
  return Promise.all(
    lists.map(async (list): Promise<Check> => {
      const check = `dnsbl:${list.zone}` as const;
      const targets = list.type === 'domain' ? [`${domain}.${list.zone}`] : ips.map((ip) => `${reverseIp(ip)}.${list.zone}`);
      if (targets.length === 0) return { check, status: 'unknown', detail: 'no IP address to check' };
      const results = await Promise.all(targets.map((t) => query(t, resolver)));
      const listed = results.find((x) => x.verdict === 'listed');
      if (listed) return { check, status: 'fail', detail: listed.detail };
      const unknown = results.find((x) => x.verdict === 'unknown');
      if (unknown) return { check, status: 'unknown', detail: unknown.detail };
      return { check, status: 'ok', detail: 'not listed' };
    }),
  );
}
