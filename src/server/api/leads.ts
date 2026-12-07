import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { Db } from '../db/index.js';
import { leadsCache, uiSeen } from '../db/schema.js';
import { readActivityWithText } from '../jira/activity.js';
import { JiraError, type JiraClient } from '../jira/client.js';
import { parseLead, type OutreachStatus } from '../jira/leads.js';
import { readSpaceConfig } from '../jira/space-config.js';
import { type SpaceConfig } from '../../shared/schemas.js';
import { HttpError, type ApiDeps } from './deps.js';
import { parse, spaceKeyParams, spaceOfIssue } from './errors.js';

export type LeadRow = typeof leadsCache.$inferSelect;

export interface LeadSummary {
  issueKey: string;
  spaceKey: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  language: string | null;
  country: string | null;
  source: string | null;
  status: string;
  nextSendAt: string | null;
  /** True once the conversation was opened in the UI (ui_seen). */
  seen: boolean;
  /** Only for `da approvare`: the draft in Jira is already approved and waits for the queue. */
  draftApproved: boolean;
  /** Only for `da approvare`: the version of the stored draft, sent back with a bulk approval. */
  draftCreatedAt?: string;
}

export function seenKeys(db: Db, spaceKey: string): Set<string> {
  return new Set(db.select({ k: uiSeen.issueKey }).from(uiSeen).where(eq(uiSeen.spaceKey, spaceKey)).all().map((r) => r.k));
}

export function leadSummary(row: LeadRow, seen: Set<string>, draftApproved = false, draftCreatedAt?: string): LeadSummary {
  return {
    ...(draftCreatedAt !== undefined ? { draftCreatedAt } : {}),
    issueKey: row.issueKey,
    spaceKey: row.spaceKey,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    company: row.company,
    language: row.language,
    country: row.country,
    source: row.source,
    status: row.outreachStatus ?? 'da contattare',
    nextSendAt: row.nextSendAt,
    seen: seen.has(row.issueKey),
    draftApproved,
  };
}

/** The shared configuration of a space; 404 when the space was never prepared. */
export async function requireConfig(client: JiraClient, spaceKey: string): Promise<SpaceConfig> {
  const cfg = await readSpaceConfig(client, spaceKey);
  if (!cfg) throw new HttpError(404, 'space-not-configured', `Lo spazio ${spaceKey} non è ancora configurato`);
  return cfg;
}

/**
 * The status of a lead read from Jira right now (the local cache can be minutes old, and approvals must
 * look at the truth). The space is taken from the issue key.
 */
export async function liveStatus(
  deps: ApiDeps,
  issueKey: string,
): Promise<{ cfg: SpaceConfig; status: OutreachStatus; client: JiraClient }> {
  const client = deps.jira();
  const spaceKey = spaceOfIssue(issueKey);
  const cfg = await requireConfig(client, spaceKey);
  let issue;
  try {
    issue = await client.getIssue(issueKey, [...new Set(Object.values(cfg.fieldMap))]);
  } catch (err) {
    if (err instanceof JiraError && err.status === 404) throw new HttpError(404, 'lead-not-found', `Lead ${issueKey} non trovato`);
    throw err;
  }
  const lead = parseLead(spaceKey, issue.key, issue.fields, cfg);
  if (!lead) throw new HttpError(409, 'invalid-lead', `Il lead ${issueKey} non ha un indirizzo email valido`);
  return { cfg, status: lead.status, client };
}

export interface ThreadMessage {
  /** `sent` and `received` are real emails; `note` is a Jira log entry that is not an email (e.g. a send that was not confirmed). */
  kind: 'sent' | 'received' | 'note';
  at: string;
  subject: string;
  text: string;
  messageId: string;
}

/** The email history of a lead from its Jira comments. Entries without a real Message-ID or with a note are never reported as sent. */
export async function readThread(client: JiraClient, issueKey: string): Promise<ThreadMessage[]> {
  const entries = await readActivityWithText(client, issueKey);
  return entries.map((e) => ({
    kind: e.direction === 'in' ? 'received' : e.messageId === 'n/a' || e.note !== undefined ? 'note' : 'sent',
    at: e.at,
    subject: e.subject,
    text: e.text,
    messageId: e.messageId,
  }));
}

/** Every lead of a space with its status, including the ones never contacted (the "Lead" page). */
export const leadRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/spaces/:key/leads', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const seen = seenKeys(deps.db, key);
      const rows = deps.db.select().from(leadsCache).where(eq(leadsCache.spaceKey, key)).orderBy(leadsCache.issueKey).all();
      return { leads: rows.map((r) => leadSummary(r, seen)) };
    });
  };
