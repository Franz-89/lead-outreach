import { delay, http, HttpResponse } from 'msw';
import { DateTime } from 'luxon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import type { LocalSettings } from '../../src/server/config/local-settings.js';
import { MemorySecretStore } from '../../src/server/config/secrets.js';
import { openDb } from '../../src/server/db/index.js';
import { events, sendLog } from '../../src/server/db/schema.js';
import { logActivity } from '../../src/server/jira/activity.js';
import { JiraClient } from '../../src/server/jira/client.js';
import { EVENT_PRUNE_INTERVAL_MS, Runtime, SEND_INTERVAL_MS, SYNC_INTERVAL_MS, type RuntimeOptions } from '../../src/server/runtime.js';
import { RENEW_INTERVAL_MS } from '../../src/server/scheduler/lease.js';
import { INBOX_INTERVAL_MS } from '../../src/server/conversations/inbox-loop.js';
import { DNS_INTERVAL_MS, type Scheduler } from '../../src/server/health/loop.js';
import { draftOf, fieldMap, BASE, installJira, MAILBOX, server, testConfig, type Fake } from './api/harness.js';
import { fakeResolver, type FakeZone } from './health/fake-resolver.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  server.resetHandlers();
  server.events.removeAllListeners();
});
afterAll(() => server.close());

const MACHINE = { id: 'machine-1', name: 'pc-uno' };
const FUTURE = '2099-01-01T00:00:00.000Z';

/** A scheduler that never fires by itself: tests call the registered callbacks. */
class FakeScheduler implements Scheduler {
  readonly handles: { fn: () => void; ms: number; cleared: boolean }[] = [];
  constructor(private readonly log: string[]) {}
  setInterval(fn: () => void, ms: number): unknown {
    const handle = { fn, ms, cleared: false };
    this.handles.push(handle);
    this.log.push(`timer:${ms}`);
    return handle;
  }
  clearInterval(h: unknown): void {
    (h as { cleared: boolean }).cleared = true;
  }
  active(ms?: number) {
    return this.handles.filter((h) => !h.cleared && (ms === undefined || h.ms === ms));
  }
}

interface Rig {
  runtime: Runtime;
  fake: Fake;
  scheduler: FakeScheduler;
  log: string[];
  warnings: string[];
  settings: { current: LocalSettings };
  requests: string[];
  /** When set, every IMAP connect waits for it (to hold an inbox pass open). */
  gate: { current: Promise<void> | undefined };
}

function rig(opts: { share?: Rig; holder?: { machineId: string; machineName: string; expiresAt: string; acquiredAt: string } | null; extra?: Partial<RuntimeOptions> } = {}): Rig {
  const fake = opts.share?.fake ?? installJira();
  const log: string[] = [];
  const requests: string[] = [];
  server.events.on('request:start', ({ request }) => requests.push(`${request.method} ${new URL(request.url).pathname}`));
  if (!opts.share) {
    const config = fake.addIssue('LO', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
    config.properties.set('lead-outreach.config', testConfig());
    if (opts.holder) config.properties.set('lead-outreach.lease', opts.holder);
  }
  const settings = opts.share?.settings ?? {
    current: {
      jira: { baseUrl: BASE, email: 'me@example.com' },
      ai: { provider: 'claude' as const },
      mailboxes: [{ address: MAILBOX, displayName: 'Sales', smtpHost: 'smtp.ionos.it', smtpPort: 465, imapHost: 'imap.ionos.it', imapPort: 993, firstUseDate: '2026-11-01' }],
    } as LocalSettings,
  };
  const secrets = new MemorySecretStore();
  void secrets.set('jira-token', 'tok');
  void secrets.set(`mailbox:${MAILBOX}`, 'pw');
  const gate: Rig['gate'] = { current: undefined };
  const scheduler = new FakeScheduler(log);
  const warnings: string[] = [];
  const runtime = new Runtime({
    db: openDb(':memory:'),
    machine: MACHINE,
    secrets,
    settings: { load: () => settings.current, save: (s) => (settings.current = s) },
    scheduler,
    resolver: fakeResolver({}),
    smtp: { verify: async () => 'ok', send: async () => undefined } as never,
    makeJiraClient: (b, e, t) => new JiraClient(b, e, t),
    makeImap: () =>
      ({
        connect: async () => {
          log.push('imap.connect');
          await gate.current;
        },
        close: async () => undefined,
        uidValidity: async () => '1',
        async *fetchSince() {
          // empty inbox
        },
        appendToSent: async () => undefined,
        appendToDrafts: async () => 1,
        deleteDraft: async () => undefined,
      }) as never,
    makeAi: () => ({ run: async <T>(_p: string, schema: ZodType<T>) => schema.parse({}) }),
    leaseOptions: { sleep: async () => undefined },
    onWarn: (m) => warnings.push(m),
    onError: (e) => warnings.push(`ERROR ${e instanceof Error ? e.message : String(e)}`),
    ...opts.extra,
  });
  return { runtime, fake, scheduler, log, warnings, settings, requests, gate };
}

/** A lead the app died in the middle of sending, with a thread id so the inbox pass has work to look at. */
function stuckLead(fake: Fake): string {
  const issue = fake.addIssue('LO', 'lead', []);
  issue.fields = {
    [fieldMap.email]: 'mario@example.it',
    [fieldMap.outreachStatus]: { value: 'invio in corso' },
    [fieldMap.threadIds]: '<lo.abcdefghijklmnopqrstuvwxyz@example.com>',
  };
  return issue.key;
}

/** The shared configuration of LO as stored in Jira (mutable: tests change it as another PC would). */
const sharedConfig = (fake: Fake): Record<string, unknown> =>
  fake.issues.find((i) => i.labels.includes('lead-outreach-config') && i.project === 'LO')!.properties.get('lead-outreach.config') as Record<string, unknown>;

const statusOf = (fake: Fake, key: string): unknown => (fake.find(key)!.fields[fieldMap.outreachStatus] as { value: string }).value;

describe('Runtime', () => {
  let r: Rig;
  beforeEach(() => {
    r = rig();
  });

  it('starts no timer until start()', () => {
    expect(r.scheduler.handles).toEqual([]);
  });

  it('takes a free lease, recovers interrupted sends, reads the inbox once, and only then starts the send ticks', async () => {
    const key = stuckLead(r.fake);
    r.requests.length = 0;
    await r.runtime.start();
    await r.runtime.idle();

    const lease = r.fake.find('LO-1')!.properties.get('lead-outreach.lease') as { machineId: string };
    expect(lease.machineId).toBe(MACHINE.id);
    expect(statusOf(r.fake, key)).toBe('richiede attenzione'); // recoverClaims
    expect(r.log.filter((e) => e === 'imap.connect')).toHaveLength(1); // one complete inbox pass
    const order = r.log.filter((e) => e === 'imap.connect' || e === `timer:${SEND_INTERVAL_MS}`);
    expect(order).toEqual(['imap.connect', `timer:${SEND_INTERVAL_MS}`]);
    expect(r.scheduler.active().map((h) => h.ms).sort((a, b) => a - b)).toEqual(
      [SEND_INTERVAL_MS, RENEW_INTERVAL_MS, INBOX_INTERVAL_MS, SYNC_INTERVAL_MS, DNS_INTERVAL_MS, EVENT_PRUNE_INTERVAL_MS].sort((a, b) => a - b),
    );
    expect(r.warnings.some((w) => w.includes(key))).toBe(true);
    await r.runtime.stop();
  });

  it('the health checks of the start and of the daily timer are tracked work: idle() waits for them', async () => {
    const db = r.runtime.apiDeps().db;
    const rows = () => (db.$client.prepare('select count(*) as n from health_checks').get() as { n: number }).n;
    await r.runtime.start();
    await r.runtime.idle();
    const afterStart = rows();
    expect(afterStart).toBeGreaterThan(0);
    r.scheduler.active(DNS_INTERVAL_MS)[0]!.fn(); // the health loop registers its timer before the prune one
    await r.runtime.idle();
    expect(rows()).toBeGreaterThan(afterStart);
    await r.runtime.stop();
  });

  it('a failing recovery is a warning, not the end of the startup', async () => {
    const key = stuckLead(r.fake);
    server.use(http.put(`${BASE}/rest/api/3/issue/${key}`, () => new HttpResponse(null, { status: 500 })));
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.warnings.some((w) => /recovery of interrupted sends failed/.test(w))).toBe(true);
    expect(r.log).toContain('imap.connect');
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.stop();
  });

  it('does nothing for a space whose lease another PC holds: no recovery, no inbox, no send ticks', async () => {
    const other = rig({ holder: { machineId: 'other', machineName: 'altro', expiresAt: FUTURE, acquiredAt: '2026-12-01T00:00:00.000Z' } });
    const key = stuckLead(other.fake);
    await other.runtime.start();
    await other.runtime.idle();
    expect(statusOf(other.fake, key)).toBe('invio in corso');
    expect(other.log).not.toContain('imap.connect');
    expect(other.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    const state = await other.runtime.state('LO');
    expect(state.heldByThisPc).toBe(false);
    expect(state.lease?.machineName).toBe('altro');
    const taken = await other.runtime.takeLease('LO');
    expect(taken.ok).toBe(false); // not expired: only an explicit handover or 15 minutes after expiry
    expect(other.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    await other.runtime.stop();
  });

  it('pause stops the send ticks of the space only and is written to the shared configuration in Jira; resume undoes it', async () => {
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.pause('LO');
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(r.scheduler.active(INBOX_INTERVAL_MS)).toHaveLength(1); // replies are still read
    expect(sharedConfig(r.fake)).toMatchObject({ paused: true });
    expect(r.settings.current).not.toHaveProperty('pausedSpaces');
    expect((await r.runtime.state('LO')).paused).toBe(true);
    await r.runtime.resume('LO');
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    expect(sharedConfig(r.fake)).toMatchObject({ paused: false });
    await r.runtime.stop();
  });

  it('a pause written by another PC stops the send ticks at the next configuration refresh, and its removal restarts them', async () => {
    await r.runtime.start();
    await r.runtime.idle();
    sharedConfig(r.fake).paused = true;
    r.scheduler.active(INBOX_INTERVAL_MS)[0]!.fn(); // the configuration is read again before every inbox pass
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect((await r.runtime.state('LO')).paused).toBe(true);
    sharedConfig(r.fake).paused = false;
    r.scheduler.active(INBOX_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.stop();
  });

  it('a space paused in Jira before the start never starts its send ticks', async () => {
    sharedConfig(r.fake).paused = true;
    stuckLead(r.fake);
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(r.log).toContain('imap.connect'); // replies are still read while paused
    await r.runtime.stop();
  });

  it('stop() clears every timer and a callback fired afterwards does nothing', async () => {
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active().length).toBeGreaterThan(0);
    await r.runtime.stop();
    expect(r.scheduler.active()).toEqual([]);
    r.requests.length = 0;
    for (const h of r.scheduler.handles) h.fn();
    await r.runtime.idle();
    expect(r.requests.filter((q) => q.startsWith('POST') || q.startsWith('GET'))).toEqual([]);
  });

  it('reads the space configuration again before every inbox pass', async () => {
    await r.runtime.start();
    await r.runtime.idle();
    r.requests.length = 0;
    r.scheduler.active(INBOX_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(r.requests.filter((q) => q.includes('/properties/lead-outreach.config')).length).toBeGreaterThanOrEqual(1);
    await r.runtime.stop();
  });

  it('the sync timer reads the leads into the cache and rebuilds the queue', async () => {
    const issue = r.fake.addIssue('LO', 'lead', []);
    issue.fields = { [fieldMap.email]: 'nuovo@example.it', [fieldMap.outreachStatus]: { value: 'da contattare' } };
    await r.runtime.start();
    await r.runtime.idle();
    const db = r.runtime.apiDeps().db;
    const cached = () => db.$client.prepare('select count(*) as n from leads_cache').get() as { n: number };
    expect(cached().n).toBe(1);
    const second = r.fake.addIssue('LO', 'lead', []);
    second.fields = { [fieldMap.email]: 'altro@example.it', [fieldMap.outreachStatus]: { value: 'da contattare' } };
    r.scheduler.active(SYNC_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(cached().n).toBe(2);
    expect((db.$client.prepare("select count(*) as n from queue where kind = 'first'").get() as { n: number }).n).toBe(2);
    await r.runtime.stop();
  });

  it('on activation, before sending, rebuilds the last 7 days of sends from the Jira activity (another PC sent them)', async () => {
    const lead = r.fake.addIssue('LO', 'lead', []);
    lead.fields = { [fieldMap.email]: 'anna@example.it', [fieldMap.outreachStatus]: { value: 'primo contatto inviato' } };
    const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await logActivity(new JiraClient(BASE, 'me@example.com', 'tok'), lead.key, { direction: 'out', at, subject: 'Offerta', body: 'Testo', messageId: '<lo.other-pc@example.com>' });
    await r.runtime.start();
    await r.runtime.idle();
    const rows = r.runtime.apiDeps().db.select().from(sendLog).all();
    expect(rows).toEqual([expect.objectContaining({ messageId: '<lo.other-pc@example.com>', result: 'foreign', mailbox: MAILBOX, recipient: 'anna@example.it' })]);
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.stop();
  });

  it('does not start sending while the send history cannot be read from Jira; the next renewal tries again', async () => {
    let failing = true;
    server.use(
      http.post(`${BASE}/rest/api/3/search/jql`, async ({ request }) => {
        const { jql } = (await request.clone().json()) as { jql: string };
        if (failing && jql.includes('updated >=')) return new HttpResponse(null, { status: 400 });
        return undefined;
      }),
    );
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(r.warnings.some((w) => /send history not rebuilt/.test(w))).toBe(true);
    failing = false;
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.stop();
  });

  it('without Jira credentials it idles: no space, no lease, API says jira-not-configured', async () => {
    r.settings.current = { ai: { provider: 'claude' }, mailboxes: [], autoUpdate: true };
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(() => r.runtime.apiDeps().jira()).toThrow(/Jira/);
    await r.runtime.stop();
  });
});

const setHolder = (fake: Fake, holder: unknown): void => {
  const config = fake.issues.find((i) => i.labels.includes('lead-outreach-config') && i.project === 'LO')!;
  if (holder === null) config.properties.delete('lead-outreach.lease');
  else config.properties.set('lead-outreach.lease', holder);
};
const foreign = { machineId: 'other', machineName: 'altro', expiresAt: FUTURE, acquiredAt: '2026-12-01T00:00:00.000Z' };

describe('Runtime lease changes', () => {
  it('losing the lease at renewal stops the send timer; regaining it re-runs recovery, the inbox pass and only then sends', async () => {
    const r = rig();
    stuckLead(r.fake);
    await r.runtime.start();
    await r.runtime.idle();
    const first = r.scheduler.active(SEND_INTERVAL_MS)[0]!;
    expect(first).toBeDefined();

    setHolder(r.fake, foreign);
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(first.cleared).toBe(true);
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect((await r.runtime.state('LO')).heldByThisPc).toBe(false);

    const second = stuckLead(r.fake);
    setHolder(r.fake, null);
    r.log.length = 0;
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(statusOf(r.fake, second)).toBe('richiede attenzione'); // recovery ran again
    expect(r.log.filter((e) => e === 'imap.connect' || e === `timer:${SEND_INTERVAL_MS}`)).toEqual(['imap.connect', `timer:${SEND_INTERVAL_MS}`]);
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.stop();
  });

  it('a space whose mailbox is not on this PC is never auto-taken; an explicit take answers mailbox-not-local', async () => {
    const r = rig();
    r.settings.current = { ...r.settings.current, mailboxes: [] };
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.fake.find('LO-1')!.properties.has('lead-outreach.lease')).toBe(false);
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    await expect(r.runtime.takeLease('LO')).rejects.toMatchObject({ status: 409, code: 'mailbox-not-local' });
    expect(r.fake.find('LO-1')!.properties.has('lead-outreach.lease')).toBe(false);
    await r.runtime.stop();
  });

  it('releaseLease stops sending, waits for a send tick in flight, then hands over; it is not taken back automatically', async () => {
    const r = rig();
    await r.runtime.start();
    await r.runtime.idle();
    // Hold a send tick open by making the lease check inside the tick slow.
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const real = r.fake.find('LO-1')!;
    // Stand in for a send tick that is still running (a real one only gets this far inside the send window).
    const entries = (r.runtime as unknown as { entries: Map<string, { sending: Promise<void> | undefined }> }).entries;
    entries.get('LO')!.sending = held;
    let released = false;
    const done = r.runtime.releaseLease('LO').then((x) => ((released = true), x));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(released).toBe(false); // waiting for the tick
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    finish();
    const res = await done;
    expect(res.ok).toBe(true);
    expect(real.properties.has('lead-outreach.lease')).toBe(false);
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(real.properties.has('lead-outreach.lease')).toBe(false); // not auto re-taken
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect((await r.runtime.takeLease('LO')).ok).toBe(true); // explicit take works
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.stop();
  });

  it('releaseLease to a target PC writes the handover; a PC that is not the holder gets ok:false', async () => {
    const r = rig();
    await r.runtime.start();
    await r.runtime.idle();
    expect((await r.runtime.releaseLease('LO', { machineId: 'm2', machineName: 'pc2' })).ok).toBe(true);
    expect(r.fake.find('LO-1')!.properties.get('lead-outreach.lease')).toMatchObject({ machineId: 'm2', machineName: 'pc2' });
    expect((await r.runtime.releaseLease('LO')).ok).toBe(false);
    await r.runtime.stop();
  });

  it('renews every space before activating a newly held one', async () => {
    const r = rig();
    const x = r.fake.addIssue('XX', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
    x.properties.set('lead-outreach.config', testConfig({ spaceKey: 'XX' }));
    await r.runtime.start();
    await r.runtime.idle();
    // Lose both, then regain: LO activation blocks on the inbox pass, XX must already be renewed.
    setHolder(r.fake, null);
    x.properties.delete('lead-outreach.lease');
    stuckLead(r.fake);
    r.requests.length = 0;
    let open!: () => void;
    r.gate.current = new Promise<void>((resolve) => (open = resolve));
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const leasePuts = r.requests.filter((q) => q.startsWith('PUT') && q.includes('/properties/lead-outreach.lease'));
    expect(leasePuts).toHaveLength(2); // both spaces got their lease while the first activation is still waiting
    open();
    await r.runtime.idle();
    await r.runtime.stop();
  });

  it('inbox passes never overlap, even when the loop is recreated while one is in flight', async () => {
    const r = rig();
    stuckLead(r.fake);
    await r.runtime.start();
    await r.runtime.idle();
    r.log.length = 0;
    let open!: () => void;
    r.gate.current = new Promise<void>((resolve) => (open = resolve));
    r.scheduler.active(INBOX_INTERVAL_MS)[0]!.fn(); // pass 1, blocked inside connect
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.log.filter((e) => e === 'imap.connect')).toHaveLength(1);

    // A second configured space appears: the loop is recreated and the new space activates (its own pass).
    const x = r.fake.addIssue('XX', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
    x.properties.set('lead-outreach.config', testConfig({ spaceKey: 'XX' }));
    const reloading = r.runtime.reload();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.log.filter((e) => e === 'imap.connect')).toHaveLength(1); // pass 2 has not started

    r.gate.current = undefined;
    open();
    await reloading;
    await r.runtime.idle();
    expect(r.log.filter((e) => e === 'imap.connect').length).toBeGreaterThanOrEqual(2);
    await r.runtime.stop();
  });

  it('re-activation waits for a send tick in flight before recovery, so that send is not flagged as unconfirmed', async () => {
    const r = rig();
    await r.runtime.start();
    await r.runtime.idle();
    const key = stuckLead(r.fake); // looks exactly like a send in flight
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const entries = (r.runtime as unknown as { entries: Map<string, { sending: Promise<void> | undefined }> }).entries;
    entries.get('LO')!.sending = held;
    setHolder(r.fake, foreign);
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    setHolder(r.fake, null);
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(statusOf(r.fake, key)).toBe('invio in corso'); // recovery has not run yet
    finish();
    await r.runtime.idle();
    expect(statusOf(r.fake, key)).toBe('richiede attenzione');
    await r.runtime.stop();
  });

  it('a renew tick fired while the hand-over waits for a send in flight cannot undo it', async () => {
    const r = rig();
    await r.runtime.start();
    await r.runtime.idle();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    (r.runtime as unknown as { entries: Map<string, { sending: Promise<void> | undefined }> }).entries.get('LO')!.sending = held;
    const lease = r.fake.find('LO-1')!;
    const done = r.runtime.releaseLease('LO');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(r.settings.current.handedOverSpaces).toEqual(['LO']);
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn(); // renewal fires during the wait
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish();
    expect((await done).ok).toBe(true);
    await r.runtime.idle();
    expect(lease.properties.has('lead-outreach.lease')).toBe(false);
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(r.settings.current.handedOverSpaces).toEqual(['LO']);
    r.scheduler.active(RENEW_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(lease.properties.has('lead-outreach.lease')).toBe(false);
    await r.runtime.stop();
  });

  it('after a restart a handed-over space is not auto-taken; an explicit take clears the hand-over', async () => {
    const first = rig();
    await first.runtime.start();
    await first.runtime.idle();
    expect((await first.runtime.releaseLease('LO')).ok).toBe(true);
    await first.runtime.stop();

    const second = rig({ share: first });
    await second.runtime.start();
    await second.runtime.idle();
    expect(second.fake.find('LO-1')!.properties.has('lead-outreach.lease')).toBe(false);
    expect(second.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(second.settings.current.handedOverSpaces).toEqual(['LO']);

    expect((await second.runtime.takeLease('LO')).ok).toBe(true);
    expect(second.settings.current.handedOverSpaces).toEqual([]);
    expect(second.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await second.runtime.stop();
  });
});

describe('Runtime events', () => {
  it('recovering an interrupted send emits conversation.needs_attention', async () => {
    const db = openDb(':memory:');
    const r = rig({ extra: { db } });
    const key = stuckLead(r.fake);
    await r.runtime.start();
    await r.runtime.idle();
    const rows = db.select().from(events).all().filter((e) => e.issueKey !== null);
    expect(rows.map((e) => [e.type, e.issueKey, e.spaceKey])).toEqual([['conversation.needs_attention', key, 'LO']]);
    await r.runtime.stop();
  });

  it('deletes events older than 30 days at startup and once a day, and stop() clears that timer', async () => {
    const db = openDb(':memory:');
    const old = (issueKey: string, at: string) => db.insert(events).values({ type: 'draft.created', issueKey, at, data: {} }).run();
    old('LO-OLD', '2020-01-01T00:00:00.000Z');
    const r = rig({ extra: { db } });
    await r.runtime.start();
    await r.runtime.idle();
    expect(db.select().from(events).all().filter((e) => e.issueKey?.startsWith('LO-OLD'))).toEqual([]);

    old('LO-OLD2', '2020-01-02T00:00:00.000Z');
    // The DNS checks use the same 24 h period: fire every timer of that period.
    for (const h of r.scheduler.active(EVENT_PRUNE_INTERVAL_MS)) h.fn();
    expect(db.select().from(events).all().filter((e) => e.issueKey?.startsWith('LO-OLD'))).toEqual([]);

    await r.runtime.stop();
    expect(r.scheduler.active(EVENT_PRUNE_INTERVAL_MS)).toEqual([]);
  });
});

/** DNS where the sending domain passes the preflight and the leads' domains have an MX. */
const SENDING_ZONE: FakeZone = {
  mx: {
    'example.com': [{ exchange: 'mx00.ionos.it', priority: 10 }],
    'uno.example': [{ exchange: 'mx.uno.example', priority: 10 }],
    'due.example': [{ exchange: 'mx.due.example', priority: 10 }],
  },
  txt: {
    'example.com': [['v=spf1 include:_spf-eu.ionos.com ~all']],
    's1-ionos._domainkey.example.com': [['v=DKIM1; k=rsa; p=ABCDEF']],
    '_dmarc.example.com': [['v=DMARC1; p=none']],
  },
};
/** Tuesday 10:00 in Rome: inside the morning window. */
const IN_WINDOW = DateTime.fromISO('2026-12-01T10:00:00', { zone: 'Europe/Rome' });

describe('Runtime: two spaces sharing one mailbox', () => {
  it('their send loops never pass the gate at the same time: one send per gap from the shared mailbox', async () => {
    const sends: string[] = [];
    const r = rig({
      extra: {
        now: () => IN_WINDOW,
        resolver: fakeResolver(SENDING_ZONE),
        smtp: { verify: async () => 'ok', send: async (_m: unknown, _p: string, _raw: Buffer, env: { to: string }) => void sends.push(env.to) } as never,
      },
    });
    // A second space, XX, sends from the same mailbox as LO.
    const xxConfig = r.fake.addIssue('XX', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
    xxConfig.properties.set('lead-outreach.config', testConfig({ spaceKey: 'XX' }));
    // One approved reply waiting in each space.
    for (const [project, email] of [['LO', 'anna@uno.example'], ['XX', 'bruno@due.example']] as const) {
      const lead = r.fake.addIssue(project, 'lead', []);
      lead.fields = { [fieldMap.email]: email, [fieldMap.outreachStatus]: { value: 'da approvare' } };
      lead.properties.set('lead-outreach.draft', draftOf({ approved: true }));
    }
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(2);

    // Jira answers slowly: without a shared lock both loops would pass the gap check before either claimed.
    server.use(
      http.get(`${BASE}/rest/api/3/issue/:key`, async ({ params }) => {
        await delay(30);
        const issue = r.fake.find(String(params.key));
        return issue ? HttpResponse.json({ key: issue.key, id: issue.id, fields: issue.fields }) : new HttpResponse(null, { status: 404 });
      }),
    );
    for (const h of r.scheduler.active(SEND_INTERVAL_MS)) h.fn();
    await r.runtime.idle();
    expect(sends).toHaveLength(1);
    await r.runtime.stop();
  });
});

describe('Runtime: mailbox pause', () => {
  it('a mailbox paused in the shared configuration sends nothing, for any space; the resume lets the reply go', async () => {
    const sends: string[] = [];
    const r = rig({
      extra: {
        now: () => IN_WINDOW,
        resolver: fakeResolver(SENDING_ZONE),
        smtp: { verify: async () => 'ok', send: async (_m: unknown, _p: string, _raw: Buffer, env: { to: string }) => void sends.push(env.to) } as never,
      },
    });
    sharedConfig(r.fake).mailboxPaused = true;
    const lead = r.fake.addIssue('LO', 'lead', []);
    lead.fields = { [fieldMap.email]: 'anna@uno.example', [fieldMap.outreachStatus]: { value: 'da approvare' } };
    lead.properties.set('lead-outreach.draft', draftOf({ approved: true }));
    await r.runtime.start();
    await r.runtime.idle();
    r.scheduler.active(SEND_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(sends).toEqual([]);

    sharedConfig(r.fake).mailboxPaused = false;
    await r.runtime.refreshSpace('LO');
    r.scheduler.active(SEND_INTERVAL_MS)[0]!.fn();
    await r.runtime.idle();
    expect(sends).toEqual(['anna@uno.example']);
    await r.runtime.stop();
  });
});
