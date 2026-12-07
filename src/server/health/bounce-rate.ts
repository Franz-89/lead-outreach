import { and, eq, gte, inArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { inboundLog, sendLog } from '../db/schema.js';

export interface BounceStats {
  sent7d: number;
  bounced7d: number;
  rate: number;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Bounce rate over the last 7 days (sync read of SQLite). Rate is 0 when nothing was sent. */
export function bounceRate(db: Db, mailbox: string, now: Date): BounceStats {
  const since = new Date(now.getTime() - WEEK_MS).toISOString();
  const sent7d = db
    .select()
    .from(sendLog)
    .where(and(eq(sendLog.mailbox, mailbox), inArray(sendLog.result, ['sent', 'foreign']), gte(sendLog.sentAt, since)))
    .all().length;
  const bounced7d = db
    .select()
    .from(inboundLog)
    .where(and(eq(inboundLog.mailbox, mailbox), eq(inboundLog.kind, 'bounce'), gte(inboundLog.receivedAt, since)))
    .all().length;
  return { sent7d, bounced7d, rate: sent7d ? bounced7d / sent7d : 0 };
}
