import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { leadsCache, uiSeen } from '../db/schema.js';
import { readDraft } from '../conversations/drafts.js';
import { HttpError, nowOf, type ApiDeps } from './deps.js';
import { issueKeyParams, parse, spaceKeyParams } from './errors.js';
import { leadSummary, readThread, seenKeys } from './leads.js';

/** Statuses behind each conversation filter. */
export const CONVERSATION_FILTERS = {
  da_approvare: ['da approvare'],
  richiede_attenzione: ['richiede attenzione'],
  conclusa: ['conclusa'],
  in_corso: ['invio in corso', 'primo contatto inviato', 'follow-up 1', 'follow-up 2', 'in conversazione'],
  senza_risposta: ['nessuna risposta'],
} as const;

const listQuery = z.object({ filter: z.enum(Object.keys(CONVERSATION_FILTERS) as [keyof typeof CONVERSATION_FILTERS, ...(keyof typeof CONVERSATION_FILTERS)[]]).optional() });

/**
 * The issue keys among `rows` in `da approvare` whose draft in Jira is already approved. Jira is the truth
 * across PCs, so the drafts are read live, at most 5 at a time; an unreadable draft counts as not approved.
 */
async function approvedDraftKeys(deps: ApiDeps, rows: { issueKey: string; status: string | null }[]): Promise<Set<string>> {
  const todo = rows.filter((r) => r.status === 'da approvare').map((r) => r.issueKey);
  const approved = new Set<string>();
  if (todo.length === 0) return approved;
  const client = deps.jira();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < todo.length) {
      const key = todo[next++]!;
      const draft = await readDraft(client, key).catch(() => null);
      if (draft?.approved) approved.add(key);
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, todo.length) }, worker));
  return approved;
}

export const conversationRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/spaces/:key/conversations', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const { filter } = parse(listQuery, req.query);
      const rows = deps.db
        .select()
        .from(leadsCache)
        .where(
          filter
            ? and(eq(leadsCache.spaceKey, key), inArray(leadsCache.outreachStatus, [...CONVERSATION_FILTERS[filter]]))
            : eq(leadsCache.spaceKey, key),
        )
        .orderBy(desc(leadsCache.updatedAt), leadsCache.issueKey)
        .all()
        // Leads that were never contacted are not conversations.
        .filter((r) => filter !== undefined || (r.outreachStatus ?? 'da contattare') !== 'da contattare');
      const seen = seenKeys(deps.db, key);
      const approved = await approvedDraftKeys(deps, rows.map((r) => ({ issueKey: r.issueKey, status: r.outreachStatus })));
      return { conversations: rows.map((r) => leadSummary(r, seen, approved.has(r.issueKey))) };
    });

    app.get('/conversations/:issueKey', async (req) => {
      const { issueKey } = parse(issueKeyParams, req.params);
      const row = deps.db.select().from(leadsCache).where(eq(leadsCache.issueKey, issueKey)).get();
      if (!row) throw new HttpError(404, 'lead-not-found', `Lead ${issueKey} non trovato`);
      const client = deps.jira();
      const [messages, draft] = await Promise.all([readThread(client, issueKey), readDraft(client, issueKey)]);
      return {
        lead: leadSummary(row, seenKeys(deps.db, row.spaceKey), draft?.approved === true && row.outreachStatus === 'da approvare'),
        messages,
        draft: draft
          ? {
              subject: draft.subject,
              body: draft.body,
              approved: draft.approved,
              mailbox: draft.mailbox,
              language: draft.language,
              createdAt: draft.createdAt,
            }
          : null,
      };
    });

    app.post('/conversations/:issueKey/seen', async (req) => {
      const { issueKey } = parse(issueKeyParams, req.params);
      const row = deps.db.select().from(leadsCache).where(eq(leadsCache.issueKey, issueKey)).get();
      if (!row) throw new HttpError(404, 'lead-not-found', `Lead ${issueKey} non trovato`);
      const seenAt = nowOf(deps).toISOString();
      deps.db
        .insert(uiSeen)
        .values({ spaceKey: row.spaceKey, issueKey, seenAt })
        .onConflictDoUpdate({ target: [uiSeen.spaceKey, uiSeen.issueKey], set: { seenAt } })
        .run();
      return { ok: true };
    });

    /** Badges: what needs a person (totals) and the conclusions nobody opened yet. */
    app.get('/spaces/:key/badges', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const rows = deps.db
        .select({ issueKey: leadsCache.issueKey, status: leadsCache.outreachStatus })
        .from(leadsCache)
        .where(eq(leadsCache.spaceKey, key))
        .all();
      const seen = seenKeys(deps.db, key);
      const approved = await approvedDraftKeys(deps, rows);
      return {
        daApprovare: rows.filter((r) => r.status === 'da approvare' && !approved.has(r.issueKey)).length,
        richiedeAttenzione: rows.filter((r) => r.status === 'richiede attenzione').length,
        concluseNuove: rows.filter((r) => r.status === 'conclusa' && !seen.has(r.issueKey)).length,
      };
    });
  };
