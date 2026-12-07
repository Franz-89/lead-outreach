import { createHash } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { simpleParser } from 'mailparser';
import { analyzeReply, type ReplyAnalysis } from '../ai/reply-analysis.js';
import type { AiLike } from '../ai/template-gen.js';
import type { MailboxLocal } from '../config/local-settings.js';
import type { Db } from '../db/index.js';
import { inboundLog, mailboxState, queue, sendLog } from '../db/schema.js';
import { adfToText, findPanelMarker } from '../jira/adf.js';
import { logActivity } from '../jira/activity.js';
import type { JiraClient } from '../jira/client.js';
import { parseLead, setLeadStatus, type Lead, type OutreachStatus } from '../jira/leads.js';
import { addExclusion, type SpaceConfig } from '../jira/space-config.js';
import { composeEmail } from '../mail/compose.js';
import type { ImapMailbox } from '../mail/imap.js';
import { classifyInbound } from '../mail/inbound.js';
import { addBusinessDays, SCHEDULE_ZONE } from '../scheduler/calendar.js';
import { UNSUBSCRIBE_SUBJECT, type SpaceRuntime } from '../scheduler/sender.js';
import { resolveLanguage } from '../templates/language.js';
import { decide } from './decide.js';
import { discardDraft, replySubject, saveDraft } from './drafts.js';
import { keywordHit, readKeywords } from './keywords.js';
import { detectReplyLanguage } from './reply-language.js';

export const INBOX_INTERVAL_MS = 5 * 60 * 1000;
/** A message whose processing keeps failing (e.g. the issue was deleted) is given up after this many tries. */
const MAX_ATTEMPTS = 3;
const MAX_OUR_TEXTS = 3;
/** Statuses in which a lead waits for a scheduled follow-up; only these have a `nextSendAt` worth moving. */
const WAITING: readonly OutreachStatus[] = ['primo contatto inviato', 'follow-up 1', 'follow-up 2'];

export interface InboxImap extends Pick<ImapMailbox, 'fetchSince' | 'appendToDrafts' | 'deleteDraft'> {
  connect?(): Promise<void>;
  close?(): Promise<void>;
  /** When absent a UIDVALIDITY change cannot be detected. */
  uidValidity?(): Promise<string | undefined>;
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
}

export interface InboxTickResult {
  processed: { mailbox: string; uid: number; kind: (typeof inboundLog.$inferSelect)['kind']; issueKey?: string }[];
  warnings: string[];
  /** True when another pass was already running: nothing was done. */
  busy?: true;
}

type LogKind = (typeof inboundLog.$inferSelect)['kind'];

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
    // Nothing can be a reply to us until we have sent something from this mailbox.
    if (!db.select({ id: sendLog.id }).from(sendLog).where(eq(sendLog.mailbox, address)).limit(1).get()) return;

    await mb.imap.connect?.();
    try {
      const state = this.readState(address);
      let lastUid = state?.lastUid ?? 0;
      const validity = (await mb.imap.uidValidity?.()) ?? null;
      if (validity !== null && state?.uidValidity != null && state.uidValidity !== validity) {
        lastUid = 0; // the uids of the old numbering are meaningless: read the folder again (inbound_log dedups)
        ctx.result.warnings.push(`${address}: UIDVALIDITY changed, rereading the inbox`);
      }
      if (validity !== null && (state?.uidValidity ?? null) !== validity) this.saveState(address, lastUid, validity);

      for await (const msg of mb.imap.fetchSince(lastUid)) {
        const done = await this.handle(ctx, msg.uid, msg.raw);
        if (!done) break; // retry from this message on the next pass, order is preserved
        this.saveState(address, msg.uid, validity ?? state?.uidValidity ?? null);
      }
    } finally {
      await mb.imap.close?.().catch(() => undefined);
    }
  }

  private isOurs(address: string): (id: string) => boolean {
    return (id) =>
      this.deps.db.select({ id: sendLog.id }).from(sendLog).where(and(eq(sendLog.messageId, id), eq(sendLog.mailbox, address))).get() !==
      undefined;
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

  /** Processes one message. Returns false when it must be retried (the pass then stops here). */
  private async handle(ctx: Context, uid: number, raw: Buffer): Promise<boolean> {
    const { db } = this.deps;
    const key = await messageKey(raw);
    if (db.select({ id: inboundLog.id }).from(inboundLog).where(eq(inboundLog.messageId, key)).get()) return true;

    let issueKey: string | undefined;
    try {
      const classified = await classifyInbound(raw, this.isOurs(ctx.address), { unsubscribeSubject: UNSUBSCRIBE_SUBJECT });
      if (classified.kind === 'ignored') {
        this.record(ctx, uid, key, 'ignored');
        return true;
      }
      const ourId = classified.kind === 'bounce' ? classified.originalMessageId : classified.inReplyTo;
      const row = ourId
        ? db.select().from(sendLog).where(and(eq(sendLog.messageId, ourId), eq(sendLog.mailbox, ctx.address))).get()
        : undefined;
      if (!row) {
        this.record(ctx, uid, key, 'ignored');
        return true;
      }
      const space = this.spaces.get(row.spaceKey);
      if (!space || !ctx.held.has(row.spaceKey)) return true; // not ours to handle on this PC
      issueKey = row.issueKey;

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
      this.record(ctx, uid, key, kind, issueKey, receivedAt);
      this.attempts.delete(key);
      return true;
    } catch (err) {
      const tries = (this.attempts.get(key) ?? 0) + 1;
      this.attempts.set(key, tries);
      if (tries >= MAX_ATTEMPTS) {
        ctx.result.warnings.push(`${ctx.address} uid ${uid}: given up after ${tries} attempts: ${message(err)}`);
        this.record(ctx, uid, key, 'ignored', issueKey);
        this.attempts.delete(key);
        return true;
      }
      ctx.result.warnings.push(`${ctx.address} uid ${uid}: ${message(err)} (will retry)`);
      return false;
    }
  }

  // ---------------------------------------------------------------- handlers

  private async readLead(cfg: SpaceConfig, row: typeof sendLog.$inferSelect): Promise<Lead> {
    const fieldIds = [...new Set(Object.values(cfg.fieldMap))];
    const issue = await this.deps.client.getIssue(row.issueKey, fieldIds);
    const lead = parseLead(cfg.spaceKey, issue.key, issue.fields, cfg);
    // Unreadable lead data must not lose the reply: fall back to what the send log knows.
    return lead ?? { issueKey: row.issueKey, spaceKey: cfg.spaceKey, email: row.recipient, status: 'richiede attenzione', threadIds: [] };
  }

  private async onBounce(cfg: SpaceConfig, row: typeof sendLog.$inferSelect): Promise<void> {
    const { client, db } = this.deps;
    await addExclusion(client, cfg.spaceKey, { address: row.recipient, reason: 'bounce', at: this.now().toUTC().toISO()! });
    await setLeadStatus(client, cfg, row.issueKey, 'rimbalzato', {}, db);
  }

  private async onAutoReply(cfg: SpaceConfig, row: typeof sendLog.$inferSelect, returnDate: string | undefined): Promise<void> {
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

  private async onReply(
    ctx: Context,
    cfg: SpaceConfig,
    row: typeof sendLog.$inferSelect,
    key: string,
    raw: Buffer,
    reply: Extract<Awaited<ReturnType<typeof classifyInbound>>, { kind: 'reply' }>,
  ): Promise<{ kind: LogKind; receivedAt: string }> {
    const { client, db } = this.deps;
    const parsed = await simpleParser(raw);
    const receivedAt = (parsed.date ?? this.now().toJSDate()).toISOString();
    const lead = await this.readLead(cfg, row);
    const scan = await scanThread(client, row.issueKey, key);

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
    const decision = decide(analysis, {
      autoMode: cfg.autoMode,
      keywordHit: keywords !== null && keywordHit(`${reply.subject}\n${reply.textTrimmed}`, keywords),
      keywordsAvailable: keywords !== null,
    });

    if (decision.exclude) await this.excludeAll(cfg, [lead.email, reply.from]);

    if (decision.draft) {
      const subject = replySubject(reply.subject);
      const references = [...new Set([...extractIds(parsed.references), key])];
      let imapUid: number | undefined;
      try {
        const { raw: copy } = await composeEmail({
          from: { address: ctx.mb.settings.address, name: ctx.mb.settings.displayName },
          to: lead.email,
          subject,
          text: decision.draft,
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
        body: decision.draft,
        inReplyTo: key,
        references,
        mailbox: ctx.address,
        language,
        ...(imapUid !== undefined ? { imapUid } : {}),
        approved: decision.sendNow,
        createdAt: this.now().toUTC().toISO()!,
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
