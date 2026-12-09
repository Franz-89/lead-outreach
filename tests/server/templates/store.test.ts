import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setupServer } from 'msw/node';
import { JiraClient } from '../../../src/server/jira/client.js';
import { createFakeJira } from '../../helpers/fake-jira.js';
import { TemplateStore } from '../../../src/server/templates/store.js';
import { newTemplateId } from '../../../src/server/templates/model.js';
import { type Template } from '../../../src/shared/schemas.js';

const BASE = 'https://example.atlassian.net';
const server = setupServer();
let fake = createFakeJira(BASE);
const client = new JiraClient(BASE, 'me@example.com', 'secret-token');

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  fake = createFakeJira(BASE);
  server.use(...fake.handlers);
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const make = (kind: Template['kind'], language = 'it', spaceKey = 'LO'): Template => ({
  id: newTemplateId(), spaceKey, language, kind, subject: 'Ciao {nome|}', body: 'Testo', createdAt: '2026-01-01T00:00:00Z',
});

describe('TemplateStore', () => {
  it('lists [] without creating the config issue when absent', async () => {
    expect(await new TemplateStore(client).list('LO', 'it', 'first')).toEqual([]);
    expect(fake.issues).toHaveLength(0);
  });

  it('round-trips templates by kind under the documented property keys', async () => {
    const store = new TemplateStore(client);
    const a = make('first');
    const b = make('first');
    const c = make('followup1');
    await store.save('LO', 'it', [a, b, c]);
    expect(await store.list('LO', 'it', 'first')).toEqual([a, b]);
    expect(await store.list('LO', 'it', 'followup1')).toEqual([c]);
    expect(await store.list('LO', 'it', 'followup2')).toEqual([]);
    expect(await store.list('LO', 'de', 'first')).toEqual([]);
    const keys = [...fake.issues[0]!.properties.keys()];
    expect(keys).toContain('lead-outreach.templates.it.first.meta');
    expect(keys).toContain('lead-outreach.templates.it.followup1.0');
  });

  it('removes templates dropped from a later save', async () => {
    const store = new TemplateStore(client);
    await store.save('LO', 'it', [make('first'), make('followup1')]);
    await store.save('LO', 'it', [make('first')]);
    expect(await store.list('LO', 'it', 'followup1')).toEqual([]);
  });

  it('rejects invalid or foreign templates', async () => {
    const store = new TemplateStore(client);
    await expect(store.save('LO', 'it', [{ ...make('first'), subject: '' }])).rejects.toThrow();
    await expect(store.save('LO', 'it', [make('first', 'de')])).rejects.toThrow(/does not belong/);
    await expect(store.save('LO', 'it', [make('first', 'it', 'XX')])).rejects.toThrow(/does not belong/);
  });

  it('keeps every property under the Jira 32768-byte limit with 200 maximum-length multi-byte templates', async () => {
    const store = new TemplateStore(client);
    const big = (): Template => ({
      ...make('first'),
      subject: '€'.repeat(200),
      body: 'àè€'.repeat(1000),
    });
    const templates = Array.from({ length: 200 }, big);
    await store.save('LO', 'it', templates);
    const props = fake.issues[0]!.properties;
    for (const [key, value] of props) {
      expect(Buffer.byteLength(JSON.stringify(value), 'utf8'), key).toBeLessThanOrEqual(32768);
    }
    expect(await store.list('LO', 'it', 'first')).toHaveLength(200);
  });

  it('rejects over-long subject or body', async () => {
    const store = new TemplateStore(client);
    await expect(store.save('LO', 'it', [{ ...make('first'), subject: 'x'.repeat(201) }])).rejects.toThrow();
    await expect(store.save('LO', 'it', [{ ...make('first'), body: 'x'.repeat(3001) }])).rejects.toThrow();
  });

  it('tracks emptied kinds per language without creating a config issue on read', async () => {
    const store = new TemplateStore(client);
    expect(await store.emptiedByUser('LO', 'it')).toEqual([]);
    expect(fake.issues).toHaveLength(0);

    await store.setEmptiedByUser('LO', 'it', ['followup2', 'first', 'first']);
    expect(await store.emptiedByUser('LO', 'it')).toEqual(['first', 'followup2']);
    expect(await store.emptiedByUser('LO', 'de')).toEqual([]);
    expect(fake.issues[0]!.properties.get('lead-outreach.templates.it.emptied')).toEqual(['first', 'followup2']);
    expect(await store.languages('LO')).toEqual([]);

    await store.setEmptiedByUser('LO', 'it', []);
    expect(await store.emptiedByUser('LO', 'it')).toEqual([]);
  });
});
