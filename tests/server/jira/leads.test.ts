import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { eq } from 'drizzle-orm';
import { JiraClient } from '../../../src/server/jira/client.js';
import { parseLead, setLeadStatus, syncLeads } from '../../../src/server/jira/leads.js';
import { spaceConfigSchema, type SpaceConfig } from '../../../src/shared/schemas.js';
import { openDb, type Db } from '../../../src/server/db/index.js';
import { leadsCache } from '../../../src/server/db/schema.js';
import { createFakeJira } from '../../helpers/fake-jira.js';

const BASE = 'https://example.atlassian.net';
const server = setupServer();
let fake = createFakeJira(BASE);
let db: Db;
const client = new JiraClient(BASE, 'me@example.com', 'secret-token');

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  fake = createFakeJira(BASE);
  server.use(...fake.handlers);
  db = openDb(':memory:');
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const cfg: SpaceConfig = spaceConfigSchema.parse({
  spaceKey: 'LO',
  company: 'Acme',
  mailbox: 'sales@acme.example',
  defaultLanguage: 'it',
  fieldMap: {
    email: 'customfield_1',
    firstName: 'customfield_2',
    lastName: 'customfield_3',
    company: 'customfield_4',
    language: 'customfield_5',
    country: 'customfield_6',
    source: 'customfield_7',
    outreachStatus: 'customfield_8',
    nextSendAt: 'customfield_9',
    threadIds: 'customfield_10',
    draftState: 'customfield_11',
  },
  offer: 'x',
});

/** An issue of the space; marked `da contattare` unless `fields` sets the status (undefined = no status). */
function lead(summary: string, fields: Record<string, unknown>, labels: string[] = []) {
  const issue = fake.addIssue('LO', summary, labels);
  Object.assign(issue.fields, { customfield_8: { value: 'da contattare' } }, fields);
  return issue;
}

describe('syncLeads', () => {
  it('maps fields, skips the config issue and leads without a valid email', async () => {
    fake.addIssue('LO', 'config', ['lead-outreach-config']);
    const full = lead('Full', {
      customfield_1: 'mario@rossi.example',
      customfield_2: 'Mario',
      customfield_3: 'Rossi',
      customfield_4: 'Rossi Srl',
      customfield_5: 'it',
      customfield_6: 'IT',
      customfield_7: 'fiera',
      customfield_8: { value: 'follow-up 1' },
      customfield_9: '2026-12-10T08:00:00.000Z',
      customfield_10: 'a@x\nb@x',
    });
    const fresh = lead('Fresh', { customfield_1: 'new@lead.example' });
    lead('No email', { customfield_2: 'Ghost' });
    lead('Bad email', { customfield_1: 'not-an-email' });
    const unmarked = lead('Unmarked', { customfield_1: 'other@lead.example', customfield_8: undefined });

    const res = await syncLeads(client, cfg, db);
    expect(res).toEqual({ added: 2, updated: 0, skipped: 3, removed: 0 });
    expect(fake.searchLog[0]).toBe(
      'project = "LO" AND (labels is EMPTY OR labels != lead-outreach-config)',
    );

    const row = db.select().from(leadsCache).where(eq(leadsCache.issueKey, full.key)).get()!;
    expect(row).toMatchObject({
      spaceKey: 'LO',
      email: 'mario@rossi.example',
      firstName: 'Mario',
      lastName: 'Rossi',
      company: 'Rossi Srl',
      language: 'it',
      country: 'IT',
      source: 'fiera',
      outreachStatus: 'follow-up 1',
      nextSendAt: '2026-12-10T08:00:00.000Z',
      threadMessageIds: ['a@x', 'b@x'],
    });
    const freshRow = db.select().from(leadsCache).where(eq(leadsCache.issueKey, fresh.key)).get()!;
    expect(freshRow.outreachStatus).toBe('da contattare');
    // Without a status and without a contact filter an issue is not a lead; sync never writes to Jira.
    expect(db.select().from(leadsCache).where(eq(leadsCache.issueKey, unmarked.key)).get()).toBeUndefined();
    expect(unmarked.fields.customfield_8).toBeUndefined();
  });

  it('with a contact filter, an issue without status is a lead only when it matches the filter', async () => {
    const matching = lead('Match', { customfield_1: 'a@x.example', customfield_8: undefined }, ['invia']);
    const other = lead('Other', { customfield_1: 'b@x.example', customfield_8: undefined });
    const explicit = lead('Explicit', { customfield_1: 'c@x.example' });
    const res = await syncLeads(client, { ...cfg, contactJql: 'labels = invia' }, db);
    expect(res).toEqual({ added: 2, updated: 0, skipped: 1, removed: 0 });
    expect(fake.searchLog).toContain('project = "LO" AND (labels = invia)');
    const keys = db.select().from(leadsCache).all().map((r) => r.issueKey).sort();
    expect(keys).toEqual([matching.key, explicit.key].sort());
    expect(db.select().from(leadsCache).where(eq(leadsCache.issueKey, matching.key)).get()!.outreachStatus).toBe('da contattare');
    expect(other.fields.customfield_8).toBeUndefined();
  });

  it('parseLead tells an explicit status from an implicit one', () => {
    expect(parseLead('LO', 'LO-1', { customfield_1: 'a@x.example' }, cfg)).toMatchObject({ status: 'da contattare', implicitStatus: true });
    expect(parseLead('LO', 'LO-1', { customfield_1: 'a@x.example', customfield_8: { value: 'da contattare' } }, cfg)?.implicitStatus).toBeUndefined();
  });

  it('upserts by issue key on a second sync', async () => {
    const a = lead('A', { customfield_1: 'a@x.example', customfield_2: 'Ann' });
    await syncLeads(client, cfg, db);
    a.fields.customfield_2 = 'Anna';
    expect(await syncLeads(client, cfg, db)).toEqual({ added: 0, updated: 1, skipped: 0, removed: 0 });
    expect(db.select().from(leadsCache).all()).toHaveLength(1);
    expect(db.select().from(leadsCache).get()!.firstName).toBe('Anna');
  });

  it('skips a lead with an unknown status value', async () => {
    lead('Odd', { customfield_1: 'a@x.example', customfield_8: { value: 'boh' } });
    expect(await syncLeads(client, cfg, db)).toEqual({ added: 0, updated: 0, skipped: 1, removed: 0 });
  });

  it('rejects an invalid space key', async () => {
    await expect(syncLeads(client, { ...cfg, spaceKey: 'LO" OR 1=1' }, db)).rejects.toThrow(/invalid space key/);
  });
});

describe('syncLeads stale rows', () => {
  it('removes leads deleted in Jira, that lost their email, or from other state; keeps other spaces', async () => {
    const a = lead('A', { customfield_1: 'a@x.example' });
    const b = lead('B', { customfield_1: 'b@x.example' });
    const c = lead('C', { customfield_1: 'c@x.example' });
    await syncLeads(client, cfg, db);
    db.insert(leadsCache).values({ issueKey: 'XX-1', spaceKey: 'XX', updatedAt: 'n' }).run();
    fake.issues.splice(fake.issues.indexOf(a), 1);
    b.fields.customfield_1 = '';
    expect(await syncLeads(client, cfg, db)).toEqual({ added: 0, updated: 1, skipped: 1, removed: 2 });
    expect(db.select().from(leadsCache).all().map((r) => r.issueKey).sort()).toEqual([c.key, 'XX-1'].sort());
  });

  it('removes everything of the space when no lead remains', async () => {
    const a = lead('A', { customfield_1: 'a@x.example' });
    await syncLeads(client, cfg, db);
    fake.issues.splice(fake.issues.indexOf(a), 1);
    expect(await syncLeads(client, cfg, db)).toMatchObject({ removed: 1 });
    expect(db.select().from(leadsCache).all()).toHaveLength(0);
  });

  it('removes nothing when the search fails midway', async () => {
    lead('A', { customfield_1: 'a@x.example' });
    await syncLeads(client, cfg, db);
    server.use(http.post(`${BASE}/rest/api/3/search/jql`, () => new HttpResponse(null, { status: 400 })));
    await expect(syncLeads(client, cfg, db)).rejects.toThrow();
    expect(db.select().from(leadsCache).all()).toHaveLength(1);
  });
});

describe('setLeadStatus', () => {
  it('writes status, nextSendAt and threadIds and updates the cache row', async () => {
    const a = lead('A', { customfield_1: 'a@x.example' });
    await syncLeads(client, cfg, db);
    await setLeadStatus(
      client,
      cfg,
      a.key,
      'primo contatto inviato',
      { nextSendAt: '2026-12-14T08:00:00.000Z', threadIds: ['m1', 'm2'] },
      db,
    );
    expect(a.fields).toMatchObject({
      customfield_8: { value: 'primo contatto inviato' },
      customfield_9: '2026-12-14T08:00:00.000Z',
      customfield_10: 'm1\nm2',
    });
    expect(db.select().from(leadsCache).get()).toMatchObject({
      outreachStatus: 'primo contatto inviato',
      nextSendAt: '2026-12-14T08:00:00.000Z',
      threadMessageIds: ['m1', 'm2'],
    });
  });

  it('writes only the status when no extras are given and works without a db', async () => {
    const a = lead('A', {});
    await setLeadStatus(client, cfg, a.key, 'conclusa');
    expect(a.fields).toEqual({ customfield_8: { value: 'conclusa' } });
  });
});
