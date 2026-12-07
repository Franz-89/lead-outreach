import { describe, expect, it, vi } from 'vitest';
import type { MailboxLocal } from '../../../src/server/config/local-settings.js';
import { openDb } from '../../../src/server/db/index.js';
import { inboundLog, sendLog } from '../../../src/server/db/schema.js';
import { EventBus, listEventsSince, type AppEvent } from '../../../src/server/events/bus.js';
import { bounceRate } from '../../../src/server/health/bounce-rate.js';
import { HealthLoop } from '../../../src/server/health/loop.js';
import { HealthService, type VerifySmtp } from '../../../src/server/health/service.js';
import { createSmtpVerifier } from '../../../src/server/health/smtp-verify.js';
import { SmtpSender } from '../../../src/server/mail/smtp.js';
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

const okSmtp: VerifySmtp = async () => 'ok';
const withoutSpf = { ...good, txt: { ...good.txt, 'x.it': [['hi']] } };
const withoutDkim = { ...good, txt: { ...good.txt, 's1-ionos._domainkey.x.it': [['v=DKIM1; p=']] } };
const dnsblHit = { ...good, a: { ...good.a, '4.3.2.1.bl.spamcop.net': ['127.0.0.2'] } };

describe('HealthService', () => {
  const make = (zone = good, verify: VerifySmtp = okSmtp) => {
    const db = openDb(':memory:');
    return { db, svc: new HealthService(db, fakeResolver(zone), () => NOW, verify) };
  };
  /** Swaps the zone served to the same db (to simulate DNS changing between runs). */
  const rerun = (db: ReturnType<typeof openDb>, zone: typeof good, verify: VerifySmtp = okSmtp) =>
    new HealthService(db, fakeResolver(zone), () => NOW, verify);

  it('is fail-closed before any check ran and green after clean checks', async () => {
    const { svc } = make();
    expect(svc.mailboxBlocked(MB)).toBe(true);
    expect(svc.status(MB).problems[0]).toBe('preflight non ancora superato: mx, spf, dkim, smtp');
    await svc.runDnsChecks(mailbox);
    svc.recomputeBounce(MB);
    expect(svc.status(MB)).toEqual({ light: 'green', blocked: false, problems: [] });
  });

  it('stays blocked while a hard check is only unknown and never passed', async () => {
    const { svc } = make(good, async () => 'unknown');
    await svc.runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
    expect(svc.status(MB).problems.join()).toMatch(/preflight non ancora superato: smtp/);
  });

  it('ok then unknown stays unblocked; ok, fail, unknown stays blocked', async () => {
    const { db, svc } = make();
    await svc.runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(false);
    await rerun(db, good, async () => 'unknown').runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(false);
    await rerun(db, good, async () => 'fail').runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
    await rerun(db, good, async () => 'unknown').runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });

  it('stores the smtp check; a throwing verifier counts as unknown', async () => {
    const { db, svc } = make(good, async () => 'fail');
    const checks = await svc.runDnsChecks(mailbox);
    expect(checks.find((c) => c.check === 'smtp')?.status).toBe('fail');
    expect(svc.mailboxBlocked(MB)).toBe(true);
    const thrower = rerun(db, good, async () => {
      throw new Error('boom');
    });
    expect((await thrower.runDnsChecks(mailbox)).find((c) => c.check === 'smtp')?.status).toBe('unknown');
  });

  it('blocks when SPF is missing and persists rows in health_checks', async () => {
    const { db, svc } = make(withoutSpf);
    await svc.runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
    const rows = db.$client.prepare('select count(*) as n from health_checks where mailbox = ?').get(MB) as { n: number };
    expect(rows.n).toBe(4 + 1 + 3);
  });

  /** Mailbox with a passed preflight and a 3/100 bounce pause. */
  const paused = async () => {
    const ctx = make();
    await ctx.svc.runDnsChecks(mailbox);
    addSent(ctx.db, 100);
    addBounce(ctx.db, 3);
    ctx.svc.recomputeBounce(MB);
    return ctx;
  };

  it('blocks on 3% bounces over a 20+ send sample and unblocks when the rate recovers', async () => {
    const { db, svc } = await paused();
    expect(svc.status(MB)).toMatchObject({ light: 'red', blocked: true });
    addSent(db, 100);
    svc.recomputeBounce(MB);
    expect(svc.status(MB)).toMatchObject({ light: 'green', blocked: false });
  });

  it('manual unblock after a check failure holds until a newer failing blocking check', async () => {
    const { db, svc } = make(withoutSpf);
    await svc.runDnsChecks(mailbox);
    svc.unblock(MB);
    expect(svc.mailboxBlocked(MB)).toBe(false);
    svc.recomputeBounce(MB);
    expect(svc.mailboxBlocked(MB)).toBe(false);
    await rerun(db, withoutSpf).runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });

  it('unblock of a bounce pause: a further send with the rate still >=3% stays unblocked', async () => {
    const { db, svc } = await paused();
    addBounce(db, 1);
    svc.recomputeBounce(MB);
    svc.unblock(MB);
    expect(svc.mailboxBlocked(MB)).toBe(false);
    addSent(db, 1); // 4/101 is still >= 3%: only sent7d moves
    svc.recomputeBounce(MB);
    expect(svc.mailboxBlocked(MB)).toBe(false);
  });

  it('unblock then a DNSBL fail stays unblocked', async () => {
    const { db, svc } = await paused();
    svc.unblock(MB);
    const rerunSvc = rerun(db, dnsblHit);
    const checks = await rerunSvc.runDnsChecks(mailbox);
    expect(checks.find((c) => c.check === 'dnsbl:bl.spamcop.net')?.status).toBe('fail');
    expect(svc.mailboxBlocked(MB)).toBe(false);
  });

  it('unblock then a new bounce with the rate still >=3% re-blocks', async () => {
    const { db, svc } = await paused();
    svc.unblock(MB);
    addBounce(db, 1);
    svc.recomputeBounce(MB);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });

  it('unblock then a dkim fail re-blocks', async () => {
    const { db, svc } = await paused();
    svc.unblock(MB);
    await rerun(db, withoutDkim).runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });

  it('unblock then smtp fail then smtp unknown stays blocked', async () => {
    const { db, svc } = await paused();
    svc.unblock(MB);
    await rerun(db, good, async () => 'fail').runDnsChecks(mailbox);
    await rerun(db, good, async () => 'unknown').runDnsChecks(mailbox);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });

  it('uses the mailbox dkimSelectors', async () => {
    const { svc } = make({ ...good, txt: { ...good.txt, 's1-ionos._domainkey.x.it': [['v=DKIM1; p=']], 'own._domainkey.x.it': [['v=DKIM1; p=K']] } });
    const checks = await svc.runDnsChecks({ ...mailbox, dkimSelectors: ['own'] });
    expect(checks.find((c) => c.check === 'dkim')?.status).toBe('ok');
  });
});

describe('SmtpSender.verify / createSmtpVerifier (fake transport, no network)', () => {
  const sender = (err?: unknown) =>
    new SmtpSender(() => ({ verify: () => (err ? Promise.reject(err) : Promise.resolve(true)), close: () => undefined }));

  it('maps success to ok, EAUTH/535 to fail, network errors to unknown', async () => {
    expect(await sender().verify(mailbox, 'pw')).toBe('ok');
    expect(await sender(Object.assign(new Error('auth'), { code: 'EAUTH', responseCode: 535 })).verify(mailbox, 'pw')).toBe('fail');
    expect(await sender(Object.assign(new Error('t'), { code: 'ETIMEDOUT' })).verify(mailbox, 'pw')).toBe('unknown');
    expect(await sender(Object.assign(new Error('c'), { code: 'ECONNECTION' })).verify(mailbox, 'pw')).toBe('unknown');
  });

  it('createSmtpVerifier is unknown without mailbox or password, otherwise delegates', async () => {
    const calls: string[] = [];
    const fake = { verify: async (_m: MailboxLocal, pw: string) => (calls.push(pw), 'fail' as const) };
    expect(await createSmtpVerifier(() => [], async () => 'pw', fake)(MB)).toBe('unknown');
    expect(await createSmtpVerifier(() => [mailbox], async () => undefined, fake)(MB)).toBe('unknown');
    expect(await createSmtpVerifier(() => [mailbox], async () => 'pw', fake)(MB)).toBe('fail');
    expect(calls).toEqual(['pw']);
  });
});

describe('HealthLoop', () => {
  const mk = () => {
    const db = openDb(':memory:');
    return { db, svc: new HealthService(db, fakeResolver(good), () => NOW, okSmtp) };
  };

  it('runOnce checks every mailbox and records the bounce rate; one failure does not stop the rest', async () => {
    const { svc } = mk();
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
    const { svc } = mk();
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

  it('onSendOrBounce recomputes the bounce rate', async () => {
    const { db, svc } = mk();
    await svc.runDnsChecks(mailbox);
    const loop = new HealthLoop(svc, () => [mailbox]);
    addSent(db, 100);
    addBounce(db, 3);
    loop.onSendOrBounce(MB);
    expect(svc.mailboxBlocked(MB)).toBe(true);
  });
});

describe('HealthService events', () => {
  const recorder = () => {
    const list: AppEvent[] = [];
    return { list, emit: (e: AppEvent) => void list.push(e) };
  };
  const make = (zone = good, events = recorder()) => {
    const db = openDb(':memory:');
    const svc = new HealthService(db, fakeResolver(zone), () => NOW, okSmtp, events);
    return { db, svc, events };
  };
  const types = (e: { list: AppEvent[] }) => e.list.map((x) => x.type);

  it('a clean mailbox emits nothing; a failing check emits mailbox.blocked once; the same failure again emits nothing', async () => {
    const clean = make();
    await clean.svc.runDnsChecks(mailbox);
    expect(clean.events.list).toEqual([]);

    const { svc, events } = make(withoutSpf);
    await svc.runDnsChecks(mailbox);
    await svc.runDnsChecks(mailbox);
    expect(events.list).toEqual([{ type: 'mailbox.blocked', data: { mailbox: MB, status: 'red' } }]);
  });

  it('a manual unblock emits mailbox.unblocked; a later failing check blocks again', async () => {
    const { svc, events } = make(withoutSpf);
    await svc.runDnsChecks(mailbox);
    svc.unblock(MB);
    expect(types(events)).toEqual(['mailbox.blocked', 'mailbox.unblocked']);
    await svc.runDnsChecks(mailbox);
    expect(types(events)).toEqual(['mailbox.blocked', 'mailbox.unblocked', 'mailbox.blocked']);
  });

  it('a bounce pause (3% over a 20+ send sample) emits mailbox.blocked', () => {
    const { db, svc, events } = make();
    addSent(db, 100);
    addBounce(db, 3);
    svc.recomputeBounce(MB);
    expect(types(events)).toEqual(['mailbox.blocked']);
  });

  it('after a restart the last stored event is the baseline: no second mailbox.blocked', async () => {
    const db = openDb(':memory:');
    const bus = new EventBus(db, { now: () => NOW });
    await new HealthService(db, fakeResolver(withoutSpf), () => NOW, okSmtp, bus).runDnsChecks(mailbox);
    const again = recorder();
    await new HealthService(db, fakeResolver(withoutSpf), () => NOW, okSmtp, again).runDnsChecks(mailbox);
    expect(listEventsSince(db, '2000-01-01T00:00:00.000Z').map((e) => e.type)).toEqual(['mailbox.blocked']);
    expect(again.list).toEqual([]);
  });
});
