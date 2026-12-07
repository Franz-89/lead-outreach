import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { healthChecks } from '../db/schema.js';
import type { MailboxLocal } from '../config/local-settings.js';
import { mailboxWasBlocked, type EventSink } from '../events/bus.js';
import type { SmtpVerdict } from '../mail/smtp.js';
import { bounceRate, type BounceStats } from './bounce-rate.js';
import { checkDnsbl, DEFAULT_LISTS, listsWithSpamhaus } from './dnsbl.js';
import { checkDomain, lookup, type Check, type CheckName, type DnsResolver } from './dns-checks.js';
import { bounceVerdict, HARD_CHECKS, mailboxStatus, type MailboxStatus } from './status.js';

const BOUNCE = 'bounce';
const UNBLOCK = 'manual-unblock';

/** Verifies the SMTP connection and login of a mailbox (by address). Auth rejected = fail; network error = unknown. */
export type VerifySmtp = (mailbox: string) => Promise<SmtpVerdict>;

export interface DnsRunOptions {
  /** Explicit opt-in for Spamhaus lists (see dnsbl.ts for the usage-terms caveat). */
  spamhaus?: boolean;
}

type Row = typeof healthChecks.$inferSelect;

const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

/**
 * Persists health check results in `health_checks` and derives the per-mailbox
 * traffic light from the latest stored state. The `*Blocked` reads are synchronous.
 */
export class HealthService {
  constructor(
    private readonly db: Db,
    private readonly resolver: DnsResolver,
    private readonly now: () => Date,
    private readonly verifySmtp: VerifySmtp,
    /** Receives `mailbox.blocked` / `mailbox.unblocked` when the blocked state changes; absent = nobody listens. */
    private readonly events?: EventSink,
  ) {}

  /** Last blocked state seen per mailbox; the first time, the last event stored is the baseline (restart safe). */
  private readonly blockedSeen = new Map<string, boolean>();

  /** Emits an event when the mailbox changed between blocked and allowed since the last look. */
  private observe(mailbox: string): void {
    if (!this.events) return;
    const { blocked, light } = this.status(mailbox);
    const before = this.blockedSeen.get(mailbox) ?? mailboxWasBlocked(this.db, mailbox);
    this.blockedSeen.set(mailbox, blocked);
    if (blocked === before) return;
    this.events.emit({ type: blocked ? 'mailbox.blocked' : 'mailbox.unblocked', data: { mailbox, status: light } });
  }

  private store(mailbox: string, domain: string, check: string, status: Row['status'], detail: string): void {
    this.db
      .insert(healthChecks)
      .values({ mailbox, domain, check, status, detail, checkedAt: this.now().toISOString() })
      .run();
  }

  /** Latest row per check name for a mailbox (rows are append-only; highest id wins). */
  private latest(mailbox: string): Map<string, Row> {
    const rows = this.db.select().from(healthChecks).where(eq(healthChecks.mailbox, mailbox)).all();
    const latest = new Map<string, Row>();
    for (const row of rows) {
      const prev = latest.get(row.check);
      if (!prev || row.id > prev.id) latest.set(row.check, row);
    }
    return latest;
  }

  /** DNS (MX/SPF/DKIM/DMARC) and DNSBL checks for one mailbox. */
  async runDnsChecks(mailbox: MailboxLocal, options: DnsRunOptions = {}): Promise<Check[]> {
    const domain = domainOf(mailbox.address);
    const dns = await checkDomain(domain, this.resolver, { dkimSelectors: mailbox.dkimSelectors });
    const ips = await lookup(() => this.resolver.resolve4(mailbox.smtpHost));
    const lists = options.spamhaus ? listsWithSpamhaus() : DEFAULT_LISTS;
    const bl = await checkDnsbl(domain, ips.kind === 'ok' ? ips.value : [], this.resolver, lists);
    let smtp: SmtpVerdict;
    try {
      smtp = await this.verifySmtp(mailbox.address);
    } catch {
      smtp = 'unknown';
    }
    const smtpCheck: Check = {
      check: 'smtp',
      status: smtp,
      detail: smtp === 'ok' ? 'SMTP login ok' : smtp === 'fail' ? 'SMTP login rejected' : 'SMTP connection could not be verified',
    };
    const all: Check[] = [...dns, smtpCheck, ...bl];
    for (const c of all) this.store(mailbox.address, domain, c.check, c.status, c.detail);
    this.observe(mailbox.address);
    return all;
  }

  /** Recomputes the 7-day bounce rate and stores it (only when it changed). */
  recomputeBounce(mailbox: string): BounceStats {
    const stats = bounceRate(this.db, mailbox, this.now());
    const detail = JSON.stringify(stats);
    if (this.latest(mailbox).get(BOUNCE)?.detail === detail) return stats;
    const level = bounceVerdict(stats).level;
    const status = level === 'pause' ? 'fail' : level === 'warn' ? 'warn' : 'ok';
    this.store(mailbox, domainOf(mailbox), BOUNCE, status, detail);
    this.observe(mailbox);
    return stats;
  }

  /**
   * Traffic light from the latest stored results, honouring a manual unblock.
   * Hard checks use the latest non-unknown verdict, so a transient `unknown` never
   * flips a mailbox; a hard check that never got a verdict stays pending (blocked).
   */
  status(mailbox: string): MailboxStatus {
    const rows = this.db.select().from(healthChecks).where(eq(healthChecks.mailbox, mailbox)).all();
    const latest = new Map<string, Row>();
    const latestKnown = new Map<string, Row>();
    for (const row of rows) {
      if (!latest.has(row.check) || row.id > latest.get(row.check)!.id) latest.set(row.check, row);
      if (row.status !== 'unknown' && (!latestKnown.has(row.check) || row.id > latestKnown.get(row.check)!.id)) {
        latestKnown.set(row.check, row);
      }
    }
    const checks: Check[] = [];
    let bounce: BounceStats = { sent7d: 0, bounced7d: 0, rate: 0 };
    for (const [name, row] of latest) {
      if (name === UNBLOCK) continue;
      if (name === BOUNCE) {
        bounce = JSON.parse(row.detail ?? '{}') as BounceStats;
        continue;
      }
      const effective = HARD_CHECKS.includes(name) ? (latestKnown.get(name) ?? row) : row;
      checks.push({ check: name as CheckName, status: effective.status, detail: effective.detail ?? '' });
    }
    const result = mailboxStatus(checks, bounce);
    const unblock = latest.get(UNBLOCK);
    if (result.blocked && unblock && !this.reblocked(unblock, latest, latestKnown)) return { ...result, blocked: false };
    return result;
  }

  /**
   * After a manual unblock the mailbox is blocked again only by (a) a new bounce while the
   * rate is still at the pause level, or (b) a blocking check storing a `fail`. DNSBL rows
   * and stat-only changes (sent7d moving) never re-block.
   */
  private reblocked(unblock: Row, latest: Map<string, Row>, latestKnown: Map<string, Row>): boolean {
    for (const name of HARD_CHECKS) {
      const r = latestKnown.get(name); // a later `unknown` must not hide a known fail
      if (r && r.status === 'fail' && r.id > unblock.id) return true;
    }
    const bounceRow = latest.get(BOUNCE);
    if (bounceRow && bounceRow.status === 'fail' && bounceRow.id > unblock.id) {
      const at = (JSON.parse(unblock.detail ?? '{}') as { bounced7d?: number }).bounced7d ?? 0;
      const now = JSON.parse(bounceRow.detail ?? '{}') as BounceStats;
      if (now.bounced7d > at) return true;
    }
    return false;
  }

  /** Used by the send loop before every send. Fail-closed: blocked until the preflight checks have passed. */
  mailboxBlocked(mailbox: string): boolean {
    return this.status(mailbox).blocked;
  }

  /** Manual unblock: valid until the next check that fails. */
  unblock(mailbox: string): void {
    const { bounced7d } = bounceRate(this.db, mailbox, this.now());
    this.store(mailbox, domainOf(mailbox), UNBLOCK, 'ok', JSON.stringify({ bounced7d }));
    this.observe(mailbox);
  }
}
