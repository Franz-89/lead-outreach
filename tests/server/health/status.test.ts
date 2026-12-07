import { describe, expect, it } from 'vitest';
import type { Check } from '../../../src/server/health/dns-checks.js';
import { bounceVerdict, mailboxStatus } from '../../../src/server/health/status.js';

const ok = (check: Check['check']): Check => ({ check, status: 'ok', detail: '' });
const good: Check[] = [ok('mx'), ok('spf'), ok('dkim'), ok('smtp'), ok('dmarc')];
const noBounce = { sent7d: 0, bounced7d: 0, rate: 0 };
const bounce = (b: number, s: number) => ({ sent7d: s, bounced7d: b, rate: b / s });
const listed: Check = { check: 'dnsbl:bl.spamcop.net', status: 'fail', detail: 'listed' };

describe('mailboxStatus', () => {
  it('is green when everything is fine', () => {
    expect(mailboxStatus(good, noBounce)).toEqual({ light: 'green', blocked: false, problems: [] });
  });

  it.each(['mx', 'spf', 'dkim', 'smtp'] as const)('a failing %s is red and blocked', (name) => {
    const s = mailboxStatus(good.map((c) => (c.check === name ? { ...c, status: 'fail' as const, detail: 'x' } : c)), noBounce);
    expect(s).toMatchObject({ light: 'red', blocked: true });
  });

  it('a domain without SPF is red and blocked', () => {
    const s = mailboxStatus([ok('mx'), { check: 'spf', status: 'fail', detail: 'no SPF record' }, ok('dkim'), ok('smtp'), ok('dmarc')], noBounce);
    expect(s).toMatchObject({ light: 'red', blocked: true });
    expect(s.problems[0]).toMatch(/SPF/);
  });

  it('missing DMARC is yellow, not blocked', () => {
    const s = mailboxStatus([ok('mx'), ok('spf'), ok('dkim'), ok('smtp'), { check: 'dmarc', status: 'warn', detail: 'none' }], noBounce);
    expect(s).toMatchObject({ light: 'yellow', blocked: false });
  });

  it('is fail-closed: missing or unknown hard checks block with a preflight problem', () => {
    const none = mailboxStatus([], noBounce);
    expect(none).toMatchObject({ light: 'red', blocked: true });
    expect(none.problems).toContain('preflight non ancora superato: mx, spf, dkim, smtp');
    const unk = mailboxStatus(good.map((c) => (c.check === 'smtp' || c.check === 'mx' ? { ...c, status: 'unknown' as const } : c)), noBounce);
    expect(unk).toMatchObject({ light: 'red', blocked: true });
    expect(unk.problems).toContain('preflight non ancora superato: mx, smtp');
    expect(mailboxStatus(good.filter((c) => c.check !== 'smtp'), noBounce).blocked).toBe(true);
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

  it('final ruling: 3 bounces pause even below 20 sends, when the rate is at least 3%', () => {
    expect(mailboxStatus(good, bounce(3, 10))).toMatchObject({ light: 'red', blocked: true });
    expect(mailboxStatus(good, bounce(3, 19))).toMatchObject({ light: 'red', blocked: true });
    expect(mailboxStatus(good, bounce(2, 19))).toMatchObject({ light: 'yellow', blocked: false });
    expect(bounceVerdict(bounce(3, 5)).level).toBe('pause');
  });

  it('a blacklisting alone is yellow, but red and blocked on top of another problem', () => {
    expect(mailboxStatus([...good, listed], noBounce)).toMatchObject({ light: 'yellow', blocked: false });
    const dmarc: Check = { check: 'dmarc', status: 'warn', detail: 'none' };
    expect(mailboxStatus([ok('mx'), ok('spf'), ok('dkim'), ok('smtp'), dmarc, listed], noBounce)).toMatchObject({ light: 'red', blocked: true });
    expect(mailboxStatus([...good, listed], bounce(2, 100))).toMatchObject({ light: 'red', blocked: true });
  });
});
