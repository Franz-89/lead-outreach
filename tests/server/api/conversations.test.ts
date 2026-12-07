import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { logActivity } from '../../../src/server/jira/activity.js';
import { draftOf, makeHarness, server } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('conversation routes', () => {
  it('lists conversations by filter and leaves out leads that were never contacted', async () => {
    const h = await makeHarness();
    const a = h.seedLead({ status: 'da approvare' }).key;
    const b = h.seedLead({ status: 'richiede attenzione' }).key;
    const c = h.seedLead({ status: 'conclusa' }).key;
    const d = h.seedLead({ status: 'follow-up 1' }).key;
    const e = h.seedLead({ status: 'in conversazione' }).key;
    const f = h.seedLead({ status: 'nessuna risposta' }).key;
    h.seedLead({ status: 'da contattare' });
    const keys = async (q: string) => (await h.inject('GET', `/api/spaces/LO/conversations${q}`)).json.conversations.map((x: { issueKey: string }) => x.issueKey).sort();
    expect(await keys('?filter=da_approvare')).toEqual([a]);
    expect(await keys('?filter=richiede_attenzione')).toEqual([b]);
    expect(await keys('?filter=conclusa')).toEqual([c]);
    expect(await keys('?filter=in_corso')).toEqual([d, e].sort());
    expect(await keys('?filter=senza_risposta')).toEqual([f]);
    expect(await keys('')).toEqual([a, b, c, d, e, f].sort());
    expect((await h.inject('GET', '/api/spaces/LO/conversations?filter=boh')).status).toBe(400);
  });

  it('POST /conversations/:issueKey/seen marks it seen and the badge drops', async () => {
    const h = await makeHarness();
    const c1 = h.seedLead({ status: 'conclusa' }).key;
    h.seedLead({ status: 'conclusa' });
    h.seedLead({ status: 'da approvare' });
    h.seedLead({ status: 'da approvare' });
    h.seedLead({ status: 'richiede attenzione' });
    expect((await h.inject('GET', '/api/spaces/LO/badges')).json).toEqual({ daApprovare: 2, richiedeAttenzione: 1, concluseNuove: 2 });
    expect((await h.inject('POST', `/api/conversations/${c1}/seen`)).json).toEqual({ ok: true });
    expect((await h.inject('POST', `/api/conversations/${c1}/seen`)).status).toBe(200); // idempotent
    expect((await h.inject('GET', '/api/spaces/LO/badges')).json.concluseNuove).toBe(1);
    const list = (await h.inject('GET', '/api/spaces/LO/conversations?filter=conclusa')).json.conversations;
    expect(list.find((x: { issueKey: string }) => x.issueKey === c1).seen).toBe(true);
    expect((await h.inject('POST', '/api/conversations/LO-999/seen')).status).toBe(404);
  });

  it('badges reuse the draft states read from Jira for 60 s; an approval from this app refreshes them', async () => {
    let now = new Date('2026-12-07T10:00:00.000Z');
    const h = await makeHarness({ now: () => now });
    h.seedSpace();
    const a = h.seedLead({ status: 'da approvare', draft: draftOf() }).key;
    h.seedLead({ status: 'da approvare', draft: draftOf() });
    let draftReads = 0;
    const count = ({ request }: { request: Request }) => {
      if (request.method === 'GET' && request.url.includes('/properties/lead-outreach.draft')) draftReads++;
    };
    server.events.on('request:start', count);
    try {
      expect((await h.inject('GET', '/api/spaces/LO/badges')).json.daApprovare).toBe(2);
      const first = draftReads;
      expect(first).toBe(2);
      expect((await h.inject('GET', '/api/spaces/LO/badges')).json.daApprovare).toBe(2);
      expect(draftReads).toBe(first);
      now = new Date('2026-12-07T10:01:01.000Z');
      await h.inject('GET', '/api/spaces/LO/badges');
      expect(draftReads).toBe(first + 2);
      await h.inject('POST', '/api/drafts/approve', { drafts: [{ issueKey: a, createdAt: draftOf().createdAt }] });
      expect((await h.inject('GET', '/api/spaces/LO/badges')).json.daApprovare).toBe(1);
    } finally {
      server.events.removeListener('request:start', count);
    }
  });

  it('GET /conversations/:issueKey returns the thread and the draft; log entries that are not emails are notes', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf() });
    await logActivity(h.client, key, { direction: 'out', at: '2026-12-01T09:00:00Z', subject: 'Proposta', body: 'Prima email.', messageId: '<lo.one@example.com>' });
    await logActivity(h.client, key, { direction: 'in', at: '2026-12-02T09:00:00Z', subject: 'Re: Proposta', body: 'Interessante.', messageId: '<reply-1@example.it>' });
    await logActivity(h.client, key, { direction: 'out', at: '2026-12-03T09:00:00Z', subject: 'invio non confermato: controllare Inviati', body: 'invio non confermato: controllare Inviati', messageId: 'n/a', note: 'invio non confermato: controllare Inviati' });
    await logActivity(h.client, key, { direction: 'out', at: '2026-12-04T09:00:00Z', subject: 'x', body: 'y', messageId: '<lo.two@example.com>', note: 'recovery' });
    const res = await h.inject('GET', `/api/conversations/${key}`);
    expect(res.status).toBe(200);
    expect(res.json.messages.map((m: { kind: string; text: string }) => [m.kind, m.text])).toEqual([
      ['sent', 'Prima email.'],
      ['received', 'Interessante.'],
      ['note', 'invio non confermato: controllare Inviati'],
      ['note', 'y'],
    ]);
    expect(res.json.draft).toMatchObject({ approved: false, mailbox: 'sender@example.com' });
    expect(res.json.draft.inReplyTo).toBeUndefined();
    expect(res.json.lead).toMatchObject({ issueKey: key, status: 'da approvare', seen: false });
    expect((await h.inject('GET', '/api/conversations/LO-999')).status).toBe(404);
    expect((await h.inject('GET', '/api/conversations/nope')).status).toBe(400);
  });
});
