import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readSpaceConfig } from '../../../src/server/jira/space-config.js';
import { LOCAL_HEADERS, makeHarness, server } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const mapping = { email: 'customfield_1', firstName: 'customfield_2' };
const applyBody = (extra: Record<string, unknown> = {}) => ({
  company: 'Acme',
  mailbox: 'sender@example.com',
  defaultLanguage: 'it',
  fieldMap: mapping,
  ...extra,
});

describe('setup routes', () => {
  it('POST /setup/spaces/:key/apply without confirm is rejected and creates nothing', async () => {
    const h = await makeHarness();
    const res = await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody());
    expect(res.status).toBe(400);
    expect(h.fake.fields).toHaveLength(0);
    expect(h.fake.issues).toHaveLength(0);
    const no = await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody({ confirm: false }));
    expect(no.status).toBe(400);
    expect(h.fake.fields).toHaveLength(0);
  });

  it('GET /setup/spaces/:key/plan is read-only and lists what would be created', async () => {
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/setup/spaces/LO/plan');
    expect(res.status).toBe(200);
    expect(res.json.plan.create).toHaveLength(5);
    expect(h.fake.fields).toHaveLength(0);
    expect(h.fake.issues).toHaveLength(0);
  });

  it('apply with confirm creates the fields and the config issue and maps the managed fields', async () => {
    const h = await makeHarness();
    const res = await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody({ confirm: true }));
    expect(res.status).toBe(200);
    expect(h.fake.fields).toHaveLength(5);
    const cfg = await readSpaceConfig(h.client, 'LO');
    expect(cfg).toMatchObject({ spaceKey: 'LO', company: 'Acme', mailbox: 'sender@example.com', autoMode: false });
    expect(cfg?.fieldMap.email).toBe('customfield_1');
    const status = h.fake.fields.find((f) => f.name === 'Outreach stato')!;
    expect(cfg?.fieldMap.outreachStatus).toBe(status.id);
    expect(cfg?.fieldMap.draftState).toBe(status.id);
    expect(res.json.manualSteps.length).toBeGreaterThan(0);
    expect(h.runtime.calls).toContain('reload');
  });

  it('apply puts the managed fields on the project screens', async () => {
    const h = await makeHarness();
    const res = await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody({ confirm: true }));
    expect(res.status).toBe(200);
    expect(h.fake.screens.length).toBeGreaterThan(0);
    for (const screen of h.fake.screens) expect(screen.tabs[0]!.fieldIds).toHaveLength(5);
  });

  it('a team-managed space is refused with an Italian message and nothing is created', async () => {
    const h = await makeHarness();
    h.fake.setProjectStyle('LO', 'next-gen');
    const plan = await h.inject('GET', '/api/setup/spaces/LO/plan');
    expect(plan.status).toBe(422);
    expect(plan.json.message).toMatch(/gestito dal team/);
    const res = await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody({ confirm: true }));
    expect(res.status).toBe(422);
    expect(h.fake.fields).toHaveLength(0);
    expect(h.fake.issues).toHaveLength(0);
  });

  it('applying again keeps the limits and the automatic mode of the space', async () => {
    const h = await makeHarness();
    await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody({ confirm: true }));
    await h.inject('PUT', '/api/spaces/LO/config', { autoMode: true, limits: { dailyCap: 12 } });
    await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody({ confirm: true, company: 'Acme Srl' }));
    expect(h.fake.fields).toHaveLength(5);
    expect(await readSpaceConfig(h.client, 'LO')).toMatchObject({ company: 'Acme Srl', autoMode: true, limits: { dailyCap: 12 } });
  });

  it('apply refuses, before any write, when an existing field has an incompatible type', async () => {
    const h = await makeHarness();
    h.fake.addField('Outreach stato', 'com.atlassian.jira.plugin.system.customfieldtypes:textfield');
    const res = await h.inject('POST', '/api/setup/spaces/LO/apply', applyBody({ confirm: true }));
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('field-conflict');
    expect(h.fake.fields).toHaveLength(1);
    expect(h.fake.issues).toHaveLength(0);
  });

  it('POST /setup/jira/test reports success with the spaces and failure as ok:false', async () => {
    const h = await makeHarness({ jira: false });
    const body = { baseUrl: 'https://example.atlassian.net/', email: 'me@example.com', token: 'tok-123' };
    const ok = await h.inject('POST', '/api/setup/jira/test', body);
    expect(ok.json).toEqual({ ok: true, user: { displayName: 'Tommaso' }, spaces: [{ key: 'LO', name: 'Leads' }] });
    expect((await h.inject('POST', '/api/setup/jira/test', { ...body, baseUrl: 'ftp://x' })).status).toBe(400);
    expect((await h.inject('POST', '/api/setup/jira/test', { ...body, token: '' })).status).toBe(400);
  });

  it('POST /setup/jira saves the token in the keyring store only, and the site in the settings', async () => {
    const h = await makeHarness({ jira: false });
    h.settings.current = { ai: { provider: 'claude' }, mailboxes: [], autoUpdate: true };
    const res = await h.inject('POST', '/api/setup/jira', { baseUrl: 'https://x.atlassian.net', email: 'me@x.it', token: 'tok-secret-xyz' });
    expect(res.status).toBe(200);
    expect(await h.secrets.get('jira-token')).toBe('tok-secret-xyz');
    expect(h.settings.current.jira).toEqual({ baseUrl: 'https://x.atlassian.net', email: 'me@x.it' });
    expect(JSON.stringify(h.settings.current)).not.toContain('tok-secret-xyz');
    expect(res.raw).not.toContain('tok-secret-xyz');
    expect(h.runtime.calls).toContain('reload');
  });

  it('POST /setup/ai/test reports the check of the chosen provider', async () => {
    const h = await makeHarness();
    expect((await h.inject('POST', '/api/setup/ai/test', { provider: 'codex' })).json).toEqual({ provider: 'codex', ok: true, version: 'codex 1.0' });
    expect((await h.inject('POST', '/api/setup/ai/test', { provider: 'gpt' })).status).toBe(400);
  });

  describe('mailboxes', () => {
    const body = { address: 'New@Example.com', displayName: 'Nuova', password: 'p4ss-w0rd-secret' };

    it('POST /setup/mailboxes keeps the password in the secret store and never echoes it', async () => {
      const h = await makeHarness();
      const res = await h.inject('POST', '/api/setup/mailboxes', body);
      expect(res.status).toBe(200);
      expect(await h.secrets.get('mailbox:new@example.com')).toBe('p4ss-w0rd-secret');
      expect(res.raw).not.toContain('p4ss-w0rd-secret');
      expect(res.json.mailbox).toMatchObject({ address: 'new@example.com', smtpHost: 'smtp.ionos.it', imapHost: 'imap.ionos.it', firstUseDate: '2026-12-07' });
      expect(JSON.stringify(h.settings.current)).not.toContain('p4ss-w0rd-secret');
      expect(h.settings.current.mailboxes.map((m) => m.address)).toContain('new@example.com');
      expect(h.runtime.calls).toContain('reload');
    });

    it('updates an existing mailbox instead of duplicating it', async () => {
      const h = await makeHarness();
      await h.inject('POST', '/api/setup/mailboxes', body);
      await h.inject('POST', '/api/setup/mailboxes', { ...body, displayName: 'Rinominata' });
      expect(h.settings.current.mailboxes.filter((m) => m.address === 'new@example.com')).toHaveLength(1);
      expect(h.settings.current.mailboxes.find((m) => m.address === 'new@example.com')?.displayName).toBe('Rinominata');
    });

    it('rejects a missing password and unknown keys without storing anything', async () => {
      const h = await makeHarness();
      expect((await h.inject('POST', '/api/setup/mailboxes', { address: 'a@b.it', displayName: 'A' })).status).toBe(400);
      const res = await h.inject('POST', '/api/setup/mailboxes', { ...body, extra: 1 });
      expect(res.status).toBe(400);
      expect(res.raw).not.toContain('p4ss-w0rd-secret');
      expect(await h.secrets.get('mailbox:new@example.com')).toBeNull();
    });

    it('a malformed JSON body never echoes any part of the body', async () => {
      const h = await makeHarness();
      const res = await h.app.inject({ method: 'POST', url: '/api/setup/mailboxes', headers: { ...LOCAL_HEADERS, 'content-type': 'application/json' }, payload: '{"password":"p4ss-w0rd-secret",' });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain('p4ss');
    });

    it('POST /setup/mailboxes/:address/test uses the stored password', async () => {
      const h = await makeHarness();
      await h.inject('POST', '/api/setup/mailboxes', body);
      const res = await h.inject('POST', '/api/setup/mailboxes/new@example.com/test');
      expect(res.json).toEqual({ smtp: 'ok', imap: 'ok' });
      expect((await h.inject('POST', '/api/setup/mailboxes/nobody@example.com/test')).status).toBe(404);
      await h.secrets.delete('mailbox:new@example.com');
      expect((await h.inject('POST', '/api/setup/mailboxes/new@example.com/test')).json.error).toBe('no-credentials');
    });
  });
});
