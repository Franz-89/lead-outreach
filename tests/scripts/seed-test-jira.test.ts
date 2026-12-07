import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JiraClient } from '../../src/server/jira/client.js';
import { describePlan, LEAD_COUNT, main, parseSeedArgs, planLeads, seedLeads, type SeedArgs } from '../../scripts/seed-test-jira.js';
import { fieldMap, BASE, installJira, server, testConfig } from '../server/api/harness.js';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

const ARGS = ['--space', 'TEST', '--to', 'me@mydomain.it,me2@mydomain.it'];

describe('seed-test-jira argument handling', () => {
  it('requires an explicit --space and --to', () => {
    expect(parseSeedArgs([])).toMatchObject({ ok: false, error: expect.stringContaining('--space') });
    expect(parseSeedArgs(['--space', 'TEST'])).toMatchObject({ ok: false, error: expect.stringContaining('--to') });
    expect(parseSeedArgs(['--to', 'me@mydomain.it'])).toMatchObject({ ok: false, error: expect.stringContaining('--space') });
  });

  it('refuses a bad space key, a bad address, an unknown flag and a missing value', () => {
    expect(parseSeedArgs(['--space', 'test', '--to', 'me@mydomain.it'])).toMatchObject({ ok: false });
    expect(parseSeedArgs(['--space', 'TEST', '--to', 'me@mydomain.it,not-an-address'])).toMatchObject({ ok: false });
    expect(parseSeedArgs([...ARGS, '--force'])).toMatchObject({ ok: false, error: expect.stringContaining('--force') });
    expect(parseSeedArgs(['--space', '--confirm', '--to', 'me@mydomain.it'])).toMatchObject({ ok: false });
  });

  it('is a dry run unless --confirm is given', () => {
    expect(parseSeedArgs(ARGS)).toEqual({ ok: true, args: { space: 'TEST', to: ['me@mydomain.it', 'me2@mydomain.it'], confirm: false, issueType: 'Task' } });
    expect(parseSeedArgs([...ARGS, '--confirm'])).toMatchObject({ ok: true, args: { confirm: true } });
  });

  it('plans 10 leads that only use the given addresses, round-robin', () => {
    const leads = planLeads(['a@mydomain.it', 'b@mydomain.it', 'c@mydomain.it']);
    expect(leads).toHaveLength(LEAD_COUNT);
    expect(leads.map((l) => l.email)).toEqual(Array.from({ length: LEAD_COUNT }, (_, i) => ['a@mydomain.it', 'b@mydomain.it', 'c@mydomain.it'][i % 3]));
    expect(leads.every((l) => l.summary.startsWith('[TEST] '))).toBe(true);
    expect(() => planLeads([])).toThrow();
  });

  it('without --confirm prints the plan and touches neither Jira nor credentials', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // `onUnhandledFrame: 'error'` fails the test on any HTTP request; an empty env proves no credential is needed.
    expect(await main(ARGS, {})).toBe(0);
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('Dry run');
    expect(out).toContain('me@mydomain.it');
  });

  it('exits with 2 and a usage message on bad arguments', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await main(['--space', 'TEST'], {})).toBe(2);
    expect(String(err.mock.calls[0]?.[0])).toContain('Usage');
  });

  it('describes the shared addresses', () => {
    const args: SeedArgs = { space: 'TEST', to: ['me@mydomain.it'], confirm: false, issueType: 'Task' };
    expect(describePlan(args, planLeads(args.to)).join('\n')).toContain('different days');
  });
});

describe('seedLeads against the Jira fake', () => {
  it('creates the leads with the field map of the space, only for the given addresses, status "da contattare"', async () => {
    const fake = installJira();
    fake.addIssue('LO', '[Lead Outreach] Configurazione', ['lead-outreach-config']).properties.set('lead-outreach.config', testConfig());
    const args: SeedArgs = { space: 'LO', to: ['me@mydomain.it', 'me2@mydomain.it'], confirm: true, issueType: 'Task' };
    const { created } = await seedLeads(new JiraClient(BASE, 'me@example.com', 'tok'), args, planLeads(args.to));
    expect(created).toHaveLength(LEAD_COUNT);
    const leads = created.map((k) => fake.find(k)!);
    expect(leads.map((i) => i.fields[fieldMap.email])).toEqual(Array.from({ length: LEAD_COUNT }, (_, i) => args.to[i % 2]));
    expect(leads.every((i) => (i.fields[fieldMap.outreachStatus] as { value: string }).value === 'da contattare')).toBe(true);
    expect(leads.every((i) => i.fields[fieldMap.firstName] !== undefined)).toBe(true);
  });

  it('refuses a space the app has not prepared', async () => {
    installJira();
    const args: SeedArgs = { space: 'LO', to: ['me@mydomain.it'], confirm: true, issueType: 'Task' };
    await expect(seedLeads(new JiraClient(BASE, 'me@example.com', 'tok'), args, planLeads(args.to))).rejects.toThrow(/no Lead Outreach configuration/);
  });
});
