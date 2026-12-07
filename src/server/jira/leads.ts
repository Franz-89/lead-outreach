import { and, eq, notInArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { leadsCache } from '../db/schema.js';
import type { JiraClient } from './client.js';
import { STATUS_OPTIONS } from '../../shared/schemas.js';
import { SPACE_KEY_RE, type SpaceConfig } from '../../shared/schemas.js';

export type OutreachStatus = (typeof STATUS_OPTIONS)[number];

export interface Lead {
  issueKey: string;
  spaceKey: string;
  email: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  language?: string;
  country?: string;
  source?: string;
  status: OutreachStatus;
  nextSendAt?: string;
  threadIds: string[];
  /** The issue has no Outreach stato: `da contattare` only by default, it must match the contact filter. */
  implicitStatus?: true;
}

const CONFIG_LABEL = 'lead-outreach-config';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isStatus = (v: string): v is OutreachStatus => (STATUS_OPTIONS as readonly string[]).includes(v);

/** Text of a plain field, or `value` of a select field; undefined when empty. */
function textValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() === '' ? undefined : raw.trim();
  if (typeof raw === 'object' && raw !== null && 'value' in raw && typeof raw.value === 'string') {
    return textValue(raw.value);
  }
  return undefined;
}

/** Parses a Jira issue into a Lead; null when it has no valid email or an unknown status. */
export function parseLead(spaceKey: string, issueKey: string, fields: Record<string, unknown>, cfg: SpaceConfig): Lead | null {
  const map = cfg.fieldMap;
  const get = (id: string | undefined) => (id ? textValue(fields[id]) : undefined);
  const email = get(map.email);
  if (!email || !EMAIL_RE.test(email)) return null;
  const rawStatus = get(map.outreachStatus);
  if (rawStatus !== undefined && !isStatus(rawStatus)) return null;
  const rawThreads = fields[map.threadIds];
  const threadIds =
    typeof rawThreads === 'string'
      ? rawThreads.split('\n').map((s) => s.trim()).filter((s) => s !== '')
      : [];
  const lead: Lead = {
    issueKey,
    spaceKey,
    email,
    status: rawStatus ?? 'da contattare',
    threadIds,
    ...(rawStatus === undefined ? { implicitStatus: true as const } : {}),
  };
  const optional = { firstName: map.firstName, lastName: map.lastName, company: map.company, language: map.language, country: map.country, source: map.source } as const;
  for (const [prop, id] of Object.entries(optional)) {
    const v = get(id);
    if (v !== undefined) (lead as unknown as Record<string, unknown>)[prop] = v;
  }
  const next = get(map.nextSendAt);
  if (next !== undefined) lead.nextSendAt = next;
  return lead;
}

/** The space's contact filter as a full JQL query, optionally narrowed to one issue. */
function contactQuery(cfg: SpaceConfig, issueKey?: string): string {
  return `project = "${cfg.spaceKey}"${issueKey ? ` AND key = "${issueKey}"` : ''} AND (${cfg.contactJql.trim()})`;
}

/** Keys of the space's issues matching its contact filter; empty when there is no filter. */
async function contactKeys(client: JiraClient, cfg: SpaceConfig): Promise<Set<string>> {
  const keys = new Set<string>();
  if (cfg.contactJql.trim() === '') return keys;
  for await (const issue of client.search(contactQuery(cfg), ['key'])) keys.add(issue.key);
  return keys;
}

/**
 * True when an issue without an Outreach stato may be contacted: it matches the space's contact filter (checked
 * again with Jira right before a first contact). Without a filter, never.
 */
export async function matchesContactFilter(client: JiraClient, cfg: SpaceConfig, issueKey: string): Promise<boolean> {
  if (!SPACE_KEY_RE.test(cfg.spaceKey) || cfg.contactJql.trim() === '') return false;
  for await (const issue of client.search(contactQuery(cfg, issueKey), ['key'])) {
    if (issue.key === issueKey) return true;
  }
  return false;
}

/** Throws when Jira does not accept the contact filter (bad JQL); runs one bounded search. */
export async function checkContactFilter(client: JiraClient, cfg: SpaceConfig): Promise<void> {
  if (cfg.contactJql.trim() === '') return;
  for await (const _issue of client.search(contactQuery(cfg), ['key'])) return;
}

/**
 * Reads the leads of a space from Jira into leads_cache (upsert by issue key). Never writes to Jira.
 * An issue with an email but no status is a lead (`da contattare`, in the cache only) only when it matches the
 * space's contact filter; otherwise it is skipped. Leads without a valid email (or with an unrecognised status
 * value) are skipped and counted.
 * After a complete run, cache rows of the space that were not upserted are removed.
 */
export async function syncLeads(
  client: JiraClient,
  cfg: SpaceConfig,
  db: Db,
): Promise<{ added: number; updated: number; skipped: number; removed: number }> {
  if (!SPACE_KEY_RE.test(cfg.spaceKey)) throw new Error(`invalid space key: ${cfg.spaceKey}`);
  const map = cfg.fieldMap;
  const fieldIds = [
    map.email, map.firstName, map.lastName, map.company, map.language, map.country, map.source,
    map.outreachStatus, map.nextSendAt, map.threadIds,
  ].filter((id): id is string => id !== undefined);
  const jql = `project = "${cfg.spaceKey}" AND (labels is EMPTY OR labels != ${CONFIG_LABEL})`;

  let added = 0;
  let updated = 0;
  let skipped = 0;
  const seen: string[] = [];
  const now = new Date().toISOString();
  const leads: Lead[] = [];
  for await (const issue of client.search(jql, [...fieldIds, 'labels'])) {
    const labels = issue.fields.labels;
    if (Array.isArray(labels) && labels.includes(CONFIG_LABEL)) continue;
    const lead = parseLead(cfg.spaceKey, issue.key, issue.fields, cfg);
    if (!lead) {
      skipped++;
      continue;
    }
    leads.push(lead);
  }
  const marked = leads.some((l) => l.implicitStatus) ? await contactKeys(client, cfg) : new Set<string>();
  for (const lead of leads) {
    if (lead.implicitStatus && !marked.has(lead.issueKey)) {
      skipped++;
      continue;
    }
    const exists = db.select({ k: leadsCache.issueKey }).from(leadsCache).where(eq(leadsCache.issueKey, lead.issueKey)).get();
    const row = {
      issueKey: lead.issueKey,
      spaceKey: lead.spaceKey,
      email: lead.email,
      firstName: lead.firstName ?? null,
      lastName: lead.lastName ?? null,
      company: lead.company ?? null,
      language: lead.language ?? null,
      country: lead.country ?? null,
      source: lead.source ?? null,
      outreachStatus: lead.status,
      nextSendAt: lead.nextSendAt ?? null,
      threadMessageIds: lead.threadIds,
      updatedAt: now,
    };
    db.insert(leadsCache).values(row).onConflictDoUpdate({ target: leadsCache.issueKey, set: row }).run();
    seen.push(lead.issueKey);
    if (exists) updated++;
    else added++;
  }
  // Full-sync semantics: reached only after a complete iteration (a search error throws above).
  const stale = db
    .select({ k: leadsCache.issueKey })
    .from(leadsCache)
    .where(and(eq(leadsCache.spaceKey, cfg.spaceKey), seen.length ? notInArray(leadsCache.issueKey, seen) : undefined))
    .all();
  for (const { k } of stale) db.delete(leadsCache).where(eq(leadsCache.issueKey, k)).run();
  return { added, updated, skipped, removed: stale.length };
}

/** Writes the outreach status (and optional schedule/thread ids) to Jira, then mirrors it in the cache row if a db is given. */
export async function setLeadStatus(
  client: JiraClient,
  cfg: SpaceConfig,
  issueKey: string,
  status: OutreachStatus,
  extra: { nextSendAt?: string; threadIds?: string[] } = {},
  db?: Db,
): Promise<void> {
  const fields: Record<string, unknown> = { [cfg.fieldMap.outreachStatus]: { value: status } };
  if (extra.nextSendAt !== undefined) fields[cfg.fieldMap.nextSendAt] = extra.nextSendAt;
  if (extra.threadIds !== undefined) fields[cfg.fieldMap.threadIds] = extra.threadIds.join('\n');
  await client.updateFields(issueKey, fields);

  if (db) {
    db.update(leadsCache)
      .set({
        outreachStatus: status,
        ...(extra.nextSendAt !== undefined ? { nextSendAt: extra.nextSendAt } : {}),
        ...(extra.threadIds !== undefined ? { threadMessageIds: extra.threadIds } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(leadsCache.issueKey, issueKey))
      .run();
  }
}
