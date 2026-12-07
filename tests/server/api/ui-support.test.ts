import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { jobs } from '../../../src/server/db/schema.js';
import { draftOf, makeHarness, server } from './harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('routes that the web interface needs', () => {
  it('GET /spaces/:key/leads lists every lead of the space, never contacted ones included, nothing of other spaces', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const a = h.seedLead({ status: 'da contattare', email: 'a@example.it' });
    const b = h.seedLead({ status: 'conclusa', email: 'b@example.it' });
    const res = await h.inject('GET', '/api/spaces/LO/leads');
    expect(res.status).toBe(200);
    expect(res.json.leads.map((l: { issueKey: string }) => l.issueKey).sort()).toEqual([a.key, b.key].sort());
    expect(res.json.leads[0]).toHaveProperty('status');
    expect((await h.inject('GET', '/api/spaces/NOPE/leads')).json.leads).toEqual([]);
    expect((await h.inject('GET', '/api/spaces/bad-key/leads')).status).toBe(400);
  });

  it('GET /spaces/:key/jobs lists the recent jobs of the space with state, progress and error', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const now = '2026-12-07T09:00:00.000Z';
    h.db.insert(jobs).values([
      { type: 'translate-templates', params: JSON.stringify({ spaceKey: 'LO', fromLang: 'it', toLang: 'de' }), state: 'failed', error: 'nessun template di partenza', updatedAt: now },
      { type: 'generate-templates', params: JSON.stringify({ spaceKey: 'LO', kind: 'first', language: 'it', count: 40, brief: 'x' }), state: 'running', progress: 20, updatedAt: now },
      { type: 'generate-templates', params: JSON.stringify({ spaceKey: 'OTHER', kind: 'first', language: 'it', count: 40, brief: 'x' }), state: 'done', updatedAt: now },
    ]).run();
    const res = await h.inject('GET', '/api/spaces/LO/jobs');
    expect(res.status).toBe(200);
    expect(res.json.jobs).toHaveLength(2);
    expect(res.json.jobs[0]).toMatchObject({ type: 'generate-templates', state: 'running', progress: 20 });
    expect(res.json.jobs[1]).toMatchObject({ type: 'translate-templates', state: 'failed', error: 'nessun template di partenza' });
  });

  it('GET /setup/fields lists the Jira fields (id, name, custom) and nothing else', async () => {
    const h = await makeHarness();
    h.fake.addField('Email contatto', 'com.atlassian.jira.plugin.system.customfieldtypes:textfield');
    const res = await h.inject('GET', '/api/setup/fields');
    expect(res.status).toBe(200);
    expect(res.json.fields).toEqual([{ id: expect.stringMatching(/^customfield_/), name: 'Email contatto', custom: true }]);
  });

  it('the list flags drafts already approved in Jira (draftApproved) and the badge does not count them', async () => {
    const h = await makeHarness();
    h.seedSpace();
    const open = h.seedLead({ status: 'da approvare', draft: draftOf() });
    const approved = h.seedLead({ status: 'da approvare', draft: draftOf({ approved: true }) });
    const noDraft = h.seedLead({ status: 'da approvare' });
    h.seedLead({ status: 'conclusa' });
    const list = (await h.inject('GET', '/api/spaces/LO/conversations?filter=da_approvare')).json.conversations as { issueKey: string; draftApproved: boolean }[];
    const flag = (k: string) => list.find((x) => x.issueKey === k)!.draftApproved;
    expect([flag(open.key), flag(approved.key), flag(noDraft.key)]).toEqual([false, true, false]);
    expect((await h.inject('GET', '/api/spaces/LO/badges')).json.daApprovare).toBe(2);
    const all = (await h.inject('GET', '/api/spaces/LO/conversations')).json.conversations as { status: string; draftApproved: boolean }[];
    expect(all.filter((x) => x.status !== 'da approvare').every((x) => x.draftApproved === false)).toBe(true);
  });

  it('GET /spaces reports whether the lease was handed over from this PC', async () => {
    const h = await makeHarness();
    h.seedSpace();
    h.runtimeState.current = { lease: null, heldByThisPc: false, paused: false, handedOver: true };
    const res = await h.inject('GET', '/api/spaces');
    const space = res.json.spaces.find((s: { key: string }) => s.key === 'LO');
    expect(space).toMatchObject({ configured: true, handedOver: true, heldByThisPc: false });
    const queue = await h.inject('GET', '/api/spaces/LO/queue');
    expect(queue.json.handedOver).toBe(true);
  });
});
