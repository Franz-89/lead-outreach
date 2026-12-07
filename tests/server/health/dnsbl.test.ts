import { describe, expect, it } from 'vitest';
import { checkDnsbl, DEFAULT_LISTS, listsWithSpamhaus } from '../../../src/server/health/dnsbl.js';
import { dnsError, fakeResolver } from './fake-resolver.js';

describe('checkDnsbl', () => {
  it('queries the reversed IPv4 and reports a 127.0.0.x answer as listed (fail)', async () => {
    const r = fakeResolver({ a: { '4.3.2.1.bl.spamcop.net': ['127.0.0.2'] } });
    const checks = await checkDnsbl('x.it', ['1.2.3.4'], r, [{ zone: 'bl.spamcop.net', type: 'ip' }]);
    expect(checks).toEqual([{ check: 'dnsbl:bl.spamcop.net', status: 'fail', detail: 'listed (127.0.0.2)' }]);
  });

  it('maps 127.255.255.x to unknown, not fail', async () => {
    const r = fakeResolver({ a: { '4.3.2.1.zen.spamhaus.org': ['127.255.255.254'] } });
    const [c] = await checkDnsbl('x.it', ['1.2.3.4'], r, [{ zone: 'zen.spamhaus.org', type: 'ip' }]);
    expect(c?.status).toBe('unknown');
  });

  it('maps NXDOMAIN to ok and timeouts to unknown', async () => {
    const lists = [{ zone: 'a.test', type: 'ip' as const }];
    expect((await checkDnsbl('x.it', ['1.2.3.4'], fakeResolver({}), lists))[0]?.status).toBe('ok');
    const t = fakeResolver({ a: { '4.3.2.1.a.test': dnsError('ETIMEOUT') } });
    expect((await checkDnsbl('x.it', ['1.2.3.4'], t, lists))[0]?.status).toBe('unknown');
  });

  it('is unknown without IPs and checks every IP (listed wins)', async () => {
    const lists = [{ zone: 'a.test', type: 'ip' as const }];
    expect((await checkDnsbl('x.it', [], fakeResolver({}), lists))[0]?.status).toBe('unknown');
    const r = fakeResolver({ a: { '2.0.0.10.a.test': ['127.0.0.4'] } });
    expect((await checkDnsbl('x.it', ['10.0.0.1', '10.0.0.2'], r, lists))[0]?.status).toBe('fail');
  });

  it('queries domain lists by domain name', async () => {
    const r = fakeResolver({ a: { 'x.it.dbl.spamhaus.org': ['127.0.1.2'] } });
    const [c] = await checkDnsbl('x.it', [], r, [{ zone: 'dbl.spamhaus.org', type: 'domain' }]);
    expect(c?.status).toBe('fail');
  });

  it('excludes Spamhaus by default and adds it only on explicit opt-in', () => {
    expect(DEFAULT_LISTS.map((l) => l.zone)).toEqual(['bl.spamcop.net', 'b.barracudacentral.org', 'dnsbl.sorbs.net']);
    expect(listsWithSpamhaus().map((l) => l.zone)).toContain('zen.spamhaus.org');
  });
});
