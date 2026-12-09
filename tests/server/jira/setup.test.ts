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

function setup(opts?: { defaultContext?: boolean; pageSize?: number }) {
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

describe('space setup: screens', () => {
  const KEYS = ['language', 'nextSendAt', 'outreachStatus', 'source', 'threadIds'];

  function threeScreens(fake: ReturnType<typeof createFakeJira>) {
    const create = fake.addScreen('LO: Create Screen', [{ name: 'Field Tab' }, { name: 'Second' }]);
    const edit = fake.addScreen('LO: Edit Screen');
    const view = fake.addScreen('LO: View Screen');
    fake.setProjectScreens('LO', { default: edit.id, create: create.id, edit: edit.id, view: view.id });
    return { create, edit, view };
  }

  it('plans the screens that lack managed fields, including create and edit', async () => {
    const { fake, client } = setup();
    const { create, edit, view } = threeScreens(fake);
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.screens.map((s) => s.id).sort()).toEqual([create.id, edit.id, view.id].map(String).sort());
    const forCreate = plan.screens.find((s) => s.id === String(create.id))!;
    expect(forCreate.name).toBe('LO: Create Screen');
    expect(forCreate.tabId).toBe(String(create.tabs[0]!.id));
    expect(forCreate.missing.slice().sort()).toEqual(KEYS);
  });

  it('plan reports only the fields missing from a screen, and none for a field on any tab', async () => {
    const { fake, client } = setup();
    const { create, edit, view } = threeScreens(fake);
    const status = fake.addField('Outreach stato', `${T}:select`);
    const lang = fake.addField('Outreach lingua', `${T}:textfield`);
    create.tabs[1]!.fieldIds.push(status.id); // on the second tab: still present
    edit.tabs[0]!.fieldIds.push(status.id, lang.id);
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.screens.find((s) => s.id === String(create.id))!.missing).not.toContain('outreachStatus');
    expect(plan.screens.find((s) => s.id === String(edit.id))!.missing.slice().sort()).toEqual(['nextSendAt', 'source', 'threadIds']);
    expect(plan.screens.find((s) => s.id === String(view.id))!.missing).toHaveLength(5);
  });

  it('apply adds every managed field, newly created ones included, to the first tab of each screen', async () => {
    const { fake, client } = setup();
    const { create, edit, view } = threeScreens(fake);
    fake.addField('Outreach lingua', `${T}:textfield`);
    const ids = await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    for (const s of [create, edit, view]) expect(s.tabs[0]!.fieldIds.slice().sort()).toEqual(Object.values(ids).sort());
    expect(create.tabs[1]!.fieldIds).toEqual([]);
    expect(fake.screenWrites).toHaveLength(15);
  });

  it('adds nothing when the fields are already on the screens, and nothing on a second run', async () => {
    const { fake, client } = setup();
    const { create, edit, view } = threeScreens(fake);
    await applySpaceSetup(client, await planSpaceSetup(client, 'LO'));
    fake.screenWrites.length = 0;
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.screens).toEqual([]);
    await applySpaceSetup(client, plan);
    expect(fake.screenWrites).toEqual([]);
    expect(create.tabs[0]!.fieldIds).toHaveLength(5);
    expect(edit.tabs[0]!.fieldIds).toHaveLength(5);
    expect(view.tabs[0]!.fieldIds).toHaveLength(5);
  });

  it('refuses a team-managed project before any write', async () => {
    const { fake, client } = setup();
    fake.setProjectStyle('LO', 'next-gen');
    await expect(planSpaceSetup(client, 'LO')).rejects.toThrow(/gestito dal team.*gestito dall.azienda/);
    expect(requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
  });

  it('apply refuses a space that became team-managed since the plan, before any write', async () => {
    const { fake, client } = setup();
    const plan = await planSpaceSetup(client, 'LO');
    fake.setProjectStyle('LO', 'next-gen');
    requests.length = 0;
    await expect(applySpaceSetup(client, plan)).rejects.toThrow(/gestito dal team/);
    expect(requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
    expect(fake.fields).toHaveLength(0);
  });

  it('a 403 on a screen call while planning gives the admin-rights error', async () => {
    const { fake, client } = setup();
    const { edit } = threeScreens(fake);
    fake.forbidScreen(edit.id);
    await expect(planSpaceSetup(client, 'LO')).rejects.toThrow(/amministrator/i);
  });

  it('a 403 while applying reports which screens were updated and which were not', async () => {
    const { fake, client } = setup();
    const { create, edit, view } = threeScreens(fake);
    const plan = await planSpaceSetup(client, 'LO');
    const order = plan.screens.map((s) => s.id);
    const failing = order[1]!;
    fake.forbidScreen(Number(failing));
    const err = await applySpaceSetup(client, plan).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/amministrator/i);
    const nameOf = (id: string) => [create, edit, view].find((s) => String(s.id) === id)!.name;
    expect(err?.message).toContain(`Schermate aggiornate: ${nameOf(order[0]!)}`);
    expect(err?.message).toContain(nameOf(failing));
  });

  it('follows pagination of mappings, screen schemes and screens', async () => {
    const { fake, client } = setup({ pageSize: 1 });
    const a = fake.addScreen('LO: A');
    const b = fake.addScreen('LO: B');
    const c = fake.addScreen('LO: C');
    fake.setProjectScreens('LO', [
      { default: a.id, create: a.id, edit: a.id, view: a.id },
      { default: b.id, create: b.id, edit: b.id, view: b.id },
      { default: c.id, create: c.id, edit: c.id, view: c.id },
    ]);
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.screens.map((s) => s.name).sort()).toEqual(['LO: A', 'LO: B', 'LO: C']);
    await applySpaceSetup(client, plan);
    for (const s of [a, b, c]) expect(s.tabs[0]!.fieldIds).toHaveLength(5);
  });

  it('a screen without tabs is skipped and reported as a manual step', async () => {
    const { fake, client } = setup();
    const empty = fake.addScreen('LO: Empty', []);
    fake.setProjectScreens('LO', { default: empty.id });
    const plan = await planSpaceSetup(client, 'LO');
    expect(plan.screens).toEqual([]);
    expect(plan.manualSteps.some((s) => s.includes('LO: Empty'))).toBe(true);
  });
});

