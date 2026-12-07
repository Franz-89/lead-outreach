import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { events, leadsCache } from '../db/schema.js';
import { appBaseUrl } from '../port.js';
import { EVENT_TYPES, type EventType } from '../../shared/schemas.js';

export { EVENT_TYPES, type EventType };

export const EVENT_RETENTION_DAYS = 30;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/**
 * What an event may carry besides its identifiers: the new status and the mailbox id. Nothing else is ever
 * kept (no email text, subject, draft, address): `emit` drops every other key.
 */
export interface EventData {
  status?: string;
  mailbox?: string;
}

export interface AppEvent {
  type: EventType;
  spaceKey?: string;
  issueKey?: string;
  data?: EventData;
}

/** An event as stored, as delivered to webhooks and as returned by `get_updates`. */
export interface EventPayload {
  id: number;
  type: EventType;
  at: string;
  spaceKey: string | null;
  issueKey: string | null;
  data: EventData & { appUrl: string };
}

/** What the engine parts depend on: they never need to know whether anybody listens. */
export interface EventSink {
  emit(e: AppEvent): void;
}

export const noopEvents: EventSink = { emit: () => undefined };

function appUrlOf(e: AppEvent): string {
  const base = appBaseUrl();
  if (e.spaceKey && e.issueKey) return `${base}/#/spazi/${encodeURIComponent(e.spaceKey)}/conversazioni/${encodeURIComponent(e.issueKey)}`;
  return `${base}/#/`;
}

export interface EventBusOptions {
  now?: () => Date;
}

/** Saves every event in SQLite (feed of `get_updates`) and hands it to the subscribers (the webhook dispatcher). */
export class EventBus implements EventSink {
  private readonly listeners = new Set<(e: EventPayload) => void>();
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    options: EventBusOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  subscribe(listener: (e: EventPayload) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(e: AppEvent): EventPayload {
    const data: EventPayload['data'] = {
      ...(typeof e.data?.status === 'string' ? { status: e.data.status } : {}),
      ...(typeof e.data?.mailbox === 'string' ? { mailbox: e.data.mailbox } : {}),
      appUrl: appUrlOf(e),
    };
    const at = this.now().toISOString();
    const row = this.db
      .insert(events)
      .values({ type: e.type, spaceKey: e.spaceKey ?? null, issueKey: e.issueKey ?? null, at, data: { ...data } })
      .returning({ id: events.id })
      .get();
    const payload: EventPayload = { id: row.id, type: e.type, at, spaceKey: e.spaceKey ?? null, issueKey: e.issueKey ?? null, data };
    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch {
        // a broken subscriber must never undo or hide the event
      }
    }
    return payload;
  }
}

/** Events strictly after `since` (an ISO date-time), oldest first. The feed of the MCP tool `get_updates`. */
export function listEventsSince(db: Db, since: string, opts: { spaceKey?: string; limit?: number } = {}): EventPayload[] {
  const ms = Date.parse(since);
  if (Number.isNaN(ms)) throw new Error('`since` must be an ISO 8601 date-time');
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
  const rows = db
    .select()
    .from(events)
    .where(and(gt(events.at, new Date(ms).toISOString()), opts.spaceKey ? eq(events.spaceKey, opts.spaceKey) : undefined))
    .orderBy(asc(events.id))
    .limit(limit)
    .all();
  return rows.map((r) => ({
    id: r.id,
    type: r.type as EventType,
    at: r.at,
    spaceKey: r.spaceKey,
    issueKey: r.issueKey,
    data: r.data as unknown as EventPayload['data'],
  }));
}

/** Deletes the events older than 30 days. Returns how many. */
export function pruneEvents(db: Db, now: Date, days = EVENT_RETENTION_DAYS): number {
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  return db.delete(events).where(lt(events.at, cutoff)).run().changes;
}

const STATUS_EVENT: Record<string, EventType> = {
  'richiede attenzione': 'conversation.needs_attention',
  conclusa: 'conversation.concluded',
  disiscritto: 'lead.unsubscribed',
  rimbalzato: 'lead.bounced',
};

/**
 * Emits the event of a lead status change, only when the status really changed: re-processing a message
 * or flagging a lead that is already flagged never repeats an event. Call it after the Jira write succeeded.
 */
export function emitLeadTransition(
  sink: EventSink | undefined,
  change: { spaceKey: string; issueKey: string; from: string | null | undefined; to: string },
): void {
  const type = STATUS_EVENT[change.to];
  if (!type || !sink || change.from === change.to) return;
  sink.emit({ type, spaceKey: change.spaceKey, issueKey: change.issueKey, data: { status: change.to } });
}

/** Whether the last mailbox event stored for `mailbox` is a block (the baseline after a restart). */
export function mailboxWasBlocked(db: Db, mailbox: string): boolean {
  const row = db
    .select({ type: events.type })
    .from(events)
    .where(and(inArray(events.type, ['mailbox.blocked', 'mailbox.unblocked']), sql`json_extract(${events.data}, '$.mailbox') = ${mailbox}`))
    .orderBy(desc(events.id))
    .limit(1)
    .get();
  return row?.type === 'mailbox.blocked';
}

/** The status the local cache holds for a lead: read it BEFORE writing the new status, to detect the transition. */
export function cachedLeadStatus(db: Db, issueKey: string): string | null {
  return db.select({ s: leadsCache.outreachStatus }).from(leadsCache).where(eq(leadsCache.issueKey, issueKey)).get()?.s ?? null;
}
