import type { DnsResolver } from '../../../src/server/health/dns-checks.js';

export type Answer<T> = T | Error;

export interface FakeZone {
  txt?: Record<string, string[][] | Error>;
  mx?: Record<string, { exchange: string; priority: number }[] | Error>;
  a?: Record<string, string[] | Error>;
}

export const dnsError = (code: string): Error => Object.assign(new Error(code), { code });

/** Unknown names behave like NXDOMAIN (ENOTFOUND); Error values are thrown. */
export function fakeResolver(zone: FakeZone): DnsResolver {
  const get = <T>(table: Record<string, T | Error> | undefined, name: string): Promise<T> => {
    const v = table?.[name];
    if (v === undefined) return Promise.reject(dnsError('ENOTFOUND'));
    if (v instanceof Error) return Promise.reject(v);
    return Promise.resolve(v);
  };
  return {
    resolveTxt: (n) => get(zone.txt, n),
    resolveMx: (n) => get(zone.mx, n),
    resolve4: (n) => get(zone.a, n),
  };
}

export const GOOD_DOMAIN: FakeZone = {
  mx: { 'x.it': [{ exchange: 'mx00.ionos.it', priority: 10 }] },
  txt: {
    'x.it': [['v=spf1 include:_spf-eu.ionos.com ~all']],
    's1-ionos._domainkey.x.it': [['v=DKIM1; k=rsa; p=ABCDEF']],
    '_dmarc.x.it': [['v=DMARC1; p=none']],
  },
};
