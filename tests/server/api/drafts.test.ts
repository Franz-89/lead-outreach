import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readDraft } from '../../../src/server/conversations/drafts.js';
import { leadsCache, queue } from '../../../src/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { logActivity } from '../../../src/server/jira/activity.js';
import { draftOf, fieldMap, makeHarness, server, type Harness } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

/** The approve body: each key with the draft version the caller saw. */
const seen = (...keys: string[]) => ({ drafts: keys.map((issueKey) => ({ issueKey, createdAt: draftOf().createdAt })) });

const statusOf = (h: Harness, key: string): unknown => (h.fake.find(key)!.fields[fieldMap.outreachStatus] as { value: string }).value;

describe('draft routes', () => {
  it('POST /drafts/approve marks all 3 drafts approved in Jira', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const keys = [1, 2, 3].map(() => h.seedLead({ draft: draftOf() }).key);
    const res = await h.inject('POST', '/api/drafts/approve', seen(...keys));
    expect(res.status).toBe(200);
    expect(res.json.approved).toBe(3);
    expect(res.json.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    for (const key of keys) expect((await readDraft(h.client, key))?.approved).toBe(true);
    expect(h.runtime.calls).toContain('requeue LO');
  });

  it('approval from a PC without the lease only writes Jira: the lead stays da approvare', async () => {
    const h = await makeHarness();
    h.seedSpace();
    h.runtimeState.current = { lease: null, heldByThisPc: false, paused: false };
    const { key } = h.seedLead({ draft: draftOf() });
    const res = await h.inject('POST', '/api/drafts/approve', seen(key));
    expect(res.json.sendsFromThisPc).toEqual({ LO: false });
    expect(h.fake.find(key)!.properties.get('lead-outreach.draft')).toMatchObject({ approved: true });
    expect(statusOf(h, key)).toBe('da approvare');
    expect(h.db.select().from(queue).all()).toEqual([]);
  });

  it('does not approve a lead that is richiede attenzione or has no draft', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const attention = h.seedLead({ status: 'richiede attenzione', draft: draftOf() }).key;
    const noDraft = h.seedLead({}).key;
    const res = await h.inject('POST', '/api/drafts/approve', seen(attention, noDraft));
    expect(res.json.approved).toBe(0);
    expect(res.json.results).toEqual([
      { issueKey: attention, ok: false, error: 'not-approvable: richiede attenzione' },
      { issueKey: noDraft, ok: false, error: 'no-draft' },
    ]);
    expect((await readDraft(h.client, attention))?.approved).toBe(false);
  });

  it('reads the status from Jira, not from the cache', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf() });
    // The cache still says da approvare, Jira says somebody concluded it.
    h.fake.find(key)!.fields[fieldMap.outreachStatus] = { value: 'conclusa' };
    const res = await h.inject('POST', '/api/drafts/approve', seen(key));
    expect(res.json.results[0].error).toBe('not-approvable: conclusa');
  });

  it('refuses with draft-changed when the stored draft is not the version the caller saw', async () => {
    const h = await makeHarness();
    h.seedSpace();
    // The caller read the draft of 09:30; a newer reply replaced it at 10:00.
    const { key } = h.seedLead({ draft: draftOf({ body: 'Bozza della seconda risposta.', createdAt: '2026-12-07T10:00:00.000Z' }) });
    const res = await h.inject('POST', '/api/drafts/approve', seen(key));
    expect(res.json.approved).toBe(0);
    expect(res.json.results).toEqual([{ issueKey: key, ok: false, error: 'draft-changed' }]);
    expect((await readDraft(h.client, key))?.approved).toBe(false);
    expect(h.runtime.calls).not.toContain('requeue LO');
  });

  it('the list gives the version of each draft to approve, so a bulk approval is bound to it', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf() });
    const res = await h.inject('GET', '/api/spaces/LO/conversations?filter=da_approvare');
    expect(res.json.conversations[0]).toMatchObject({ issueKey: key, draftCreatedAt: draftOf().createdAt });
  });

  it('rejects an empty or malformed approve body with 400', async () => {
    const h = await makeHarness();
    expect((await h.inject('POST', '/api/drafts/approve', { drafts: [] })).status).toBe(400);
    expect((await h.inject('POST', '/api/drafts/approve', {})).status).toBe(400);
    // A key without the version that was seen is refused: an approval is always bound to one text.
    expect((await h.inject('POST', '/api/drafts/approve', { issueKeys: ['LO-1'] })).status).toBe(400);
    expect((await h.inject('POST', '/api/drafts/approve', { drafts: [{ issueKey: 'LO-1' }] })).status).toBe(400);
    expect((await h.inject('POST', '/api/drafts/approve', seen('not a key'))).json.results[0].ok).toBe(false);
  });

  it('PUT /drafts/:issueKey edits the text and withdraws the approval', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf({ approved: true }) });
    const res = await h.inject('PUT', `/api/drafts/${key}`, { body: 'Testo nuovo.' });
    expect(res.status).toBe(200);
    expect(res.json.draft).toMatchObject({ body: 'Testo nuovo.', approved: false });
    expect(await readDraft(h.client, key)).toMatchObject({ body: 'Testo nuovo.', approved: false, inReplyTo: '<reply-1@example.it>' });
  });

  it('an edit is a new version and cancels the reply already queued with the old text', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf({ approved: true }) });
    h.db.insert(queue).values({ spaceKey: 'LO', issueKey: key, kind: 'reply', dueAt: '2026-12-07T10:00:00.000Z' }).run();
    const res = await h.inject('PUT', `/api/drafts/${key}`, { body: 'Testo nuovo.' });
    expect(res.json.draft.createdAt).not.toBe(draftOf().createdAt);
    expect(h.db.select().from(queue).all()[0]?.state).toBe('cancelled');
    // Approving the old version is refused; the new one can be approved.
    expect((await h.inject('POST', '/api/drafts/approve', seen(key))).json.results[0].error).toBe('draft-changed');
    const ok = await h.inject('POST', '/api/drafts/approve', { drafts: [{ issueKey: key, createdAt: res.json.draft.createdAt }] });
    expect(ok.json.approved).toBe(1);
  });

  it('PUT refuses an empty body, a missing draft and a lead that is not da approvare', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const ok = h.seedLead({ draft: draftOf() }).key;
    expect((await h.inject('PUT', `/api/drafts/${ok}`, { body: '' })).status).toBe(400);
    const none = h.seedLead({}).key;
    expect((await h.inject('PUT', `/api/drafts/${none}`, { body: 'x' })).status).toBe(404);
    const other = h.seedLead({ status: 'conclusa', draft: draftOf() }).key;
    expect((await h.inject('PUT', `/api/drafts/${other}`, { body: 'x' })).status).toBe(409);
  });

  it('discard removes the draft, cancels its queued reply and hands the lead to a person', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf({ approved: true }) });
    h.db.insert(queue).values({ spaceKey: 'LO', issueKey: key, kind: 'reply', dueAt: '2026-12-07T10:00:00.000Z' }).run();
    const res = await h.inject('POST', `/api/drafts/${key}/discard`);
    expect(res.json).toEqual({ ok: true, status: 'richiede attenzione' });
    expect(await readDraft(h.client, key)).toBeNull();
    expect(statusOf(h, key)).toBe('richiede attenzione');
    expect(h.db.select().from(leadsCache).where(eq(leadsCache.issueKey, key)).get()?.outreachStatus).toBe('richiede attenzione');
    expect(h.db.select().from(queue).all()[0]?.state).toBe('cancelled');
  });

  describe('regenerate', () => {
    it('re-runs the analysis on the received text stored in Jira and saves an unapproved draft', async () => {
      const h = await makeHarness();
      h.seedSpace();
      const { key } = h.seedLead({ draft: draftOf({ approved: true }) });
      await logActivity(h.client, key, { direction: 'out', at: '2026-12-01T09:00:00Z', subject: 'Proposta', body: 'Buongiorno, la nostra offerta.', messageId: '<lo.out@example.com>' });
      await logActivity(h.client, key, { direction: 'in', at: '2026-12-02T09:00:00Z', subject: 'Re: Proposta', body: 'Mi interessa molto la vostra offerta, potete spiegarmi meglio come funziona?', messageId: '<reply-1@example.it>' });
      const res = await h.inject('POST', `/api/drafts/${key}/regenerate`);
      expect(res.status).toBe(200);
      expect(res.json.draft.body).toBe('Ecco la risposta nuova.\n\nSales Acme\nAcme');
      expect(res.json.draft.approved).toBe(false);
      expect(h.prompts[0]).toContain('Mi interessa molto la vostra offerta');
      expect(h.prompts[0]).toContain('Buongiorno, la nostra offerta.');
      const stored = await readDraft(h.client, key);
      expect(stored).toMatchObject({ body: res.json.draft.body, approved: false, inReplyTo: '<reply-1@example.it>', mailbox: 'sender@example.com' });
    });

    it('cancels the reply already queued with the old text', async () => {
      const h = await makeHarness();
      h.seedSpace();
      const { key } = h.seedLead({ draft: draftOf({ approved: true }) });
      h.db.insert(queue).values({ spaceKey: 'LO', issueKey: key, kind: 'reply', dueAt: '2026-12-07T10:00:00.000Z' }).run();
      await logActivity(h.client, key, { direction: 'in', at: '2026-12-02T09:00:00Z', subject: 'Re: Proposta', body: 'Mi interessa molto la vostra offerta, potete spiegarmi meglio come funziona?', messageId: '<reply-1@example.it>' });
      expect((await h.inject('POST', `/api/drafts/${key}/regenerate`)).status).toBe(200);
      expect(h.db.select().from(queue).all()[0]?.state).toBe('cancelled');
    });

    it('answers 409 when the received text is not stored in Jira', async () => {
      const h = await makeHarness();
      h.seedSpace();
      const { key } = h.seedLead({ draft: draftOf() });
      const res = await h.inject('POST', `/api/drafts/${key}/regenerate`);
      expect(res.status).toBe(409);
      expect(res.json.error).toBe('inbound-not-recoverable');
      expect(h.prompts).toEqual([]);
    });

    it('answers 409 when the AI does not write a draft and 502 when it fails; the stored draft is kept', async () => {
      const h = await makeHarness();
      h.seedSpace();
      const { key } = h.seedLead({ draft: draftOf() });
      await logActivity(h.client, key, { direction: 'in', at: '2026-12-02T09:00:00Z', subject: 'Re: Proposta', body: 'Per favore passatemi a una persona vera, ho una questione delicata.', messageId: '<reply-1@example.it>' });
      h.aiAnswer.current = { classificazione: 'richiede_persona', motivo: 'sensitive' };
      expect((await h.inject('POST', `/api/drafts/${key}/regenerate`)).json.error).toBe('no-draft-generated');
      h.aiAnswer.current = new Error('claude is not authenticated');
      const res = await h.inject('POST', `/api/drafts/${key}/regenerate`);
      expect(res.status).toBe(502);
      expect(res.json.error).toBe('ai-failed');
      expect((await readDraft(h.client, key))?.body).toContain('restiamo a disposizione');
    });
  });
});
