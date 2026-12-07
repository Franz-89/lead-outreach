import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { healthChecks } from '../db/schema.js';
import type { MailboxLocal } from '../config/local-settings.js';
import { bounceRate, type BounceStats } from './bounce-rate.js';
import { checkDnsbl, DEFAULT_LISTS, listsWithSpamhaus } from './dnsbl.js';
import { checkDomain, lookup, type Check, type CheckName, type DnsResolver } from './dns-checks.js';
import { mailboxStatus, type MailboxStatus } from './status.js';

const BOUNCE = 'bounce';
const UNBLOCK = 'manual-unblock';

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
  ) {}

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
    const all: Check[] = [...dns, ...bl];
    for (const c of all) this.store(mailbox.address, domain, c.check, c.status, c.detail);
    return all;
  }

  /** Recomputes the 7-day bounce rate and stores it (only when it changed). */
  recomputeBounce(mailbox: string): BounceStats {
    const stats = bounceRate(this.db, mailbox, this.now());
    const detail = JSON.stringify(stats);
    if (this.latest(mailbox).get(BOUNCE)?.detail === detail) return stats;
    const s = mailboxStatus([], stats);
    const status = s.blocked ? 'fail' : s.light === 'yellow' ? 'warn' : 'ok';
    this.store(mailbox, domainOf(mailbox), BOUNCE, status, detail);
    return stats;
  }

  /** Traffic light from the latest stored results, honouring a manual unblock. */
  status(mailbox: string): MailboxStatus {
    const latest = this.latest(mailbox);
    const checks: Check[] = [];
    let bounce: BounceStats = { sent7d: 0, bounced7d: 0, rate: 0 };
    for (const [name, row] of latest) {
      if (name === UNBLOCK) continue;
      if (name === BOUNCE) {
        bounce = JSON.parse(row.detail ?? '{}') as BounceStats;
        continue;
      }
      checks.push({ check: name as CheckName, status: row.status, detail: row.detail ?? '' });
    }
    const result = mailboxStatus(checks, bounce);
    const unblock = latest.get(UNBLOCK);
    if (result.blocked && unblock) {
      // A manual unblock holds until a check that fails is recorded after it.
      const refailed = [...latest.values()].some(
        (r) => r.check !== UNBLOCK && r.status === 'fail' && r.id > unblock.id,
      );
      if (!refailed) return { ...result, blocked: false };
    }
    return result;
  }

  /** Used by the send loop before every send. No stored results yet means not blocked. */
  mailboxBlocked(mailbox: string): boolean {
    return this.status(mailbox).blocked;
  }

  /** Manual unblock: valid until the next check that fails. */
  unblock(mailbox: string): void {
    this.store(mailbox, domainOf(mailbox), UNBLOCK, 'ok', 'manual unblock');
  }
}
