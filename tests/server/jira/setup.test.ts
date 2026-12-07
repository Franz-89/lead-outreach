import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { JiraClient } from '../../../src/server/jira/client.js';
import { applySpaceSetup, mergeManagedFields, planSpaceSetup } from '../../../src/server/jira/setup.js';
import { STATUS_OPTIONS } from '../../../src/shared/schemas.js';
import { createFakeJira } from '../../helpers/fake-jira.js';

const BASE = 'https://example.atlassian.net';
const T = 'com.atlassian.jira.plugin.system.customfieldtypes';
const server = setupServer();
const requests: string[] = [];

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' });
  server.events.on('request:start', ({ request }) => requests.push(`${request.method} ${new URL(request.url).pathname}`));
});
afterEach(() => {
  server.resetHandlers();
  requests.length = 0;
});
afterAll(() => server.close());

function setup(opts?: { defaultContext?: boolean }) {
  const fake = createFakeJira(BASE, opts);
  server.use(...fake.handlers);
  const client = new JiraClient(BASE, 'me@example.com', 'tok');
  return { fake, client };
}

describe('space setup', () => {
  it('reuses 2 existing fields and plans to create 3', async () => {
    const { fake, client } = setup();
    fake.addField('Outreach stato', `${T}:select`);
    fake.addField('Outreach lingua', `${T}:textfield`);
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.reuse.map((f) => f.name).sort()).toEqual(['Outreach lingua', 'Outreach stato']);
    expect(plan.create.map((f) => f.name).sort()).toEqual([
      'Outreach prossimo invio',
      'Outreach provenienza',
      'Outreach thread',
    ]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.manualSteps.some((s) => s.includes('«Outreach stato»') && s.includes('LO'))).toBe(true);
    expect(plan.manualSteps.some((s) => /amministrator/i.test(s))).toBe(true);
  });

  it('planSpaceSetup performs no writes', async () => {
    const { client } = setup();
    await planSpaceSetup(client, 'LO');
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
  });

  it('apply returns 5 ids, creates fields and adds select options', async () => {
    const { fake, client } = setup();
    fake.addField('Outreach lingua', `${T}:textfield`);
    const ids = await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    expect(Object.keys(ids).sort()).toEqual(['language', 'nextSendAt', 'outreachStatus', 'source', 'threadIds']);
    expect(new Set(Object.values(ids)).size).toBe(5);
    expect(ids.language).toBe(fake.fields.find((f) => f.name === 'Outreach lingua')!.id);
    expect(fake.fields).toHaveLength(5);
    const status = fake.fields.find((f) => f.id === ids.outreachStatus)!;
    expect(status.contexts[0]!.options.map((o) => o.value)).toEqual([...STATUS_OPTIONS]);
    const types = Object.fromEntries(fake.fields.map((f) => [f.name, f.schema.custom]));
    expect(types['Outreach prossimo invio']).toBe(`${T}:datetime`);
    expect(types['Outreach thread']).toBe(`${T}:textarea`);
  });

  it('creates a global context when a new select has none', async () => {
    const { fake, client } = setup({ defaultContext: false });
    const ids = await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    const status = fake.fields.find((f) => f.id === ids.outreachStatus)!;
    expect(status.contexts).toHaveLength(1);
    expect(status.contexts[0]!.options).toHaveLength(STATUS_OPTIONS.length);
  });

  it('adds only missing options to an existing select, never removing', async () => {
    const { fake, client } = setup();
    const f = fake.addField('Outreach stato', `${T}:select`);
    f.contexts[0]!.options.push({ id: '1', value: 'conclusa' }, { id: '2', value: 'altro' });
    await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    const values = f.contexts[0]!.options.map((o) => o.value);
    expect(values.filter((v) => v === 'conclusa')).toHaveLength(1);
    expect(values).toContain('altro');
    expect(values).toHaveLength(STATUS_OPTIONS.length + 1);
  });

  it('uses the global context even when it is not first', async () => {
    const { fake, client } = setup();
    const f = fake.addField('Outreach stato', `${T}:select`);
    f.contexts.unshift({ id: '1', name: 'other', isGlobalContext: false, projectIds: ['999'], options: [] });
    await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    expect(f.contexts).toHaveLength(2);
    expect(f.contexts[0]!.options).toHaveLength(0);
    expect(f.contexts[1]!.options).toHaveLength(STATUS_OPTIONS.length);
  });

  it('uses a context mapped to the space project', async () => {
    const { fake, client } = setup();
    const f = fake.addField('Outreach stato', `${T}:select`, false);
    f.contexts.push({ id: '1', name: 'lo', isGlobalContext: false, projectIds: [fake.projectId('LO')], options: [] });
    await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    expect(f.contexts).toHaveLength(1);
    expect(f.contexts[0]!.options).toHaveLength(STATUS_OPTIONS.length);
  });

  it('creates a project-scoped context when only another project has one', async () => {
    const { fake, client } = setup();
    const f = fake.addField('Outreach stato', `${T}:select`, false);
    f.contexts.push({ id: '1', name: 'other', isGlobalContext: false, projectIds: ['999'], options: [] });
    await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    expect(f.contexts).toHaveLength(2);
    expect(f.contexts[0]!.options).toHaveLength(0);
    expect(f.contexts[1]!.projectIds).toEqual([fake.projectId('LO')]);
    expect(f.contexts[1]!.options).toHaveLength(STATUS_OPTIONS.length);
  });

  it('prefers a type-compatible field among duplicates by name', async () => {
    const { fake, client } = setup();
    fake.addField('Outreach lingua', `${T}:textarea`);
    const ok = fake.addField('Outreach lingua', `${T}:textfield`);
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.conflicts).toEqual([]);
    expect(plan.reuse.find((r) => r.key === 'language')!.id).toBe(ok.id);
  });

  it('re-enables disabled options', async () => {
    const { fake, client } = setup();
    const f = fake.addField('Outreach stato', `${T}:select`);
    f.contexts[0]!.options.push({ id: '1', value: 'conclusa', disabled: true });
    await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    expect(f.contexts[0]!.options.find((o) => o.value === 'conclusa')!.disabled).toBeFalsy();
    expect(f.contexts[0]!.options).toHaveLength(STATUS_OPTIONS.length);
  });

  it('adds a manual step when re-enabling fails', async () => {
    const { fake, client } = setup();
    const f = fake.addField('Outreach stato', `${T}:select`);
    f.contexts[0]!.options.push({ id: '1', value: 'conclusa', disabled: true });
    const plan = await planSpaceSetup(client, 'LO');
    server.use(
      http.put(`${BASE}/rest/api/3/field/:id/context/:ctx/option`, () => new HttpResponse(null, { status: 400 })),
    );
    await applySpaceSetup(client, plan);
    expect(plan.manualSteps.some((s) => s.includes('conclusa'))).toBe(true);
  });

  it('is idempotent on a second run', async () => {
    const { fake, client } = setup();
    const first = await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    const second = await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    expect(second).toEqual(first);
    expect(fake.fields).toHaveLength(5);
  });

  it('flags a same-name field of incompatible type and creates nothing', async () => {
    const { fake, client } = setup();
    fake.addField('Outreach thread', `${T}:textfield`);
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.conflicts.map((c) => c.name)).toEqual(['Outreach thread']);
    expect(plan.create.map((f) => f.name)).not.toContain('Outreach thread');
    await expect(applySpaceSetup(client, plan)).rejects.toThrow(/Outreach thread/);
    expect(fake.fields).toHaveLength(1);
    expect(requests.some((r) => r.startsWith('POST'))).toBe(false);
  });

  it('mergeManagedFields sets draftState to the status field id', () => {
    const merged = mergeManagedFields(
      { email: 'customfield_1' },
      { outreachStatus: 'a', nextSendAt: 'b', language: 'c', source: 'd', threadIds: 'e' },
    );
    expect(merged).toEqual({
      email: 'customfield_1',
      outreachStatus: 'a',
      nextSendAt: 'b',
      language: 'c',
      source: 'd',
      threadIds: 'e',
      draftState: 'a',
    });
  });
});
