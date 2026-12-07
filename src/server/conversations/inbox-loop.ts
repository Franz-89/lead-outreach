import { createHash } from 'node:crypto';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { simpleParser } from 'mailparser';
import { analyzeReply, type ReplyAnalysis } from '../ai/reply-analysis.js';
import type { AiLike } from '../ai/template-gen.js';
import type { MailboxLocal } from '../config/local-settings.js';
import type { Db } from '../db/index.js';
import { inboundLog, inboundRetry, leadsCache, mailboxState, queue, sendLog } from '../db/schema.js';
import { adfToText, findPanelMarker } from '../jira/adf.js';
import { logActivity } from '../jira/activity.js';
import { JiraError, type JiraClient } from '../jira/client.js';
import { parseLead, setLeadStatus, type Lead, type OutreachStatus } from '../jira/leads.js';
import { addExclusion } from '../jira/space-config.js';
import { cachedLeadStatus, emitLeadTransition, type EventSink } from '../events/bus.js';
import { type SpaceConfig } from '../../shared/schemas.js';
import { composeEmail } from '../mail/compose.js';
import type { ImapMailbox } from '../mail/imap.js';
import { classifyInbound, referencedIds } from '../mail/inbound.js';
import { addBusinessDays, SCHEDULE_ZONE } from '../scheduler/calendar.js';
import { UNSUBSCRIBE_SUBJECT, type SpaceRuntime } from '../scheduler/sender.js';
import { resolveLanguage } from '../templates/language.js';
import { decide } from './decide.js';
import { draftProblem, isSubstantive } from './draft-check.js';
import { discardDraft, MAX_BODY_CHARS, replySubject, saveDraft } from './drafts.js';
import { BASE_KEYWORDS, keywordHit, readKeywords } from './keywords.js';
import { detectReplyLanguage } from './reply-language.js';

export const INBOX_INTERVAL_MS = 5 * 60 * 1000;
/** A message that fails with a permanent error (e.g. the issue was deleted) is flagged after this many tries. */
const MAX_ATTEMPTS = 3;
const MAX_OUR_TEXTS = 3;
/** Statuses in which a lead waits for a scheduled follow-up; only these have a `nextSendAt` worth moving. */
const WAITING: readonly OutreachStatus[] = ['primo contatto inviato', 'follow-up 1', 'follow-up 2'];
/**
 * A reply already logged in Jira is only processed again in these statuses (a crash before the lead moved on).
 * In any other status another PC (or an earlier pass) already handled it.
 */
const REPROCESS_OK: readonly OutreachStatus[] = [...WAITING, 'nessuna risposta', 'in conversazione'];

export interface InboxImap extends Pick<ImapMailbox, 'fetchSince' | 'appendToDrafts' | 'deleteDraft'> {
  connect?(): Promise<void>;
  close?(): Promise<void>;
  /** When absent a UIDVALIDITY change cannot be detected. */
  uidValidity?(): Promise<string | undefined>;
  /**
   * The uid to start reading after, for a mailbox seen for the first time: just below the first message received
   * since `since`. When absent the whole folder is read once.
   */
  startUid?(since: Date): Promise<number>;
}

export interface InboxMailbox {
  settings: MailboxLocal;
  imap: InboxImap;
}

export interface InboxScheduler {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface InboxLoopDeps {
  db: Db;
  client: JiraClient;
  /** Identifier of this PC, compared with the lease holder. */
  machineId: string;
  spaces: SpaceRuntime[];
  mailbox(address: string): InboxMailbox | undefined;
  ai: AiLike;
  now?: () => DateTime;
  /** Called once after a pass queued an auto-send reply, so the send queue is rebuilt. */
  requeue?: () => Promise<unknown>;
  /** Called after a bounce was recorded for the mailbox (bounce-rate recomputation). */
  onBounce?: (mailbox: string) => void;
  onError?: (err: unknown) => void;
  scheduler?: InboxScheduler;
  /** Receives the events of the transitions this loop causes; absent = nobody listens. */
  events?: EventSink;
}

export interface InboxTickResult {
  processed: { mailbox: string; uid: number; kind: (typeof inboundLog.$inferSelect)['kind']; issueKey?: string }[];
  warnings: string[];
  /** True when another pass was already running: nothing was done. */
  busy?: true;
}

type LogKind = (typeof inboundLog.$inferSelect)['kind'];
type Outcome = 'done' | 'retry' | 'skipped';

/** The lead a message belongs to, found through our send log or the thread ids cached from Jira. */
interface Origin {
  issueKey: string;
  spaceKey: string;
  recipient: string;
}

const NETWORK_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ETIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE',
  'ENETUNREACH', 'EHOSTUNREACH', 'NoConnection', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);
/** A transient failure is retried for at most this long before the message is flagged for a person. */
const MAX_TRANSIENT_MS = 24 * 60 * 60 * 1000;

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Transient = network-level failures (fetch, sockets, DNS, timeouts, IMAP connection) and Jira HTTP
 * 5xx, 429, 408 and 401. Everything else (403, other 4xx, parse errors, bugs, unknown) is permanent.
 */
function isTransient(err: unknown): boolean {
  if (err instanceof JiraError) {
    const st = err.status;
    return st !== undefined && (st >= 500 || st === 429 || st === 408 || st === 401);
  }
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
    const code = errorCode(err) ?? errorCode((err as { cause?: unknown }).cause);
    if (code && NETWORK_CODES.has(code)) return true;
    if (err instanceof TypeError) return err.message === 'fetch failed';
  }
  return false;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const ID_PATTERN = /<[^<>\s]+>/g;

/** Message-ID header of a raw message, else a hash of the content (stable across deliveries). */
async function messageKey(raw: Buffer): Promise<string> {
  const parsed = await simpleParser(raw);
  return parsed.messageId ?? `<sha256:${createHash('sha256').update(raw).digest('hex')}@local>`;
}

const realScheduler: InboxScheduler = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

interface Context {
  mb: InboxMailbox;
  address: string;
  held: Set<string>;
  result: InboxTickResult;
}

/**
 * Reads the replies to the emails this app sent. Only messages whose In-Reply-To / References hold one
 * of our Message-IDs count (send_log). Everything else gets a log entry and nothing more.
 */
export class InboxLoop {
  private running = false;
  private inflight: Promise<unknown> | undefined;
  private needsRequeue = false;
  private timer: unknown;
  private readonly attempts = new Map<string, number>();
  private readonly spaces = new Map<string, SpaceRuntime>();

  constructor(private readonly deps: InboxLoopDeps) {
    for (const s of deps.spaces) this.spaces.set(s.cfg.spaceKey, s);
  }

  /** Runs one pass unless one is already in flight (then returns `busy`). */
  async tick(): Promise<InboxTickResult> {
    return (await this.exclusive(() => this.doTick())) ?? { processed: [], warnings: [], busy: true };
  }

  /** One complete pass, waiting for a pass in flight first. Used at startup, before the first send tick. */
  async runOnce(): Promise<InboxTickResult> {
    while (this.inflight) await this.inflight.catch(() => undefined);
    return this.tick();
  }

  start(): void {
    if (this.timer !== undefined) return;
    const scheduler = this.deps.scheduler ?? realScheduler;
    this.timer = scheduler.setInterval(() => {
      this.tick().catch((err: unknown) => this.deps.onError?.(err));
    }, INBOX_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer === undefined) return;
    (this.deps.scheduler ?? realScheduler).clearInterval(this.timer);
    this.timer = undefined;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T | undefined> {
    if (this.running) return undefined;
    this.running = true;
    const run = fn();
    this.inflight = run;
    try {
      return await run;
    } finally {
      this.running = false;
      this.inflight = undefined;
    }
  }

  private now(): DateTime {
    return this.deps.now?.() ?? DateTime.utc();
  }

  private async leaseHeld(space: SpaceRuntime): Promise<boolean> {
    try {
      const holder = await space.lease.holder();
      return (
        holder !== null &&
        holder.machineId === this.deps.machineId &&
        DateTime.fromISO(holder.expiresAt).toMillis() > this.now().toMillis()
      );
    } catch {
      return false;
    }
  }

  private async doTick(): Promise<InboxTickResult> {
    const result: InboxTickResult = { processed: [], warnings: [] };
    this.needsRequeue = false;
    const byMailbox = new Map<string, SpaceRuntime[]>();
    for (const space of this.spaces.values()) {
      const key = space.cfg.mailbox.toLowerCase();
      byMailbox.set(key, [...(byMailbox.get(key) ?? []), space]);
    }
    for (const spaces of byMailbox.values()) {
      // Only spaces whose lease this PC holds are read; the holder PC handles the others.
      const held = new Set<string>();
      for (const space of spaces) if (await this.leaseHeld(space)) held.add(space.cfg.spaceKey);
      if (held.size === 0) continue;
      const mb = this.deps.mailbox(spaces[0]!.cfg.mailbox);
      if (!mb) continue;
      try {
        await this.processMailbox({ mb, address: mb.settings.address, held, result });
      } catch (err) {
        result.warnings.push(`${mb.settings.address}: ${message(err)}`);
      }
    }
    if (this.needsRequeue) {
      try {
        await this.deps.requeue?.();
      } catch (err) {
        result.warnings.push(`requeue failed: ${message(err)}`);
      }
    }
    return result;
  }

  // ------------------------------------------------------------ mailbox pass

  private readState(address: string): { lastUid: number; uidValidity: string | null } | undefined {
    return this.deps.db.select().from(mailboxState).where(eq(mailboxState.mailbox, address)).get();
  }

  private saveState(address: string, lastUid: number, uidValidity: string | null): void {
    const row = { mailbox: address, lastUid, uidValidity };
    this.deps.db.insert(mailboxState).values(row).onConflictDoUpdate({ target: mailboxState.mailbox, set: row }).run();
  }

  private async processMailbox(ctx: Context): Promise<void> {
    const { db } = this.deps;
    const { mb, address } = ctx;
    // Nothing can be a reply to us unless this mailbox sent something (here, or on another PC that
    // wrote the thread ids to the leads).
    const sentHere = db.select({ id: sendLog.id }).from(sendLog).where(eq(sendLog.mailbox, address)).limit(1).get();
    const cached = db
      .select({ k: leadsCache.issueKey })
      .from(leadsCache)
      .where(
        and(
          inArray(leadsCache.spaceKey, [...ctx.held]),
          sql`coalesce(json_array_length(${leadsCache.threadMessageIds}), 0) > 0`,
        ),
      )
      .limit(1)
      .get();
    if (!sentHere && !cached) return;

    await mb.imap.connect?.();
    try {
      const state = this.readState(address);
      let lastUid = state?.lastUid ?? 0;
      const validity = (await mb.imap.uidValidity?.()) ?? null;
      const validityChanged = validity !== null && state?.uidValidity != null && state.uidValidity !== validity;
      if (validityChanged) {
        lastUid = 0; // the uids of the old numbering are meaningless: read the folder again (inbound_log dedups)
        ctx.result.warnings.push(`${address}: UIDVALIDITY changed, rereading the inbox`);
      }
      // First sight (or a new numbering): nothing received before our first email can be a reply to it.
      if ((!state || validityChanged) && mb.imap.startUid) {
        lastUid = await mb.imap.startUid(this.searchSince(address));
        this.saveState(address, lastUid, validity ?? state?.uidValidity ?? null);
      } else if (validity !== null && (state?.uidValidity ?? null) !== validity) {
        this.saveState(address, lastUid, validity);
      }

      // The cursor never moves past a message skipped for lease reasons: it is read again next pass.
      let skipped = false;
      for await (const msg of mb.imap.fetchSince(lastUid)) {
        const outcome = msg.oversized ? await this.handleOversized(ctx, msg.uid, msg.raw) : await this.handle(ctx, msg.uid, msg.raw);
        if (outcome === 'retry') break; // order is preserved: retry from this message on the next pass
        if (outcome === 'skipped') skipped = true;
        if (!skipped) this.saveState(address, msg.uid, validity ?? state?.uidValidity ?? null);
      }
    } finally {
      await mb.imap.close?.().catch(() => undefined);
    }
  }

  /** One day before the earliest email this mailbox sent (as known locally), else yesterday: the SEARCH SINCE date. */
  private searchSince(address: string): Date {
    const first = this.deps.db
      .select({ at: sql<string | null>`min(${sendLog.sentAt})` })
      .from(sendLog)
      .where(eq(sendLog.mailbox, address))
      .get()?.at;
    const from = first ? DateTime.fromISO(first) : this.now();
    return from.minus({ days: 1 }).toJSDate();
  }

  /**
   * A message too large to download (only its headers were read). When it answers one of our emails the lead
   * goes to a person, so the reply is never lost silently; otherwise it is ignored.
   */
  private async handleOversized(ctx: Context, uid: number, headers: Buffer): Promise<Outcome> {
    const key = await messageKey(headers);
    if (this.deps.db.select({ id: inboundLog.id }).from(inboundLog).where(eq(inboundLog.messageId, key)).get()) return 'done';
    const origin = (await referencedIds(headers)).map((id) => this.findOrigin(ctx.address, id)).find(Boolean);
    const space = origin ? this.spaces.get(origin.spaceKey) : undefined;
    if (!origin || !space) {
      this.record(ctx, uid, key, 'ignored');
      return 'done';
    }
    if (!ctx.held.has(origin.spaceKey)) return 'skipped';
    await this.flagFailed(ctx, uid, key, { cfg: space.cfg, origin }, new Error('message larger than 10 MB, not downloaded'));
    return 'done';
  }

  /** Our send log first, then the thread ids the lead carries in Jira (emails sent by another PC). */
  private findOrigin(address: string, id: string): Origin | undefined {
    const { db } = this.deps;
    const sent = db.select().from(sendLog).where(and(eq(sendLog.messageId, id), eq(sendLog.mailbox, address))).get();
    if (sent) return { issueKey: sent.issueKey, spaceKey: sent.spaceKey, recipient: sent.recipient };
    const lead = db
      .select()
      .from(leadsCache)
      .where(sql`instr(${leadsCache.threadMessageIds}, ${JSON.stringify(id)}) > 0`)
      .get();
    return lead?.email ? { issueKey: lead.issueKey, spaceKey: lead.spaceKey, recipient: lead.email } : undefined;
  }

  private isOurs(address: string): (id: string) => boolean {
    return (id) => this.findOrigin(address, id) !== undefined;
  }

  private record(ctx: Context, uid: number, key: string, kind: LogKind, issueKey?: string, receivedAt?: string): void {
    const nowIso = this.now().toUTC().toISO()!;
    this.deps.db
      .insert(inboundLog)
      .values({
        mailbox: ctx.address,
        uid,
        messageId: key,
        issueKey: issueKey ?? null,
        kind,
        receivedAt: receivedAt ?? nowIso,
        processedAt: nowIso,
      })
      .onConflictDoNothing()
      .run();
    ctx.result.processed.push({ mailbox: ctx.address, uid, kind, ...(issueKey ? { issueKey } : {}) });
  }

  /** Processes one message: done, to retry next pass (the pass stops here), or skipped (not ours to handle yet). */
  private async handle(ctx: Context, uid: number, raw: Buffer): Promise<Outcome> {
    const { db } = this.deps;
    const key = await messageKey(raw);
    if (db.select({ id: inboundLog.id }).from(inboundLog).where(eq(inboundLog.messageId, key)).get()) return 'done';

    let target: { cfg: SpaceConfig; origin: Origin } | undefined;
    try {
      const classified = await classifyInbound(raw, this.isOurs(ctx.address), { unsubscribeSubject: UNSUBSCRIBE_SUBJECT });
      if (classified.kind === 'ignored') {
        this.record(ctx, uid, key, 'ignored');
        return 'done';
      }
      if (classified.kind === 'unsubscribe-request') {
        const outcome = await this.onUnsubscribeRequest(ctx, key, classified);
        if (outcome === 'skipped') return 'skipped';
        this.record(ctx, uid, key, 'unsubscribe', outcome.issueKey);
        this.attempts.delete(key);
        db.delete(inboundRetry).where(eq(inboundRetry.messageId, key)).run();
        return 'done';
      }
      const ourId = classified.kind === 'bounce' ? classified.originalMessageId : classified.inReplyTo;
      const row = ourId ? this.findOrigin(ctx.address, ourId) : undefined;
      if (!row) {
        this.record(ctx, uid, key, 'ignored');
        return 'done';
      }
      const space = this.spaces.get(row.spaceKey);
      if (!space) {
        this.record(ctx, uid, key, 'ignored');
        return 'done';
      }
      if (!ctx.held.has(row.spaceKey)) return 'skipped'; // lease not held (or not readable): read again later
      target = { cfg: space.cfg, origin: row };

      let kind: LogKind;
      let receivedAt: string | undefined;
      if (classified.kind === 'bounce') {
        await this.onBounce(space.cfg, row);
        this.deps.onBounce?.(ctx.address);
        kind = 'bounce';
      } else if (classified.kind === 'autoreply') {
        await this.onAutoReply(space.cfg, row, classified.returnDate);
        kind = 'autoreply';
      } else {
        ({ kind, receivedAt } = await this.onReply(ctx, space.cfg, row, key, raw, classified));
      }
      this.record(ctx, uid, key, kind, row.issueKey, receivedAt);
      this.attempts.delete(key);
      db.delete(inboundRetry).where(eq(inboundRetry.messageId, key)).run();
      return 'done';
    } catch (err) {
      // Transient errors do not count as attempts, but only for 24 hours: a stuck message must not stall the mailbox.
      if (isTransient(err)) {
        const nowIso = this.now().toUTC().toISO()!;
        const first = db.select().from(inboundRetry).where(eq(inboundRetry.messageId, key)).get();
        if (!first) db.insert(inboundRetry).values({ messageId: key, firstFailedAt: nowIso }).run();
        const since = first ? DateTime.fromISO(first.firstFailedAt) : this.now();
        if (this.now().toMillis() - since.toMillis() <= MAX_TRANSIENT_MS) {
          ctx.result.warnings.push(`${ctx.address} uid ${uid}: ${message(err)} (will retry)`);
          return 'retry';
        }
        this.attempts.delete(key);
        db.delete(inboundRetry).where(eq(inboundRetry.messageId, key)).run();
        await this.flagFailed(ctx, uid, key, target, err);
        return 'done';
      }
      const tries = (this.attempts.get(key) ?? 0) + 1;
      this.attempts.set(key, tries);
      if (tries < MAX_ATTEMPTS) {
        ctx.result.warnings.push(`${ctx.address} uid ${uid}: ${message(err)} (will retry)`);
        return 'retry';
      }
      this.attempts.delete(key);
      await this.flagFailed(ctx, uid, key, target, err);
      return 'done';
    }
  }

  /** A reply that cannot be processed is never lost silently: the lead goes to a person, with the Message-ID. */
  private async flagFailed(
    ctx: Context,
    uid: number,
    key: string,
    target: { cfg: SpaceConfig; origin: Origin } | undefined,
    err: unknown,
  ): Promise<void> {
    const reason = `${ctx.address} uid ${uid}: given up: ${message(err)}`;
    ctx.result.warnings.push(reason);
    if (target) {
      const { client, db } = this.deps;
      const note = `risposta non elaborata (${key}): controllare la casella ${ctx.address}`;
      try {
        const from = cachedLeadStatus(db, target.origin.issueKey);
        await setLeadStatus(client, target.cfg, target.origin.issueKey, 'richiede attenzione', {}, db);
        emitLeadTransition(this.deps.events, { spaceKey: target.cfg.spaceKey, issueKey: target.origin.issueKey, from, to: 'richiede attenzione' });
      } catch {
        // best effort: the issue may not exist any more
      }
      try {
        await logActivity(client, target.origin.issueKey, {
          direction: 'in',
          at: this.now().toUTC().toISO()!,
          subject: note,
          body: `${note}\nMessage-ID: ${key}\nErrore: ${message(err)}`,
          messageId: key,
          note,
        });
      } catch {
        // best effort
      }
    }
    this.record(ctx, uid, key, 'failed', target?.origin.issueKey);
  }

  // ---------------------------------------------------------------- handlers

  private async readLead(cfg: SpaceConfig, row: Origin): Promise<Lead> {
    const fieldIds = [...new Set(Object.values(cfg.fieldMap))];
    const issue = await this.deps.client.getIssue(row.issueKey, fieldIds);
    const lead = parseLead(cfg.spaceKey, issue.key, issue.fields, cfg);
    // Unreadable lead data must not lose the reply: fall back to what the send log knows.
    return lead ?? { issueKey: row.issueKey, spaceKey: cfg.spaceKey, email: row.recipient, status: 'richiede attenzione', threadIds: [] };
  }

  private async onBounce(cfg: SpaceConfig, row: Origin): Promise<void> {
    const { client, db } = this.deps;
    await addExclusion(client, cfg.spaceKey, { address: row.recipient, reason: 'bounce', at: this.now().toUTC().toISO()! });
    const from = cachedLeadStatus(db, row.issueKey);
    await setLeadStatus(client, cfg, row.issueKey, 'rimbalzato', {}, db);
    emitLeadTransition(this.deps.events, { spaceKey: cfg.spaceKey, issueKey: row.issueKey, from, to: 'rimbalzato' });
  }

  private async onAutoReply(cfg: SpaceConfig, row: Origin, returnDate: string | undefined): Promise<void> {
    const { client, db } = this.deps;
    const lead = await this.readLead(cfg, row);
    if (!WAITING.includes(lead.status)) return;
    const now = this.now();
    let target = returnDate
      ? DateTime.fromISO(returnDate, { zone: SCHEDULE_ZONE }).set({ hour: 9 })
      : addBusinessDays(now, 5);
    if (!target.isValid || target <= now) target = addBusinessDays(now, 5);
    const current = lead.nextSendAt ? DateTime.fromISO(lead.nextSendAt) : null;
    if (current?.isValid && current >= target) return; // never bring a follow-up forward
    await setLeadStatus(client, cfg, row.issueKey, lead.status, { nextSendAt: target.toUTC().toISO()! }, db);
  }

  private async excludeAll(cfg: SpaceConfig, addresses: string[]): Promise<void> {
    const at = this.now().toUTC().toISO()!;
    for (const address of new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))) {
      await addExclusion(this.deps.client, cfg.spaceKey, { address, reason: 'unsubscribe', at });
    }
  }

  /**
   * A click on the List-Unsubscribe mailto: a new message with no thread id, so the lead is found by the sender
   * address among the leads and recipients of the spaces that send from this mailbox. Every match is excluded and
   * unsubscribed; with no match the address is still excluded in every held space of the mailbox. When a match
   * belongs to a space whose lease is not held, nothing is done and the message is read again later.
   */
  private async onUnsubscribeRequest(
    ctx: Context,
    key: string,
    request: Extract<Awaited<ReturnType<typeof classifyInbound>>, { kind: 'unsubscribe-request' }>,
  ): Promise<'skipped' | { issueKey?: string }> {
    const { db, client } = this.deps;
    const address = request.from.trim().toLowerCase();
    const spaceKeys = [...this.spaces.values()]
      .filter((s) => s.cfg.mailbox.toLowerCase() === ctx.address.toLowerCase())
      .map((s) => s.cfg.spaceKey);
    const matches = new Map<string, string>(); // issue key -> space key
    if (spaceKeys.length > 0) {
      for (const row of db
        .select({ issueKey: leadsCache.issueKey, spaceKey: leadsCache.spaceKey })
        .from(leadsCache)
        .where(and(inArray(leadsCache.spaceKey, spaceKeys), sql`lower(trim(${leadsCache.email})) = ${address}`))
        .all()) {
        matches.set(row.issueKey, row.spaceKey);
      }
    }
    for (const row of db
      .select({ issueKey: sendLog.issueKey, spaceKey: sendLog.spaceKey })
      .from(sendLog)
      .where(and(eq(sendLog.mailbox, ctx.address), sql`lower(${sendLog.recipient}) = ${address}`))
      .all()) {
      if (spaceKeys.includes(row.spaceKey)) matches.set(row.issueKey, row.spaceKey);
    }
    if ([...matches.values()].some((spaceKey) => !ctx.held.has(spaceKey))) return 'skipped';

    const at = this.now().toUTC().toISO()!;
    // The exclusion comes first: it alone stops every later send to the address.
    for (const spaceKey of matches.size > 0 ? new Set(matches.values()) : ctx.held) {
      await addExclusion(client, spaceKey, { address, reason: 'unsubscribe', at });
    }
    for (const [issueKey, spaceKey] of matches) {
      const cfg = this.spaces.get(spaceKey)!.cfg;
      const lead = await this.readLead(cfg, { issueKey, spaceKey, recipient: address });
      if (!(await scanThread(client, issueKey, key)).logged) {
        await logActivity(client, issueKey, {
          direction: 'in',
          at,
          subject: request.subject,
          body: request.text || '(richiesta di disiscrizione dal pulsante del programma di posta)',
          messageId: key,
        });
      }
      db.update(queue).set({ state: 'cancelled' }).where(and(eq(queue.issueKey, issueKey), eq(queue.state, 'pending'))).run();
      if (lead.status === 'disiscritto') continue;
      await setLeadStatus(client, cfg, issueKey, 'disiscritto', {}, db);
      emitLeadTransition(this.deps.events, { spaceKey, issueKey, from: lead.status, to: 'disiscritto' });
    }
    const first = [...matches.keys()][0];
    return first ? { issueKey: first } : {};
  }

  private async onReply(
    ctx: Context,
    cfg: SpaceConfig,
    row: Origin,
    key: string,
    raw: Buffer,
    reply: Extract<Awaited<ReturnType<typeof classifyInbound>>, { kind: 'reply' }>,
  ): Promise<{ kind: LogKind; receivedAt: string }> {
    const { client, db } = this.deps;
    const parsed = await simpleParser(raw);
    const receivedAt = (parsed.date ?? this.now().toJSDate()).toISOString();
    const lead = await this.readLead(cfg, row);
    const scan = await scanThread(client, row.issueKey, key);

    // Already in the lead's Jira activity and the lead has moved on: another PC (or an earlier pass) handled it.
    if (scan.logged && !REPROCESS_OK.includes(lead.status)) return { kind: 'reply', receivedAt };

    // 1. Record the reply on the lead (once) and stop the pending follow-ups.
    if (!scan.logged) {
      await logActivity(client, row.issueKey, {
        direction: 'in',
        at: receivedAt,
        subject: reply.subject,
        body: reply.textTrimmed || reply.text,
        messageId: key,
      });
    }
    db.update(queue)
      .set({ state: 'cancelled' })
      .where(and(eq(queue.issueKey, row.issueKey), eq(queue.state, 'pending'), ne(queue.kind, 'reply')))
      .run();
    if (lead.status === 'disiscritto') return { kind: 'reply', receivedAt }; // already out: nothing more to do

    // 2. Unsubscribe by subject: no AI involved.
    if (reply.isUnsubscribe) {
      await this.excludeAll(cfg, [lead.email, reply.from]);
      await setLeadStatus(client, cfg, row.issueKey, 'disiscritto', {}, db);
      emitLeadTransition(this.deps.events, { spaceKey: cfg.spaceKey, issueKey: row.issueKey, from: lead.status, to: 'disiscritto' });
      return { kind: 'unsubscribe', receivedAt };
    }

    // 3. Classify and draft with the AI, then apply the deterministic rules.
    const language = detectReplyLanguage(reply.textTrimmed, resolveLanguage(lead, cfg));
    let analysis: ReplyAnalysis | Error;
    if (reply.textTrimmed.trim() === '') {
      analysis = new Error('empty reply text');
    } else {
      try {
        analysis = await analyzeReply(
          this.deps.ai,
          { ours: scan.ours, theirs: reply.textTrimmed },
          { company: cfg.company, offer: cfg.offer, language },
        );
      } catch (err) {
        analysis = err instanceof Error ? err : new Error(String(err));
      }
    }
    const keywords = await readKeywords(client, cfg.spaceKey, language);
    // The built-in Italian and English lists always apply, whatever language was detected.
    const allKeywords = [...BASE_KEYWORDS.it, ...BASE_KEYWORDS.en, ...(keywords ?? [])];
    const aiDraft = analysis instanceof Error ? undefined : analysis.bozza;
    let decision = decide(analysis, {
      autoMode: cfg.autoMode,
      keywordHit: keywordHit(`${reply.subject}\n${reply.textTrimmed}`, allKeywords),
      keywordsAvailable: keywords !== null,
      draftOk: aiDraft === undefined || draftProblem(aiDraft, allKeywords) === null,
      substantive: isSubstantive(reply.textTrimmed),
    });
    // The signature is added here, never by the AI. A draft too big for the property is never truncated.
    const signature = `${ctx.mb.settings.displayName}\n${cfg.company}`;
    const fullDraft = decision.draft ? `${decision.draft}\n\n${signature}` : undefined;
    if (fullDraft !== undefined && fullDraft.length > MAX_BODY_CHARS) {
      decision = { status: 'richiede attenzione', sendNow: false, exclude: false };
    }
    // A lead already waiting for a person stays with the person: never an auto-send, any draft waits for approval.
    // Only an unsubscribe still moves it on.
    if (lead.status === 'richiede attenzione' && !decision.exclude) {
      decision = { ...decision, status: 'richiede attenzione', sendNow: false, hold: decision.hold ?? 'richiede-attenzione-history' };
    }

    if (decision.exclude) await this.excludeAll(cfg, [lead.email, reply.from]);

    if (decision.draft && fullDraft !== undefined) {
      const subject = replySubject(reply.subject);
      const references = [...new Set([...extractIds(parsed.references), key])];
      let imapUid: number | undefined;
      try {
        const { raw: copy } = await composeEmail({
          from: { address: ctx.mb.settings.address, name: ctx.mb.settings.displayName },
          to: lead.email,
          subject,
          text: fullDraft,
          inReplyTo: key,
          references,
          unsubscribeSubject: UNSUBSCRIBE_SUBJECT,
        });
        imapUid = await ctx.mb.imap.appendToDrafts(copy);
      } catch (err) {
        ctx.result.warnings.push(`${row.issueKey}: copy to Drafts failed: ${message(err)}`);
      }
      await saveDraft(client, row.issueKey, {
        subject,
        body: fullDraft,
        inReplyTo: key,
        references,
        mailbox: ctx.address,
        language,
        ...(imapUid !== undefined ? { imapUid } : {}),
        approved: decision.sendNow,
        createdAt: this.now().toUTC().toISO()!,
        ...(decision.hold ? { hold: decision.hold } : {}),
      });
    } else {
      // A draft of an earlier reply must not survive a conversation that now needs no answer.
      await discardDraft(client, row.issueKey, (a) => (a.toLowerCase() === ctx.address.toLowerCase() ? ctx.mb.imap : undefined)).catch(
        () => undefined,
      );
    }

    // The send queue only takes drafts of leads in `da approvare`: an auto-send is handed over there
    // and the send loop moves the lead to `in conversazione` once the email is out.
    const status: OutreachStatus = decision.sendNow ? 'da approvare' : decision.status;
    await setLeadStatus(client, cfg, row.issueKey, status, {}, db);
    // Emitted only now that the status is written: a pass repeated after a crash in between emits once.
    if (decision.draft && fullDraft !== undefined) {
      this.deps.events?.emit({ type: 'draft.created', spaceKey: cfg.spaceKey, issueKey: row.issueKey, data: { status } });
    }
    emitLeadTransition(this.deps.events, { spaceKey: cfg.spaceKey, issueKey: row.issueKey, from: lead.status, to: status });
    if (decision.sendNow) this.needsRequeue = true;
    return { kind: decision.exclude ? 'unsubscribe' : 'reply', receivedAt };
  }
}

function extractIds(references: string | string[] | undefined): string[] {
  const text = Array.isArray(references) ? references.join(' ') : (references ?? '');
  return text.match(ID_PATTERN) ?? [];
}

/** Our earlier emails on the lead (newest last) and whether this reply is already logged, from the Jira comments. */
async function scanThread(client: JiraClient, issueKey: string, key: string): Promise<{ ours: string[]; logged: boolean }> {
  const ours: string[] = [];
  let logged = false;
  for await (const comment of client.listComments(issueKey)) {
    const marker = findPanelMarker(comment.body) as { direction?: unknown; messageId?: unknown } | null;
    if (!marker) continue;
    if (marker.direction === 'in' && marker.messageId === key) logged = true;
    if (marker.direction !== 'out') continue;
    const lines = adfToText(comment.body)
      .split('\n')
      .filter((l) => !l.startsWith('[Lead Outreach]') && !l.startsWith('Oggetto:') && !l.startsWith('lead-outreach:'));
    const text = lines.join('\n').trim();
    if (text) ours.push(text);
  }
  return { ours: ours.slice(-MAX_OUR_TEXTS), logged };
}
