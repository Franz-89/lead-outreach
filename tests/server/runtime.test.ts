import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import type { LocalSettings } from '../../src/server/config/local-settings.js';
import { MemorySecretStore } from '../../src/server/config/secrets.js';
import { openDb } from '../../src/server/db/index.js';
import { JiraClient } from '../../src/server/jira/client.js';
import { Runtime, SEND_INTERVAL_MS, SYNC_INTERVAL_MS, type RuntimeOptions } from '../../src/server/runtime.js';
import { RENEW_INTERVAL_MS } from '../../src/server/scheduler/lease.js';
import { INBOX_INTERVAL_MS } from '../../src/server/conversations/inbox-loop.js';
import { DNS_INTERVAL_MS, type Scheduler } from '../../src/server/health/loop.js';
import { fieldMap, BASE, installJira, MAILBOX, server, testConfig, type Fake } from './api/harness.js';
import { fakeResolver } from './health/fake-resolver.js';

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
}

function rig(opts: { holder?: { machineId: string; machineName: string; expiresAt: string; acquiredAt: string } | null; extra?: Partial<RuntimeOptions> } = {}): Rig {
  const fake = installJira();
  const log: string[] = [];
  const requests: string[] = [];
  server.events.on('request:start', ({ request }) => requests.push(`${request.method} ${new URL(request.url).pathname}`));
  const config = fake.addIssue('LO', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
  config.properties.set('lead-outreach.config', testConfig());
  if (opts.holder) config.properties.set('lead-outreach.lease', opts.holder);
  const settings = {
    current: {
      jira: { baseUrl: BASE, email: 'me@example.com' },
      ai: { provider: 'claude' as const },
      mailboxes: [{ address: MAILBOX, displayName: 'Sales', smtpHost: 'smtp.ionos.it', smtpPort: 465, imapHost: 'imap.ionos.it', imapPort: 993, firstUseDate: '2026-11-01' }],
    } as LocalSettings,
  };
  const secrets = new MemorySecretStore();
  void secrets.set('jira-token', 'tok');
  void secrets.set(`mailbox:${MAILBOX}`, 'pw');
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
        connect: async () => void log.push('imap.connect'),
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
  return { runtime, fake, scheduler, log, warnings, settings, requests };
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
      [SEND_INTERVAL_MS, RENEW_INTERVAL_MS, INBOX_INTERVAL_MS, SYNC_INTERVAL_MS, DNS_INTERVAL_MS].sort((a, b) => a - b),
    );
    expect(r.warnings.some((w) => w.includes(key))).toBe(true);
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

  it('pause stops the send ticks of the space only; resume starts them again; the pause survives a restart', async () => {
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    await r.runtime.pause('LO');
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(r.scheduler.active(INBOX_INTERVAL_MS)).toHaveLength(1); // replies are still read
    expect(r.settings.current.pausedSpaces).toEqual(['LO']);
    expect((await r.runtime.state('LO')).paused).toBe(true);
    await r.runtime.resume('LO');
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1);
    expect(r.settings.current.pausedSpaces).toEqual([]);
    await r.runtime.stop();
  });

  it('a space paused before the start never starts its send ticks', async () => {
    r.settings.current = { ...r.settings.current, pausedSpaces: ['LO'] };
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

  it('without Jira credentials it idles: no space, no lease, API says jira-not-configured', async () => {
    r.settings.current = { ai: { provider: 'claude' }, mailboxes: [] };
    await r.runtime.start();
    await r.runtime.idle();
    expect(r.scheduler.active(SEND_INTERVAL_MS)).toHaveLength(0);
    expect(() => r.runtime.apiDeps().jira()).toThrow(/Jira/);
    await r.runtime.stop();
  });
});
