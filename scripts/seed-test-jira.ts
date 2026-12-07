/**
 * Creates 10 fake leads in a TEST Jira space, for the manual end-to-end check (plan, task 9.1, step 3).
 *
 *   npx tsx scripts/seed-test-jira.ts --space TEST --to me@mydomain.it,me2@mydomain.it            (dry run)
 *   npx tsx scripts/seed-test-jira.ts --space TEST --to me@mydomain.it,me2@mydomain.it --confirm  (writes)
 *
 * Rules:
 * - `--space KEY` is always required: there is no default space.
 * - `--to a@x,b@y` is the ONLY source of recipient addresses (your own addresses); they are used round-robin.
 * - Without `--confirm` nothing is read from or written to Jira and no credential is touched: the plan is printed.
 * - Credentials come from the environment (LEAD_OUTREACH_JIRA_BASE_URL, LEAD_OUTREACH_JIRA_EMAIL,
 *   LEAD_OUTREACH_JIRA_TOKEN) or, when those are missing, from the app's own settings and OS keyring
 *   (service `lead-outreach`). Nothing is hard-coded and the token is never printed.
 * - The space must already be prepared by the app (it needs the shared configuration with the field map).
 */
import { pathToFileURL } from 'node:url';
import { loadSettings } from '../src/server/config/local-settings.js';
import { KeyringSecretStore } from '../src/server/config/secrets.js';
import { JiraClient } from '../src/server/jira/client.js';
import { readSpaceConfig } from '../src/server/jira/space-config.js';
import { SPACE_KEY_RE } from '../src/shared/schemas.js';

export const LEAD_COUNT = 10;

export interface SeedArgs {
  space: string;
  to: string[];
  confirm: boolean;
  issueType: string;
}

export type ParsedArgs = { ok: true; args: SeedArgs } | { ok: false; error: string };

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

export const USAGE = 'Usage: tsx scripts/seed-test-jira.ts --space KEY --to a@x.it,b@y.it [--issue-type Task] [--confirm]';

/** Strict parsing: unknown flags, a missing value, a missing --space or --to, or a bad address are all refused. */
export function parseSeedArgs(argv: readonly string[]): ParsedArgs {
  let space: string | undefined;
  let to: string | undefined;
  let confirm = false;
  let issueType = 'Task';
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === '--confirm') {
      confirm = true;
      continue;
    }
    if (flag !== '--space' && flag !== '--to' && flag !== '--issue-type') return { ok: false, error: `unknown argument: ${flag}` };
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) return { ok: false, error: `${flag} needs a value` };
    if (flag === '--space') space = value;
    else if (flag === '--to') to = value;
    else issueType = value;
  }
  if (!space) return { ok: false, error: '--space KEY is required (there is no default space)' };
  if (!SPACE_KEY_RE.test(space)) return { ok: false, error: `invalid space key: ${space}` };
  if (!to) return { ok: false, error: '--to a@x.it,b@y.it is required: only your own addresses may receive the test emails' };
  const addresses = to.split(',').map((a) => a.trim());
  const bad = addresses.find((a) => !EMAIL_RE.test(a));
  if (bad !== undefined) return { ok: false, error: `invalid address in --to: "${bad}"` };
  return { ok: true, args: { space, to: addresses, confirm, issueType } };
}

export interface PlannedLead {
  summary: string;
  email: string;
  firstName: string;
  lastName: string;
  company: string;
}

const FIRST_NAMES = ['Anna', 'Bruno', 'Chiara', 'Davide', 'Elena', 'Fabio', 'Giulia', 'Hugo', 'Irene', 'Luca'];
const LAST_NAMES = ['Rossi', 'Bianchi', 'Verdi', 'Neri', 'Gallo', 'Conti', 'Moretti', 'Ferri', 'Villa', 'Sala'];

/** The 10 fake leads. The addresses are the given ones, round-robin; nothing else ever receives mail. */
export function planLeads(to: readonly string[]): PlannedLead[] {
  if (to.length === 0) throw new Error('at least one recipient address is required');
  return Array.from({ length: LEAD_COUNT }, (_, i) => {
    const firstName = FIRST_NAMES[i % FIRST_NAMES.length]!;
    const lastName = LAST_NAMES[i % LAST_NAMES.length]!;
    return {
      summary: `[TEST] ${firstName} ${lastName}`,
      email: to[i % to.length]!,
      firstName,
      lastName,
      company: `Azienda di prova ${i + 1}`,
    };
  });
}

export function describePlan(args: SeedArgs, leads: readonly PlannedLead[]): string[] {
  const lines = [
    `Space ${args.space}: would create ${leads.length} test leads (issue type ${args.issueType}), status "da contattare".`,
    `Recipients (round-robin, only these): ${args.to.join(', ')}`,
  ];
  if (args.to.length < leads.length) {
    lines.push('Several leads share an address: the app sends at most one email per address per day, so they go out on different days.');
  }
  leads.forEach((l, i) => lines.push(`  ${String(i + 1).padStart(2)}. ${l.summary} <${l.email}> (${l.company})`));
  return lines;
}

export interface SeedResult {
  created: string[];
}

/** Writes the leads. Throws when the space has no configuration: it must be prepared by the app first. */
export async function seedLeads(client: JiraClient, args: SeedArgs, leads: readonly PlannedLead[]): Promise<SeedResult> {
  const cfg = await readSpaceConfig(client, args.space);
  if (!cfg) throw new Error(`space ${args.space} has no Lead Outreach configuration: prepare it from the app first`);
  const map = cfg.fieldMap;
  const created: string[] = [];
  for (const lead of leads) {
    const issue = await client.createIssue(args.space, args.issueType, lead.summary, []);
    const fields: Record<string, unknown> = {
      [map.email]: lead.email,
      [map.outreachStatus]: { value: 'da contattare' },
    };
    if (map.firstName) fields[map.firstName] = lead.firstName;
    if (map.lastName) fields[map.lastName] = lead.lastName;
    if (map.company) fields[map.company] = lead.company;
    if (map.language) fields[map.language] = cfg.defaultLanguage;
    await client.updateFields(issue.key, fields);
    created.push(issue.key);
  }
  return { created };
}

async function credentials(env: NodeJS.ProcessEnv): Promise<{ baseUrl: string; email: string; token: string }> {
  const settings = loadSettings();
  const baseUrl = env.LEAD_OUTREACH_JIRA_BASE_URL ?? settings.jira?.baseUrl;
  const email = env.LEAD_OUTREACH_JIRA_EMAIL ?? settings.jira?.email;
  const token = env.LEAD_OUTREACH_JIRA_TOKEN ?? (await new KeyringSecretStore().get('jira-token'));
  if (!baseUrl || !email || !token) {
    throw new Error('Jira credentials not found: set LEAD_OUTREACH_JIRA_BASE_URL, LEAD_OUTREACH_JIRA_EMAIL and LEAD_OUTREACH_JIRA_TOKEN, or configure Jira in the app');
  }
  return { baseUrl, email, token };
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const parsed = parseSeedArgs(argv);
  if (!parsed.ok) {
    console.error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const { args } = parsed;
  const leads = planLeads(args.to);
  for (const line of describePlan(args, leads)) console.log(line);
  if (!args.confirm) {
    console.log('\nDry run: nothing was written. Add --confirm to create these leads.');
    return 0;
  }
  const { baseUrl, email, token } = await credentials(env);
  console.log(`\nWriting to ${baseUrl} as ${email} ...`);
  const result = await seedLeads(new JiraClient(baseUrl, email, token), args, leads);
  console.log(`Created: ${result.created.join(', ')}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
