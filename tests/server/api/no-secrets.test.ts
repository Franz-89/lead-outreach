import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { logActivity } from '../../../src/server/jira/activity.js';
import { draftOf, LOCAL_HEADERS, makeHarness, server } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const PASSWORD = 'pw-never-echo-0451';
const TOKEN = 'tok-never-echo-0451';
const WEBHOOK_SECRET = 'whsec-never-echo-0451';

/** Every key at any depth of a parsed JSON value. */
function keysOf(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keysOf(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      keysOf(v, out);
    }
  }
  return out;
}

describe('no secret ever leaves through the API', () => {
  it('a malformed JSON body to setup/mailboxes echoes nothing of it', async () => {
    const h = await makeHarness();
    for (const payload of ['{"password":"x', '{"password":"pw-never-echo-0451",', 'password=pw-never-echo-0451']) {
      const res = await h.app.inject({ method: 'POST', url: '/api/setup/mailboxes', headers: { ...LOCAL_HEADERS, 'content-type': 'application/json' }, payload });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toMatch(/pw-never|password|"x/);
    }
  });

  it('walks every route: no response has a password key or contains a password or token value', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ draft: draftOf() });
    h.seedLead({ status: 'conclusa' });
    await logActivity(h.client, key, { direction: 'in', at: '2026-12-02T09:00:00Z', subject: 'Re: Proposta', body: 'Interessante, mi spieghi di più per favore?', messageId: '<reply-1@example.it>' });
    await h.secrets.set('jira-token', TOKEN);
    await h.secrets.set('mailbox:sender@example.com', PASSWORD);

    // `/api/settings/mcp` and `/api/settings/mcp/regenerate` are deliberately NOT walked: they are the one place that
    // returns a secret (the MCP bearer token), because the settings page has to show the client configuration.
    // They sit behind the local-only Host/Origin check (tests/server/security) and `GET /api/settings` is walked
    // here to prove the token is not in it (tests/server/mcp/mcp.test.ts checks that too).
    const requests: [string, string, unknown?][] = [
      ['GET', '/api/health'],
      ['POST', '/api/setup/jira/test', { baseUrl: 'https://example.atlassian.net', email: 'me@example.com', token: TOKEN }],
      ['POST', '/api/setup/jira', { baseUrl: 'https://example.atlassian.net', email: 'me@example.com', token: TOKEN }],
      ['POST', '/api/setup/ai/test', { provider: 'claude' }],
      ['POST', '/api/setup/mailboxes', { address: 'new@example.com', displayName: 'Nuova', password: PASSWORD }],
      ['POST', '/api/setup/mailboxes', { address: 'bad', displayName: 'Nuova', password: PASSWORD }],
      ['POST', '/api/setup/mailboxes/sender@example.com/test'],
      ['GET', '/api/setup/spaces/LO/plan'],
      ['POST', '/api/setup/spaces/LO/apply', { confirm: true, company: 'Acme', mailbox: 'sender@example.com', defaultLanguage: 'it', fieldMap: { email: 'customfield_1' } }],
      ['POST', '/api/setup/spaces/LO/apply', { company: 'Acme', password: PASSWORD }],
      ['GET', '/api/spaces'],
      ['GET', '/api/spaces/LO/config'],
      ['PUT', '/api/spaces/LO/config', { autoMode: false }],
      ['POST', '/api/spaces/LO/lease/take'],
      ['POST', '/api/spaces/LO/pause'],
      ['POST', '/api/spaces/LO/resume'],
      ['GET', '/api/spaces/LO/conversations'],
      ['GET', `/api/conversations/${key}`],
      ['POST', `/api/conversations/${key}/seen`],
      ['PUT', `/api/drafts/${key}`, { body: 'Nuovo testo.' }],
      ['POST', '/api/drafts/approve', { drafts: [{ issueKey: key, createdAt: '2026-12-07T09:30:00.000Z' }] }],
      ['POST', `/api/drafts/${key}/regenerate`],
      ['POST', `/api/drafts/${key}/discard`],
      ['GET', '/api/spaces/LO/queue'],
      ['GET', '/api/spaces/LO/templates'],
      ['PUT', '/api/spaces/LO/templates', { language: 'it', templates: [] }],
      ['POST', '/api/spaces/LO/templates/generate', { kind: 'first', language: 'it' }],
      ['GET', '/api/jobs/1'],
      ['GET', '/api/health/mailboxes'],
      ['POST', '/api/health/mailboxes/sender@example.com/unblock'],
      ['GET', '/api/spaces/LO/badges'],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings/ai', { provider: 'claude' }],
      ['GET', '/api/webhooks'],
      ['POST', '/api/webhooks', { url: 'https://hooks.example.test/in', secret: WEBHOOK_SECRET, events: ['draft.created'] }],
      ['POST', '/api/webhooks', { url: 'ftp://bad.example.test', secret: WEBHOOK_SECRET, events: ['draft.created'] }],
      ['PUT', '/api/webhooks/WEBHOOK_ID', { enabled: true, secret: WEBHOOK_SECRET }],
      ['POST', '/api/webhooks/WEBHOOK_ID/test'],
      ['GET', '/api/webhooks'],
      ['DELETE', '/api/webhooks/WEBHOOK_ID'],
      ['GET', '/api/no-such-route'],
    ];
    const statuses: Record<string, number> = {};
    let webhookId = 'wh_unknown0000';
    for (const [method, rawUrl, body] of requests) {
      const url = rawUrl.replace('WEBHOOK_ID', webhookId);
      const res = await h.inject(method, url, body);
      if (method === 'POST' && url === '/api/webhooks' && res.status === 201) webhookId = res.json.webhook.id;
      statuses[`${method} ${url}`] = res.status;
      const label = `${method} ${url} (${res.status})`;
      expect(res.raw, label).not.toContain(PASSWORD);
      expect(res.raw, label).not.toContain(TOKEN);
      expect(res.raw, label).not.toContain(WEBHOOK_SECRET);
      // `hasSecret` is the one allowed name: a boolean that says a secret is stored, never the secret.
      expect(keysOf(res.json).filter((k) => /password|token|secret/i.test(k) && k !== 'hasSecret'), label).toEqual([]);
    }
    // The walk is only meaningful if the routes were really exercised.
    expect(statuses['POST /api/setup/mailboxes/sender@example.com/test']).toBe(200);
    expect(statuses['GET /api/settings']).toBe(200);
    expect(statuses['POST /api/setup/mailboxes']).toBeDefined();
    expect(Object.values(statuses).filter((s) => s === 200).length).toBeGreaterThanOrEqual(20);
    expect(statuses['POST /api/webhooks']).toBeDefined();
    expect(JSON.stringify(h.settings.current)).not.toMatch(/pw-never|tok-never|whsec-never/);
  });
});
