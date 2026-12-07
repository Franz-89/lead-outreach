import { describe, expect, it, vi } from 'vitest';
import type { MailboxLocal } from '../../../src/server/config/local-settings.js';
import { openDb } from '../../../src/server/db/index.js';
import { inboundLog, sendLog } from '../../../src/server/db/schema.js';
import { bounceRate } from '../../../src/server/health/bounce-rate.js';
import { HealthLoop } from '../../../src/server/health/loop.js';
import { HealthService } from '../../../src/server/health/service.js';
import { fakeResolver, GOOD_DOMAIN } from './fake-resolver.js';

const MB = 'sales.person@x.it';
const mailbox: MailboxLocal = {
  address: MB,
  displayName: 'P',
  smtpHost: 'smtp.ionos.it',
  smtpPort: 465,
  imapHost: 'imap.ionos.it',
  imapPort: 993,
  firstUseDate: '2026-11-01',
};
const NOW = new Date('2026-12-07T10:00:00.000Z');
const good = { ...GOOD_DOMAIN, a: { 'smtp.ionos.it': ['1.2.3.4'] } };

let seq = 0;
function addSent(db: ReturnType<typeof openDb>, n: number, at = NOW, result: 'sent' | 'failed' = 'sent', mb = MB): void {
  for (let i = 0; i < n; i++) {
    db.insert(sendLog)
      .values({ mailbox: mb, spaceKey: 'S', issueKey: 'S-1', recipient: 'r@y.it', messageId: `m${seq++}`, kind: 'first', sentAt: at.toISOString(), result })
      .run();
  }
}
function addBounce(db: ReturnType<typeof openDb>, n: number, at = NOW): void {
  for (let i = 0; i < n; i++) {
    db.insert(inboundLog)
      .values({ mailbox: MB, uid: seq, messageId: `b${seq++}`, kind: 'bounce', receivedAt: at.toISOString(), processedAt: at.toISOString() })
      .run();
  }
}
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

describe('bounceRate', () => {
  it('counts only sent rows and bounces of this mailbox in the last 7 days; rate is 0 with no sends', () => {
    const db = openDb(':memory:');
    expect(bounceRate(db, MB, NOW)).toEqual({ sent7d: 0, bounced7d: 0, rate: 0 });
    addSent(db, 100);
    addSent(db, 5, NOW, 'failed');
    addSent(db, 10, daysAgo(8));
    addSent(db, 10, NOW, 'sent', 'other@x.it');
    addBounce(db, 3);
    addBounce(db, 4, daysAgo(9));
    expect(bounceRate(db, MB, NOW)).toEqual({ sent7d: 100, bounced7d: 3, rate: 0.03 });
  });
});

describe('HealthService', () => {
  const make = (zone = good) => {
    const db = openDb(':memory:');
    return { db, svc: new HealthService(db, fakeResolver(zone), () => NOW) };
  };

  it('is not blocked before any check ran and green after clean checks', async () => {
    const { svc } = make();
    expect(svc.mailboxBlocked(MB)).toBe(false);
    await svc.runDnsChecks(mailbox);
    svc.recomputeBounce(MB);
    expect(svc.status(MB)).toEqual({ light: 'green', blocked: false, problems: [] });
  });

  it('blocks when SPF is missing and persists rows in health_checks', async () => {
    const { db, svc } = make({ ...good, txt: { ...good.txt, 'x.it': [['hi']] } });
    await svc.runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
    const rows = db.$client.prepare('select count(*) as n from health_checks where mailbox = ?').get(MB) as { n: number };
    expect(rows.n).toBe(4 + 3);
  });

  it('blocks on 3% bounces over a 20+ send sample and unblocks when the rate recovers', () => {
    const { db, svc } = make();
    addSent(db, 100);
    addBounce(db, 3);
    svc.recomputeBounce(MB);
    expect(svc.status(MB)).toMatchObject({ light: 'red', blocked: true });
    addSent(db, 100);
    svc.recomputeBounce(MB);
    expect(svc.status(MB)).toMatchObject({ light: 'green', blocked: false });
  });

  it('manual unblock holds until a newer failing check', async () => {
    const { svc } = make({ ...good, txt: { ...good.txt, 'x.it': [['hi']] } });
    await svc.runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
    svc.unblock(MB);
    expect(svc.mailboxBlocked(MB)).toBe(false);
    svc.recomputeBounce(MB); // not failing: stays unblocked
    expect(svc.mailboxBlocked(MB)).toBe(false);
    await svc.runDnsChecks(mailbox); // SPF still failing, newer than the unblock
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });

  it('unblocking a bounce pause holds until the bounce check fails again', () => {
    const { db, svc } = make();
    addSent(db, 100);
    addBounce(db, 3);
    svc.recomputeBounce(MB);
    svc.unblock(MB);
    expect(svc.mailboxBlocked(MB)).toBe(false);
    addBounce(db, 1);
    svc.recomputeBounce(MB);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });

  it('uses the mailbox dkimSelectors', async () => {
    const { svc } = make({ ...good, txt: { ...good.txt, 's1-ionos._domainkey.x.it': [['v=DKIM1; p=']], 'own._domainkey.x.it': [['v=DKIM1; p=K']] } });
    const checks = await svc.runDnsChecks({ ...mailbox, dkimSelectors: ['own'] });
    expect(checks.find((c) => c.check === 'dkim')?.status).toBe('ok');
  });
});

describe('HealthLoop', () => {
  it('runOnce checks every mailbox and records the bounce rate; one failure does not stop the rest', async () => {
    const db = openDb(':memory:');
    const svc = new HealthService(db, fakeResolver(good), () => NOW);
    const other = { ...mailbox, address: 'b@x.it' };
    const spy = vi.spyOn(svc, 'runDnsChecks').mockRejectedValueOnce(new Error('boom'));
    const errors: unknown[] = [];
    const loop = new HealthLoop(svc, () => [mailbox, other], { onError: (e) => errors.push(e) });
    await loop.runOnce();
    expect(errors).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(svc.status('b@x.it').light).toBe('green');
  });

  it('start runs immediately, schedules every 24h, and stop clears the timer', async () => {
    const db = openDb(':memory:');
    const svc = new HealthService(db, fakeResolver(good), () => NOW);
    const calls: Array<{ fn: () => void; ms: number }> = [];
    const cleared: unknown[] = [];
    const scheduler = {
      setInterval: (fn: () => void, ms: number) => (calls.push({ fn, ms }), 'h'),
      clearInterval: (h: unknown) => void cleared.push(h),
    };
    const run = vi.spyOn(svc, 'runDnsChecks');
    const loop = new HealthLoop(svc, () => [mailbox], { scheduler });
    loop.start();
    loop.start();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.ms).toBe(86_400_000);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    calls[0]!.fn();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    loop.stop();
    expect(cleared).toEqual(['h']);
  });

  it('onSendOrBounce recomputes the bounce rate', () => {
    const db = openDb(':memory:');
    const svc = new HealthService(db, fakeResolver(good), () => NOW);
    const loop = new HealthLoop(svc, () => [mailbox]);
    addSent(db, 100);
    addBounce(db, 3);
    loop.onSendOrBounce(MB);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });
});
