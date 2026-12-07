import { z } from 'zod';
import type { JiraClient } from './client.js';
import { withKeyedLock } from '../util/keyed-mutex.js';
import { readChunked, writeChunked } from './chunked-property.js';

const CONFIG_LABEL = 'lead-outreach-config';
const CONFIG_SUMMARY = '[Lead Outreach] Configurazione';
const CONFIG_PROPERTY = 'lead-outreach.config';
const EXCLUSIONS_PROPERTY = 'lead-outreach.exclusions';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Jira field ids (e.g. `customfield_10001`) for each lead attribute. */
export const fieldMapSchema = z.object({
  email: z.string().min(1),
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  company: z.string().min(1).optional(),
  language: z.string().min(1).optional(),
  country: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  outreachStatus: z.string().min(1),
  nextSendAt: z.string().min(1),
  threadIds: z.string().min(1),
  draftState: z.string().min(1),
});
export type FieldMap = z.infer<typeof fieldMapSchema>;

export const limitsSchema = z
  .object({
  dailyCap: z.number().int().positive().default(20),
  hardCap: z.number().int().positive().max(40).default(40),
  warmup: z.array(z.number().int().positive()).default([5, 8, 12, 16, 20]),
  delaySec: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).default([90, 420]),
  windows: z
    .array(z.tuple([time, time]))
    .default([
      ['09:00', '12:00'],
      ['14:30', '17:30'],
    ]),
  followUpDays: z.array(z.number().int().positive()).default([4, 9]),
  })
  .refine((l) => l.delaySec[0] <= l.delaySec[1], { message: 'delaySec min must be <= max', path: ['delaySec'] })
  .refine((l) => l.windows.every(([start, end]) => start < end), {
    message: 'each window must start before it ends',
    path: ['windows'],
  });

export const spaceConfigSchema = z.object({
  spaceKey: z.string().min(1),
  company: z.string().min(1),
  mailbox: z.email(),
  defaultLanguage: z.string().regex(/^[a-z]{2}$/),
  autoMode: z.boolean().default(false),
  limits: limitsSchema.default(() => limitsSchema.parse({})),
  fieldMap: fieldMapSchema,
  skipRoleAddresses: z.boolean().default(true),
  /** Description of the offer and tone, given to the AI. */
  offer: z.string(),
});
export type SpaceConfig = z.infer<typeof spaceConfigSchema>;

export const exclusionSchema = z.object({
  address: z.string().min(1),
  reason: z.enum(['unsubscribe', 'bounce', 'manual']),
  at: z.string().min(1),
});
export type Exclusion = z.infer<typeof exclusionSchema>;

export const SPACE_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

/** Finds the config issue of a space (oldest if several); null when absent. Never creates. */
export async function findConfigIssue(client: JiraClient, spaceKey: string): Promise<string | null> {
  if (!SPACE_KEY_RE.test(spaceKey)) throw new Error(`invalid space key: ${spaceKey}`);
  const found: { key: string; id: string }[] = [];
  for await (const issue of client.search(`project = "${spaceKey}" AND labels = ${CONFIG_LABEL}`, [
    'summary',
  ])) {
    found.push(issue);
  }
  if (found.length === 0) return null;
  found.sort((a, b) => Number(a.id) - Number(b.id));
  return found[0]!.key;
}

/** Finds the config issue of a space, creating it when missing (explicit setup/writes only). */
export async function findOrCreateConfigIssue(
  client: JiraClient,
  spaceKey: string,
  issueType = 'Task',
): Promise<string> {
  const existing = await findConfigIssue(client, spaceKey);
  if (existing) return existing;
  const created = await client.createIssue(spaceKey, issueType, CONFIG_SUMMARY, [CONFIG_LABEL]);
  return created.key;
}

export async function readSpaceConfig(client: JiraClient, spaceKey: string): Promise<SpaceConfig | null> {
  const issueKey = await findConfigIssue(client, spaceKey);
  if (!issueKey) return null;
  const raw = await client.getProperty<unknown>(issueKey, CONFIG_PROPERTY);
  return raw === null ? null : spaceConfigSchema.parse(raw);
}

export async function writeSpaceConfig(
  client: JiraClient,
  spaceKey: string,
  cfg: SpaceConfig,
): Promise<void> {
  const issueKey = await findOrCreateConfigIssue(client, spaceKey);
  await client.setProperty(issueKey, CONFIG_PROPERTY, spaceConfigSchema.parse(cfg));
}

export async function readExclusions(client: JiraClient, spaceKey: string): Promise<Exclusion[]> {
  const issueKey = await findConfigIssue(client, spaceKey);
  if (!issueKey) return [];
  return readChunked<Exclusion>(client, issueKey, EXCLUSIONS_PROPERTY);
}

/**
 * Idempotent per address (case-insensitive): re-adding updates reason and date.
 * Addresses are stored trimmed and lowercased. Serialised per config issue (in-process).
 */
export async function addExclusion(
  client: JiraClient,
  spaceKey: string,
  exclusion: Exclusion,
): Promise<void> {
  const issueKey = await findOrCreateConfigIssue(client, spaceKey);
  const entry = exclusionSchema.parse({ ...exclusion, address: exclusion.address.trim().toLowerCase() });
  await withKeyedLock(`exclusions:${issueKey}`, async () => {
    const list = await readChunked<Exclusion>(client, issueKey, EXCLUSIONS_PROPERTY);
    const index = list.findIndex((e) => e.address.toLowerCase() === entry.address);
    if (index >= 0) list[index] = entry;
    else list.push(entry);
    await writeChunked(client, issueKey, EXCLUSIONS_PROPERTY, list);
  });
}
