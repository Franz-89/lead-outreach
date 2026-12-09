import { simpleParser } from 'mailparser';
import { describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';
import { eq } from 'drizzle-orm';
import type { JiraClient } from '../../../src/server/jira/client.js';
import type { Lead, OutreachStatus } from '../../../src/server/jira/leads.js';
import { type Exclusion } from '../../../src/server/jira/space-config.js';
import { spaceConfigSchema, type SpaceConfig } from '../../../src/shared/schemas.js';
import { openDb, type Db } from '../../../src/server/db/index.js';
import { deferStreaks, leadsCache, queue, sendLog } from '../../../src/server/db/schema.js';
import { newTemplateId } from '../../../src/server/templates/model.js';
import { type Template, type TemplateKind } from '../../../src/shared/schemas.js';
import { planFollowUp } from '../../../src/server/scheduler/followups.js';
import { rebuildQueue, type ApprovedDraft } from '../../../src/server/scheduler/queue.js';
import { importSentActivity } from '../../../src/server/scheduler/import-sends.js';
import { logActivity } from '../../../src/server/jira/activity.js';
import { bounceRate } from '../../../src/server/health/bounce-rate.js';
import {
  SendLoop,
  recoverClaims,
  type MailboxRuntime,
  type SendLoopDeps,
  type SpaceRuntime,
} from '../../../src/server/scheduler/sender.js';
import type { MailboxLocal } from '../../../src/server/config/local-settings.js';
import type { AppEvent, EventSink } from '../../../src/server/events/bus.js';
import { fakeResolver, dnsError } from '../health/fake-resolver.js';

const ROME = { zone: 'Europe/Rome' };
/** Tuesday 2026-12-01 10:00, inside the morning window. */
const T0 = DateTime.fromISO('2026-12-01T10:00:00', ROME);
const MACHINE = 'machine-a';

const fieldMap = {
  email: 'customfield_1',
  firstName: 'customfield_2',
  outreachStatus: 'customfield_8',
  nextSendAt: 'customfield_9',
  threadIds: 'customfield_10',
  draftState: 'customfield_8',
};

function makeCfg(spaceKey: string, mailbox: string): SpaceConfig {
  return spaceConfigSchema.parse({
    spaceKey,
    company: 'Acme',
    mailbox,
    defaultLanguage: 'it',
    fieldMap,
    offer: 'x',
  });
}

/** In-memory stand-in for the part of JiraClient the send loop uses. */
class FakeJira {
  issues = new Map<string, Record<string, unknown>>();
  comments: { key: string; body: unknown }[] = [];
  /** Ordered log of everything that happens, shared with the SMTP fake for ordering assertions. */
  events: string[] = [];
  failUpdate: (fields: Record<string, unknown>) => boolean = () => false;

  async getIssue(key: string) {
    const fields = this.issues.get(key);
    if (!fields) throw new Error(`no issue ${key}`);
    return { key, id: key, fields: { ...fields } };
  }
  async updateFields(key: string, fields: Record<string, unknown>) {
    if (this.failUpdate(fields)) throw new Error('Jira unreachable');
    const status = (fields[fieldMap.outreachStatus] as { value?: string } | undefined)?.value;
    this.events.push(`jira:${status ?? 'fields'}`);
    Object.assign(this.issues.get(key) ?? {}, fields);
  }
  async addComment(key: string, body: unknown) {
    this.comments.push({ key, body });
    this.events.push('jira:comment');
  }
  async *listComments(key: string) {
    for (const c of this.comments.filter((x) => x.key === key)) yield { id: '1', created: '', body: c.body };
  }
  /** JQL strings received by search. */
  searchLog: string[] = [];
  /** Issue keys a `key = "X" AND (contact filter)` search matches. */
  contactMatches = new Set<string>();
  async *search(jql = '') {
    this.searchLog.push(jql);
    const key = /\bkey = "([A-Z0-9_]+-\d+)"/.exec(jql)?.[1];
    if (key) {
      if (this.contactMatches.has(key) && this.issues.has(key)) yield { key, id: key, fields: { ...this.issues.get(key)! } };
      return;
    }
    for (const [k, fields] of this.issues) yield { key: k, id: k, fields: { ...fields } };
  }
  asClient(): JiraClient {
    return this as unknown as JiraClient;
  }
  status(key: string): string | undefined {
    return (this.issues.get(key)?.[fieldMap.outreachStatus] as { value?: string } | undefined)?.value;
  }
  field(key: string, id: string): unknown {
    return this.issues.get(key)?.[id];
  }
  addLead(key: string, email: string, status: OutreachStatus, extra: Record<string, unknown> = {}) {
    this.issues.set(key, {
      [fieldMap.email]: email,
      [fieldMap.firstName]: 'Mario',
      [fieldMap.outreachStatus]: { value: status },
      ...extra,
    });
  }
}

const mailbox = (address: string, firstUseDate = '2026-12-01'): MailboxLocal => ({
  address,
  displayName: 'Sales Acme',
  smtpHost: 'smtp.test',
  smtpPort: 465,
  imapHost: 'imap.test',
  imapPort: 993,
  firstUseDate,
});

function template(kind: TemplateKind, n = 0): Template {
  return {
    id: newTemplateId(),
    spaceKey: 'LO',
    language: 'it',
    kind,
    subject: `Oggetto ${kind} ${n}`,
    body: 'Ciao {nome|collega}, scrivo per Acme.\n\n{firma}',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

interface Harness {
  jira: FakeJira;
  db: Db;
  smtp: { send: ReturnType<typeof vi.fn> };
  appendToSent: ReturnType<typeof vi.fn>;
  blocked: Set<string>;
  leaseHolder: { current: string | null };
  exclusions: Exclusion[];
  drafts: ApprovedDraft[];
  /** What Jira holds right now, by issue key; when absent the queued draft counts as stored and approved. */
  stored: Map<string, (ApprovedDraft & { approved: boolean }) | null>;
  /** Mailboxes paused in the shared configuration. */
  pausedMailboxes: Set<string>;
  markSent: ReturnType<typeof vi.fn>;
  languageReady: ReturnType<typeof vi.fn>;
  loop: SendLoop;
  leads: Lead[];
  templates: { pick: (kind: TemplateKind) => Template[] };
  cfgs: Record<string, SpaceConfig>;
}

interface Options {
  spaces?: Record<string, string>; // spaceKey -> mailbox
  firstUseDate?: string;
  mx?: 'ok' | 'none' | 'dns-error';
  events?: EventSink;
}

function harness(opts: Options = {}): Harness {
  const jira = new FakeJira();
  const db = openDb(':memory:');
  const spaces = opts.spaces ?? { LO: 'sales@acme.example' };
  const cfgs: Record<string, SpaceConfig> = {};
  for (const [k, m] of Object.entries(spaces)) cfgs[k] = makeCfg(k, m);
  const mailboxes = new Map<string, MailboxRuntime>();
  const appendToSent = vi.fn(async () => undefined);
  const smtp = {
    send: vi.fn(async () => {
      jira.events.push('smtp');
    }),
  };
  for (const m of new Set(Object.values(spaces))) {
    mailboxes.set(m, { settings: mailbox(m, opts.firstUseDate), getPassword: async () => 'pw', imap: { appendToSent } });
  }
  const leaseHolder = { current: MACHINE as string | null };
  const spaceRuntimes: SpaceRuntime[] = Object.values(cfgs).map((cfg) => ({
    cfg,
    lease: {
      holder: async () =>
        leaseHolder.current === null
          ? null
          : { machineId: leaseHolder.current, machineName: 'PC', expiresAt: T0.plus({ days: 30 }).toUTC().toISO()!, acquiredAt: T0.toUTC().toISO()! },
    },
  }));
  const blocked = new Set<string>();
  const exclusions: Exclusion[] = [];
  const drafts: ApprovedDraft[] = [];
  const stored = new Map<string, (ApprovedDraft & { approved: boolean }) | null>();
  const pausedMailboxes = new Set<string>();
  const markSent = vi.fn(async () => undefined);
  const languageReady = vi.fn(async () => true);
  const mx = opts.mx ?? 'ok';
  const templates = { pick: (kind: TemplateKind): Template[] => [template(kind, 1), template(kind, 2), template(kind, 3)] };
  const resolver = fakeResolver({});
  const deps: SendLoopDeps = {
    db,
    client: jira.asClient(),
    machineId: MACHINE,
    spaces: spaceRuntimes,
    mailbox: (a) => mailboxes.get(a),
    smtp: smtp as unknown as SendLoopDeps['smtp'],
    health: { mailboxBlocked: (a) => blocked.has(a) },
    resolver: {
      ...resolver,
      resolveMx: async () => {
        if (mx === 'dns-error') throw dnsError('ESERVFAIL');
        if (mx === 'none') throw dnsError('ENODATA');
        return [{ exchange: 'mx.example', priority: 10 }];
      },
      resolve4: async () => {
        throw dnsError('ENOTFOUND');
      },
    },
    templates: {
      list: async (_space, _lang, kind) => templates.pick(kind),
    },
    readExclusions: async () => exclusions,
    drafts: {
      listApproved: async () => drafts,
      markSent,
      current: async (issueKey) => {
        if (stored.has(issueKey)) return stored.get(issueKey) ?? null;
        const d = drafts.find((x) => x.issueKey === issueKey);
        return d ? { ...d, approved: true } : null;
      },
    },
    languageReady,
    mailboxPaused: (a) => pausedMailboxes.has(a),
    rng: () => 0, // minimum gap: 90 s
    ...(opts.events ? { events: opts.events } : {}),
  };
  const loop = new SendLoop(deps);
  return { jira, db, smtp, appendToSent, blocked, leaseHolder, exclusions, drafts, stored, pausedMailboxes, markSent, languageReady, loop, leads: [], templates, cfgs };
}

/** Registers the lead in Jira + cache and queues it. */
function enqueue(h: Harness, spaceKey: string, n: number, email: string, status: OutreachStatus, extra: Record<string, unknown> = {}, now = T0) {
  const key = `${spaceKey}-${n}`;
  h.jira.addLead(key, email, status, extra);
  const lead: Lead = { issueKey: key, spaceKey, email, status, threadIds: [], firstName: 'Mario' };
  const next = extra[fieldMap.nextSendAt];
  if (typeof next === 'string') lead.nextSendAt = next;
  h.db
    .insert(leadsCache)
    .values({ issueKey: key, spaceKey, email, outreachStatus: status, nextSendAt: lead.nextSendAt ?? null, updatedAt: now.toUTC().toISO()! })
    .run();
  h.leads.push(lead);
  rebuildQueue(h.db, h.leads, now, h.drafts);
  return key;
}

const pending = (h: Harness, key: string) => h.db.select().from(queue).all().find((q) => q.issueKey === key);

describe('SendLoop.tick: happy path and ordering', () => {
  it('claims in Jira before SMTP, then logs, sets the next state and writes send_log', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'mario@rossi.example', 'da contattare');

    const r = await h.loop.tick(T0);

    expect(r.sent).toHaveLength(1);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
    expect(h.jira.events.indexOf('jira:invio in corso')).toBeLessThan(h.jira.events.indexOf('smtp'));
    expect(h.jira.events.indexOf('smtp')).toBeLessThan(h.jira.events.indexOf('jira:comment'));
    expect(h.jira.events.at(-1)).toBe('jira:primo contatto inviato');
    expect(h.appendToSent).toHaveBeenCalledTimes(1);

    const { messageId } = r.sent[0]!;
    expect(messageId).toMatch(/^<lo\.[a-z2-7]{26}@acme\.example>$/);
    expect(h.jira.status('LO-1')).toBe('primo contatto inviato');
    expect(h.jira.field('LO-1', fieldMap.threadIds)).toBe(messageId);
    expect(h.jira.field('LO-1', fieldMap.nextSendAt)).toBe(
      planFollowUp(T0, 1, [4, 9]).toUTC().toISO(),
    );
    const rows = h.db.select().from(sendLog).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: 'sent', kind: 'first', recipient: 'mario@rossi.example', messageId, mailbox: 'sales@acme.example' });
    expect(pending(h, 'LO-1')?.state).toBe('done');
    // the cache mirrors Jira
    expect(h.db.select().from(leadsCache).where(eq(leadsCache.issueKey, 'LO-1')).get()?.outreachStatus).toBe('primo contatto inviato');
  });

  it('uses the space HTML signature: resolved text in the body, HTML in the html part', async () => {
    const h = harness();
    h.cfgs.LO!.signatureHtml = '<b>Mario Verdi</b><br>Acme Srl<script>x()</script>';
    enqueue(h, 'LO', 1, 'mario@rossi.example', 'da contattare');
    const r = await h.loop.tick(T0);
    expect(r.sent).toHaveLength(1);
    const parsed = await simpleParser((h.smtp.send.mock.calls[0] as unknown[])[2] as Buffer);
    expect(parsed.html).toContain('<div class="signature"><b>Mario Verdi</b><br />Acme Srl</div>');
    expect(parsed.html).not.toContain('script');
    expect(parsed.text).not.toContain('<b>');
  });

  it('appends the localized visible opt-out line to text and html', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'mario@rossi.example', 'da contattare');
    await h.loop.tick(T0);
    const parsed = await simpleParser((h.smtp.send.mock.calls[0] as unknown[])[2] as Buffer);
    const optOut = 'Se non desidera ricevere altre comunicazioni, risponda a questa email scrivendo «disiscrivimi».';
    expect(parsed.text?.trimEnd().endsWith(`

${optOut}`)).toBe(true);
    expect(parsed.html).toContain(optOut);
  });

  it('sends one email per mailbox per tick: reply, then follow-up, then first contact', async () => {
    const h = harness();
    const due = { [fieldMap.nextSendAt]: T0.minus({ days: 1 }).toUTC().toISO()! };
    enqueue(h, 'LO', 1, 'first@a.example', 'da contattare');
    enqueue(h, 'LO', 2, 'fu@b.example', 'primo contatto inviato', due);
    h.jira.addLead('LO-3', 'reply@c.example', 'da approvare');
    h.drafts.push({
      id: 'd1',
      spaceKey: 'LO',
      issueKey: 'LO-3',
      mailbox: 'sales@acme.example',
      subject: 'Re: Offerta',
      body: 'Grazie della risposta.',
      inReplyTo: '<abc@c.example>',
      references: ['<lo.aaaaaaaaaaaaaaaaaaaaaaaaaa@acme.example>'],
      createdAt: '2026-12-01T08:00:00.000Z',
    });
    h.db.insert(leadsCache).values({ issueKey: 'LO-3', spaceKey: 'LO', email: 'reply@c.example', updatedAt: 'x' }).run();
    rebuildQueue(
      h.db,
      [
        { issueKey: 'LO-1', spaceKey: 'LO', email: 'first@a.example', status: 'da contattare', threadIds: [] },
        { issueKey: 'LO-2', spaceKey: 'LO', email: 'fu@b.example', status: 'primo contatto inviato', threadIds: [], nextSendAt: due[fieldMap.nextSendAt]! },
      ],
      T0,
      h.drafts,
    );

    let t = T0;
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await h.loop.tick(t);
      expect(r.sent).toHaveLength(1);
      order.push(r.sent[0]!.kind);
      t = t.plus({ minutes: 3 });
    }
    expect(order).toEqual(['reply', 'followup1', 'first']);
    expect(h.jira.status('LO-3')).toBe('in conversazione');
    expect(h.jira.status('LO-2')).toBe('follow-up 1');
  });

  it('clears the draft source after a reply is sent, and a failure there only warns', async () => {
    const h = harness();
    h.jira.addLead('LO-3', 'reply@c.example', 'da approvare');
    const draft: ApprovedDraft = {
      id: 'd1',
      spaceKey: 'LO',
      issueKey: 'LO-3',
      mailbox: 'sales@acme.example',
      subject: 'Re: Offerta',
      body: 'Grazie della risposta.',
      inReplyTo: '<abc@c.example>',
      references: [],
      createdAt: '2026-12-01T08:00:00.000Z',
    };
    h.drafts.push(draft);
    h.db.insert(leadsCache).values({ issueKey: 'LO-3', spaceKey: 'LO', email: 'reply@c.example', updatedAt: 'x' }).run();
    rebuildQueue(h.db, [], T0, h.drafts);
    h.markSent.mockRejectedValueOnce(new Error('jira down'));
    const r = await h.loop.tick(T0);
    expect(r.sent).toHaveLength(1);
    expect(h.markSent).toHaveBeenCalledWith(expect.objectContaining({ issueKey: 'LO-3' }), r.sent[0]!.messageId);
    expect(r.warnings.some((w) => w.includes('clearing the sent draft failed'))).toBe(true);
    expect(h.jira.status('LO-3')).toBe('in conversazione');
  });

  describe('the approval is bound to the draft version', () => {
    const queued = (h: Harness): ApprovedDraft => {
      h.jira.addLead('LO-3', 'reply@c.example', 'da approvare');
      const draft: ApprovedDraft = {
        id: 'LO-3',
        spaceKey: 'LO',
        issueKey: 'LO-3',
        mailbox: 'sales@acme.example',
        subject: 'Re: Offerta',
        body: 'Testo approvato v1.',
        inReplyTo: '<abc@c.example>',
        references: [],
        createdAt: '2026-12-01T08:00:00.000Z',
      };
      h.drafts.push(draft);
      h.db.insert(leadsCache).values({ issueKey: 'LO-3', spaceKey: 'LO', email: 'reply@c.example', outreachStatus: 'da approvare', updatedAt: 'x' }).run();
      rebuildQueue(h.db, [], T0, h.drafts);
      return draft;
    };

    it('a draft edited after its approval (approval withdrawn) is not sent and its queue row is cancelled', async () => {
      const h = harness();
      const draft = queued(h);
      h.stored.set('LO-3', { ...draft, body: 'Testo corretto v2.', approved: false, createdAt: '2026-12-01T09:00:00.000Z' });
      const r = await h.loop.tick(T0);
      expect(r.sent).toHaveLength(0);
      expect(h.smtp.send).not.toHaveBeenCalled();
      expect(r.skipped.some((s) => s.reason.startsWith('draft-changed'))).toBe(true);
      expect(pending(h, 'LO-3')?.state).toBe('cancelled');
      expect(h.db.select().from(sendLog).all()).toHaveLength(0);
    });

    it('a newer draft stored after the approval (a new reply arrived) is not sent', async () => {
      const h = harness();
      const draft = queued(h);
      h.stored.set('LO-3', { ...draft, body: 'Bozza della seconda risposta.', approved: false, createdAt: '2026-12-01T09:30:00.000Z' });
      const r = await h.loop.tick(T0);
      expect(h.smtp.send).not.toHaveBeenCalled();
      expect(pending(h, 'LO-3')?.state).toBe('cancelled');
      expect(r.sent).toHaveLength(0);
    });

    it('a draft that disappeared from Jira is not sent', async () => {
      const h = harness();
      queued(h);
      h.stored.set('LO-3', null);
      await h.loop.tick(T0);
      expect(h.smtp.send).not.toHaveBeenCalled();
      expect(pending(h, 'LO-3')?.state).toBe('cancelled');
    });

    it('sends the text read from Jira right before the claim, not the queued snapshot', async () => {
      const h = harness();
      const draft = queued(h);
      h.stored.set('LO-3', { ...draft, body: 'Testo in Jira.', approved: true });
      const r = await h.loop.tick(T0);
      expect(r.sent).toHaveLength(1);
      const parsed = await simpleParser((h.smtp.send.mock.calls[0] as unknown[])[2] as Buffer);
      expect(parsed.text).toContain('Testo in Jira.');
      expect(parsed.text).not.toContain('Testo approvato v1.');
    });
  });

  it('does not call markSent for first contacts', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'first@a.example', 'da contattare');
    await h.loop.tick(T0);
    expect(h.markSent).not.toHaveBeenCalled();
  });

  it('follow-up 2 schedules the close at +5 business days, and the close sends nothing', async () => {
    const h = harness();
    const due = { [fieldMap.nextSendAt]: T0.minus({ hours: 1 }).toUTC().toISO()! };
    enqueue(h, 'LO', 1, 'x@a.example', 'follow-up 1', due);
    const r = await h.loop.tick(T0);
    expect(r.sent[0]?.kind).toBe('followup2');
    expect(h.jira.status('LO-1')).toBe('follow-up 2');
    expect(h.jira.field('LO-1', fieldMap.nextSendAt)).toBe(DateTime.fromISO('2026-12-09T10:00:00', ROME).toUTC().toISO());

    // five business days later the schedule closes the sequence
    const later = DateTime.fromISO('2026-12-09T10:00:00', ROME);
    rebuildQueue(h.db, [{ issueKey: 'LO-1', spaceKey: 'LO', email: 'x@a.example', status: 'follow-up 2', threadIds: [], nextSendAt: h.jira.field('LO-1', fieldMap.nextSendAt) as string }], T0);
    h.smtp.send.mockClear();
    const r2 = await h.loop.tick(later);
    expect(r2.closed).toEqual(['LO-1']);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(h.jira.status('LO-1')).toBe('nessuna risposta');
  });
});

describe('SendLoop.tick: gates', () => {
  it('does not send outside the window', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    for (const iso of ['2026-12-01T08:59:00', '2026-12-01T13:00:00', '2026-12-01T17:30:00', '2026-12-05T10:00:00']) {
      const r = await h.loop.tick(DateTime.fromISO(iso, ROME));
      expect(r.sent, iso).toHaveLength(0);
    }
    expect(h.smtp.send).not.toHaveBeenCalled();
  });

  it('does not send when sentToday has reached the allowance', async () => {
    const h = harness(); // first-use today: warm-up week 0 = 5 per day
    for (let i = 0; i < 5; i++) {
      h.db
        .insert(sendLog)
        .values({ mailbox: 'sales@acme.example', spaceKey: 'LO', issueKey: `LO-9${i}`, recipient: `old${i}@z.example`, messageId: `<m${i}@x>`, kind: 'first', sentAt: T0.minus({ hours: 1 }).toUTC().toISO()!, result: 'sent' })
        .run();
    }
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    const r = await h.loop.tick(T0);
    expect(r.sent).toHaveLength(0);
    expect(h.smtp.send).not.toHaveBeenCalled();
  });

  it('respects the random gap since the last send of the mailbox', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    enqueue(h, 'LO', 2, 'b@b.example', 'da contattare');
    expect((await h.loop.tick(T0)).sent).toHaveLength(1);
    expect((await h.loop.tick(T0.plus({ seconds: 60 }))).sent).toHaveLength(0);
    expect((await h.loop.tick(T0.plus({ seconds: 90 }))).sent).toHaveLength(1);
  });

  it('does not send from a blocked mailbox or without a valid lease', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.blocked.add('sales@acme.example');
    expect((await h.loop.tick(T0)).sent).toHaveLength(0);
    h.blocked.clear();
    h.leaseHolder.current = 'machine-b';
    expect((await h.loop.tick(T0)).sent).toHaveLength(0);
    h.leaseHolder.current = null;
    expect((await h.loop.tick(T0)).sent).toHaveLength(0);
    expect(h.smtp.send).not.toHaveBeenCalled();
  });

  it('does not send for a space paused in the shared configuration, nor from a paused mailbox', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.cfgs.LO!.paused = true;
    expect((await h.loop.tick(T0)).sent).toHaveLength(0);
    h.cfgs.LO!.paused = false;
    h.pausedMailboxes.add('sales@acme.example');
    const r = await h.loop.tick(T0);
    expect(r.sent).toHaveLength(0);
    expect(r.skipped.some((s) => s.reason === 'mailbox-paused')).toBe(true);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(pending(h, 'LO-1')?.state).toBe('pending'); // paused, not dropped
    h.pausedMailboxes.clear();
    expect((await h.loop.tick(T0)).sent).toHaveLength(1);
  });
});

describe('SendLoop.tick: at most once', () => {
  it('a lease lost while claiming in Jira sends nothing and puts the lead back', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare', { [fieldMap.threadIds]: '<old@a.example>' });
    h.jira.failUpdate = (fields) => {
      // Another PC takes over the space while this one writes "invio in corso".
      if ((fields[fieldMap.outreachStatus] as { value?: string } | undefined)?.value === 'invio in corso') h.leaseHolder.current = 'machine-b';
      return false;
    };
    const r = await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(r.skipped[0]?.reason).toBe('lease-lost');
    expect(h.db.select().from(sendLog).all()).toEqual([]);
    expect(h.jira.status('LO-1')).toBe('da contattare');
    expect(h.jira.field('LO-1', fieldMap.threadIds)).toBe('<old@a.example>');
    expect(pending(h, 'LO-1')?.state).toBe('pending');
  });

  it('never calls SMTP when the claim write fails', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.jira.failUpdate = (f) => (f[fieldMap.outreachStatus] as { value?: string })?.value === 'invio in corso';

    const r = await h.loop.tick(T0);

    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(r.sent).toHaveLength(0);
    expect(r.skipped[0]?.reason).toMatch(/^claim-failed/);
    expect(h.db.select().from(sendLog).all()).toHaveLength(0);
    expect(h.jira.status('LO-1')).toBe('da contattare');
    // retried later, not lost
    const item = pending(h, 'LO-1')!;
    expect(item.state).toBe('pending');
    expect(item.dueAt > T0.toUTC().toISO()!).toBe(true);
  });

  it('sets richiede attenzione when SMTP fails after the claim, and does not retry', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.smtp.send.mockRejectedValueOnce(new Error('connection reset'));

    const r = await h.loop.tick(T0);

    expect(r.sent).toHaveLength(0);
    expect(h.jira.status('LO-1')).toBe('richiede attenzione');
    expect(JSON.stringify(h.jira.comments[0]?.body)).toContain('invio non confermato: controllare Inviati');
    expect(h.db.select().from(sendLog).all()[0]?.result).toBe('failed');
    expect(pending(h, 'LO-1')?.state).toBe('done');
    expect(h.appendToSent).not.toHaveBeenCalled();

    await h.loop.tick(T0.plus({ minutes: 10 }));
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
  });

  it('keeps a short SMTP error text in the skip reason and the Jira note, never the password', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    const b64 = Buffer.from('pw').toString('base64');
    h.smtp.send.mockRejectedValueOnce(new Error(`535 5.7.8 Authentication failed for user with pw (AUTH PLAIN ${b64}) ` + 'x'.repeat(500)));
    const r = await h.loop.tick(T0);
    const reason = r.skipped[0]!.reason;
    expect(reason).toMatch(/^smtp-failed: 535 5\.7\.8 Authentication failed/);
    expect(reason.length).toBeLessThan(260);
    const note = JSON.stringify(h.jira.comments[0]?.body);
    expect(note).toContain('invio non confermato: controllare Inviati');
    expect(note).toContain('535 5.7.8 Authentication failed');
    for (const text of [reason, note]) {
      expect(text).not.toMatch(/\bpw\b/);
      expect(text).not.toContain(b64);
    }
  });

  it('keeps the send recorded when copying to Sent or the Jira follow-up writes fail', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.appendToSent.mockRejectedValueOnce(new Error('imap down'));
    h.jira.failUpdate = (f) => (f[fieldMap.outreachStatus] as { value?: string })?.value === 'primo contatto inviato';

    const r = await h.loop.tick(T0);

    expect(r.sent).toHaveLength(1);
    expect(r.warnings.join('\n')).toMatch(/copy to Sent failed/);
    expect(r.warnings.join('\n')).toMatch(/status update failed/);
    expect(h.db.select().from(sendLog).all()[0]?.result).toBe('sent');
    expect(h.jira.status('LO-1')).toBe('invio in corso');
  });

  it('skips a lead whose Jira state changed since planning', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.jira.addLead('LO-1', 'a@a.example', 'in conversazione');
    const r = await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(r.skipped[0]?.reason).toMatch(/^status-changed/);
    expect(pending(h, 'LO-1')?.state).toBe('cancelled');
  });

  it('a first contact to an issue with no status in Jira needs the contact filter', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.jira.issues.get('LO-1')![fieldMap.outreachStatus] = null;
    const r = await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(r.skipped[0]?.reason).toBe('not-marked');
    expect(pending(h, 'LO-1')?.state).toBe('cancelled');
  });

  it('a first contact to an issue with no status is sent when the contact filter matches it', async () => {
    const h = harness();
    h.cfgs.LO!.contactJql = 'labels = invia';
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    enqueue(h, 'LO', 2, 'b@b.example', 'da contattare');
    h.jira.issues.get('LO-1')![fieldMap.outreachStatus] = null;
    h.jira.issues.get('LO-2')![fieldMap.outreachStatus] = null;
    h.jira.contactMatches.add('LO-1');
    await h.loop.tick(T0);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
    expect(h.jira.searchLog).toContain('project = "LO" AND key = "LO-1" AND (labels = invia)');
    const r = await h.loop.tick(T0.plus({ minutes: 10 }));
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
    expect(r.skipped.find((s) => s.issueKey === 'LO-2')?.reason).toBe('not-marked');
  });

  it('skips a lead excluded between planning and sending', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.exclusions.push({ address: 'A@a.example', reason: 'unsubscribe', at: T0.toUTC().toISO()! });
    const r = await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(r.sent).toHaveLength(0);
    expect(pending(h, 'LO-1')?.state).toBe('cancelled');
    expect(h.jira.status('LO-1')).toBe('richiede attenzione');
    expect(JSON.stringify(h.jira.comments[0]?.body)).toContain('destinatario non valido: excluded');
  });
});

describe('SendLoop.tick: recipient checks and postponements', () => {
  it('invalid recipient (no MX): richiede attenzione with the reason, no send', async () => {
    const h = harness({ mx: 'none' });
    enqueue(h, 'LO', 1, 'a@nomx.example', 'da contattare');
    await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(h.jira.status('LO-1')).toBe('richiede attenzione');
    expect(JSON.stringify(h.jira.comments[0]?.body)).toContain('destinatario non valido: no-mx');
  });

  it('role address is refused when skipRoleAddresses is on', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'info@a.example', 'da contattare');
    await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(JSON.stringify(h.jira.comments[0]?.body)).toContain('destinatario non valido: role');
  });

  it('unverified recipient (transient DNS): postponed 1 hour, status untouched', async () => {
    const h = harness({ mx: 'dns-error' });
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(h.jira.status('LO-1')).toBe('da contattare');
    expect(pending(h, 'LO-1')?.dueAt).toBe(T0.plus({ hours: 1 }).toUTC().toISO());
  });

  it.each<[string, (h: Harness) => unknown]>([
    [
      'no eligible template (the only one went to this domain)',
      (h: Harness) => {
        const only = template('first');
        h.templates.pick = () => [only];
        h.db
          .insert(sendLog)
          .values({ mailbox: 'sales@acme.example', spaceKey: 'LO', issueKey: 'LO-90', recipient: 'zed@a.example', messageId: '<z@x>', kind: 'first', templateId: only.id, sentAt: T0.minus({ days: 1 }).toUTC().toISO()!, result: 'sent' })
          .run();
      },
    ],
    ['language not ready', (h: Harness) => h.languageReady.mockResolvedValue(false)],
  ])('%s: postponed to the next business day window, status untouched', async (_name, arrange) => {
    const h = harness();
    arrange(h);
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    await h.loop.tick(T0);
    expect(h.smtp.send).not.toHaveBeenCalled();
    expect(h.jira.status('LO-1')).toBe('da contattare');
    expect(pending(h, 'LO-1')?.dueAt).toBe(DateTime.fromISO('2026-12-02T09:00:00', ROME).toUTC().toISO());
  });

  it('same recipient in two spaces: the second send of the day is postponed to tomorrow', async () => {
    const h = harness({ spaces: { LO: 'sales@acme.example', LP: 'info@beta.example' } });
    enqueue(h, 'LO', 1, 'dup@client.example', 'da contattare');
    h.jira.addLead('LP-1', 'dup@client.example', 'da contattare');
    rebuildQueue(h.db, [{ issueKey: 'LP-1', spaceKey: 'LP', email: 'dup@client.example', status: 'da contattare', threadIds: [] }], T0);

    const r = await h.loop.tick(T0);

    expect(r.sent).toHaveLength(1);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
    expect(h.jira.status('LP-1')).toBe('da contattare');
    expect(pending(h, 'LP-1')?.dueAt).toBe(DateTime.fromISO('2026-12-02T09:00:00', ROME).toUTC().toISO());
    expect(r.skipped.some((s) => s.reason === 'recipient-already-contacted-today')).toBe(true);
  });
});

describe('SendLoop.tick: same recipient earlier today', () => {
  const sentToday = (h: Harness, recipient: string) =>
    h.db
      .insert(sendLog)
      .values({ mailbox: 'sales@acme.example', spaceKey: 'LO', issueKey: 'LO-9', recipient, messageId: '<lo.x@acme.example>', kind: 'first', templateId: null, sentAt: T0.minus({ minutes: 30 }).toUTC().toISO()!, result: 'sent' })
      .run();

  it('an approved reply to a recipient emailed earlier today is sent; a first contact to the same address is still deferred', async () => {
    const h = harness();
    sentToday(h, 'same@client.example');
    h.jira.addLead('LO-3', 'same@client.example', 'da approvare');
    h.drafts.push({ id: 'd1', spaceKey: 'LO', issueKey: 'LO-3', mailbox: 'sales@acme.example', subject: 'Re: Offerta', body: 'Grazie.', inReplyTo: '<abc@client.example>', references: [], createdAt: '2026-12-01T08:00:00.000Z' });
    h.db.insert(leadsCache).values({ issueKey: 'LO-3', spaceKey: 'LO', email: 'same@client.example', outreachStatus: 'da approvare', updatedAt: 'x' }).run();
    rebuildQueue(h.db, [], T0, h.drafts);

    const reply = await h.loop.tick(T0);
    expect(reply.sent.map((s) => s.kind)).toEqual(['reply']);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);

    // A first contact to an address emailed today (the reply counts too) is postponed to tomorrow.
    enqueue(h, 'LO', 4, 'same@client.example', 'da contattare');
    const first = await h.loop.tick(T0.plus({ minutes: 10 }));
    expect(first.sent).toHaveLength(0);
    expect(first.skipped.some((s) => s.reason === 'recipient-already-contacted-today')).toBe(true);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
  });
});

describe('Restart after days with the app closed', () => {
  it('30 overdue follow-ups: on the first day at most the allowance is sent', async () => {
    const h = harness(); // warm-up week 0: allowance 5
    const stale = T0.minus({ days: 5 }).toUTC().toISO()!;
    const leads: Lead[] = [];
    for (let i = 1; i <= 30; i++) {
      const email = `lead${i}@dom${i}.example`;
      h.jira.addLead(`LO-${i}`, email, 'primo contatto inviato', { [fieldMap.nextSendAt]: stale });
      leads.push({ issueKey: `LO-${i}`, spaceKey: 'LO', email, status: 'primo contatto inviato', threadIds: [], nextSendAt: stale });
    }
    const start = DateTime.fromISO('2026-12-01T08:00:00', ROME);
    rebuildQueue(h.db, leads, start);
    expect(h.db.select().from(queue).all().every((q) => q.dueAt === start.toUTC().toISO())).toBe(true);

    let sent = 0;
    for (let t = start; t < start.plus({ hours: 10 }); t = t.plus({ seconds: 30 })) {
      sent += (await h.loop.tick(t)).sent.length;
    }
    expect(sent).toBe(5);
    expect(h.smtp.send).toHaveBeenCalledTimes(5);
    expect(h.db.select().from(queue).all().filter((q) => q.state === 'pending')).toHaveLength(25);
  });
});

describe('re-entrancy', () => {
  it('overlapping ticks do not double-send', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    const [r1, r2] = await Promise.all([h.loop.tick(T0), h.loop.tick(T0)]);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
    expect([r1.busy, r2.busy].filter(Boolean)).toHaveLength(1);
    expect(r1.sent.length + r2.sent.length).toBe(1);
  });

  it('rebuild and tick exclude each other', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    const [n, r] = await Promise.all([h.loop.rebuild(T0), h.loop.tick(T0)]);
    expect(n).toBe(1);
    expect(r.busy).toBe(true);
    expect(h.smtp.send).not.toHaveBeenCalled();
  });
});

describe('content deferrals', () => {
  /** Ticks at the time the item is due, `days` times. */
  async function tickDue(h: Harness, key: string, days: number): Promise<DateTime> {
    let at = T0;
    for (let i = 0; i < days; i++) {
      const due = pending(h, key)!;
      if (due.state !== 'pending') break;
      at = DateTime.fromISO(due.dueAt).setZone(ROME.zone);
      await h.loop.tick(at);
    }
    return at;
  }

  it('after 5 days in a row without a usable template the lead goes to a person with a note', async () => {
    const h = harness();
    h.templates.pick = () => [];
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    const fourth = await tickDue(h, 'LO-1', 4);
    expect(pending(h, 'LO-1')?.state).toBe('pending');
    expect(h.jira.status('LO-1')).toBe('da contattare');
    // Another deferral on the same day does not count as another day.
    const later = fourth.plus({ hours: 1 });
    h.db.update(queue).set({ dueAt: later.toUTC().toISO()! }).where(eq(queue.issueKey, 'LO-1')).run();
    await h.loop.tick(later);
    expect(h.jira.status('LO-1')).toBe('da contattare');
    await tickDue(h, 'LO-1', 1);
    expect(h.jira.status('LO-1')).toBe('richiede attenzione');
    expect(pending(h, 'LO-1')?.state).toBe('cancelled');
    expect(JSON.stringify(h.jira.comments.at(-1)?.body)).toContain('no-template');
    expect(h.smtp.send).not.toHaveBeenCalled();
  });

  it('a send resets the count', async () => {
    const h = harness();
    const pick = h.templates.pick;
    h.templates.pick = () => [];
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    await tickDue(h, 'LO-1', 4);
    h.templates.pick = pick;
    await tickDue(h, 'LO-1', 1);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
    expect(h.db.select().from(deferStreaks).all()).toEqual([]);
  });
});

describe('rebuild requested during a tick', () => {
  it('runs right after the tick, so a lead added meanwhile is queued', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.smtp.send.mockImplementationOnce(async () => {
      await gate;
    });
    const tick = h.loop.tick(T0);
    await vi.waitFor(() => expect(h.smtp.send).toHaveBeenCalled());
    // Meanwhile a sync brings a new lead and asks for a rebuild.
    h.jira.addLead('LO-2', 'b@b.example', 'da contattare');
    h.db.insert(leadsCache).values({ issueKey: 'LO-2', spaceKey: 'LO', email: 'b@b.example', outreachStatus: 'da contattare', updatedAt: T0.toUTC().toISO()! }).run();
    const rebuilt = h.loop.rebuild(T0);
    release();
    await tick;
    expect(await rebuilt).toBeGreaterThan(0);
    expect(pending(h, 'LO-2')?.state).toBe('pending');
  });
});

describe('finalization after a send', () => {
  it('retries step 8 on the next tick without a second SMTP call or a duplicate comment', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    let failing = true;
    h.jira.failUpdate = (f) => failing && (f[fieldMap.outreachStatus] as { value?: string })?.value === 'primo contatto inviato';

    const r1 = await h.loop.tick(T0);
    expect(r1.sent).toHaveLength(1);
    expect(h.jira.status('LO-1')).toBe('invio in corso');

    // still failing: keeps retrying, still no second send
    const r2 = await h.loop.tick(T0.plus({ minutes: 5 }));
    expect(r2.finalized).toEqual([]);
    failing = false;
    const r3 = await h.loop.tick(T0.plus({ minutes: 10 }));

    expect(r3.finalized).toEqual(['LO-1']);
    expect(h.smtp.send).toHaveBeenCalledTimes(1);
    expect(h.jira.status('LO-1')).toBe('primo contatto inviato');
    expect(h.jira.field('LO-1', fieldMap.nextSendAt)).toBe(planFollowUp(T0, 1, [4, 9]).toUTC().toISO());
    expect(h.jira.comments).toHaveLength(1);
    // finalized: no more retries
    expect((await h.loop.tick(T0.plus({ minutes: 20 }))).finalized).toEqual([]);
  });

  it('logs the activity during finalization when the comment failed on the send tick', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    const add = h.jira.addComment.bind(h.jira);
    let commentFails = true;
    h.jira.addComment = async (k, b) => {
      if (commentFails) throw new Error('boom');
      return add(k, b);
    };
    h.jira.failUpdate = (f) => (f[fieldMap.outreachStatus] as { value?: string })?.value === 'primo contatto inviato' && commentFails;
    await h.loop.tick(T0);
    commentFails = false;
    await h.loop.tick(T0.plus({ minutes: 5 }));
    expect(h.jira.comments).toHaveLength(1);
    expect(JSON.stringify(h.jira.comments[0]?.body)).toContain('Oggetto first');
    expect(h.jira.status('LO-1')).toBe('primo contatto inviato');
  });
});

describe('hand-over: PC B starts after PC A sent today (send history rebuilt from Jira)', () => {
  /** What PC A left in Jira: the lead and the activity entry of the email it sent at `at`. */
  async function sentByA(h: Harness, n: number, email: string, at: DateTime, status: OutreachStatus = 'primo contatto inviato') {
    const key = `LO-${n}`;
    h.jira.addLead(key, email, status);
    await logActivity(h.jira.asClient(), key, { direction: 'out', at: at.toUTC().toISO()!, subject: 'Offerta', body: 'Testo', messageId: `<lo.a${n}@acme.example>` });
  }
  const importAll = (h: Harness, now = T0) => importSentActivity(h.jira.asClient(), h.cfgs.LO!, h.db, now);

  it('respects the daily allowance already used by PC A', async () => {
    const h = harness(); // warm-up week 0: allowance 5
    for (let i = 1; i <= 5; i++) await sentByA(h, i, `a${i}@dom${i}.example`, T0.minus({ minutes: 60 - i * 10 }));
    expect(await importAll(h)).toBe(5);
    enqueue(h, 'LO', 10, 'b@other.example', 'da contattare');
    let sent = 0;
    for (let t = T0; t < T0.plus({ hours: 2 }); t = t.plus({ minutes: 1 })) sent += (await h.loop.tick(t)).sent.length;
    expect(sent).toBe(0);
    expect(h.smtp.send).not.toHaveBeenCalled();
  });

  it('respects the gap after the last send of PC A and the one-email-per-address-per-day rule', async () => {
    const h = harness();
    await sentByA(h, 1, 'same@client.example', T0.minus({ seconds: 30 }));
    await importAll(h);
    enqueue(h, 'LO', 2, 'same@client.example', 'da contattare');
    enqueue(h, 'LO', 3, 'other@client2.example', 'da contattare');

    expect((await h.loop.tick(T0)).sent).toHaveLength(0); // 30 s after A's send: the 90 s gap holds
    const later = await h.loop.tick(T0.plus({ minutes: 5 }));
    expect(later.skipped.some((s) => s.issueKey === 'LO-2' && s.reason === 'recipient-already-contacted-today')).toBe(true);
    expect(later.sent.map((s) => s.issueKey)).toEqual(['LO-3']);
  });

  it('is idempotent, never duplicates a send this PC logged itself, and skips notes and old entries', async () => {
    const h = harness();
    enqueue(h, 'LO', 1, 'mine@client.example', 'da contattare');
    const mine = (await h.loop.tick(T0)).sent[0]!; // logged locally as `sent` and in Jira
    await sentByA(h, 2, 'b@client.example', T0.minus({ hours: 1 }));
    await sentByA(h, 3, 'c@client.example', T0.minus({ days: 8 })); // older than 7 days
    await logActivity(h.jira.asClient(), 'LO-2', { direction: 'out', at: T0.toUTC().toISO()!, subject: 'n', body: 'n', messageId: '<lo.note@acme.example>', note: 'invio non confermato: controllare Inviati' });

    expect(await importAll(h, T0.plus({ minutes: 1 }))).toBe(1);
    expect(await importAll(h, T0.plus({ minutes: 1 }))).toBe(0);
    const rows = h.db.select().from(sendLog).all();
    expect(rows.map((r) => [r.messageId, r.result]).sort()).toEqual([
      ['<lo.a2@acme.example>', 'foreign'],
      [mine.messageId, 'sent'],
    ].sort());
    expect(rows.find((r) => r.result === 'foreign')).toMatchObject({ mailbox: 'sales@acme.example', recipient: 'b@client.example', issueKey: 'LO-2' });
    // A foreign send counts for the bounce rate like a local one.
    expect(bounceRate(h.db, 'sales@acme.example', T0.plus({ minutes: 1 }).toJSDate()).sent7d).toBe(2);
  });

  it('a foreign row is never finalized or recovered as if this PC had sent it', async () => {
    const h = harness();
    h.jira.addLead('LO-1', 'a@a.example', 'invio in corso', { [fieldMap.threadIds]: '<lo.a1@acme.example>' });
    await logActivity(h.jira.asClient(), 'LO-1', { direction: 'out', at: T0.minus({ minutes: 5 }).toUTC().toISO()!, subject: 'Offerta', body: 'Testo', messageId: '<lo.a1@acme.example>' });
    await importAll(h);
    h.db.insert(leadsCache).values({ issueKey: 'LO-1', spaceKey: 'LO', email: 'a@a.example', outreachStatus: 'invio in corso', updatedAt: 'x' }).run();
    const r = await h.loop.tick(T0);
    expect(r.finalized).toEqual([]);
    expect(await recoverClaims(h.jira.asClient(), h.cfgs.LO!, h.db, T0)).toEqual(['LO-1']);
    expect(h.jira.status('LO-1')).toBe('richiede attenzione'); // a person checks; nothing is guessed
  });
});

describe('SendLoop.rebuild', () => {
  it('rebuilds the queue from the lead cache and the approved drafts', async () => {
    const h = harness();
    h.db.insert(leadsCache).values({ issueKey: 'LO-1', spaceKey: 'LO', email: 'a@a.example', outreachStatus: 'da contattare', updatedAt: 'x' }).run();
    h.drafts.push({ id: 'd', spaceKey: 'LO', issueKey: 'LO-2', mailbox: 'sales@acme.example', subject: 's', body: 'b', inReplyTo: '<r@x>', references: [], createdAt: '2026-12-01T08:00:00.000Z' });
    expect(await h.loop.rebuild(T0)).toBe(2);
    expect(h.db.select().from(queue).all().map((q) => q.kind).sort()).toEqual(['first', 'reply']);
  });
});

describe('recoverClaims', () => {
  it('finalizes instead of flagging when send_log says the claimed message was sent', async () => {
    const h = harness();
    h.jira.addLead('LO-1', 'a@a.example', 'invio in corso', { [fieldMap.threadIds]: '<lo.sent@a.example>' });
    h.db
      .insert(sendLog)
      .values({ mailbox: 'sales@acme.example', spaceKey: 'LO', issueKey: 'LO-1', recipient: 'a@a.example', messageId: '<lo.sent@a.example>', kind: 'first', sentAt: T0.toUTC().toISO()!, result: 'sent' })
      .run();
    await recoverClaims(h.jira.asClient(), h.cfgs.LO!, h.db, T0);
    expect(h.jira.status('LO-1')).toBe('primo contatto inviato');
    expect(h.jira.field('LO-1', fieldMap.nextSendAt)).toBe(planFollowUp(T0, 1, [4, 9]).toUTC().toISO());
  });

  it('a lead that cannot be recovered does not stop the others, and is reported', async () => {
    const h = harness();
    h.jira.addLead('LO-1', 'a@a.example', 'invio in corso', { [fieldMap.threadIds]: '<lo.x@a.example>' });
    h.jira.addLead('LO-2', 'b@b.example', 'invio in corso', { [fieldMap.threadIds]: '<lo.y@b.example>' });
    const update = h.jira.updateFields.bind(h.jira);
    h.jira.updateFields = async (key, fields) => {
      if (key === 'LO-1') throw new Error('issue locked');
      return update(key, fields);
    };
    const failures: [string, string][] = [];
    const touched = await recoverClaims(h.jira.asClient(), h.cfgs.LO!, h.db, T0, undefined, (issueKey, err) => failures.push([issueKey, (err as Error).message]));
    expect(touched).toEqual(['LO-2']);
    expect(h.jira.status('LO-2')).toBe('richiede attenzione');
    expect(failures).toEqual([['LO-1', 'issue locked']]);
  });

  it('moves leads left in "invio in corso" to richiede attenzione', async () => {
    const h = harness();
    h.jira.addLead('LO-1', 'a@a.example', 'invio in corso', { [fieldMap.threadIds]: '<lo.x@a.example>' });
    h.jira.addLead('LO-2', 'b@b.example', 'primo contatto inviato');
    const touched = await recoverClaims(h.jira.asClient(), h.cfgs.LO!, h.db, T0);
    expect(touched).toEqual(['LO-1']);
    expect(h.jira.status('LO-1')).toBe('richiede attenzione');
    expect(h.jira.status('LO-2')).toBe('primo contatto inviato');
    expect(JSON.stringify(h.jira.comments[0]?.body)).toContain('invio non confermato: controllare Inviati');
  });
});

describe('SendLoop events', () => {
  const recorder = () => {
    const list: AppEvent[] = [];
    return { list, emit: (e: AppEvent) => void list.push(e) };
  };

  it('flagging a lead after an SMTP failure emits conversation.needs_attention, once', async () => {
    const events = recorder();
    const h = harness({ events });
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    h.smtp.send.mockRejectedValueOnce(new Error('connection reset'));
    await h.loop.tick(T0);
    await h.loop.tick(T0.plus({ minutes: 10 }));
    expect(events.list).toEqual([{ type: 'conversation.needs_attention', spaceKey: 'LO', issueKey: 'LO-1', data: { status: 'richiede attenzione' } }]);
  });

  it('an invalid recipient emits conversation.needs_attention', async () => {
    const events = recorder();
    const h = harness({ mx: 'none', events });
    enqueue(h, 'LO', 1, 'a@nomx.example', 'da contattare');
    await h.loop.tick(T0);
    expect(events.list.map((e) => [e.type, e.issueKey])).toEqual([['conversation.needs_attention', 'LO-1']]);
  });

  it('a normal send emits nothing', async () => {
    const events = recorder();
    const h = harness({ events });
    enqueue(h, 'LO', 1, 'a@a.example', 'da contattare');
    await h.loop.tick(T0);
    expect(events.list).toEqual([]);
  });

  it('recoverClaims emits conversation.needs_attention for each flagged lead and nothing for a finalized one', async () => {
    const events = recorder();
    const h = harness();
    h.jira.addLead('LO-1', 'a@a.example', 'invio in corso', { [fieldMap.threadIds]: '<lo.x@a.example>' });
    h.jira.addLead('LO-2', 'b@b.example', 'invio in corso', { [fieldMap.threadIds]: '<lo.sent@b.example>' });
    h.db
      .insert(sendLog)
      .values({ mailbox: 'sales@acme.example', spaceKey: 'LO', issueKey: 'LO-2', recipient: 'b@b.example', messageId: '<lo.sent@b.example>', kind: 'first', sentAt: T0.toUTC().toISO()!, result: 'sent' })
      .run();
    await recoverClaims(h.jira.asClient(), h.cfgs.LO!, h.db, T0, events);
    expect(events.list.map((e) => [e.type, e.issueKey])).toEqual([['conversation.needs_attention', 'LO-1']]);
  });
});
