import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setupServer } from 'msw/node';
import { JiraClient } from '../../../src/server/jira/client.js';
import { readChunked, writeChunked } from '../../../src/server/jira/chunked-property.js';
import { addExclusion, findOrCreateConfigIssue, readExclusions, readSpaceConfig, writeSpaceConfig } from '../../../src/server/jira/space-config.js';
import { spaceConfigSchema, type SpaceConfig } from '../../../src/shared/schemas.js';
import { createFakeJira } from '../../helpers/fake-jira.js';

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

const fieldMap = {
  email: 'customfield_10001',
  outreachStatus: 'customfield_10002',
  nextSendAt: 'customfield_10003',
  threadIds: 'customfield_10004',
  draftState: 'customfield_10005',
};

function sampleConfig(): SpaceConfig {
  return spaceConfigSchema.parse({
    spaceKey: 'LO',
    company: 'Acme',
    mailbox: 'sales@acme.example',
    defaultLanguage: 'it',
    fieldMap,
    offer: 'We sell widgets, friendly tone.',
  });
}

describe('findOrCreateConfigIssue', () => {
  it('creates the config issue when missing, then reuses it', async () => {
    const key = await findOrCreateConfigIssue(client, 'LO');
    expect(fake.issues).toHaveLength(1);
    expect(fake.issues[0]).toMatchObject({
      key,
      summary: '[Lead Outreach] Configurazione',
      labels: ['lead-outreach-config'],
      issueType: 'Task',
    });
    expect(await findOrCreateConfigIssue(client, 'LO')).toBe(key);
    expect(fake.issues).toHaveLength(1);
  });

  it('picks the oldest (lowest id) when several match', async () => {
    fake.addIssue('LO', 'other', ['unrelated']);
    const first = fake.addIssue('LO', 'dup 1', ['lead-outreach-config']);
    fake.addIssue('LO', 'dup 2', ['lead-outreach-config']);
    expect(await findOrCreateConfigIssue(client, 'LO')).toBe(first.key);
  });

  it('does not match config issues of other spaces', async () => {
    fake.addIssue('XX', 'cfg', ['lead-outreach-config']);
    await findOrCreateConfigIssue(client, 'LO');
    expect(fake.issues.filter((i) => i.project === 'LO')).toHaveLength(1);
  });
});

describe('writeChunked / readChunked', () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i }));

  it('splits 45 items into 3 chunks with meta.chunks === 3', async () => {
    const issue = fake.addIssue('LO', 's', []);
    await writeChunked(client, issue.key, 'lead-outreach.x', items(45));
    expect(issue.properties.get('lead-outreach.x.meta')).toEqual({ chunks: 3 });
    expect((issue.properties.get('lead-outreach.x.0') as unknown[]).length).toBe(20);
    expect((issue.properties.get('lead-outreach.x.2') as unknown[]).length).toBe(5);
    expect(await readChunked(client, issue.key, 'lead-outreach.x')).toEqual(items(45));
  });

  it('removes surplus chunks when rewriting fewer items', async () => {
    const issue = fake.addIssue('LO', 's', []);
    await writeChunked(client, issue.key, 'lead-outreach.x', items(45));
    fake.propertyLog.length = 0;
    await writeChunked(client, issue.key, 'lead-outreach.x', items(10));
    expect(issue.properties.has('lead-outreach.x.0')).toBe(true);
    expect(issue.properties.has('lead-outreach.x.1')).toBe(false);
    expect(issue.properties.has('lead-outreach.x.2')).toBe(false);
    expect(issue.properties.get('lead-outreach.x.meta')).toEqual({ chunks: 1 });
    // meta is written before surplus chunks are deleted
    expect(fake.propertyLog).toEqual([
      'PUT lead-outreach.x.0',
      'PUT lead-outreach.x.meta',
      'DELETE lead-outreach.x.1',
      'DELETE lead-outreach.x.2',
    ]);
    expect(await readChunked(client, issue.key, 'lead-outreach.x')).toEqual(items(10));
  });

  it('writing an empty list leaves meta with 0 chunks', async () => {
    const issue = fake.addIssue('LO', 's', []);
    await writeChunked(client, issue.key, 'lead-outreach.x', items(5));
    await writeChunked(client, issue.key, 'lead-outreach.x', []);
    expect(issue.properties.get('lead-outreach.x.meta')).toEqual({ chunks: 0 });
    expect(issue.properties.has('lead-outreach.x.0')).toBe(false);
    expect(await readChunked(client, issue.key, 'lead-outreach.x')).toEqual([]);
  });

  it('readChunked throws when a chunk named by meta is missing', async () => {
    const issue = fake.addIssue('LO', 's', []);
    await writeChunked(client, issue.key, 'lead-outreach.x', items(45));
    issue.properties.delete('lead-outreach.x.1');
    await expect(readChunked(client, issue.key, 'lead-outreach.x')).rejects.toThrow(
      'chunk missing: lead-outreach.x.1',
    );
  });

  it('readChunked without meta returns []', async () => {
    const issue = fake.addIssue('LO', 's', []);
    expect(await readChunked(client, issue.key, 'lead-outreach.none')).toEqual([]);
  });
});

describe('space config', () => {
  it('reads on an empty project create no issue', async () => {
    expect(await readSpaceConfig(client, 'LO')).toBeNull();
    expect(await readExclusions(client, 'LO')).toEqual([]);
    expect(fake.issues).toHaveLength(0);
  });

  it('readSpaceConfig returns null when the issue has no property', async () => {
    await findOrCreateConfigIssue(client, 'LO');
    expect(await readSpaceConfig(client, 'LO')).toBeNull();
  });

  it('limits defaults match the global constraints', () => {
    const cfg = sampleConfig();
    expect(cfg.autoMode).toBe(false);
    expect(cfg.skipRoleAddresses).toBe(true);
    expect(cfg.limits).toEqual({
      dailyCap: 20,
      hardCap: 40,
      warmup: [5, 8, 12, 16, 20],
      delaySec: [90, 420],
      windows: [
        ['09:00', '12:00'],
        ['14:30', '17:30'],
      ],
      followUpDays: [4, 9],
    });
  });

  it('round-trips through the lead-outreach.config property', async () => {
    const cfg = sampleConfig();
    await writeSpaceConfig(client, 'LO', cfg);
    const issue = fake.issues[0]!;
    expect(issue.properties.has('lead-outreach.config')).toBe(true);
    expect(await readSpaceConfig(client, 'LO')).toEqual(cfg);
  });

  it('rejects inverted delay and windows', () => {
    const base = sampleConfig();
    expect(() => spaceConfigSchema.parse({ ...base, limits: { delaySec: [500, 90] } })).toThrow();
    expect(() => spaceConfigSchema.parse({ ...base, limits: { windows: [['12:00', '09:00']] } })).toThrow();
  });

  it('rejects an invalid space key before searching', async () => {
    await expect(findOrCreateConfigIssue(client, 'LO" OR 1=1')).rejects.toThrow('invalid space key');
  });

  it('rejects an invalid config on write', async () => {
    const bad = { ...sampleConfig(), mailbox: 'not-an-address' };
    await expect(writeSpaceConfig(client, 'LO', bad)).rejects.toThrow();
  });
});

describe('exclusions', () => {
  it('starts empty and stores entries in lead-outreach.exclusions chunks', async () => {
    expect(await readExclusions(client, 'LO')).toEqual([]);
    await addExclusion(client, 'LO', { address: 'a@x.example', reason: 'bounce', at: '2026-12-01T10:00:00Z' });
    const issue = fake.issues[0]!;
    expect(issue.properties.get('lead-outreach.exclusions.meta')).toEqual({ chunks: 1 });
    expect(await readExclusions(client, 'LO')).toEqual([
      { address: 'a@x.example', reason: 'bounce', at: '2026-12-01T10:00:00Z' },
    ]);
  });

  it('keeps both entries when two adds run concurrently', async () => {
    await findOrCreateConfigIssue(client, 'LO');
    await Promise.all([
      addExclusion(client, 'LO', { address: 'a@x.example', reason: 'bounce', at: '2026-12-01T10:00:00Z' }),
      addExclusion(client, 'LO', { address: 'b@x.example', reason: 'manual', at: '2026-12-01T10:00:01Z' }),
    ]);
    expect((await readExclusions(client, 'LO')).map((e) => e.address).sort()).toEqual([
      'a@x.example',
      'b@x.example',
    ]);
  });

  it('reads the list again after writing and adds the entry once more when another PC overwrote it', async () => {
    const configKey = await findOrCreateConfigIssue(client, 'LO');
    const issue = fake.find(configKey)!;
    let overwritten = false;
    const racing = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'setProperty') {
          return async (key: string, name: string, value: unknown) => {
            await target.setProperty(key, name, value);
            // Another PC finishes its own read-modify-write right after ours, without our entry.
            if (name === 'lead-outreach.exclusions.meta' && !overwritten) {
              overwritten = true;
              issue.properties.set('lead-outreach.exclusions.0', [{ address: 'other@x.example', reason: 'manual', at: '2026-12-01T09:00:00Z' }]);
              issue.properties.set('lead-outreach.exclusions.meta', { chunks: 1 });
            }
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    await addExclusion(racing, 'LO', { address: 'a@x.example', reason: 'unsubscribe', at: '2026-12-01T10:00:00Z' });
    expect((await readExclusions(client, 'LO')).map((e) => e.address).sort()).toEqual(['a@x.example', 'other@x.example']);
  });

  it('is idempotent per address (case-insensitive) and updates reason/at', async () => {
    await addExclusion(client, 'LO', { address: 'A@X.example', reason: 'manual', at: '2026-12-01T10:00:00Z' });
    await addExclusion(client, 'LO', { address: 'a@x.EXAMPLE', reason: 'unsubscribe', at: '2026-12-02T10:00:00Z' });
    await addExclusion(client, 'LO', { address: 'b@x.example', reason: 'manual', at: '2026-12-02T11:00:00Z' });
    const list = await readExclusions(client, 'LO');
    expect(list).toHaveLength(2);
    expect(list.find((e) => e.address === 'a@x.example')).toEqual({
      address: 'a@x.example',
      reason: 'unsubscribe',
      at: '2026-12-02T10:00:00Z',
    });
  });
});
