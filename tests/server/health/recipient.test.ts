import { describe, expect, it } from 'vitest';
import { checkRecipient } from '../../../src/server/health/recipient.js';
import { dnsError, fakeResolver, GOOD_DOMAIN } from './fake-resolver.js';

const resolver = fakeResolver(GOOD_DOMAIN);
const opts = { skipRoleAddresses: true };

describe('checkRecipient', () => {
  it('accepts a normal address with MX', async () => {
    expect(await checkRecipient('anna.rossi@x.it', resolver, opts)).toEqual({ ok: true });
  });

  it('rejects bad syntax', async () => {
    for (const bad of ['', 'nope', 'a@b', 'a b@x.it', '"q"@x.it', 'a@@x.it', 'a@x..it', '@x.it']) {
      expect(await checkRecipient(bad, resolver, opts)).toEqual({ ok: false, reason: 'syntax' });
    }
  });

  it('flags role addresses only when skipRoleAddresses is on, without any DNS needed', async () => {
    const empty = fakeResolver({});
    expect(await checkRecipient('info@x.it', empty, opts)).toEqual({ ok: false, reason: 'role' });
    expect(await checkRecipient('No-Reply@x.it', empty, opts)).toEqual({ ok: false, reason: 'role' });
    expect(await checkRecipient('info@x.it', resolver, { skipRoleAddresses: false })).toEqual({ ok: true });
    expect(await checkRecipient('informatica@x.it', resolver, opts)).toEqual({ ok: true });
  });

  it('uses the injected exclusion check', async () => {
    const isExcluded = (a: string) => a === 'gone@x.it';
    expect(await checkRecipient('gone@x.it', resolver, { ...opts, isExcluded })).toEqual({ ok: false, reason: 'excluded' });
    expect(await checkRecipient('here@x.it', resolver, { ...opts, isExcluded })).toEqual({ ok: true });
  });

  it('reports no-mx for a domain without MX and A', async () => {
    expect(await checkRecipient('a@nodomain.it', fakeResolver({}), opts)).toEqual({ ok: false, reason: 'no-mx' });
  });

  it('falls back to the A record when there is no MX (RFC 5321)', async () => {
    const r = fakeResolver({ a: { 'web.it': ['1.2.3.4'] } });
    expect(await checkRecipient('a@web.it', r, opts)).toEqual({ ok: true });
  });

  it('rejects a null MX', async () => {
    const r = fakeResolver({ mx: { 'nomail.it': [{ exchange: '', priority: 0 }] } });
    expect(await checkRecipient('a@nomail.it', r, opts)).toEqual({ ok: false, reason: 'no-mx' });
  });

  it('does not reject on transient DNS errors, but marks the result unverified', async () => {
    const r = fakeResolver({ mx: { 'slow.it': dnsError('ETIMEOUT') } });
    expect(await checkRecipient('a@slow.it', r, opts)).toEqual({ ok: true, unverified: true });
  });
});
