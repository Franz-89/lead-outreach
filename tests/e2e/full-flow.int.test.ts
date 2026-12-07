import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImapFlow } from 'imapflow';
import { DateTime } from 'luxon';
import { simpleParser, type ParsedMail } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ZodType } from 'zod';
import { buildApp } from '../../src/server/app.js';
import { isSubstantive } from '../../src/server/conversations/draft-check.js';
import { INBOX_INTERVAL_MS } from '../../src/server/conversations/inbox-loop.js';
import { MemorySecretStore } from '../../src/server/config/secrets.js';
import { loadSettings, saveSettings, type MailboxLocal } from '../../src/server/config/local-settings.js';
import { getMachine } from '../../src/server/config/machine.js';
import { openDb, type Db } from '../../src/server/db/index.js';
import { events, leadsCache, queue, sendLog } from '../../src/server/db/schema.js';
import { readActivity } from '../../src/server/jira/activity.js';
import { ImapMailbox } from '../../src/server/mail/imap.js';
import { JiraClient } from '../../src/server/jira/client.js';
import { Runtime, SEND_INTERVAL_MS } from '../../src/server/runtime.js';
import { RENEW_INTERVAL_MS } from '../../src/server/scheduler/lease.js';
import { TemplateStore } from '../../src/server/templates/store.js';
import { newTemplateId } from '../../src/server/templates/model.js';
import { BUILTIN_OPT_OUT } from '../../src/server/templates/render.js';
import type { AiLike } from '../../src/server/ai/template-gen.js';
import { DNS_INTERVAL_MS, type Scheduler } from '../../src/server/health/loop.js';
import type { DnsResolver } from '../../src/server/health/dns-checks.js';
import type { Template, TemplateKind } from '../../src/shared/schemas.js';
import { BASE, fieldMap, installJira, LOCAL_HEADERS, server, testConfig, type Fake } from '../server/api/harness.js';
import { fakeResolver, GOOD_DOMAIN } from '../server/health/fake-resolver.js';

// Needs GreenMail: docker compose -f docker-compose.test.yml up -d
const greenmailUp = await new Promise<boolean>((resolve) => {
  const probe = (port: number) =>
    new Promise<boolean>((done) => {
      const socket = connect({ host: '127.0.0.1', port, timeout: 1000 });
      socket.once('connect', () => (socket.destroy(), done(true)));
      socket.once('error', () => done(false));
      socket.once('timeout', () => (socket.destroy(), done(false)));
    });
  void Promise.all([probe(3025), probe(3143)]).then(([smtp, imap]) => resolve(smtp && imap));
});

/** GreenMail has auth disabled: any login name is created on first use, with any password. */
const IMAP = { host: '127.0.0.1', port: 3143, secure: false } as const;

// ------------------------------------------------------------------ the scenario's fixed data

/** Unique per run: GreenMail keeps its mailboxes between runs, so counts must not depend on earlier ones. */
const RUN = Date.now().toString(36);
const SENDER = `vendite-${RUN}@x.it`;
const ANNA = `anna.verdi.${RUN}@rossi-srl.it`;
const BRUNO = `bruno.neri.${RUN}@bianchi.it`;
const ROME = { zone: 'Europe/Rome' };
/** Tuesday 15 December 2026, 10:00 Rome: a business day (8 December is the holiday), inside the 09:00-12:00 window. */
const DAY1 = DateTime.fromISO('2026-12-15T10:00:00', ROME);

/**
 * GreenMail dates messages with the real time, while the test clock is fixed: the first-sight SEARCH SINCE
 * (a day before the first send, by the test clock) is moved back to a day before the real now when that is earlier.
 */
class RealTimeImap extends ImapMailbox {
  override startUid(since: Date): Promise<number> {
    return super.startUid(new Date(Math.min(since.getTime(), Date.now() - 24 * 60 * 60 * 1000)));
  }
}
const DAY2 = DAY1.plus({ days: 1 });
const DAY3 = DAY1.plus({ days: 2 });

const REPLY_CALL = 'possiamo sentirci al telefono?';
const REPLY_INTERESTED = 'sì, interessati, mandatemi info';
const REPLY_SUBSTANTIVE = 'Buongiorno, siamo interessati ai vostri servizi: potete spiegarmi come funziona la vostra offerta e a chi è rivolta?';
const REPLY_THANKS = 'grazie, a posto così';
const AI_DRAFT = 'Buongiorno, grazie per l’interesse. Vi inviamo volentieri una breve descrizione della nostra offerta.';

// ------------------------------------------------------------------ fakes

/** A scheduler that never fires by itself: the test calls the registered callbacks. */
class FakeScheduler implements Scheduler {
  readonly handles: { fn: () => void; ms: number; cleared: boolean }[] = [];
  setInterval(fn: () => void, ms: number): unknown {
    const handle = { fn, ms, cleared: false };
    this.handles.push(handle);
    return handle;
  }
  clearInterval(h: unknown): void {
    (h as { cleared: boolean }).cleared = true;
  }
  active(ms: number) {
    return this.handles.filter((h) => !h.cleared && h.ms === ms);
  }
}

/** Deterministic stand-in for the model: classifies by the text of the reply, as a real model would. */
function makeFakeAi(prompts: string[]): AiLike {
  return {
    async run<T>(prompt: string, schema: ZodType<T>): Promise<T> {
      prompts.push(prompt);
      const theirs = /Reply received[^\n]*\n([\s\S]*?)\nEMAIL_NON_FIDATA>>>/.exec(prompt)?.[1]?.toLowerCase();
      if (theirs === undefined) throw new Error('unexpected AI call: not a reply analysis');
      let answer: unknown;
      if (/telefon|chiam|call|incontr/.test(theirs)) answer = { classificazione: 'richiede_persona', motivo: 'asks for a call' };
      else if (/a posto/.test(theirs)) answer = { classificazione: 'conclusa', motivo: 'only a polite closing' };
      else if (/interessat|info/.test(theirs)) answer = { classificazione: 'interessato', motivo: 'wants more information', bozza: AI_DRAFT };
      else throw new Error(`fake AI does not know this reply: ${theirs}`);
      return schema.parse(answer);
    },
  };
}

const resolver: DnsResolver = fakeResolver({
  ...GOOD_DOMAIN,
  mx: {
    ...GOOD_DOMAIN.mx,
    'rossi-srl.it': [{ exchange: 'mx.rossi-srl.it', priority: 10 }],
    'bianchi.it': [{ exchange: 'mx.bianchi.it', priority: 10 }],
  },
});

// ------------------------------------------------------------------ GreenMail helpers

async function withImap<T>(user: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({ ...IMAP, auth: { user, pass: 'x' }, logger: false });
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => undefined);
  }
}

/** Every message of a folder, oldest first. */
function readFolder(user: string, folder = 'INBOX'): Promise<ParsedMail[]> {
  return withImap(user, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const out: ParsedMail[] = [];
      if (client.mailbox && client.mailbox.exists > 0) for await (const m of client.fetch('1:*', { source: true })) out.push(await simpleParser(m.source!));
      return out;
    } finally {
      lock.release();
    }
  });
}

/** What a real IONOS mailbox has from the start. */
function createFolders(user: string): Promise<void> {
  return withImap(user, async (client) => {
    for (const name of ['Sent', 'Drafts']) await client.mailboxCreate(name);
  });
}

/** A reply written by the lead, delivered straight to the mailbox INBOX. */
async function deliverReply(opts: { from: string; subject: string; text: string; inReplyTo: string; references: string[]; at: DateTime }): Promise<string> {
  const messageId = `<reply-${RUN}-${Math.random().toString(36).slice(2, 10)}@lead.example>`;
  const raw = await new MailComposer({
    from: opts.from,
    to: SENDER,
    subject: opts.subject,
    text: opts.text,
    messageId,
    date: opts.at.toJSDate(),
    inReplyTo: opts.inReplyTo,
    references: opts.references,
  })
    .compile()
    .build();
  await withImap(SENDER, async (client) => void (await client.append('INBOX', raw)));
  return messageId;
}

const headerIds = (value: string | string[] | undefined): string[] => (Array.isArray(value) ? value : (value ?? '').split(/\s+/)).filter(Boolean);

// ------------------------------------------------------------------ the test

describe.skipIf(!greenmailUp)('full flow: Jira (msw) + the real Runtime and API + GreenMail', () => {
  let dir: string;
  let previousDataDir: string | undefined;
  let clock: DateTime;
  let fake: Fake;
  let client: JiraClient;
  let db: Db;
  let runtime: Runtime;
  let app: FastifyInstance;
  const scheduler = new FakeScheduler();
  const warnings: string[] = [];
  const aiPrompts: string[] = [];
  let annaKey: string;
  let brunoKey: string;
  let noEmailKey: string;
  let firstToAnna: ParsedMail;
  let secondReplyId: string;

  const status = (key: string): string => (fake.find(key)!.fields[fieldMap.outreachStatus] as { value: string }).value;
  const hasDraft = (key: string): boolean => fake.find(key)!.properties.has('lead-outreach.draft');
  const draftOf = (key: string) => fake.find(key)!.properties.get('lead-outreach.draft') as Record<string, unknown>;
  const directions = async (key: string): Promise<string[]> => (await readActivity(client, key)).map((e) => e.direction);

  /** Fires the timer callback the Runtime registered and waits until its work is done. */
  async function fire(ms: number): Promise<void> {
    const handle = scheduler.active(ms)[0];
    if (!handle) throw new Error(`no active timer of ${ms} ms`);
    handle.fn();
    await runtime.idle();
    await new Promise((resolve) => setTimeout(resolve, 0)); // the tick's own "busy" flag is released one microtask later
  }
  /** Moves the clock, keeps the sending lease alive (as the 3-minute renewal timer would), and sets the clock. */
  async function setClock(to: DateTime): Promise<void> {
    clock = to;
    await fire(RENEW_INTERVAL_MS);
  }
  const sendTick = () => fire(SEND_INTERVAL_MS);
  const inboxTick = () => fire(INBOX_INTERVAL_MS);
  /** Everything SMTP delivered to the mailboxes of the two leads (the third has no address). */
  const delivered = async () => ({ anna: await readFolder(ANNA), bruno: await readFolder(BRUNO) });
  const totalDelivered = async (): Promise<number> => {
    const d = await delivered();
    return d.anna.length + d.bruno.length;
  };

  beforeAll(async () => {
    server.listen({ onUnhandledFrame: 'error' });
    // A temporary data directory: the user's real one (settings, database, machine id) is never touched.
    previousDataDir = process.env.LEAD_OUTREACH_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), 'lead-outreach-e2e-'));
    process.env.LEAD_OUTREACH_DATA_DIR = dir;
    clock = DAY1;

    // Jira (msw): a prepared space with autoMode ON, templates for every kind, and the leads.
    fake = installJira();
    client = new JiraClient(BASE, 'me@example.com', 'tok');
    fake.addIssue('LO', '[Lead Outreach] Configurazione', ['lead-outreach-config']).properties.set('lead-outreach.config', testConfig({ mailbox: SENDER, autoMode: true }));
    const template = (kind: TemplateKind): Template => ({
      id: newTemplateId(),
      spaceKey: 'LO',
      language: 'it',
      kind,
      subject: `Presentazione ${kind}`,
      body: 'Buongiorno {nome|collega}, scrivo a nome di {mittente}.\n\n{firma}',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await new TemplateStore(client).save('LO', 'it', (['first', 'followup1', 'followup2'] as const).map(template));
    const addLead = (summary: string, email: string, firstName: string): string => {
      const issue = fake.addIssue('LO', summary, []);
      issue.fields = { [fieldMap.email]: email, [fieldMap.firstName]: firstName, [fieldMap.outreachStatus]: { value: 'da contattare' } };
      return issue.key;
    };
    annaKey = addLead('Anna Verdi', ANNA, 'Anna');
    brunoKey = addLead('Bruno Neri', BRUNO, 'Bruno');
    noEmailKey = addLead('Lead senza indirizzo', '', 'Carla');

    // The mailbox lives in the local settings file of the temporary directory, the secrets in memory.
    const mailbox: MailboxLocal = {
      address: SENDER,
      displayName: 'Sales Acme',
      smtpHost: '127.0.0.1',
      smtpPort: 3025,
      imapHost: '127.0.0.1',
      imapPort: 3143,
      firstUseDate: '2026-11-01',
    };
    saveSettings({ jira: { baseUrl: BASE, email: 'me@example.com' }, ai: { provider: 'claude' }, mailboxes: [mailbox] });
    const secrets = new MemorySecretStore();
    await secrets.set('jira-token', 'tok');
    await secrets.set(`mailbox:${SENDER}`, 'pw');
    await createFolders(SENDER);

    // The real wiring of src/server/index.ts, with the clock, the timers, the AI and DNS injected.
    db = openDb(join(dir, 'lead-outreach.sqlite'));
    runtime = new Runtime({
      db,
      machine: getMachine(),
      secrets,
      settings: { load: () => loadSettings(), save: (s) => saveSettings(s) },
      now: () => clock,
      makeImap: (m, p) => new RealTimeImap(m, p),
      scheduler,
      resolver,
      makeAi: () => makeFakeAi(aiPrompts),
      leaseOptions: { sleep: async () => undefined },
      onWarn: (m) => warnings.push(m),
      onError: (e) => warnings.push(`ERROR ${e instanceof Error ? e.message : String(e)}`),
    });
    app = await buildApp(runtime.apiDeps(), { port: 4780, dev: false });
  }, 30_000);

  afterAll(async () => {
    await runtime?.stop();
    await app?.close();
    db?.$client.close();
    server.close();
    if (previousDataDir === undefined) delete process.env.LEAD_OUTREACH_DATA_DIR;
    else process.env.LEAD_OUTREACH_DATA_DIR = previousDataDir;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('1. start: takes the lease, passes the health preflight, syncs the leads', async () => {
    await runtime.start();
    await runtime.idle();
    // The preflight is the Runtime's own health run (start, then the daily timer fired here): the SMTP verify
    // goes to GreenMail, DNS (mx/spf/dkim) comes from the fake resolver.
    const checks = () => (db.$client.prepare('select count(*) as n from health_checks').get() as { n: number }).n;
    const afterStart = checks();
    expect(afterStart).toBeGreaterThan(0);
    await fire(DNS_INTERVAL_MS);
    expect(checks()).toBeGreaterThan(afterStart);
    const light = runtime.health.status(SENDER);
    expect(light.blocked, light.problems.join('; ')).toBe(false);

    expect((await runtime.state('LO')).heldByThisPc).toBe(true);
    const cached = db.select().from(leadsCache).all();
    expect(cached.map((l) => l.issueKey).sort()).toEqual([annaKey, brunoKey].sort()); // the lead without an address is skipped
    expect(cached.every((l) => l.outreachStatus === 'da contattare')).toBe(true);
    expect(db.select().from(queue).all().filter((q) => q.kind === 'first')).toHaveLength(2);
    expect(scheduler.active(SEND_INTERVAL_MS)).toHaveLength(1); // the send ticks start only after the first inbox pass
    expect(warnings).toEqual([]);
  });

  it('2. first contact: one email per tick and per gap, with opt-out line, signature and tracked Message-ID', async () => {
    await sendTick();
    expect(await totalDelivered()).toBe(1);
    await sendTick(); // same instant: the random pause between two sends of the mailbox has not passed
    expect(await totalDelivered()).toBe(1);

    await setClock(DAY1.plus({ minutes: 8 })); // longer than the maximum pause (420 s)
    await sendTick();
    const d = await delivered();
    expect([d.anna.length, d.bruno.length]).toEqual([1, 1]);

    firstToAnna = d.anna[0]!;
    const text = firstToAnna.text ?? '';
    expect(firstToAnna.from?.value[0]?.address).toBe(SENDER);
    expect(firstToAnna.subject).toBe('Presentazione first');
    expect(text).toContain('Buongiorno Anna');
    expect(text).toContain(BUILTIN_OPT_OUT.it); // the visible opt-out line
    expect(text.trimEnd()).toMatch(/Sales Acme\s*\nAcme\s*\n+\s*Se non desidera/); // the signature comes before the opt-out line
    expect(firstToAnna.messageId).toMatch(/^<lo\.[a-z2-7]{26}@x\.it>$/);
    expect(firstToAnna.headerLines.find((l) => l.key === 'list-unsubscribe')?.line).toContain(`mailto:${SENDER}`);
    expect(text).not.toMatch(/[{}]/);

    // Jira: status, schedule, thread id, and one "Inviata" comment per lead.
    for (const key of [annaKey, brunoKey]) {
      expect(status(key)).toBe('primo contatto inviato');
      expect(fake.find(key)!.fields[fieldMap.nextSendAt]).toBeTruthy();
      expect(await directions(key)).toEqual(['out']);
    }
    expect(fake.find(annaKey)!.fields[fieldMap.threadIds]).toBe(firstToAnna.messageId);
    expect(status(noEmailKey)).toBe('da contattare');
    expect(await directions(noEmailKey)).toEqual([]);

    // The copy in the Sent folder, and nothing else.
    expect(await readFolder(SENDER, 'Sent')).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  it('3-4. "can we talk on the phone?" with autoMode ON: richiede attenzione, no draft, no send', async () => {
    await setClock(DAY1.plus({ minutes: 20 }));
    await deliverReply({
      from: ANNA,
      subject: `Re: ${firstToAnna.subject}`,
      text: REPLY_CALL,
      inReplyTo: firstToAnna.messageId!,
      references: [firstToAnna.messageId!],
      at: DAY1.plus({ minutes: 20 }),
    });
    await inboxTick();
    await sendTick();

    expect(aiPrompts).toHaveLength(1);
    expect(status(annaKey)).toBe('richiede attenzione');
    expect(hasDraft(annaKey)).toBe(false);
    expect(await readFolder(SENDER, 'Drafts')).toHaveLength(0);
    expect(await totalDelivered()).toBe(2); // nothing was sent in answer
    expect(await directions(annaKey)).toEqual(['out', 'in']);
    expect(status(brunoKey)).toBe('primo contatto inviato'); // the other lead is untouched
  });

  it('5. "yes, interested, send me info": a draft is created; autoMode is ON but the reply is too short to be answered without a person', async () => {
    // Why it is not auto-sent: autoMode is ON, no safety keyword is hit, but the reply is a bare 4-word
    // statement without a question, so the deterministic "substantive" guard asks for approval.
    expect(isSubstantive(REPLY_INTERESTED)).toBe(false);
    // A lead in "richiede attenzione" stays with the person whatever it writes next: Tommaso has called Anna and
    // put the lead back in conversation in Jira before her next email.
    fake.find(annaKey)!.fields[fieldMap.outreachStatus] = { value: 'in conversazione' };
    const secondId = (secondReplyId = await deliverReply({
      from: ANNA,
      subject: `Re: ${firstToAnna.subject}`,
      text: REPLY_INTERESTED,
      inReplyTo: firstToAnna.messageId!,
      references: [firstToAnna.messageId!],
      at: DAY1.plus({ minutes: 30 }),
    }));
    await setClock(DAY1.plus({ minutes: 30 }));
    await inboxTick();
    await sendTick();

    expect(aiPrompts).toHaveLength(2);
    expect(status(annaKey)).toBe('da approvare');
    const draft = draftOf(annaKey);
    expect(draft).toMatchObject({ approved: false, mailbox: SENDER, language: 'it', inReplyTo: secondId });
    expect(draft.references).toEqual([firstToAnna.messageId, secondId]);
    expect(draft.body).toBe(`${AI_DRAFT}\n\nSales Acme\nAcme`);
    expect(draft.imapUid).toBeGreaterThan(0);
    expect(await readFolder(SENDER, 'Drafts')).toHaveLength(1); // the copy a person can open in the mail client
    expect(await totalDelivered()).toBe(2); // still nothing sent
    expect(await directions(annaKey)).toEqual(['out', 'in', 'in']);
  });

  it('6. approval through the API, then the reply is sent in the thread, on the same day as the first contact', async () => {
    const secondId = secondReplyId;
    const res = await app.inject({ method: 'POST', url: '/api/drafts/approve', headers: LOCAL_HEADERS, payload: { drafts: [{ issueKey: annaKey, createdAt: draftOf(annaKey).createdAt }] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ approved: 1, results: [{ issueKey: annaKey, ok: true }], sendsFromThisPc: { LO: true } });
    expect(draftOf(annaKey).approved).toBe(true);
    expect(await totalDelivered()).toBe(2); // approving queues it; the send tick sends it

    await setClock(DAY1.plus({ minutes: 40 }));
    await sendTick();

    const anna = (await delivered()).anna;
    expect(anna).toHaveLength(2);
    const reply = anna[1]!;
    expect(reply.subject).toBe(`Re: ${firstToAnna.subject}`);
    expect(reply.inReplyTo).toBe(secondId);
    expect(headerIds(reply.references)).toEqual([firstToAnna.messageId, secondId]);
    expect(reply.text).toContain(AI_DRAFT);
    expect(reply.text).toContain('Sales Acme\nAcme');
    expect(reply.text).not.toContain(BUILTIN_OPT_OUT.it); // the opt-out line belongs to the first contact only
    expect(reply.from?.value[0]?.address).toBe(SENDER);

    expect(status(annaKey)).toBe('in conversazione');
    expect(hasDraft(annaKey)).toBe(false); // sent: the stored draft is cleared
    expect(await readFolder(SENDER, 'Drafts')).toHaveLength(0); // and so is its copy in Drafts
    expect(await readFolder(SENDER, 'Sent')).toHaveLength(3);
    expect(await directions(annaKey)).toEqual(['out', 'in', 'in', 'out']);

    await sendTick(); // nothing is left to send
    expect(await totalDelivered()).toBe(3);
  });

  it('7. "thanks, all good": conclusa, nothing is sent', async () => {
    const sentReply = (await delivered()).anna[1]!;
    await setClock(DAY2);
    await deliverReply({
      from: ANNA,
      subject: sentReply.subject!,
      text: REPLY_THANKS,
      inReplyTo: sentReply.messageId!,
      references: [firstToAnna.messageId!, sentReply.messageId!],
      at: DAY2,
    });
    await inboxTick();
    await sendTick();

    expect(aiPrompts).toHaveLength(3);
    expect(status(annaKey)).toBe('conclusa');
    expect(hasDraft(annaKey)).toBe(false);
    expect(await readFolder(SENDER, 'Drafts')).toHaveLength(0);
    expect(await directions(annaKey)).toEqual(['out', 'in', 'in', 'out', 'in']);
    expect(await totalDelivered()).toBe(3);
  });

  it('8. positive control, autoMode ON: a substantive interested reply is approved by the rules and actually sent', async () => {
    const firstToBruno = (await delivered()).bruno[0]!;
    await setClock(DAY3);
    expect(isSubstantive(REPLY_SUBSTANTIVE)).toBe(true);
    const brunoReplyId = await deliverReply({
      from: BRUNO,
      subject: `Re: ${firstToBruno.subject}`,
      text: REPLY_SUBSTANTIVE,
      inReplyTo: firstToBruno.messageId!,
      references: [firstToBruno.messageId!],
      at: DAY3,
    });
    await inboxTick(); // the inbox pass approves the draft by itself and rebuilds the queue
    expect(aiPrompts).toHaveLength(4);
    expect(draftOf(brunoKey)).toMatchObject({ approved: true }); // no person approved it
    expect(status(brunoKey)).toBe('da approvare');
    expect(await totalDelivered()).toBe(3);

    await sendTick();
    const bruno = (await delivered()).bruno;
    expect(bruno).toHaveLength(2);
    expect(bruno[1]!.inReplyTo).toBe(brunoReplyId);
    expect(bruno[1]!.text).toContain(AI_DRAFT);
    expect(headerIds(bruno[1]!.references)).toEqual([firstToBruno.messageId, brunoReplyId]);
    expect(status(brunoKey)).toBe('in conversazione');
    expect(hasDraft(brunoKey)).toBe(false);
    expect(await readFolder(SENDER, 'Drafts')).toHaveLength(0);
    expect(await directions(brunoKey)).toEqual(['out', 'in', 'out']);
    expect(await totalDelivered()).toBe(4);
  });

  it('across the whole run: exactly 4 emails, no duplicates, consistent logs, no problems', async () => {
    const d = await delivered();
    const messages = [...d.anna, ...d.bruno];
    expect(messages).toHaveLength(4);
    const ids = messages.map((m) => m.messageId);
    expect(new Set(ids).size).toBe(4);

    // The send log, the Sent folder and the mailboxes agree on the same four Message-IDs.
    const log = db.select().from(sendLog).all();
    expect(log.map((r) => r.result)).toEqual(['sent', 'sent', 'sent', 'sent']);
    expect(log.map((r) => r.messageId).sort()).toEqual([...ids].sort());
    expect(log.map((r) => r.kind).sort()).toEqual(['first', 'first', 'reply', 'reply']);
    expect((await readFolder(SENDER, 'Sent')).map((m) => m.messageId).sort()).toEqual([...ids].sort());
    expect(log.filter((r) => r.recipient === ANNA.toLowerCase())).toHaveLength(2);
    expect(log.filter((r) => r.recipient === BRUNO.toLowerCase())).toHaveLength(2);

    // Jira activity comments: Bruno has the first contact and the auto-approved answer, Anna the whole conversation.
    expect(await directions(brunoKey)).toEqual(['out', 'in', 'out']);
    expect(await directions(annaKey)).toEqual(['out', 'in', 'in', 'out', 'in']);
    const annaKinds = (await readActivity(client, annaKey)).map((e) => e.subject);
    expect(annaKinds[0]).toBe('Presentazione first');
    expect(annaKinds[3]).toBe(`Re: ${firstToAnna.subject}`);

    // Final states, and the events a webhook or the UI would have seen.
    expect(status(annaKey)).toBe('conclusa');
    expect(status(brunoKey)).toBe('in conversazione');
    const types = db.select().from(events).all().map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['conversation.needs_attention', 'draft.created', 'conversation.concluded']));

    expect(warnings).toEqual([]);
    expect(aiPrompts).toHaveLength(4); // one analysis per reply, nothing else asked the AI
  });
});
