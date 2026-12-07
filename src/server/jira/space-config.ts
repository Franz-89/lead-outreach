import { z } from 'zod';
import type { JiraClient } from './client.js';
import { withKeyedLock } from '../util/keyed-mutex.js';
import { readChunked, writeChunked } from './chunked-property.js';
import { SPACE_KEY_RE, spaceConfigSchema, type SpaceConfig } from '../../shared/schemas.js';

const CONFIG_LABEL = 'lead-outreach-config';
const CONFIG_SUMMARY = '[Lead Outreach] Configurazione';
const CONFIG_PROPERTY = 'lead-outreach.config';
const EXCLUSIONS_PROPERTY = 'lead-outreach.exclusions';

export const exclusionSchema = z.object({
  address: z.string().min(1),
  reason: z.enum(['unsubscribe', 'bounce', 'manual']),
  at: z.string().min(1),
});
export type Exclusion = z.infer<typeof exclusionSchema>;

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
  const has = (list: Exclusion[]) => list.some((e) => e.address.toLowerCase() === entry.address);
  await withKeyedLock(`exclusions:${issueKey}`, async () => {
    // The lock is per process: another PC may write the list at the same time and drop our entry. The list is
    // read again after the write, and the entry added once more if it is missing.
    for (let attempt = 0; attempt < 2; attempt++) {
      const list = await readChunked<Exclusion>(client, issueKey, EXCLUSIONS_PROPERTY);
      const index = list.findIndex((e) => e.address.toLowerCase() === entry.address);
      if (index >= 0) list[index] = entry;
      else list.push(entry);
      await writeChunked(client, issueKey, EXCLUSIONS_PROPERTY, list);
      if (has(await readChunked<Exclusion>(client, issueKey, EXCLUSIONS_PROPERTY))) return;
    }
    throw new Error(`exclusion of ${entry.address} not found in Jira after writing it twice`);
  });
}
