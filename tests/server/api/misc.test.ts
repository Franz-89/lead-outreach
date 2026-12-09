import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { queue } from '../../../src/server/db/schema.js';
import { newTemplateId } from '../../../src/server/templates/model.js';
import { makeHarness, server, testConfig } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const template = (patch: Record<string, unknown> = {}) => ({
  id: newTemplateId(),
  spaceKey: 'LO',
  language: 'it',
  kind: 'first',
  subject: 'Una proposta per {azienda}',
  body: 'Buongiorno {nome}, scrivo per presentarvi la nostra offerta.',
  createdAt: '2026-12-07T09:00:00.000Z',
  ...patch,
});

describe('queue route', () => {
  it('lists pending and claimed items with the lead, in due order, and the state of this PC', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const { key } = h.seedLead({ status: 'da contattare', email: 'mario@example.it' });
    h.db.insert(queue).values([
      { spaceKey: 'LO', issueKey: key, kind: 'first', dueAt: '2026-12-08T09:00:00.000Z' },
      { spaceKey: 'LO', issueKey: 'LO-77', kind: 'reply', dueAt: '2026-12-07T09:00:00.000Z', payload: { mailbox: 'other@example.com' } },
      { spaceKey: 'LO', issueKey: 'LO-78', kind: 'first', dueAt: '2026-12-07T08:00:00.000Z', state: 'done' },
    ]).run();
    h.runtimeState.current = { lease: null, heldByThisPc: true, paused: true };
    const res = await h.inject('GET', '/api/spaces/LO/queue');
    expect(res.status).toBe(200);
    expect(res.json.paused).toBe(true);
    expect(res.json.items.map((i: { issueKey: string }) => i.issueKey)).toEqual(['LO-77', key]);
    expect(res.json.items[0]).toMatchObject({ kind: 'reply', mailbox: 'other@example.com', email: null });
    expect(res.json.items[1]).toMatchObject({ kind: 'first', mailbox: 'sender@example.com', email: 'mario@example.it' });
  });
});

describe('template routes', () => {
  it('PUT stores the templates of a language and GET returns them filtered', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const first = template();
    const follow = template({ kind: 'followup1' });
    const put = await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [first, follow] });
    expect(put.json).toEqual({ ok: true, count: 2 });
    const all = await h.inject('GET', '/api/spaces/LO/templates');
    expect(all.json.language).toBe('it');
    expect(all.json.languages).toEqual(['it']);
    expect(all.json.templates).toHaveLength(2);
    const only = await h.inject('GET', '/api/spaces/LO/templates?lang=it&kind=followup1');
    expect(only.json.templates.map((t: { id: string }) => t.id)).toEqual([follow.id]);
    expect((await h.inject('GET', '/api/spaces/LO/templates?lang=xx&kind=first')).json.templates).toEqual([]);
  });

  it('PUT rejects templates of another space or language, and an invalid template', async () => {
    const h = await makeHarness();
    h.seedSpace();
    expect((await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [template({ language: 'en' })] })).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [template({ spaceKey: 'XX' })] })).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [template({ subject: '' })] })).status).toBe(400);
    expect(h.fake.issues[0]!.properties.size).toBe(1); // only the config
  });

  it('PUT marks and unmarks emptied kinds and GET exposes them without touching untouched empty kinds', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const first = template({ kind: 'first' });
    const follow1 = template({ kind: 'followup1' });
    // Initial save: followup2 never had templates so it is NOT marked emptied; property is not written.
    await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [first, follow1] });
    expect((await h.inject('GET', '/api/spaces/LO/templates')).json.emptied).toEqual([]);
    expect(h.fake.issues[0]!.properties.has('lead-outreach.templates.it.emptied')).toBe(false);

    // Deleting the last template of followup1 and disabling the last template of first marks both as emptied.
    await h.inject('PUT', '/api/spaces/LO/templates', {
      language: 'it',
      templates: [{ ...first, disabled: true }],
    });
    expect((await h.inject('GET', '/api/spaces/LO/templates')).json.emptied).toEqual(['first', 'followup1']);

    // Saving again without changing emptied kinds still preserves followup1 even though its previous count is now 0.
    await h.inject('PUT', '/api/spaces/LO/templates', {
      language: 'it',
      templates: [{ ...first, subject: 'Oggetto aggiornato', disabled: true }],
    });
    expect((await h.inject('GET', '/api/spaces/LO/templates')).json.emptied).toEqual(['first', 'followup1']);

    // Re-enabling first unmarks first while keeping followup1 emptied.
    await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [first] });
    expect((await h.inject('GET', '/api/spaces/LO/templates')).json.emptied).toEqual(['followup1']);

    // Adding a template for followup1 clears the emptied set.
    await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [first, follow1] });
    expect((await h.inject('GET', '/api/spaces/LO/templates')).json.emptied).toEqual([]);
  });

  it('PUT on a space that was never prepared is 404 and creates no config issue', async () => {
    const h = await makeHarness();
    expect((await h.inject('PUT', '/api/spaces/LO/templates', { language: 'it', templates: [] })).status).toBe(404);
    expect(h.fake.issues).toHaveLength(0);
  });

  it('generate queues a job with the default counts and /jobs/:id reports it', async () => {
    const h = await makeHarness();
    h.seedSpace(testConfig({ offer: 'Widgets for everybody.' }));
    const res = await h.inject('POST', '/api/spaces/LO/templates/generate', { kind: 'first', language: 'it' });
    expect(res.status).toBe(202);
    const job = await h.inject('GET', `/api/jobs/${res.json.jobId}`);
    expect(job.json).toMatchObject({ type: 'generate-templates', state: 'pending', progress: 0, error: null });
    expect(job.json.params).toMatchObject({ spaceKey: 'LO', kind: 'first', language: 'it', count: 200, brief: 'Widgets for everybody.' });
    const follow = await h.inject('POST', '/api/spaces/LO/templates/generate', { kind: 'followup2', language: 'de', count: 7, brief: 'Kurz.' });
    expect((await h.inject('GET', `/api/jobs/${follow.json.jobId}`)).json.params).toMatchObject({ count: 7, brief: 'Kurz.' });
    expect((await h.inject('POST', '/api/spaces/LO/templates/generate', { kind: 'first', language: 'italiano' })).status).toBe(400);
    expect((await h.inject('POST', '/api/spaces/LO/templates/generate', { kind: 'first', language: 'it', count: 5000 })).status).toBe(400);
    expect((await h.inject('GET', '/api/jobs/999')).status).toBe(404);
    expect((await h.inject('GET', '/api/jobs/abc')).status).toBe(400);
  });
});

describe('health routes', () => {
  it('GET /health/mailboxes reports the traffic light, fail-closed before the checks passed', async () => {
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/health/mailboxes');
    expect(res.status).toBe(200);
    expect(res.json.mailboxes).toHaveLength(1);
    expect(res.json.mailboxes[0]).toMatchObject({ address: 'sender@example.com', light: 'red', blocked: true, manuallyUnblocked: false });
    expect(res.json.mailboxes[0].problems[0]).toContain('preflight');
  });

  it('unblock turns a blocked mailbox into red + manuallyUnblocked; 409 when not blocked; 404 when unknown', async () => {
    const h = await makeHarness();
    const res = await h.inject('POST', '/api/health/mailboxes/sender@example.com/unblock');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ light: 'red', blocked: false, manuallyUnblocked: true });
    expect(res.json.checks.some((c: { check: string }) => c.check === 'manual-unblock')).toBe(false);
    const list = await h.inject('GET', '/api/health/mailboxes');
    expect(list.json.mailboxes[0].manuallyUnblocked).toBe(true);
    expect((await h.inject('POST', '/api/health/mailboxes/sender@example.com/unblock')).status).toBe(409);
    expect((await h.inject('POST', '/api/health/mailboxes/nobody@example.com/unblock')).status).toBe(404);
  });

  it('pause and resume of a mailbox are written to the shared configuration of every space that uses it', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const other = h.fake.addIssue('XX', '[Lead Outreach] Configurazione', ['lead-outreach-config']);
    other.properties.set('lead-outreach.config', testConfig({ spaceKey: 'XX' }));
    const configOf = (project: string) =>
      h.fake.issues.find((i) => i.project === project && i.labels.includes('lead-outreach-config'))!.properties.get('lead-outreach.config') as { mailboxPaused: boolean };

    const res = await h.inject('POST', '/api/health/mailboxes/sender@example.com/pause');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ paused: true, spaces: ['LO', 'XX'] });
    expect([configOf('LO').mailboxPaused, configOf('XX').mailboxPaused]).toEqual([true, true]);
    expect(h.runtime.calls).toEqual(expect.arrayContaining(['refresh LO', 'refresh XX']));
    expect((await h.inject('GET', '/api/health/mailboxes')).json.mailboxes[0]).toMatchObject({ address: 'sender@example.com', paused: true });

    expect((await h.inject('POST', '/api/health/mailboxes/sender@example.com/resume')).json).toMatchObject({ paused: false });
    expect([configOf('LO').mailboxPaused, configOf('XX').mailboxPaused]).toEqual([false, false]);
    expect((await h.inject('GET', '/api/health/mailboxes')).json.mailboxes[0].paused).toBe(false);
  });

  it('a mailbox that is not configured is 404, and one no space uses is 409', async () => {
    const h = await makeHarness();
    expect((await h.inject('POST', '/api/health/mailboxes/nobody@example.com/pause')).status).toBe(404);
    const res = await h.inject('POST', '/api/health/mailboxes/sender@example.com/pause');
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('mailbox-not-used');
  });
});

describe('settings routes', () => {
  it('GET /settings shows what is configured and whether credentials are stored, never the secrets', async () => {
    const h = await makeHarness();
    await h.secrets.set('jira-token', 'tok-secret');
    const res = await h.inject('GET', '/api/settings');
    expect(res.json.jira).toEqual({ baseUrl: 'https://example.atlassian.net', email: 'me@example.com', credentialsStored: true });
    expect(res.json.mailboxes[0]).toMatchObject({ address: 'sender@example.com', credentialsStored: false });
    expect(res.json.machine).toEqual({ id: 'machine-1', name: 'test-pc' });
    expect(res.raw).not.toContain('tok-secret');
  });

  it('PUT /settings/ai changes the provider and keeps the rest', async () => {
    const h = await makeHarness();
    const res = await h.inject('PUT', '/api/settings/ai', { provider: 'codex' });
    expect(res.json).toEqual({ ai: { provider: 'codex' } });
    expect(h.settings.current.ai.provider).toBe('codex');
    expect(h.settings.current.mailboxes).toHaveLength(1);
    expect((await h.inject('PUT', '/api/settings/ai', { provider: 'x' })).status).toBe(400);
  });
});
