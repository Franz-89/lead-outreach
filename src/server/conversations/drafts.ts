import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { JiraClient } from '../jira/client.js';
import { leadsFromCache, type ApprovedDraft, type DraftSource, type StoredDraft } from '../scheduler/queue.js';
import type { ImapMailbox } from '../mail/imap.js';

export const DRAFT_PROPERTY = 'lead-outreach.draft';
/** Keeps the property well under Jira's 32 KB limit. A longer draft is refused, never truncated. */
export const MAX_BODY_CHARS = 12_000;

/** Why a draft may not be approved by an external AI client (a person still can). */
export const HOLD_REASONS = ['keyword', 'draft-check', 'not-substantive', 'keywords-missing', 'richiede-attenzione-history', 'external-edit'] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export const draftSchema = z.object({
  subject: z.string(),
  body: z.string(),
  inReplyTo: z.string().min(1),
  references: z.array(z.string()),
  /** Address of the mailbox that must send the reply. */
  mailbox: z.string().min(1),
  language: z.string(),
  /** Uid of the copy in the Drafts folder of the mailbox, when it could be created. */
  imapUid: z.number().int().positive().optional(),
  approved: z.boolean(),
  createdAt: z.string().min(1),
  /** Set when a safety check would have stopped an auto-send: only a person may approve the draft. */
  hold: z.enum(HOLD_REASONS).optional(),
});
export type ReplyDraft = z.infer<typeof draftSchema>;

/** Resolves the IMAP access of a mailbox address (undefined when this PC has none). */
export type ImapFor = (mailbox: string) => Pick<ImapMailbox, 'deleteDraft'> | undefined | Promise<Pick<ImapMailbox, 'deleteDraft'> | undefined>;

export async function saveDraft(client: JiraClient, issueKey: string, draft: ReplyDraft): Promise<void> {
  const parsed = draftSchema.parse(draft);
  if (parsed.body.length > MAX_BODY_CHARS) throw new Error(`draft longer than ${MAX_BODY_CHARS} characters`);
  await client.setProperty(issueKey, DRAFT_PROPERTY, parsed);
}

/** The draft of a lead; null when there is none or the stored value is not a valid draft. */
export async function readDraft(client: JiraClient, issueKey: string): Promise<ReplyDraft | null> {
  const raw = await client.getProperty<unknown>(issueKey, DRAFT_PROPERTY);
  if (raw === null) return null;
  const parsed = draftSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The stored draft is not the version the person (or the AI client) saw: nothing was approved. */
export class DraftChangedError extends Error {
  constructor(readonly issueKey: string) {
    super(`the draft of ${issueKey} changed since it was read`);
    this.name = 'DraftChangedError';
  }
}

/** The draft is held by a safety check and the caller (an external AI client) may not approve it. */
export class DraftHeldError extends Error {
  constructor(
    readonly issueKey: string,
    readonly reason: HoldReason,
  ) {
    super(`the draft of ${issueKey} is held (${reason}): a person must approve it`);
    this.name = 'DraftHeldError';
  }
}

/**
 * Marks the draft as approved (the send loop picks it up). The approval is bound to the version the caller saw:
 * when the stored draft has another `createdAt` it throws `DraftChangedError` and approves nothing. With
 * `refuseHeld` (an external AI client) a held draft throws `DraftHeldError`. Returns the draft, or null when there is none.
 */
export async function approveDraft(
  client: JiraClient,
  issueKey: string,
  seenCreatedAt: string,
  opts: { refuseHeld?: boolean } = {},
): Promise<ReplyDraft | null> {
  const draft = await readDraft(client, issueKey);
  if (!draft) return null;
  if (draft.createdAt !== seenCreatedAt) throw new DraftChangedError(issueKey);
  if (opts.refuseHeld && draft.hold) throw new DraftHeldError(issueKey, draft.hold);
  const approved = { ...draft, approved: true };
  await saveDraft(client, issueKey, approved);
  return approved;
}

async function deleteImapCopy(draft: ReplyDraft, imapFor: ImapFor | undefined): Promise<void> {
  if (draft.imapUid === undefined || !imapFor) return;
  try {
    await (await imapFor(draft.mailbox))?.deleteDraft(draft.imapUid);
  } catch {
    // best effort: a leftover draft in the mail client is harmless
  }
}

/** Removes the draft property and, best effort, its copy in the Drafts folder. */
export async function discardDraft(client: JiraClient, issueKey: string, imapFor?: ImapFor): Promise<void> {
  const draft = await readDraft(client, issueKey);
  await client.deleteProperty(issueKey, DRAFT_PROPERTY);
  if (draft) await deleteImapCopy(draft, imapFor);
}

/** "Re: <subject>" unless the subject already starts with a reply prefix. */
export function replySubject(subject: string): string {
  const s = subject.trim();
  return /^re\s*:/i.test(s) ? s : `Re: ${s || '(senza oggetto)'}`;
}

export interface DraftSourceDeps {
  db: Db;
  client: JiraClient;
  imapFor?: ImapFor;
}

/**
 * Drafts for the send loop: leads in `da approvare` (read from the cache) whose `lead-outreach.draft`
 * property is approved. After a successful send the property and the Drafts copy are removed.
 */
export function createDraftSource(deps: DraftSourceDeps): DraftSource {
  return {
    async listApproved(spaceKey: string): Promise<ApprovedDraft[]> {
      const out: ApprovedDraft[] = [];
      for (const lead of leadsFromCache(deps.db, spaceKey)) {
        if (lead.status !== 'da approvare') continue;
        const draft = await readDraft(deps.client, lead.issueKey).catch(() => null);
        if (!draft?.approved) continue;
        out.push({
          id: lead.issueKey,
          spaceKey,
          issueKey: lead.issueKey,
          mailbox: draft.mailbox,
          subject: draft.subject,
          body: draft.body,
          inReplyTo: draft.inReplyTo,
          references: draft.references,
          createdAt: draft.createdAt,
        });
      }
      return out;
    },

    async current(issueKey: string): Promise<StoredDraft | null> {
      const draft = await readDraft(deps.client, issueKey);
      if (!draft) return null;
      return {
        id: issueKey,
        spaceKey: issueKey.slice(0, issueKey.lastIndexOf('-')),
        issueKey,
        mailbox: draft.mailbox,
        subject: draft.subject,
        body: draft.body,
        inReplyTo: draft.inReplyTo,
        references: draft.references,
        createdAt: draft.createdAt,
        approved: draft.approved,
      };
    },

    async markSent(draft: ApprovedDraft): Promise<void> {
      const stored = await readDraft(deps.client, draft.issueKey).catch(() => null);
      // A newer draft (a later reply) that no person has seen yet must survive.
      if (!stored || stored.createdAt !== draft.createdAt) return;
      await deps.client.deleteProperty(draft.issueKey, DRAFT_PROPERTY);
      await deleteImapCopy(stored, deps.imapFor);
    },
  };
}
