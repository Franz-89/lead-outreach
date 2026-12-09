import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readSpaceConfig } from '../../../src/server/jira/space-config.js';
import { BASE, makeHarness, server } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('space routes', () => {
  it('PUT /spaces/:key/config rejects hardCap 100 (the maximum is 40) and writes nothing', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const res = await h.inject('PUT', '/api/spaces/LO/config', { limits: { hardCap: 100 } });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('validation');
    expect(res.json.issues.some((i: { path: string }) => i.path === 'limits.hardCap')).toBe(true);
    expect((await readSpaceConfig(h.client, 'LO'))?.limits.hardCap).toBe(40);
    expect(h.runtime.calls).not.toContain('refresh LO');
  });

  it('PUT checks the contact filter with Jira: invalid JQL is 400 invalid-jql and nothing is written', async () => {
    const h = await makeHarness();
    h.seedSpace();
    server.use(
      http.post(`${BASE}/rest/api/3/search/jql`, async ({ request }) => {
        const { jql } = (await request.clone().json()) as { jql: string };
        if (jql.includes('labelz')) return HttpResponse.json({ errorMessages: ['Field labelz does not exist'] }, { status: 400 });
        return undefined; // every other search goes to the fake
      }),
    );
    const bad = await h.inject('PUT', '/api/spaces/LO/config', { contactJql: 'labelz = invia' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe('invalid-jql');
    expect((await readSpaceConfig(h.client, 'LO'))?.contactJql).toBe('');
    const ok = await h.inject('PUT', '/api/spaces/LO/config', { contactJql: 'labels = invia' });
    expect(ok.status).toBe(200);
    expect((await readSpaceConfig(h.client, 'LO'))?.contactJql).toBe('labels = invia');
  });

  it('PUT stores the signature sanitized; the preview route sanitizes without writing', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const res = await h.inject('PUT', '/api/spaces/LO/config', { signatureHtml: '<b>Mario</b><script>x()</script><img src="data:image/png;base64,AA">' });
    expect(res.status).toBe(200);
    expect((await readSpaceConfig(h.client, 'LO'))?.signatureHtml).toBe('<b>Mario</b>');
    const preview = await h.inject('POST', '/api/spaces/LO/signature/preview', { html: '<p onclick="x()">Hi<br><a href="https://a.test">site</a></p>' });
    expect(preview.status).toBe(200);
    expect(preview.json.html).not.toContain('onclick');
    expect(preview.json.text).toBe('Hi\nsite (https://a.test)');
    expect((await readSpaceConfig(h.client, 'LO'))?.signatureHtml).toBe('<b>Mario</b>');
  });

  it('PUT validates and stores the email style; old configs get the default', async () => {
    const h = await makeHarness();
    h.seedSpace();
    expect((await readSpaceConfig(h.client, 'LO'))?.emailStyle).toEqual({ font: 'arial', sizePx: 14, color: '#222222' });
    const style = { font: 'verdana', sizePx: 16, color: '#336699' };
    expect((await h.inject('PUT', '/api/spaces/LO/config', { emailStyle: style })).status).toBe(200);
    expect((await readSpaceConfig(h.client, 'LO'))?.emailStyle).toEqual(style);
    for (const bad of [{ ...style, color: 'red' }, { ...style, sizePx: 11 }, { ...style, sizePx: 21 }, { ...style, font: 'comic' }]) {
      expect((await h.inject('PUT', '/api/spaces/LO/config', { emailStyle: bad })).status).toBe(400);
    }
  });

  it('the email preview route renders the whole email without writing', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const res = await h.inject('POST', '/api/spaces/LO/email/preview', {
      signatureHtml: '<b>Mario</b><script>x()</script>',
      style: { font: 'tahoma', sizePx: 15, color: '#445566' },
    });
    expect(res.status).toBe(200);
    expect(res.json.html).toContain('<!DOCTYPE html>');
    expect(res.json.html).toContain('font-family:Tahoma, Geneva, sans-serif;font-size:15px');
    expect(res.json.html).toContain('<div class="signature"><b>Mario</b></div>');
    expect(res.json.html).not.toContain('<script');
    expect(res.json.text).toContain('Mario');
    expect(res.json.text).toContain('disiscrivimi');
    expect((await h.inject('POST', '/api/spaces/LO/email/preview', { signatureHtml: '', style: { font: 'arial', sizePx: 14, color: 'nope' } })).status).toBe(400);
    expect((await readSpaceConfig(h.client, 'LO'))?.signatureHtml).toBe('');
  });

  it('PUT merges a partial change, keeps the rest and tells the runtime', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const res = await h.inject('PUT', '/api/spaces/LO/config', { autoMode: true, limits: { dailyCap: 15 } });
    expect(res.status).toBe(200);
    const stored = await readSpaceConfig(h.client, 'LO');
    expect(stored).toMatchObject({ autoMode: true, company: 'Acme', limits: { dailyCap: 15, hardCap: 40, delaySec: [90, 420] } });
    expect(h.runtime.calls).toContain('refresh LO');
  });

  it('PUT rejects unknown keys, a wrong space key and a bad value', async () => {
    const h = await makeHarness();
    h.seedSpace();
    expect((await h.inject('PUT', '/api/spaces/LO/config', { nonsense: 1 })).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/LO/config', { spaceKey: 'OTHER' })).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/LO/config', { limits: { windows: [['12:00', '09:00']] } })).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/lo/config', {})).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/ZZ/config', { autoMode: true })).status).toBe(404);
  });

  it('GET /spaces/:key/config returns the config, 404 when absent', async () => {
    const h = await makeHarness();
    expect((await h.inject('GET', '/api/spaces/LO/config')).status).toBe(404);
    h.seedSpace();
    const res = await h.inject('GET', '/api/spaces/LO/config');
    expect(res.json.config).toMatchObject({ spaceKey: 'LO', company: 'Acme' });
  });

  it('GET /spaces lists the Jira spaces with their configuration state', async () => {
    const h = await makeHarness();
    h.seedSpace();
    h.runtimeState.current = { lease: { machineId: 'machine-1', machineName: 'test-pc', expiresAt: '2026-12-07T10:10:00Z', acquiredAt: '2026-12-07T10:00:00Z' }, heldByThisPc: true, paused: true };
    const res = await h.inject('GET', '/api/spaces');
    expect(res.status).toBe(200);
    expect(res.json.spaces).toEqual([
      { key: 'LO', name: 'Leads', configured: true, company: 'Acme', mailbox: 'sender@example.com', autoMode: false, allowExternalApproval: false, paused: true, heldByThisPc: true, handedOver: false, leaseHolder: { machineName: 'test-pc', expiresAt: '2026-12-07T10:10:00Z' } },
      { key: 'XX', name: 'Other', configured: false },
    ]);
  });

  it('lease/take: 200 when taken, 409 with the holder when not takeable', async () => {
    const h = await makeHarness();
    h.seedSpace();
    expect((await h.inject('POST', '/api/spaces/LO/lease/take')).status).toBe(200);
    h.runtimeState.current = { lease: { machineId: 'other', machineName: 'altro-pc', expiresAt: '2030-01-01T00:00:00Z', acquiredAt: '2029-01-01T00:00:00Z' }, heldByThisPc: false, paused: false };
    const res = await h.inject('POST', '/api/spaces/LO/lease/take');
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('lease-not-takeable');
    expect(res.json.message).toContain('altro-pc');
  });

  it('lease/release: the holder hands over (optionally to a PC); another PC gets 409', async () => {
    const h = await makeHarness();
    expect((await h.inject('POST', '/api/spaces/LO/lease/release')).status).toBe(200);
    expect((await h.inject('POST', '/api/spaces/LO/lease/release', { toMachineId: 'm2', toMachineName: 'pc2' })).status).toBe(200);
    expect(h.runtime.calls).toEqual(['release LO', 'release LO to m2']);
    expect((await h.inject('POST', '/api/spaces/LO/lease/release', { nope: 1 })).status).toBe(400);
    h.runtimeState.current = { lease: null, heldByThisPc: false, paused: false };
    const res = await h.inject('POST', '/api/spaces/LO/lease/release');
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('not-lease-holder');
  });

  it('PUT rejects dailyCap above hardCap, also when only one of them changes', async () => {
    const h = await makeHarness();
    h.seedSpace();
    expect((await h.inject('PUT', '/api/spaces/LO/config', { limits: { dailyCap: 30, hardCap: 25 } })).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/LO/config', { limits: { dailyCap: 41 } })).status).toBe(400);
    expect((await h.inject('PUT', '/api/spaces/LO/config', { limits: { hardCap: 10 } })).status).toBe(400); // default dailyCap is 20
    expect((await h.inject('PUT', '/api/spaces/LO/config', { limits: { dailyCap: 10, hardCap: 10 } })).status).toBe(200);
  });

  it('pause and resume go to the runtime', async () => {
    const h = await makeHarness();
    expect((await h.inject('POST', '/api/spaces/LO/pause')).json).toEqual({ paused: true });
    expect((await h.inject('POST', '/api/spaces/LO/resume')).json).toEqual({ paused: false });
    expect(h.runtime.calls).toEqual(['pause LO', 'resume LO']);
  });

  it('answers 409 jira-not-configured while Jira is not set up', async () => {
    const h = await makeHarness({ jira: false });
    const res = await h.inject('GET', '/api/spaces/LO/config');
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('jira-not-configured');
  });
});
