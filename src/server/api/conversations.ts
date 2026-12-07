import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { leadsCache, queue, uiSeen } from '../db/schema.js';
import { emitLeadTransition } from '../events/bus.js';
import { setLeadStatus } from '../jira/leads.js';
import { readDraft } from '../conversations/drafts.js';
import { HttpError, nowOf, type ApiDeps } from './deps.js';
import { issueKeyParams, parse, spaceKeyParams } from './errors.js';
import { leadSummary, liveStatus, readThread, seenKeys } from './leads.js';

/** Statuses behind each conversation filter. */
export const CONVERSATION_FILTERS = {
  da_approvare: ['da approvare'],
  richiede_attenzione: ['richiede attenzione'],
  conclusa: ['conclusa'],
  in_corso: ['invio in corso', 'primo contatto inviato', 'follow-up 1', 'follow-up 2', 'in conversazione'],
  senza_risposta: ['nessuna risposta'],
} as const;

export const conversationFilter = z.enum(Object.keys(CONVERSATION_FILTERS) as [keyof typeof CONVERSATION_FILTERS, ...(keyof typeof CONVERSATION_FILTERS)[]]);
const listQuery = z.object({ filter: conversationFilter.optional() });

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

export type ConversationFilter = keyof typeof CONVERSATION_FILTERS;

/** The conversations of a space, newest first; without a filter, every lead that was contacted at least once. */
export async function listConversations(deps: ApiDeps, spaceKey: string, filter?: ConversationFilter) {
  const rows = deps.db
    .select()
    .from(leadsCache)
    .where(
      filter
        ? and(eq(leadsCache.spaceKey, spaceKey), inArray(leadsCache.outreachStatus, [...CONVERSATION_FILTERS[filter]]))
        : eq(leadsCache.spaceKey, spaceKey),
    )
    .orderBy(desc(leadsCache.updatedAt), leadsCache.issueKey)
    .all()
    // Leads that were never contacted are not conversations.
    .filter((r) => filter !== undefined || (r.outreachStatus ?? 'da contattare') !== 'da contattare');
  const seen = seenKeys(deps.db, spaceKey);
  const approved = await approvedDraftKeys(deps, rows.map((r) => ({ issueKey: r.issueKey, status: r.outreachStatus })));
  return { conversations: rows.map((r) => leadSummary(r, seen, approved.has(r.issueKey))) };
}

/** One lead with its email history (from Jira) and its draft. */
export async function conversationDetail(deps: ApiDeps, issueKey: string) {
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
}

/** Badges: what needs a person (totals) and the conclusions nobody opened yet. */
export async function spaceBadges(deps: ApiDeps, spaceKey: string) {
  const rows = deps.db
    .select({ issueKey: leadsCache.issueKey, status: leadsCache.outreachStatus })
    .from(leadsCache)
    .where(eq(leadsCache.spaceKey, spaceKey))
    .all();
  const seen = seenKeys(deps.db, spaceKey);
  const approved = await approvedDraftKeys(deps, rows);
  return {
    daApprovare: rows.filter((r) => r.status === 'da approvare' && !approved.has(r.issueKey)).length,
    richiedeAttenzione: rows.filter((r) => r.status === 'richiede attenzione').length,
    concluseNuove: rows.filter((r) => r.status === 'conclusa' && !seen.has(r.issueKey)).length,
  };
}

/** Statuses a conclusion by hand must not overwrite: the lead asked to stop, or the address does not work. */
const FINAL_STATUSES = ['disiscritto', 'rimbalzato'];

/**
 * Marks a conversation as concluded: status in Jira, pending sends of the lead cancelled, `conversation.concluded`
 * emitted once. Idempotent: an already concluded lead is left alone.
 */
export async function concludeLead(deps: ApiDeps, issueKey: string) {
  const { cfg, status, client } = await liveStatus(deps, issueKey);
  if (FINAL_STATUSES.includes(status)) {
    throw new HttpError(409, 'not-concludable', `Il lead è in stato «${status}»: non si può segnare come concluso`);
  }
  if (status === 'conclusa') return { status, changed: false };
  await setLeadStatus(client, cfg, issueKey, 'conclusa', {}, deps.db);
  deps.db
    .update(queue)
    .set({ state: 'cancelled' })
    .where(and(eq(queue.issueKey, issueKey), eq(queue.state, 'pending')))
    .run();
  emitLeadTransition(deps.events, { spaceKey: cfg.spaceKey, issueKey, from: status, to: 'conclusa' });
  return { status: 'conclusa', changed: true };
}

export const conversationRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get('/spaces/:key/conversations', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      const { filter } = parse(listQuery, req.query);
      return listConversations(deps, key, filter);
    });

    app.get('/conversations/:issueKey', async (req) => {
      const { issueKey } = parse(issueKeyParams, req.params);
      return conversationDetail(deps, issueKey);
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

    app.get('/spaces/:key/badges', async (req) => {
      const { key } = parse(spaceKeyParams, req.params);
      return spaceBadges(deps, key);
    });
  };
