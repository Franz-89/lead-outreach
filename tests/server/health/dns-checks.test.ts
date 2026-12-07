import { describe, expect, it } from 'vitest';
import { checkDomain } from '../../../src/server/health/dns-checks.js';
import { dnsError, fakeResolver, GOOD_DOMAIN } from './fake-resolver.js';

const by = (checks: { check: string; status: string }[], name: string) => checks.find((c) => c.check === name)?.status;

describe('checkDomain', () => {
  it('is all ok for a correctly configured IONOS domain', async () => {
    const checks = await checkDomain('x.it', fakeResolver(GOOD_DOMAIN));
    expect(checks.map((c) => c.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('fails SPF when there is no SPF record', async () => {
    const r = fakeResolver({ ...GOOD_DOMAIN, txt: { ...GOOD_DOMAIN.txt, 'x.it': [['hello']] } });
    expect(by(await checkDomain('x.it', r), 'spf')).toBe('fail');
  });

  it('fails SPF with multiple v=spf1 records', async () => {
    const r = fakeResolver({
      ...GOOD_DOMAIN,
      txt: { ...GOOD_DOMAIN.txt, 'x.it': [['v=spf1 include:_spf.ionos.com -all'], ['v=spf1 mx -all']] },
    });
    expect(by(await checkDomain('x.it', r), 'spf')).toBe('fail');
  });

  it('fails SPF without an IONOS include, accepts any known IONOS include, joins TXT chunks', async () => {
    const noInc = fakeResolver({ ...GOOD_DOMAIN, txt: { ...GOOD_DOMAIN.txt, 'x.it': [['v=spf1 include:_spf.google.com -all']] } });
    const [, spf] = await checkDomain('x.it', noInc);
    expect(spf).toMatchObject({ check: 'spf', status: 'fail' });
    expect(spf?.detail).toMatch(/no IONOS include/);
    const other = fakeResolver({ ...GOOD_DOMAIN, txt: { ...GOOD_DOMAIN.txt, 'x.it': [['v=spf1 include:_spf.perfora', '.net -all']] } });
    expect(by(await checkDomain('x.it', other), 'spf')).toBe('ok');
  });

  it('checks DKIM on configured selectors and fails when no key (p=) exists', async () => {
    const custom = fakeResolver({ ...GOOD_DOMAIN, txt: { ...GOOD_DOMAIN.txt, 'mine._domainkey.x.it': [['v=DKIM1; p=KEY']] } });
    expect(by(await checkDomain('x.it', custom, { dkimSelectors: ['mine'] }), 'dkim')).toBe('ok');
    expect(by(await checkDomain('x.it', custom, { dkimSelectors: ['other'] }), 'dkim')).toBe('fail');
    const revoked = fakeResolver({ ...GOOD_DOMAIN, txt: { ...GOOD_DOMAIN.txt, 's1-ionos._domainkey.x.it': [['v=DKIM1; p=']] } });
    expect(by(await checkDomain('x.it', revoked), 'dkim')).toBe('fail');
  });

  it('warns when DMARC is missing', async () => {
    const txt = { ...GOOD_DOMAIN.txt };
    delete txt['_dmarc.x.it'];
    expect(by(await checkDomain('x.it', fakeResolver({ ...GOOD_DOMAIN, txt })), 'dmarc')).toBe('warn');
  });

  it('fails MX when the domain has none', async () => {
    expect(by(await checkDomain('x.it', fakeResolver({ ...GOOD_DOMAIN, mx: {} })), 'mx')).toBe('fail');
  });

  it('treats ENODATA as no record but timeouts as unknown, never ok or fail', async () => {
    const nodata = fakeResolver({ ...GOOD_DOMAIN, mx: { 'x.it': dnsError('ENODATA') } });
    expect(by(await checkDomain('x.it', nodata), 'mx')).toBe('fail');
    const timeout = fakeResolver({
      mx: { 'x.it': dnsError('ETIMEOUT') },
      txt: { 'x.it': dnsError('ESERVFAIL'), '_dmarc.x.it': dnsError('ETIMEOUT'), 's1-ionos._domainkey.x.it': dnsError('ETIMEOUT') },
    });
    const checks = await checkDomain('x.it', timeout);
    expect(checks.map((c) => c.status)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
  });
});
