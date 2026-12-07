import { tmpdir } from 'node:os';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { createMockApp, mockRequested, type MockApp } from '../../src/server/mock/index.js';

describe('mock mode switch', () => {
  it('is off unless MOCK=1, and only from the environment', () => {
    expect(mockRequested({})).toBe(false);
    expect(mockRequested({ MOCK: '' })).toBe(false);
    expect(mockRequested({ MOCK: '0' })).toBe(false);
    expect(mockRequested({ MOCK: '1' })).toBe(true);
  });

  it('refuses to start in production, and rejects values other than 1', () => {
    expect(() => mockRequested({ MOCK: '1', NODE_ENV: 'production' })).toThrow(/production/);
    expect(() => mockRequested({ MOCK: 'true' })).toThrow(/MOCK must be "1"/);
  });
});

describe('mock app', () => {
  const previous = process.env.LEAD_OUTREACH_DATA_DIR;
  let mock: MockApp | undefined;
  afterAll(async () => {
    await mock?.stop();
    if (previous === undefined) delete process.env.LEAD_OUTREACH_DATA_DIR;
    else process.env.LEAD_OUTREACH_DATA_DIR = previous;
  });

  it('works in a temporary directory, flags itself, and serves the demo data through the real routes', async () => {
    mock = await createMockApp();
    expect(mock.dir.startsWith(tmpdir())).toBe(true);
    expect(process.env.LEAD_OUTREACH_DATA_DIR).toBe(mock.dir);

    const app = await buildApp(mock.deps);
    const get = async (url: string) => (await app.inject({ method: 'GET', url })).json();
    expect((await get('/api/health')).mock).toBe(true);

    const { spaces } = await get('/api/spaces');
    const byKey = Object.fromEntries(spaces.map((s: { key: string }) => [s.key, s]));
    expect(byKey.HCASA).toMatchObject({ configured: true, heldByThisPc: true, paused: false });
    expect(byKey.HHR).toMatchObject({ heldByThisPc: false, leaseHolder: { machineName: 'PC-Ufficio-Tommaso' } });
    expect(byKey.STILO).toMatchObject({ heldByThisPc: false, handedOver: true, paused: true, leaseHolder: null });

    const { mailboxes } = await get('/api/health/mailboxes');
    const lights = mailboxes.map((m: { light: string; manuallyUnblocked: boolean }) => `${m.light}${m.manuallyUnblocked ? '*' : ''}`);
    expect(lights.sort()).toEqual(['green', 'red', 'red*', 'yellow']);

    expect((await get('/api/spaces/HCASA/badges')).daApprovare).toBe(2); // 3 drafts, one already approved
    const drafts = (await get('/api/spaces/HCASA/conversations?filter=da_approvare')).conversations as { draftApproved: boolean }[];
    expect(drafts.map((d) => d.draftApproved).sort()).toEqual([false, false, true]);
    const failed = (await get('/api/spaces/STILO/jobs')).jobs[0];
    expect(failed).toMatchObject({ state: 'failed', error: 'nessun template di partenza' });

    // Approving one draft in the mock changes the queue, and sends nothing.
    const approve = await app.inject({ method: 'POST', url: '/api/drafts/approve', payload: { issueKeys: ['HCASA-2'] } });
    expect(approve.json().results).toEqual([{ issueKey: 'HCASA-2', ok: true }]);
    expect((await get('/api/spaces/HCASA/queue')).items.some((i: { issueKey: string; kind: string }) => i.issueKey === 'HCASA-2' && i.kind === 'reply')).toBe(true);
    await app.close();
  });
});
