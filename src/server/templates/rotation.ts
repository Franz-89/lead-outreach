import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { sendLog } from '../db/schema.js';
import type { Template } from '../../shared/schemas.js';

export interface Usage {
  templateId: string;
  lastUsedAt: string;
  lastRecipientDomain: string;
}

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase();

/**
 * Latest send per template of a space (claimed or sent; failed attempts do not count).
 * Template ids are globally unique, so `language` is accepted for the caller's symmetry only:
 * the log has no language column and candidates are already filtered by language.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function templateUsage(db: Db, spaceKey: string, _language: string): Usage[] {
  const rows = db
    .select()
    .from(sendLog)
    .where(and(eq(sendLog.spaceKey, spaceKey), isNotNull(sendLog.templateId), inArray(sendLog.result, ['sent', 'claimed'])))
    .orderBy(desc(sendLog.sentAt), desc(sendLog.id))
    .all();
  const latest = new Map<string, Usage>();
  for (const row of rows) {
    if (!row.templateId || latest.has(row.templateId)) continue;
    latest.set(row.templateId, {
      templateId: row.templateId,
      lastUsedAt: row.sentAt,
      lastRecipientDomain: domainOf(row.recipient),
    });
  }
  return [...latest.values()];
}

/**
 * Picks the enabled template used least recently (never used first, ties by array order),
 * skipping those whose latest send went to the same recipient domain.
 * Returns null when nothing is eligible: the caller postpones the lead.
 */
export function pickTemplate(candidates: Template[], usage: Usage[], recipientDomain: string): Template | null {
  const domain = recipientDomain.trim().toLowerCase();
  const byId = new Map(usage.map((u) => [u.templateId, u]));
  let best: Template | null = null;
  let bestAt: number | null = null; // null = never used
  for (const t of candidates) {
    if (t.disabled) continue;
    const u = byId.get(t.id);
    if (u && u.lastRecipientDomain.toLowerCase() === domain) continue;
    const at = u ? Date.parse(u.lastUsedAt) : null;
    const better = best === null || (at === null ? bestAt !== null : bestAt !== null && at < bestAt);
    if (better) {
      best = t;
      bestAt = at;
    }
  }
  return best;
}
