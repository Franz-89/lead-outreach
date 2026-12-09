import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { analyzeReply } from '../ai/reply-analysis.js';
import {
  approveDraft,
  DraftChangedError,
  DraftHeldError,
  discardDraft,
  MAX_BODY_CHARS,
  readDraft,
  saveDraft,
  type ReplyDraft,
} from '../conversations/drafts.js';
import { detectReplyLanguage } from '../conversations/reply-language.js';
import { queue } from '../db/schema.js';
import { isSentEmail, readActivityWithText } from '../jira/activity.js';
import { JiraError } from '../jira/client.js';
import { emitLeadTransition } from '../events/bus.js';
import { setLeadStatus } from '../jira/leads.js';
import { forgetDraftStates } from './badge-cache.js';
import { resolveSignature } from '../mail/signature.js';
import { HttpError, nowOf, type ApiDeps } from './deps.js';
import { issueKeyParams, parse, spaceOfIssue } from './errors.js';
import { liveStatus } from './leads.js';

const MAX_OUR_TEXTS = 3;

const editBody = z.strictObject({
  subject: z.string().min(1).max(300).optional(),
  body: z.string().min(1).max(MAX_BODY_CHARS),
});
/** Each draft with the version (`createdAt`) the person saw: an approval never covers a text nobody read. */
export const approvalItem = z.strictObject({ issueKey: z.string(), createdAt: z.string().min(1) });
export type ApprovalItem = z.infer<typeof approvalItem>;
const approveBody = z.strictObject({ drafts: z.array(approvalItem).min(1).max(200) });

/** Withdraws the reply already queued on this PC with an older text (the PC holding the lease re-checks anyway). */
function cancelQueuedReply(deps: ApiDeps, issueKey: string): void {
  forgetDraftStates(deps, issueKey);
  deps.db
    .update(queue)
    .set({ state: 'cancelled' })
    .where(and(eq(queue.issueKey, issueKey), eq(queue.kind, 'reply'), eq(queue.state, 'pending')))
    .run();
}

const view = (d: ReplyDraft) => ({
  subject: d.subject,
  body: d.body,
  approved: d.approved,
  mailbox: d.mailbox,
  language: d.language,
  createdAt: d.createdAt,
});

export interface ApproveResult {
  issueKey: string;
  ok: boolean;
  /** Stable reason code when `ok` is false. */
  error?: string;
}

/**
 * Marks drafts approved in Jira. A draft is approvable only while its lead is `da approvare` (read from Jira,
 * not from the cache): a `richiede attenzione` lead never has an approvable draft. This PC does not need the
 * sending lease: the lease holder sends at its next queue rebuild; if this PC is the holder it is rebuilt now.
 */
/** `refuseHeld`: the caller is an external AI client, which may not approve a draft held by a safety check. */
export async function approveDrafts(deps: ApiDeps, items: ApprovalItem[], opts: { refuseHeld?: boolean } = {}) {
  const results: ApproveResult[] = [];
  const approvedSpaces = new Set<string>();
  const done = new Set<string>();
  for (const { issueKey, createdAt } of items) {
    if (done.has(issueKey)) continue;
    done.add(issueKey);
    try {
      const { status, client } = await liveStatus(deps, issueKey);
      if (status !== 'da approvare') {
        results.push({ issueKey, ok: false, error: `not-approvable: ${status}` });
        continue;
      }
      if (!(await approveDraft(client, issueKey, createdAt, opts))) {
        results.push({ issueKey, ok: false, error: 'no-draft' });
        continue;
      }
      forgetDraftStates(deps, issueKey);
      approvedSpaces.add(spaceOfIssue(issueKey));
      results.push({ issueKey, ok: true });
    } catch (err) {
      const error =
        err instanceof DraftChangedError
          ? 'draft-changed'
          : err instanceof DraftHeldError
            ? 'draft-held'
            : err instanceof HttpError ? err.code : err instanceof JiraError ? 'jira' : 'error';
      results.push({ issueKey, ok: false, error });
    }
  }
  const sendsFromThisPc: Record<string, boolean> = {};
  for (const spaceKey of approvedSpaces) {
    try {
      await deps.runtime.requeue(spaceKey);
      sendsFromThisPc[spaceKey] = (await deps.runtime.state(spaceKey)).heldByThisPc;
    } catch {
      sendsFromThisPc[spaceKey] = false;
    }
  }
  return { approved: results.filter((r) => r.ok).length, results, sendsFromThisPc };
}

export interface DraftEdit {
  subject?: string;
  body: string;
}

/**
 * Replaces the text of a draft of a lead in `da approvare`. An edited text is a new version (new `createdAt`): it must
 * be approved again, and a reply already queued with the old text is withdrawn.
 */
/** `external`: the text comes from an external AI client (MCP) and never went through the draft checks: only a person may approve it. */
export async function updateDraft(deps: ApiDeps, issueKey: string, edit: DraftEdit, opts: { external?: boolean } = {}) {
  const { status, client } = await liveStatus(deps, issueKey);
  if (status !== 'da approvare') throw new HttpError(409, 'not-editable', `Il lead è in stato «${status}»: la bozza non si può modificare`);
  const draft = await readDraft(client, issueKey);
  if (!draft) throw new HttpError(404, 'no-draft', 'Nessuna bozza per questo lead');
  const next: ReplyDraft = {
    ...draft,
    ...(edit.subject ? { subject: edit.subject } : {}),
    body: edit.body,
    approved: false,
    createdAt: nowOf(deps).toISOString(),
    ...(opts.external ? { hold: 'external-edit' as const } : {}),
  };
  await saveDraft(client, issueKey, next);
  cancelQueuedReply(deps, issueKey);
  return { draft: view(next) };
}

/**
 * Asks the AI for a new draft of the last received reply. `operatorHint` (a person's instruction, capped by the
 * caller) goes to the AI outside the untrusted email block.
 */
export async function regenerateDraft(deps: ApiDeps, issueKey: string, operatorHint?: string, opts: { external?: boolean } = {}) {
  const { cfg, status, client } = await liveStatus(deps, issueKey);
  if (status !== 'da approvare') throw new HttpError(409, 'not-editable', `Il lead è in stato «${status}»: la bozza non si può rigenerare`);
  const draft = await readDraft(client, issueKey);
  if (!draft) throw new HttpError(404, 'no-draft', 'Nessuna bozza per questo lead');

  // The received text is only stored in the Jira activity comment (cut to 5000 characters).
  const thread = await readActivityWithText(client, issueKey);
  const inbound = [...thread].reverse().find((e) => e.direction === 'in' && e.text !== '');
  if (!inbound) {
    throw new HttpError(409, 'inbound-not-recoverable', 'Il testo della risposta ricevuta non è disponibile in Jira: impossibile rigenerare la bozza');
  }
  const ours = thread
    .filter((e) => isSentEmail(e) && e.text !== '')
    .slice(-MAX_OUR_TEXTS)
    .map((e) => e.text);
  const language = detectReplyLanguage(inbound.text, draft.language);
  let analysis;
  try {
    analysis = await analyzeReply(
      deps.ai,
      { ours, theirs: inbound.text },
      { company: cfg.company, offer: cfg.offer, language, ...(operatorHint ? { operatorHint } : {}) },
    );
  } catch (err) {
    throw new HttpError(502, 'ai-failed', err instanceof Error ? err.message : 'AI error');
  }
  if (!analysis.bozza) {
    throw new HttpError(409, 'no-draft-generated', `L'IA ha classificato la risposta come «${analysis.classificazione}» e non ha scritto una bozza`);
  }
  // As in the inbox loop, the signature is added here and never by the AI.
  const sender = deps.settings.load().mailboxes.find((m) => m.address.toLowerCase() === draft.mailbox.toLowerCase());
  const signature = resolveSignature(cfg, sender?.displayName ?? '');
  const body = `${analysis.bozza}

${signature.text}`;
  if (body.length > MAX_BODY_CHARS) throw new HttpError(409, 'draft-too-long', 'La bozza generata è troppo lunga');
  const next: ReplyDraft = {
    ...draft,
    body,
    language,
    approved: false,
    createdAt: nowOf(deps).toISOString(),
    ...(opts.external ? { hold: 'external-edit' as const } : {}),
  };
  await saveDraft(client, issueKey, next);
  cancelQueuedReply(deps, issueKey);
  return { draft: view(next), classificazione: analysis.classificazione };
}

export const draftRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    // Registered before `/drafts/:issueKey` routes: `approve` is a literal path, not an issue key.
    app.post('/drafts/approve', async (req) => approveDrafts(deps, parse(approveBody, req.body).drafts));

    app.put('/drafts/:issueKey', async (req) => {
      const { issueKey } = parse(issueKeyParams, req.params);
      return updateDraft(deps, issueKey, parse(editBody, req.body));
    });

    app.post('/drafts/:issueKey/discard', async (req) => {
      const { issueKey } = parse(issueKeyParams, req.params);
      const { cfg, status, client } = await liveStatus(deps, issueKey);
      const draft = await readDraft(client, issueKey);
      if (!draft && status !== 'da approvare') throw new HttpError(404, 'no-draft', 'Nessuna bozza per questo lead');
      await discardDraft(client, issueKey, deps.imapFor);
      cancelQueuedReply(deps, issueKey);
      // `da approvare` without a draft is a dead end; the lead goes to a person.
      let next = status;
      if (status === 'da approvare') {
        next = 'richiede attenzione';
        await setLeadStatus(client, cfg, issueKey, next, {}, deps.db);
        emitLeadTransition(deps.events, { spaceKey: cfg.spaceKey, issueKey, from: status, to: next });
      }
      return { ok: true, status: next };
    });

    app.post('/drafts/:issueKey/regenerate', async (req) => {
      const { issueKey } = parse(issueKeyParams, req.params);
      return regenerateDraft(deps, issueKey);
    });
  };
