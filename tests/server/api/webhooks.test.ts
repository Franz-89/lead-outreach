import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { webhookStatus } from '../../../src/server/db/schema.js';
import { draftOf, makeHarness, server } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const SECRET = 'whsec-never-echo-0451';
const body = (patch: Record<string, unknown> = {}) => ({ url: 'https://hooks.example.test/in', secret: SECRET, events: ['draft.created', 'lead.bounced'], ...patch });

async function created(patch: Record<string, unknown> = {}) {
  const h = await makeHarness();
  const res = await h.inject('POST', '/api/webhooks', body(patch));
  return { h, res, id: res.json?.webhook?.id as string };
}

describe('webhook settings API', () => {
  it('starts empty and lists the event types', async () => {
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/webhooks');
    expect(res.status).toBe(200);
    expect(res.json.webhooks).toEqual([]);
    expect(res.json.eventTypes).toContain('draft.created');
    expect(res.json.eventTypes).toHaveLength(7);
  });

  it('creates a webhook disabled by default; the secret goes to the keyring and never comes back', async () => {
    const { h, res, id } = await created();
    expect(res.status).toBe(201);
    expect(res.json.webhook).toEqual({
      id,
      url: 'https://hooks.example.test/in',
      events: ['draft.created', 'lead.bounced'],
      enabled: false,
      hasSecret: true,
      failure: null,
    });
    expect(res.raw).not.toContain(SECRET);
    expect(await h.secrets.get(`webhook:${id}`)).toBe(SECRET);
    // settings.json holds only the keyring key.
    expect(h.settings.current.webhooks).toEqual([{ id, url: 'https://hooks.example.test/in', secretKey: `webhook:${id}`, events: ['draft.created', 'lead.bounced'], enabled: false }]);
    expect(JSON.stringify(h.settings.current)).not.toContain(SECRET);
    const list = await h.inject('GET', '/api/webhooks');
    expect(list.raw).not.toContain(SECRET);
  });

  it('accepts only http(s) URLs, known events and a secret', async () => {
    const h = await makeHarness();
    for (const bad of [
      body({ url: 'ftp://example.test/x' }),
      body({ url: 'javascript:alert(1)' }),
      body({ url: 'not a url' }),
      body({ events: [] }),
      body({ events: ['mail.sent'] }),
      body({ secret: 'short' }),
      body({ extra: 1 }),
      { url: 'https://example.test', events: ['draft.created'] },
    ]) {
      const res = await h.inject('POST', '/api/webhooks', bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.raw).not.toContain(SECRET);
    }
    expect((await h.inject('GET', '/api/webhooks')).json.webhooks).toEqual([]);
    expect(h.settings.current.webhooks ?? []).toEqual([]);
  });

  it('edits the address and events, enables and disables, and replaces the secret', async () => {
    const { h, id } = await created();
    const on = await h.inject('PUT', `/api/webhooks/${id}`, { enabled: true, events: ['mailbox.blocked'], url: 'http://localhost:5678/hook' });
    expect(on.status).toBe(200);
    expect(on.json.webhook).toMatchObject({ enabled: true, events: ['mailbox.blocked'], url: 'http://localhost:5678/hook', hasSecret: true });
    const rotated = await h.inject('PUT', `/api/webhooks/${id}`, { secret: 'a-brand-new-secret' });
    expect(rotated.raw).not.toContain('a-brand-new-secret');
    expect(await h.secrets.get(`webhook:${id}`)).toBe('a-brand-new-secret');
    const off = await h.inject('PUT', `/api/webhooks/${id}`, { enabled: false });
    expect(off.json.webhook.enabled).toBe(false);
    expect((await h.inject('PUT', `/api/webhooks/${id}`, { enabled: 'yes' })).status).toBe(400);
    expect((await h.inject('PUT', `/api/webhooks/${id}`, { url: 'ftp://x.test' })).status).toBe(400);
  });

  it('refuses to enable a webhook whose secret is missing', async () => {
    const { h, id } = await created();
    await h.secrets.delete(`webhook:${id}`);
    const res = await h.inject('PUT', `/api/webhooks/${id}`, { enabled: true });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('secret-missing');
    expect((await h.inject('GET', '/api/webhooks')).json.webhooks[0]).toMatchObject({ enabled: false, hasSecret: false });
  });

  it('shows the last failure and clears it when the address changes', async () => {
    const { h, id } = await created();
    h.db.insert(webhookStatus).values({ webhookId: id, state: 'failed', lastError: 'HTTP 500', at: '2026-12-07T09:00:00.000Z' }).run();
    expect((await h.inject('GET', '/api/webhooks')).json.webhooks[0].failure).toEqual({ error: 'HTTP 500', at: '2026-12-07T09:00:00.000Z' });
    const edited = await h.inject('PUT', `/api/webhooks/${id}`, { url: 'https://other.example.test/in' });
    expect(edited.json.webhook.failure).toBeNull();
    expect(h.db.select().from(webhookStatus).all()).toEqual([]);
    h.db.insert(webhookStatus).values({ webhookId: id, state: 'ok', lastError: null, at: '2026-12-07T09:00:00.000Z' }).run();
    expect((await h.inject('GET', '/api/webhooks')).json.webhooks[0].failure).toBeNull();
  });

  it('deletes the webhook, its secret and its status', async () => {
    const { h, id } = await created();
    h.db.insert(webhookStatus).values({ webhookId: id, state: 'failed', lastError: 'HTTP 500', at: '2026-12-07T09:00:00.000Z' }).run();
    expect((await h.inject('DELETE', `/api/webhooks/${id}`)).status).toBe(200);
    expect(await h.secrets.get(`webhook:${id}`)).toBeNull();
    expect(h.settings.current.webhooks).toEqual([]);
    expect(h.db.select().from(webhookStatus).all()).toEqual([]);
    expect((await h.inject('DELETE', `/api/webhooks/${id}`)).status).toBe(404);
  });

  it('"Invia prova" asks the dispatcher for a test event and returns its answer', async () => {
    const { h, id } = await created();
    h.sendTest.mockResolvedValueOnce({ ok: false, status: 502, error: 'HTTP 502' });
    const res = await h.inject('POST', `/api/webhooks/${id}/test`);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: false, status: 502, error: 'HTTP 502' });
    expect(h.sendTest).toHaveBeenCalledWith(id);
    expect((await h.inject('POST', '/api/webhooks/wh_abcdefghij/test')).status).toBe(404);
    expect((await h.inject('POST', '/api/webhooks/nope/test')).status).toBe(400);
  });
});

describe('events the API causes', () => {
  it('discarding the draft of a da approvare lead emits conversation.needs_attention', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf() });
    expect((await h.inject('POST', `/api/drafts/${key}/discard`)).status).toBe(200);
    expect(h.events).toEqual([{ type: 'conversation.needs_attention', spaceKey: 'LO', issueKey: key, data: { status: 'richiede attenzione' } }]);
  });
});
