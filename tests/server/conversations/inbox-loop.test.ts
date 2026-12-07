import { readFileSync } from 'node:fs';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { DateTime } from 'luxon';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZodType } from 'zod';
import { createDraftSource, readDraft, approveDraft, discardDraft, saveDraft } from '../../../src/server/conversations/drafts.js';
import { InboxLoop, type InboxImap, type InboxLoopDeps } from '../../../src/server/conversations/inbox-loop.js';
import { inboundLog, inboundRetry, leadsCache, mailboxState, queue, sendLog } from '../../../src/server/db/schema.js';
import { openDb, type Db } from '../../../src/server/db/index.js';
import { EventBus, listEventsSince, type AppEvent } from '../../../src/server/events/bus.js';
import { JiraClient } from '../../../src/server/jira/client.js';
import { readExclusions } from '../../../src/server/jira/space-config.js';
import { logActivity } from '../../../src/server/jira/activity.js';
import { spaceConfigSchema, type SpaceConfig } from '../../../src/shared/schemas.js';
import type { AiLike } from '../../../src/server/ai/template-gen.js';
import { createFakeJira } from '../../helpers/fake-jira.js';

const BASE = 'https://example.atlassian.net';
const server = setupServer();
let fake = createFakeJira(BASE);
const client = new JiraClient(BASE, 'me@example.com', 'secret-token');

const fixture = (name: string): Buffer => readFileSync(new URL(`../../fixtures/mail/${name}`, import.meta.url));
const LONG = 'Mi interessa molto la vostra offerta, grazie mille per averci scritto, vorremmo capire meglio i dettagli del servizio e dei tempi.';
const SIGNED = 'Grazie, restiamo a disposizione.' + String.fromCharCode(10, 10) + 'Sales Acme' + String.fromCharCode(10) + 'Acme';
const OUR_ID = '<lo.abcdefghijklmnopqrstuvwxyz@example.com>';
const MAILBOX = 'sender@example.com';
const NOW = DateTime.fromISO('2026-12-07T10:00:00', { zone: 'Europe/Rome' });
const fieldMap = {
  email: 'customfield_1',
  outreachStatus: 'customfield_8',
  nextSendAt: 'customfield_9',
  threadIds: 'customfield_10',
  draftState: 'customfield_11',
};

const cfg = (autoMode: boolean): SpaceConfig =>
  spaceConfigSchema.parse({ spaceKey: 'LO', company: 'Acme', mailbox: MAILBOX, defaultLanguage: 'it', fieldMap, offer: 'We sell widgets.', autoMode });

/** A message answering our email, built from the plain-text fixture shape. */
function reply(opts: { id?: string; subject?: string; body: string; inReplyTo?: string; extra?: string }): Buffer {
  return Buffer.from(
    [
      'From: Mario Rossi <mario@example.it>',
      `To: ${MAILBOX}`,
      `Subject: ${opts.subject ?? 'Re: Proposta'}`,
      `Message-ID: ${opts.id ?? '<reply-1@example.it>'}`,
      `In-Reply-To: ${opts.inReplyTo ?? OUR_ID}`,
      `References: ${opts.inReplyTo ?? OUR_ID}`,
      'Date: Mon, 07 Dec 2026 12:00:00 +0100',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      ...(opts.extra ? [opts.extra] : []),
      '',
      opts.body,
      '',
    ].join('\r\n'),
  );
}

class FakeImap implements InboxImap {
  messages: { uid: number; raw: Buffer; oversized?: true }[] = [];
  validity: string | undefined = '1';
  fetchCalls: number[] = [];
  drafts: Buffer[] = [];
  deleted: number[] = [];
  startUid?: (since: Date) => Promise<number>;
  async *fetchSince(uid: number) {
    this.fetchCalls.push(uid);
    for (const m of this.messages) if (m.uid > uid) yield m;
  }
  async appendToDrafts(raw: Buffer) {
    this.drafts.push(raw);
    return 500 + this.drafts.length;
  }
  async deleteDraft(uid: number) {
    this.deleted.push(uid);
  }
  async uidValidity() {
    return this.validity;
  }
}

interface Harness {
  db: Db;
  imap: FakeImap;
  loop: InboxLoop;
  prompts: string[];
  requeue: ReturnType<typeof vi.fn>;
  onBounce: ReturnType<typeof vi.fn>;
  leaseHeld: { current: boolean };
  aiAnswer: { current: unknown | Error };
  clock: { current: DateTime };
  config: SpaceConfig;
  issue: ReturnType<typeof fake.addIssue>;
}

function harness(opts: { autoMode?: boolean; status?: string; extra?: Partial<InboxLoopDeps> } = {}): Harness {
  const db = openDb(':memory:');
  const config = cfg(opts.autoMode ?? false);
  const issue = fake.addIssue('LO', 'Lead', []);
  issue.fields = {
    [fieldMap.email]: 'mario@example.it',
    [fieldMap.outreachStatus]: { value: opts.status ?? 'primo contatto inviato' },
    [fieldMap.nextSendAt]: '2026-12-11T09:00:00.000Z',
  };
  db.insert(sendLog)
    .values({ mailbox: MAILBOX, spaceKey: 'LO', issueKey: issue.key, recipient: 'mario@example.it', messageId: OUR_ID, kind: 'first', sentAt: '2026-12-01T09:00:00.000Z', result: 'sent' })
    .run();
  db.insert(leadsCache)
    .values({ issueKey: issue.key, spaceKey: 'LO', email: 'mario@example.it', outreachStatus: opts.status ?? 'primo contatto inviato', updatedAt: '2026-12-01T00:00:00.000Z' })
    .run();
  const clock = { current: NOW };
  const imap = new FakeImap();
  const prompts: string[] = [];
  const aiAnswer: { current: unknown | Error } = { current: { classificazione: 'interessato', motivo: 'interested', bozza: 'Grazie, restiamo a disposizione.' } };
  const ai: AiLike = {
    async run<T>(prompt: string, schema: ZodType<T>): Promise<T> {
      prompts.push(prompt);
      if (aiAnswer.current instanceof Error) throw aiAnswer.current;
      return schema.parse(aiAnswer.current);
    },
  };
  const leaseHeld = { current: true };
  const requeue = vi.fn(async () => undefined);
  const onBounce = vi.fn();
  const loop = new InboxLoop({
    db,
    client,
    machineId: 'm1',
    spaces: [
      {
        cfg: config,
        lease: {
          holder: async () =>
            leaseHeld.current
              ? { machineId: 'm1', machineName: 'pc', expiresAt: '2030-01-01T00:00:00.000Z', acquiredAt: '2026-01-01T00:00:00.000Z' }
              : null,
        },
      },
    ],
    mailbox: (address) =>
      address === MAILBOX
        ? { settings: { address: MAILBOX, displayName: 'Sales Acme', smtpHost: 's', smtpPort: 465, imapHost: 'i', imapPort: 993, firstUseDate: '2026-12-01' }, imap }
        : undefined,
    ai,
    now: () => clock.current,
    requeue,
    onBounce,
    ...opts.extra,
  });
  return { db, imap, loop, prompts, requeue, onBounce, leaseHeld, aiAnswer, clock, config, issue };
}

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  fake = createFakeJira(BASE);
  server.use(
    ...fake.handlers,
    http.get(`${BASE}/rest/api/3/issue/:key`, ({ params }) => {
      const issue = fake.find(String(params.key));
      return issue ? HttpResponse.json({ key: issue.key, id: issue.id, fields: issue.fields }) : new HttpResponse(null, { status: 404 });
    }),
  );
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const status = (h: Harness): unknown => (h.issue.fields[fieldMap.outreachStatus] as { value: string }).value;
const comments = (h: Harness) => h.issue.comments.length;

describe('InboxLoop', () => {
  it('processes the same email delivered twice once', async () => {
    const h = harness();
    const raw = fixture('reply-long-quote-it.eml');
    h.imap.messages = [{ uid: 1, raw }, { uid: 2, raw }];
    await h.loop.tick();
    expect(h.prompts).toHaveLength(1);
    expect(comments(h)).toBe(1);
    expect(h.db.select().from(inboundLog).all()).toHaveLength(1);
    expect(h.imap.drafts).toHaveLength(1);
  });

  it('analyses a German reply to an Italian email with language de', async () => {
    const h = harness({ autoMode: true });
    h.imap.messages = [
      { uid: 1, raw: reply({ body: 'Vielen Dank für Ihre Nachricht. Wir haben großes Interesse an Ihrem Angebot und möchten mehr erfahren.' }) },
    ];
    await h.loop.tick();
    expect(h.prompts[0]).toContain('German');
    // No safety keywords exist for German yet: even in auto mode the draft waits for a person.
    const draft = await readDraft(client, h.issue.key);
    expect(draft).toMatchObject({ language: 'de', approved: false });
    expect(status(h)).toBe('da approvare');
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('saves the draft, copies it to Drafts, logs the reply and cancels follow-ups', async () => {
    const h = harness();
    h.db.insert(queue).values({ spaceKey: 'LO', issueKey: h.issue.key, kind: 'followup1', dueAt: '2026-12-11T09:00:00.000Z' }).run();
    h.imap.messages = [{ uid: 7, raw: fixture('reply-long-quote-it.eml') }];
    const res = await h.loop.tick();
    expect(res.processed).toEqual([{ mailbox: MAILBOX, uid: 7, kind: 'reply', issueKey: h.issue.key }]);
    expect(h.db.select().from(queue).all()[0]!.state).toBe('cancelled');
    expect(comments(h)).toBe(1);
    expect(status(h)).toBe('da approvare');
    expect(h.db.select().from(leadsCache).get()!.outreachStatus).toBe('da approvare');
    const draft = await readDraft(client, h.issue.key);
    expect(draft).toEqual({
      subject: 'Re: Proposta',
      body: SIGNED,
      inReplyTo: '<reply-1@example.it>',
      references: [OUR_ID, '<reply-1@example.it>'],
      mailbox: MAILBOX,
      language: 'it',
      imapUid: 501,
      approved: false,
      createdAt: NOW.toUTC().toISO(),
    });
    expect(h.imap.drafts[0]!.toString()).toContain('Subject: Re: Proposta');
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('does not double the Re: prefix and adds Re: when missing', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ subject: 'Proposta commerciale', body: 'Grazie, mi interessa la vostra proposta, scrivetemi pure.' }) }];
    await h.loop.tick();
    expect((await readDraft(client, h.issue.key))!.subject).toBe('Re: Proposta commerciale');
  });

  it('sends nothing on its own when auto mode is off, and approval makes the draft sendable', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    const source = createDraftSource({ db: h.db, client });
    expect(await source.listApproved('LO')).toEqual([]);
    await approveDraft(client, h.issue.key, (await readDraft(client, h.issue.key))!.createdAt);
    const listed = await source.listApproved('LO');
    expect(listed).toEqual([
      {
        id: h.issue.key,
        spaceKey: 'LO',
        issueKey: h.issue.key,
        mailbox: MAILBOX,
        subject: 'Re: Proposta',
        body: SIGNED,
        inReplyTo: '<reply-1@example.it>',
        references: [OUR_ID, '<reply-1@example.it>'],
        createdAt: NOW.toUTC().toISO(),
      },
    ]);
  });

  it('auto mode: an interested reply without safety keywords is queued as an approved draft', async () => {
    const h = harness({ autoMode: true });
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: true });
    expect(status(h)).toBe('da approvare');
    expect(h.requeue).toHaveBeenCalledTimes(1);
    const listed = await createDraftSource({ db: h.db, client }).listApproved('LO');
    expect(listed).toHaveLength(1);
  });

  it('a lead already "richiede attenzione" keeps that status: the reply is logged, the draft waits unapproved', async () => {
    const h = harness({ autoMode: true, status: 'richiede attenzione' });
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(comments(h)).toBe(1);
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: false });
    expect(status(h)).toBe('richiede attenzione');
    expect(h.requeue).not.toHaveBeenCalled();
    expect(h.db.select().from(inboundLog).get()).toMatchObject({ kind: 'reply', issueKey: h.issue.key });
    expect(await readDraft(client, h.issue.key)).toMatchObject({ hold: 'richiede-attenzione-history' });
  });

  it('a lead already "richiede attenzione" who asks to unsubscribe is still excluded', async () => {
    const h = harness({ autoMode: true, status: 'richiede attenzione' });
    h.aiAnswer.current = { classificazione: 'disiscrizione', motivo: 'stop', bozza: '' };
    h.imap.messages = [{ uid: 1, raw: reply({ body: 'Non scriveteci più, rimuoveteci dalla vostra lista contatti per favore.' }) }];
    await h.loop.tick();
    expect((await readExclusions(client, 'LO')).map((e) => e.address)).toContain('mario@example.it');
    // An unsubscribe is the one answer that still changes the status (as the Disiscrizione subject does).
    expect(status(h)).toBe('disiscritto');
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('manual mode: a draft answering a call request is held with the reason', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ body: 'Mi interessa, possiamo fare una chiamata domani mattina per parlarne meglio?' }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: false, hold: 'keyword' });
  });

  it('gives the AI only the emails we sent, never notes or audit entries', async () => {
    const h = harness();
    await logActivity(client, h.issue.key, { direction: 'out', at: '2026-12-01T09:00:00.000Z', subject: 'Proposta', body: 'OUR-EMAIL-TEXT', messageId: OUR_ID });
    await logActivity(client, h.issue.key, { direction: 'out', at: '2026-12-01T10:00:00.000Z', subject: 'Azione MCP', body: 'AUDIT-TEXT', messageId: 'n/a', note: 'azione da IA esterna' });
    await logActivity(client, h.issue.key, { direction: 'out', at: '2026-12-01T11:00:00.000Z', subject: 'Invio non confermato', body: 'UNCONFIRMED-TEXT', messageId: '<lo.zzzzzzzzzzzzzzzzzzzzzzzzzz@example.com>', note: 'invio non confermato' });
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('OUR-EMAIL-TEXT');
    expect(h.prompts[0]).not.toContain('AUDIT-TEXT');
    expect(h.prompts[0]).not.toContain('UNCONFIRMED-TEXT');
  });

  it('auto mode: a call or meeting request is never auto-sent', async () => {
    const h = harness({ autoMode: true });
    h.imap.messages = [{ uid: 1, raw: reply({ body: 'Mi interessa, possiamo fare una chiamata domani mattina per parlarne meglio?' }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: false });
    expect(status(h)).toBe('da approvare');
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('auto mode: richiede_persona never sends and leaves no draft', async () => {
    const h = harness({ autoMode: true });
    h.aiAnswer.current = { classificazione: 'richiede_persona', motivo: 'asks for a call', bozza: 'Certo, ci sentiamo.' };
    h.imap.messages = [{ uid: 1, raw: reply({ body: 'Vorrei parlare con un vostro responsabile al piu presto, grazie.' }) }];
    await h.loop.tick();
    expect(status(h)).toBe('richiede attenzione');
    expect(await readDraft(client, h.issue.key)).toBeNull();
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('a concluded conversation is only tagged: no draft, no email', async () => {
    const h = harness({ autoMode: true });
    h.aiAnswer.current = { classificazione: 'conclusa', motivo: 'thanks only', bozza: 'Prego!' };
    h.imap.messages = [{ uid: 1, raw: reply({ body: 'Perfetto, grazie mille per le informazioni, buona giornata a voi.' }) }];
    await h.loop.tick();
    expect(status(h)).toBe('conclusa');
    expect(await readDraft(client, h.issue.key)).toBeNull();
    expect(h.imap.drafts).toHaveLength(0);
  });

  it('an old draft is discarded when a later reply needs no answer', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).not.toBeNull();
    h.aiAnswer.current = { classificazione: 'non_interessato', motivo: 'declines' };
    h.imap.messages.push({ uid: 2, raw: reply({ id: '<reply-2@example.it>', body: 'In realta ci ho ripensato e non siamo interessati, grazie comunque.' }) });
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toBeNull();
    expect(h.imap.deleted).toEqual([501]);
    expect(status(h)).toBe('conclusa');
  });

  it('an AI failure requires attention and still logs the reply', async () => {
    const h = harness({ autoMode: true });
    h.aiAnswer.current = new Error('claude is not authenticated');
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    await h.loop.tick();
    expect(status(h)).toBe('richiede attenzione');
    expect(comments(h)).toBe(1);
    expect(await readDraft(client, h.issue.key)).toBeNull();
  });

  it('an unsubscribe by subject excludes and unsubscribes without calling the AI', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ subject: 'Disiscrizione', body: 'Vi prego di cancellarmi.' }) }];
    const res = await h.loop.tick();
    expect(h.prompts).toHaveLength(0);
    expect(status(h)).toBe('disiscritto');
    expect((await readExclusions(client, 'LO')).map((e) => [e.address, e.reason])).toEqual([['mario@example.it', 'unsubscribe']]);
    expect(res.processed[0]!.kind).toBe('unsubscribe');
  });

  it('a List-Unsubscribe mailto message (no In-Reply-To) unsubscribes the lead found by sender address', async () => {
    const h = harness();
    h.db.insert(queue).values({ spaceKey: 'LO', issueKey: h.issue.key, kind: 'followup1', dueAt: '2026-12-11T09:00:00.000Z' }).run();
    h.imap.messages = [{ uid: 1, raw: fixture('unsubscribe-mailto.eml') }];
    const res = await h.loop.tick();
    expect(h.prompts).toHaveLength(0);
    expect(status(h)).toBe('disiscritto');
    expect((await readExclusions(client, 'LO')).map((e) => [e.address, e.reason])).toEqual([['mario@example.it', 'unsubscribe']]);
    expect(res.processed).toEqual([{ mailbox: MAILBOX, uid: 1, kind: 'unsubscribe', issueKey: h.issue.key }]);
    expect(h.db.select().from(queue).all().every((q) => q.state === 'cancelled')).toBe(true);
    expect(comments(h)).toBe(1); // the request is visible in the lead's history
    expect(h.db.select().from(inboundLog).get()).toMatchObject({ kind: 'unsubscribe', issueKey: h.issue.key });
  });

  it('a List-Unsubscribe mailto message carrying Auto-Submitted still unsubscribes the lead', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: Buffer.from(fixture('unsubscribe-mailto.eml').toString('utf8').replace('Subject:', 'Auto-Submitted: auto-generated\nSubject:')) }];
    const res = await h.loop.tick();
    expect(status(h)).toBe('disiscritto');
    expect((await readExclusions(client, 'LO')).map((e) => [e.address, e.reason])).toEqual([['mario@example.it', 'unsubscribe']]);
    expect(res.processed).toEqual([{ mailbox: MAILBOX, uid: 1, kind: 'unsubscribe', issueKey: h.issue.key }]);
  });

  it('a List-Unsubscribe mailto message from an unknown address still excludes it in every held space of the mailbox', async () => {
    const h = harness();
    const raw = Buffer.from(fixture('unsubscribe-mailto.eml').toString('utf8').replace(/mario@example\.it/g, 'colleague@other.example'));
    h.imap.messages = [{ uid: 1, raw }];
    const res = await h.loop.tick();
    expect(status(h)).toBe('primo contatto inviato');
    expect((await readExclusions(client, 'LO')).map((e) => e.address)).toEqual(['colleague@other.example']);
    expect(res.processed).toEqual([{ mailbox: MAILBOX, uid: 1, kind: 'unsubscribe' }]);
  });

  it('a List-Unsubscribe mailto message for a lead of a space whose lease is not held is read again later', async () => {
    const h = harness();
    h.leaseHeld.current = false;
    h.imap.messages = [{ uid: 1, raw: fixture('unsubscribe-mailto.eml') }];
    await h.loop.tick();
    expect(h.db.select().from(inboundLog).all()).toHaveLength(0);
    expect(status(h)).toBe('primo contatto inviato');
  });

  it('an AI "disiscrizione" sets disiscritto and an unsubscribe exclusion', async () => {
    const h = harness();
    h.aiAnswer.current = { classificazione: 'disiscrizione', motivo: 'asks to stop' };
    h.imap.messages = [{ uid: 1, raw: reply({ body: 'Non scrivetemi piu per favore, rimuovete il mio indirizzo.' }) }];
    await h.loop.tick();
    expect(status(h)).toBe('disiscritto');
    expect((await readExclusions(client, 'LO'))[0]).toMatchObject({ address: 'mario@example.it', reason: 'unsubscribe' });
  });

  it('a bounce sets rimbalzato and a bounce exclusion', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: fixture('bounce-ionos.eml') }];
    const res = await h.loop.tick();
    expect(status(h)).toBe('rimbalzato');
    expect((await readExclusions(client, 'LO'))[0]).toMatchObject({ address: 'mario@example.it', reason: 'bounce' });
    expect(h.onBounce).toHaveBeenCalledWith(MAILBOX);
    expect(res.processed[0]!.kind).toBe('bounce');
  });

  it('an auto-reply moves the next send to its return date, or 5 business days ahead', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: Buffer.from(fixture('out-of-office.eml').toString().replace('15/12/2026', '18/12/2026')) }];
    await h.loop.tick();
    expect(DateTime.fromISO(String(h.issue.fields[fieldMap.nextSendAt])).setZone('Europe/Rome').toISODate()).toBe('2026-12-18');
    expect(status(h)).toBe('primo contatto inviato');
    expect(h.prompts).toHaveLength(0);

    const h2 = harness();
    h2.imap.messages = [
      { uid: 1, raw: Buffer.from(fixture('out-of-office.eml').toString().replace('rientrero il 15/12/2026', 'rientrero presto').replace('<ooo-1@', '<ooo-2@')) },
    ];
    await h2.loop.tick();
    // 2026-12-07 (Mon) + 5 business days, skipping the 8 December holiday = 2026-12-15 (planned was 12-11).
    expect(DateTime.fromISO(String(h2.issue.fields[fieldMap.nextSendAt])).setZone('Europe/Rome').toISODate()).toBe('2026-12-15');
  });

  it('only logs messages that are not replies to our emails', async () => {
    const h = harness();
    h.imap.messages = [
      { uid: 1, raw: fixture('foreign.eml') },
      { uid: 2, raw: reply({ id: '<x@example.it>', inReplyTo: '<unrelated@example.it>', body: 'Grazie per tutto, un saluto cordiale da noi.' }) },
    ];
    const res = await h.loop.tick();
    expect(res.processed.map((p) => p.kind)).toEqual(['ignored', 'ignored']);
    expect(h.prompts).toHaveLength(0);
    expect(comments(h)).toBe(0);
    expect(status(h)).toBe('primo contatto inviato');
  });

  it('persists the last uid, and rereads from 0 when UIDVALIDITY changes', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 5, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(h.db.select().from(mailboxState).get()).toEqual({ mailbox: MAILBOX, lastUid: 5, uidValidity: '1' });
    await h.loop.tick();
    expect(h.imap.fetchCalls).toEqual([0, 5]);
    h.imap.validity = '2';
    await h.loop.tick();
    expect(h.imap.fetchCalls).toEqual([0, 5, 0]);
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 5, uidValidity: '2' });
    expect(h.prompts).toHaveLength(1); // the reread did not process the message again
  });

  it('first sight of a mailbox starts the cursor at SEARCH SINCE the earliest local send, minus a day', async () => {
    const h = harness();
    h.db.insert(sendLog)
      .values({ mailbox: MAILBOX, spaceKey: 'LO', issueKey: h.issue.key, recipient: 'x@example.it', messageId: '<lo.older@example.com>', kind: 'first', sentAt: '2026-11-20T15:00:00.000Z', result: 'foreign' })
      .run();
    const since: Date[] = [];
    h.imap.startUid = async (d: Date) => (since.push(d), 40);
    h.imap.messages = [{ uid: 41, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(since.map((d) => d.toISOString())).toEqual(['2026-11-19T15:00:00.000Z']);
    expect(h.imap.fetchCalls).toEqual([40]);
    expect(h.db.select().from(mailboxState).get()).toEqual({ mailbox: MAILBOX, lastUid: 41, uidValidity: '1' });
    // Known mailbox: the cursor is used, no new search.
    await h.loop.tick();
    expect(since).toHaveLength(1);
    expect(h.imap.fetchCalls).toEqual([40, 41]);
  });

  it('first sight with only thread ids from another PC searches since yesterday', async () => {
    const h = harness();
    h.db.delete(sendLog).where(eq(sendLog.mailbox, MAILBOX)).run();
    h.db.update(leadsCache).set({ threadMessageIds: [OUR_ID] }).run();
    const since: Date[] = [];
    h.imap.startUid = async (d: Date) => (since.push(d), 7);
    await h.loop.tick();
    expect(since.map((d) => d.toISOString())).toEqual([NOW.minus({ days: 1 }).toUTC().toISO()]);
    expect(h.imap.fetchCalls).toEqual([7]);
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 7 });
  });

  it('a UIDVALIDITY change searches again instead of rereading the whole folder', async () => {
    const h = harness();
    const since: Date[] = [];
    h.imap.startUid = async (d: Date) => (since.push(d), 3);
    await h.loop.tick();
    h.imap.validity = '2';
    await h.loop.tick();
    expect(since).toHaveLength(2);
    expect(h.imap.fetchCalls).toEqual([3, 3]);
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 3, uidValidity: '2' });
  });

  it('an oversized message in one of our threads is logged failed and flags the lead', async () => {
    const h = harness();
    const headers = reply({ body: '' });
    h.imap.messages = [{ uid: 1, raw: headers, oversized: true }];
    await h.loop.tick();
    expect(status(h)).toBe('richiede attenzione');
    expect(h.prompts).toHaveLength(0);
    expect(h.db.select().from(inboundLog).get()).toMatchObject({ uid: 1, kind: 'failed', issueKey: h.issue.key });
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 1 });
  });

  it('an oversized message outside our threads is ignored', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ body: '', inReplyTo: '<someone-else@example.org>' }), oversized: true }];
    await h.loop.tick();
    expect(status(h)).toBe('primo contatto inviato');
    expect(h.db.select().from(inboundLog).get()).toMatchObject({ uid: 1, kind: 'ignored' });
  });

  it('does nothing for a space whose lease this PC does not hold', async () => {
    const h = harness();
    h.leaseHeld.current = false;
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    await h.loop.tick();
    expect(h.imap.fetchCalls).toEqual([]);
    expect(comments(h)).toBe(0);
  });

  it('does not touch the inbox before anything was sent from the mailbox', async () => {
    const h = harness();
    h.db.delete(sendLog).where(eq(sendLog.mailbox, MAILBOX)).run();
    await h.loop.tick();
    expect(h.imap.fetchCalls).toEqual([]);
  });

  it('a permanent error is retried, then the lead goes to a person with the Message-ID and the log says failed', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    server.use(http.get(`${BASE}/rest/api/3/issue/:key`, () => new HttpResponse(null, { status: 404 })));
    const first = await h.loop.tick();
    expect(first.processed).toEqual([]);
    expect(first.warnings[0]).toContain('will retry');
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 0 });
    await h.loop.tick();
    const third = await h.loop.tick();
    expect(third.warnings[0]).toContain('given up');
    expect(h.db.select().from(inboundLog).all().map((r) => [r.uid, r.kind])).toEqual([[1, 'failed']]);
    expect(status(h)).toBe('richiede attenzione');
    expect(JSON.stringify(h.issue.comments)).toContain('<reply-1@example.it>');
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 1 });
  });

  it('transient errors never count as attempts: the reply is never given up', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    server.use(http.get(`${BASE}/rest/api/3/issue/:key`, () => new HttpResponse(null, { status: 503 })));
    for (let i = 0; i < 6; i++) {
      const r = await h.loop.tick();
      expect(r.warnings[0]).toContain('will retry');
    }
    expect(h.db.select().from(inboundLog).all()).toEqual([]);
    expect(status(h)).toBe('primo contatto inviato');
    server.resetHandlers(
      ...fake.handlers,
      http.get(`${BASE}/rest/api/3/issue/:key`, ({ params }) => {
        const issue = fake.find(String(params.key))!;
        return HttpResponse.json({ key: issue.key, id: issue.id, fields: issue.fields });
      }),
    );
    await h.loop.tick();
    expect(h.db.select().from(inboundLog).all().map((r) => r.kind)).toEqual(['reply']);
    expect(await readDraft(client, h.issue.key)).not.toBeNull();
  });

  it('a TypeError is permanent: it reaches failed after 3 attempts', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    const spy = vi.spyOn(client, 'getIssue').mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'x')"));
    try {
      await h.loop.tick();
      await h.loop.tick();
      expect(h.db.select().from(inboundLog).all()).toEqual([]);
      await h.loop.tick();
    } finally {
      spy.mockRestore();
    }
    expect(h.db.select().from(inboundLog).all().map((r) => r.kind)).toEqual(['failed']);
    expect(status(h)).toBe('richiede attenzione');
  });

  it('a 403 is permanent', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    server.use(http.get(`${BASE}/rest/api/3/issue/:key`, () => new HttpResponse(null, { status: 403 })));
    await h.loop.tick();
    await h.loop.tick();
    await h.loop.tick();
    expect(h.db.select().from(inboundLog).all().map((r) => r.kind)).toEqual(['failed']);
  });

  it('a network error still retrying after 24 hours is flagged failed and the cursor moves on', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }, { uid: 2, raw: fixture('out-of-office.eml') }];
    const spy = vi.spyOn(client, 'getIssue').mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    try {
      for (let i = 0; i < 5; i++) {
        const r = await h.loop.tick();
        expect(r.warnings[0]).toContain('will retry');
      }
      expect(h.db.select().from(inboundLog).all()).toEqual([]);
      expect(h.db.select().from(inboundRetry).all()).toHaveLength(1);
      h.clock.current = NOW.plus({ hours: 25 });
      await h.loop.tick();
    } finally {
      spy.mockRestore();
    }
    expect(h.db.select().from(inboundLog).all().map((r) => [r.uid, r.kind])).toContainEqual([1, 'failed']);
    expect(status(h)).toBe('richiede attenzione');
    expect(h.db.select().from(mailboxState).get()!.lastUid).toBeGreaterThanOrEqual(1);
    expect(h.db.select().from(inboundRetry).all().map((r) => r.messageId)).not.toContain('<reply-1@example.it>');
  });

  it('a message skipped because the lease is not held is processed once the lease is back', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 3, raw: reply({ body: LONG }) }];
    h.leaseHeld.current = false;
    await h.loop.tick();
    expect(h.imap.fetchCalls).toEqual([]);
    // Regained: the message is still there to be read.
    h.leaseHeld.current = true;
    await h.loop.tick();
    expect(comments(h)).toBe(1);
  });

  it('never moves the cursor past a message of a space whose lease is not held', async () => {
    const h = harness();
    // a second space on the same mailbox whose lease this PC does not hold
    const otherCfg = spaceConfigSchema.parse({ ...cfg(false), spaceKey: 'XX' });
    const lease = { held: false };
    const loop = new InboxLoop({
      db: h.db,
      client,
      machineId: 'm1',
      spaces: [
        { cfg: otherCfg, lease: { holder: async () => (lease.held ? { machineId: 'm1', machineName: 'pc', expiresAt: '2030-01-01T00:00:00.000Z', acquiredAt: '2026-01-01T00:00:00.000Z' } : null) } },
        { cfg: h.config, lease: { holder: async () => ({ machineId: 'm1', machineName: 'pc', expiresAt: '2030-01-01T00:00:00.000Z', acquiredAt: '2026-01-01T00:00:00.000Z' }) } },
      ],
      mailbox: () => ({ settings: { address: MAILBOX, displayName: 'Sales Acme', smtpHost: 's', smtpPort: 465, imapHost: 'i', imapPort: 993, firstUseDate: '2026-12-01' }, imap: h.imap }),
      ai: { run: async () => { throw new Error('no ai'); } },
      now: () => NOW,
    });
    // an email sent from space XX
    const xx = fake.addIssue('XX', 'Lead', []);
    xx.fields = { [fieldMap.email]: 'zed@example.it', [fieldMap.outreachStatus]: { value: 'primo contatto inviato' } };
    const XXID = '<lo.zzzzzzzzzzzzzzzzzzzzzzzzzz@example.com>';
    h.db.insert(sendLog).values({ mailbox: MAILBOX, spaceKey: 'XX', issueKey: xx.key, recipient: 'zed@example.it', messageId: XXID, kind: 'first', sentAt: '2026-12-01T09:00:00.000Z', result: 'sent' }).run();
    h.imap.messages = [
      { uid: 4, raw: reply({ id: '<for-xx@example.it>', inReplyTo: XXID, body: LONG }) },
      { uid: 5, raw: reply({ id: '<for-lo@example.it>', body: LONG }) },
    ];
    // XX is held by nobody here (fake config issue absent): its message waits, the later LO message is handled.
    await loop.tick();
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 0 });
    expect(h.db.select().from(inboundLog).all().map((r) => r.uid)).toEqual([5]);
    lease.held = true;
    h.aiAnswer.current = { classificazione: 'conclusa', motivo: 'x' };
    const ai = { run: async <T,>(_p: string, schema: ZodType<T>): Promise<T> => schema.parse(h.aiAnswer.current) };
    const loop2 = new InboxLoop({
      db: h.db, client, machineId: 'm1',
      spaces: [{ cfg: otherCfg, lease: { holder: async () => ({ machineId: 'm1', machineName: 'pc', expiresAt: '2030-01-01T00:00:00.000Z', acquiredAt: '2026-01-01T00:00:00.000Z' }) } }],
      mailbox: () => ({ settings: { address: MAILBOX, displayName: 'Sales Acme', smtpHost: 's', smtpPort: 465, imapHost: 'i', imapPort: 993, firstUseDate: '2026-12-01' }, imap: h.imap }),
      ai, now: () => NOW,
    });
    await loop2.tick();
    expect(h.db.select().from(inboundLog).all().map((r) => r.uid).sort()).toEqual([4, 5]);
    expect(h.db.select().from(mailboxState).get()).toMatchObject({ lastUid: 5 });
  });

  it('processes a reply to an email known only through the cached thread ids (sent by another PC)', async () => {
    const h = harness();
    h.db.delete(sendLog).where(eq(sendLog.mailbox, MAILBOX)).run();
    h.db.update(leadsCache).set({ threadMessageIds: [OUR_ID] }).where(eq(leadsCache.issueKey, h.issue.key)).run();
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    const res = await h.loop.tick();
    expect(res.processed.map((p) => p.kind)).toEqual(['reply']);
    expect(h.prompts).toHaveLength(1);
    expect(status(h)).toBe('da approvare');
  });

  it('a reply already logged in Jira, with the lead already moved on, is skipped without the AI', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick(); // another PC (here: an earlier pass) handled it: lead is now da approvare
    expect(h.prompts).toHaveLength(1);
    h.db.delete(inboundLog).run(); // this PC has no local record of it
    h.db.delete(mailboxState).run();
    await h.loop.tick();
    expect(h.prompts).toHaveLength(1);
    expect(comments(h)).toBe(1);
    expect(h.db.select().from(inboundLog).all().map((r) => r.kind)).toEqual(['reply']);
  });

  it('auto mode: a draft with a link is downgraded to approval', async () => {
    const h = harness({ autoMode: true });
    h.aiAnswer.current = { classificazione: 'interessato', motivo: 'x', bozza: 'Ecco i dettagli su https://acme.example/offerta per lei.' };
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: false });
    expect(status(h)).toBe('da approvare');
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('auto mode: a draft that mentions a call is downgraded to approval', async () => {
    const h = harness({ autoMode: true });
    h.aiAnswer.current = { classificazione: 'interessato', motivo: 'x', bozza: 'Volentieri, possiamo organizzare una call.' };
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: false });
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('auto mode: a draft over 250 words or with shouting is downgraded', async () => {
    const h = harness({ autoMode: true });
    h.aiAnswer.current = { classificazione: 'interessato', motivo: 'x', bozza: 'parola '.repeat(260).trim() };
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: false });
    const h2 = harness({ autoMode: true });
    h2.aiAnswer.current = { classificazione: 'interessato', motivo: 'x', bozza: 'Grazie, GRATIS per lei!!' };
    h2.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h2.loop.tick();
    expect(await readDraft(client, h2.issue.key)).toMatchObject({ approved: false });
  });

  it('an oversize draft requires attention and is never truncated or saved', async () => {
    const h = harness({ autoMode: true });
    h.aiAnswer.current = { classificazione: 'interessato', motivo: 'x', bozza: 'x '.repeat(7000) };
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    expect(status(h)).toBe('richiede attenzione');
    expect(await readDraft(client, h.issue.key)).toBeNull();
    expect(h.imap.drafts).toHaveLength(0);
  });

  it('auto mode: a bare thanks (short, no question) is not auto-answered, a question is', async () => {
    const h = harness({ autoMode: true });
    h.imap.messages = [{ uid: 1, raw: reply({ body: 'Grazie, interessante, ci aggiorniamo.' }) }];
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ approved: false });
    const h2 = harness({ autoMode: true });
    h2.imap.messages = [{ uid: 1, raw: reply({ body: 'Quanto dura il servizio?' }) }];
    await h2.loop.tick();
    expect(await readDraft(client, h2.issue.key)).toMatchObject({ approved: true });
  });

  it('auto mode: the built-in keywords apply to a reply in another language', async () => {
    const h = harness({ autoMode: true });
    h.imap.messages = [
      { uid: 1, raw: reply({ body: 'Vielen Dank für Ihre Nachricht. Wir haben großes Interesse und würden gerne ein meeting vereinbaren.' }) },
    ];
    // German has stored keywords, so only the built-in lists can catch the English word.
    const config = fake.addIssue('LO', 'cfg', ['lead-outreach-config']);
    config.properties.set('lead-outreach.keywords.de', ['termin', 'anruf']);
    await h.loop.tick();
    expect(await readDraft(client, h.issue.key)).toMatchObject({ language: 'de', approved: false });
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('markSent leaves a newer draft untouched', async () => {
    const h = harness({ autoMode: true });
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    const source = createDraftSource({ db: h.db, client, imapFor: () => h.imap });
    const [old] = await source.listApproved('LO');
    const newer = { ...(await readDraft(client, h.issue.key))!, body: 'Newer draft', createdAt: '2026-12-08T10:00:00.000Z', approved: false };
    await saveDraft(client, h.issue.key, newer);
    await source.markSent!(old!, '<lo.sent@example.com>');
    expect(await readDraft(client, h.issue.key)).toEqual(newer);
    expect(h.imap.deleted).toEqual([]);
  });

  it('runs one pass at a time', async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.imap.uidValidity = async () => {
      await gate;
      return '1';
    };
    const first = h.loop.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(await h.loop.tick()).toMatchObject({ busy: true });
    const startup = h.loop.runOnce();
    release();
    await first;
    expect((await startup).busy).toBeUndefined();
    expect(h.imap.fetchCalls.length).toBe(2);
  });

  it('the draft source clears the property and the Drafts copy on markSent', async () => {
    const h = harness({ autoMode: true });
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    const imapFor = () => h.imap;
    const source = createDraftSource({ db: h.db, client, imapFor });
    const [draft] = await source.listApproved('LO');
    expect(draft).toBeDefined();
    await source.markSent!(draft!, '<lo.sent@example.com>');
    expect(await readDraft(client, h.issue.key)).toBeNull();
    expect(h.imap.deleted).toEqual([501]);
  });

  it('discardDraft removes the property and, best effort, the IMAP copy', async () => {
    const h = harness();
    h.imap.messages = [{ uid: 1, raw: reply({ body: LONG }) }];
    await h.loop.tick();
    await discardDraft(client, h.issue.key, () => ({ deleteDraft: async () => Promise.reject(new Error('imap down')) }));
    expect(await readDraft(client, h.issue.key)).toBeNull();
    await discardDraft(client, h.issue.key); // nothing left: no error
  });
});

describe('InboxLoop events', () => {
  const recorder = () => {
    const list: AppEvent[] = [];
    return { list, emit: (e: AppEvent) => void list.push(e) };
  };
  const types = (r: { list: AppEvent[] }) => r.list.map((e) => e.type);

  it('a saved draft emits draft.created once, with identifiers and status and never the draft text', async () => {
    const db = openDb(':memory:');
    const bus = new EventBus(db, { now: () => new Date('2026-12-07T10:00:00Z') });
    const h = harness({ extra: { events: bus } });
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    await h.loop.tick();
    const stored = listEventsSince(db, '2000-01-01T00:00:00.000Z');
    expect(stored.map((e) => e.type)).toEqual(['draft.created']);
    expect(stored[0]).toMatchObject({ spaceKey: 'LO', issueKey: h.issue.key, data: { status: 'da approvare' } });
    const json = JSON.stringify(stored);
    expect(json).not.toContain('restiamo a disposizione');
    expect(json).not.toContain('Proposta');
    expect(json).not.toContain('mario@example.it');
  });

  it('the same email delivered twice emits once', async () => {
    const events = recorder();
    const h = harness({ extra: { events } });
    const raw = fixture('reply-long-quote-it.eml');
    h.imap.messages = [{ uid: 1, raw }, { uid: 2, raw }];
    await h.loop.tick();
    expect(types(events)).toEqual(['draft.created']);
  });

  it('a reply that leaves the lead where it was (already richiede attenzione) emits nothing', async () => {
    const events = recorder();
    const h = harness({ status: 'richiede attenzione', extra: { events } });
    h.aiAnswer.current = new Error('claude is not authenticated');
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    await h.loop.tick();
    expect(status(h)).toBe('richiede attenzione');
    expect(events.list).toEqual([]);
  });

  it('a transition to richiede attenzione emits conversation.needs_attention', async () => {
    const events = recorder();
    const h = harness({ extra: { events } });
    h.aiAnswer.current = new Error('claude is not authenticated');
    h.imap.messages = [{ uid: 1, raw: fixture('reply-long-quote-it.eml') }];
    await h.loop.tick();
    expect(events.list).toEqual([{ type: 'conversation.needs_attention', spaceKey: 'LO', issueKey: h.issue.key, data: { status: 'richiede attenzione' } }]);
  });

  it('conclusa, unsubscribe by subject, AI unsubscribe and bounce each emit their event', async () => {
    const concluded = recorder();
    const a = harness({ autoMode: true, extra: { events: concluded } });
    a.aiAnswer.current = { classificazione: 'conclusa', motivo: 'thanks only', bozza: 'Prego!' };
    a.imap.messages = [{ uid: 1, raw: reply({ body: 'Perfetto, grazie mille per le informazioni, buona giornata a voi.' }) }];
    await a.loop.tick();
    expect(types(concluded)).toEqual(['conversation.concluded']);

    const bySubject = recorder();
    const b = harness({ extra: { events: bySubject } });
    b.imap.messages = [{ uid: 1, raw: reply({ subject: 'Disiscrizione', body: 'Vi prego di cancellarmi.' }) }];
    await b.loop.tick();
    expect(types(bySubject)).toEqual(['lead.unsubscribed']);

    const byAi = recorder();
    const c = harness({ extra: { events: byAi } });
    c.aiAnswer.current = { classificazione: 'disiscrizione', motivo: 'asks to stop' };
    c.imap.messages = [{ uid: 1, raw: reply({ body: 'Non scrivetemi piu per favore, rimuovete il mio indirizzo.' }) }];
    await c.loop.tick();
    expect(types(byAi)).toEqual(['lead.unsubscribed']);

    const bounced = recorder();
    const d = harness({ extra: { events: bounced } });
    d.imap.messages = [{ uid: 1, raw: fixture('bounce-ionos.eml') }];
    await d.loop.tick();
    expect(bounced.list).toEqual([{ type: 'lead.bounced', spaceKey: 'LO', issueKey: d.issue.key, data: { status: 'rimbalzato' } }]);
  });

  it('a bounce of a lead already rimbalzato emits nothing', async () => {
    const events = recorder();
    const h = harness({ status: 'rimbalzato', extra: { events } });
    h.imap.messages = [{ uid: 1, raw: fixture('bounce-ionos.eml') }];
    await h.loop.tick();
    expect(events.list).toEqual([]);
  });
});
