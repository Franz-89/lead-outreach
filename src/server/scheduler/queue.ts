import { and, eq, inArray, lte } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { Db } from '../db/index.js';
import { leadsCache, queue } from '../db/schema.js';
import { STATUS_OPTIONS } from '../../shared/schemas.js';
import type { Lead, OutreachStatus } from '../jira/leads.js';

/** Lowest number is sent first: replies, then follow-ups, then first contacts. `close` sends nothing. */
export const QUEUE_KINDS = ['reply', 'followup1', 'followup2', 'first', 'close'] as const;
export type QueueKind = (typeof QUEUE_KINDS)[number];

const PRIORITY: Record<QueueKind, number> = { reply: 0, followup1: 1, followup2: 1, first: 2, close: 3 };

/** Lead status each queue kind expects to find in Jira right before acting. */
export const EXPECTED_STATUS: Record<QueueKind, OutreachStatus> = {
  first: 'da contattare',
  followup1: 'primo contatto inviato',
  followup2: 'follow-up 1',
  close: 'follow-up 2',
  reply: 'da approvare',
};

/** A reply draft approved by a person, ready to be sent by the PC holding the space lease. */
export interface ApprovedDraft {
  /** Opaque id of the draft in whatever store holds it. */
  id: string;
  spaceKey: string;
  issueKey: string;
  /** Address of the mailbox that must send the reply. */
  mailbox: string;
  subject: string;
  body: string;
  inReplyTo: string;
  references: string[];
  /** Version of the stored draft (its creation or last edit time): an approval is bound to it. */
  createdAt: string;
}

/** A draft as stored right now, approved or not. */
export type StoredDraft = ApprovedDraft & { approved: boolean };

export interface DraftSource {
  listApproved(spaceKey: string): Promise<ApprovedDraft[]>;
  /**
   * The draft of a lead as stored right now (read from Jira), or null when there is none. The send loop reads it
   * right before the claim: a reply goes out only if it is still approved and still the same version.
   */
  current?(issueKey: string): Promise<StoredDraft | null>;
  /** Called, best effort, after the reply of `draft` was sent with `messageId`: clears the stored draft. */
  markSent?(draft: ApprovedDraft, messageId: string): Promise<void>;
}

/** Default source: no drafts (implemented by Task 6.3). */
export const noDrafts: DraftSource = { listApproved: async () => [] };

export type QueueRow = typeof queue.$inferSelect;

const isStatus = (v: string): v is OutreachStatus => (STATUS_OPTIONS as readonly string[]).includes(v);

export function kindForStatus(status: OutreachStatus): Exclude<QueueKind, 'reply'> | null {
  switch (status) {
    case 'da contattare':
      return 'first';
    case 'primo contatto inviato':
      return 'followup1';
    case 'follow-up 1':
      return 'followup2';
    case 'follow-up 2':
      return 'close';
    default:
      return null;
  }
}

const iso = (d: DateTime): string => d.toUTC().toISO()!;

/** Leads of a space as read from the local cache (rows without an email are skipped). */
export function leadsFromCache(db: Db, spaceKey: string): Lead[] {
  const leads: Lead[] = [];
  for (const row of db.select().from(leadsCache).where(eq(leadsCache.spaceKey, spaceKey)).all()) {
    if (!row.email) continue;
    const status = row.outreachStatus ?? 'da contattare';
    if (!isStatus(status)) continue;
    const lead: Lead = {
      issueKey: row.issueKey,
      spaceKey: row.spaceKey,
      email: row.email,
      status,
      threadIds: row.threadMessageIds ?? [],
    };
    if (row.firstName) lead.firstName = row.firstName;
    if (row.lastName) lead.lastName = row.lastName;
    if (row.company) lead.company = row.company;
    if (row.language) lead.language = row.language;
    if (row.country) lead.country = row.country;
    if (row.source) lead.source = row.source;
    if (row.nextSendAt) lead.nextSendAt = row.nextSendAt;
    leads.push(lead);
  }
  return leads;
}

/**
 * Rebuilds the queue of every space present in `leads` or `drafts`. The previous rows of those spaces
 * are dropped. Overdue schedules (app closed for days) become due `now`: the backlog is never
 * recovered, today's limits apply. Leads whose follow-up has no schedule are left out.
 */
export function rebuildQueue(db: Db, leads: Lead[], now: DateTime, drafts: ApprovedDraft[] = []): number {
  const nowIso = iso(now);
  const spaces = [...new Set([...leads.map((l) => l.spaceKey), ...drafts.map((d) => d.spaceKey)])];
  const rows: (typeof queue.$inferInsert)[] = [];

  for (const d of drafts) {
    rows.push({ spaceKey: d.spaceKey, issueKey: d.issueKey, kind: 'reply', dueAt: nowIso, payload: { ...d } });
  }
  for (const lead of leads) {
    const kind = kindForStatus(lead.status);
    if (!kind) continue;
    let dueAt = nowIso;
    if (kind !== 'first' || lead.nextSendAt) {
      const next = lead.nextSendAt ? DateTime.fromISO(lead.nextSendAt, { setZone: true }) : null;
      if (!next?.isValid) {
        if (kind !== 'first') continue;
      } else if (next > now) {
        dueAt = iso(next);
      }
    }
    rows.push({ spaceKey: lead.spaceKey, issueKey: lead.issueKey, kind, dueAt });
  }

  db.transaction((tx) => {
    if (spaces.length > 0) tx.delete(queue).where(inArray(queue.spaceKey, spaces)).run();
    if (rows.length > 0) tx.insert(queue).values(rows).run();
  });
  return rows.length;
}

/** Pending items due at `now` for the given spaces, in send order (priority, then due time, then id). */
export function dueItems(db: Db, spaceKeys: string[], now: DateTime): QueueRow[] {
  if (spaceKeys.length === 0) return [];
  const rows = db
    .select()
    .from(queue)
    .where(and(inArray(queue.spaceKey, spaceKeys), eq(queue.state, 'pending'), lte(queue.dueAt, iso(now))))
    .all();
  return rows.sort(
    (a, b) =>
      PRIORITY[a.kind as QueueKind] - PRIORITY[b.kind as QueueKind] ||
      (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : 0) ||
      a.id - b.id,
  );
}

export function postponeItem(db: Db, id: number, dueAt: DateTime): void {
  db.update(queue).set({ dueAt: iso(dueAt), state: 'pending' }).where(eq(queue.id, id)).run();
}

export function setItemState(db: Db, id: number, state: QueueRow['state']): void {
  db.update(queue).set({ state }).where(eq(queue.id, id)).run();
}
