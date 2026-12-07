import { describe, expect, it } from 'vitest';
import type { Check } from '../../../src/server/health/dns-checks.js';
import { mailboxStatus } from '../../../src/server/health/status.js';

const ok = (check: Check['check']): Check => ({ check, status: 'ok', detail: '' });
const good: Check[] = [ok('mx'), ok('spf'), ok('dkim'), ok('dmarc')];
const noBounce = { sent7d: 0, bounced7d: 0, rate: 0 };
const bounce = (b: number, s: number) => ({ sent7d: s, bounced7d: b, rate: b / s });
const listed: Check = { check: 'dnsbl:bl.spamcop.net', status: 'fail', detail: 'listed' };

describe('mailboxStatus', () => {
  it('is green when everything is fine', () => {
    expect(mailboxStatus(good, noBounce)).toEqual({ light: 'green', blocked: false, problems: [] });
  });

  it.each(['mx', 'spf', 'dkim'] as const)('a failing %s is red and blocked', (name) => {
    const s = mailboxStatus(good.map((c) => (c.check === name ? { ...c, status: 'fail' as const, detail: 'x' } : c)), noBounce);
    expect(s).toMatchObject({ light: 'red', blocked: true });
  });

  it('a domain without SPF is red and blocked', () => {
    const s = mailboxStatus([ok('mx'), { check: 'spf', status: 'fail', detail: 'no SPF record' }, ok('dkim'), ok('dmarc')], noBounce);
    expect(s).toMatchObject({ light: 'red', blocked: true });
    expect(s.problems[0]).toMatch(/SPF/);
  });

  it('missing DMARC is yellow, not blocked', () => {
    const s = mailboxStatus([ok('mx'), ok('spf'), ok('dkim'), { check: 'dmarc', status: 'warn', detail: 'none' }], noBounce);
    expect(s).toMatchObject({ light: 'yellow', blocked: false });
  });

  it('unknown results do not change the light', () => {
    const s = mailboxStatus([...good, { check: 'dnsbl:a.test', status: 'unknown', detail: '' }], noBounce);
    expect(s.light).toBe('green');
  });

  it('3 bounces in 100 sends is red and blocked; 2 in 100 is yellow; 1 in 100 is green', () => {
    expect(mailboxStatus(good, bounce(3, 100))).toMatchObject({ light: 'red', blocked: true });
    expect(mailboxStatus(good, bounce(2, 100))).toMatchObject({ light: 'yellow', blocked: false });
    expect(mailboxStatus(good, bounce(1, 100)).light).toBe('green');
  });

  it('ruling: under 20 sends a high bounce rate is yellow at most', () => {
    expect(mailboxStatus(good, bounce(2, 10))).toMatchObject({ light: 'yellow', blocked: false });
    expect(mailboxStatus(good, bounce(1, 19))).toMatchObject({ light: 'yellow', blocked: false });
    expect(mailboxStatus(good, bounce(3, 20))).toMatchObject({ light: 'red', blocked: true });
  });

  it('a blacklisting alone is yellow, but red and blocked on top of another problem', () => {
    expect(mailboxStatus([...good, listed], noBounce)).toMatchObject({ light: 'yellow', blocked: false });
    const dmarc: Check = { check: 'dmarc', status: 'warn', detail: 'none' };
    expect(mailboxStatus([ok('mx'), ok('spf'), ok('dkim'), dmarc, listed], noBounce)).toMatchObject({ light: 'red', blocked: true });
    expect(mailboxStatus([...good, listed], bounce(2, 100))).toMatchObject({ light: 'red', blocked: true });
  });
});
