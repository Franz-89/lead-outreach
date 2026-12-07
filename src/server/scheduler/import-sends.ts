import { DateTime } from 'luxon';
import type { Db } from '../db/index.js';
import { sendLog } from '../db/schema.js';
import { isSentEmail, readActivity } from '../jira/activity.js';
import type { JiraClient } from '../jira/client.js';
import { SPACE_KEY_RE, type SpaceConfig } from '../../shared/schemas.js';

/** How far back the send history of a space is rebuilt from Jira (the bounce rate looks at 7 days). */
export const IMPORT_DAYS = 7;
const CONFIG_LABEL = 'lead-outreach-config';
const SEQUENCE = ['first', 'followup1', 'followup2'] as const;

/**
 * Rebuilds the send history of a space from the Jira activity of its leads (spec 11: counters survive a change of PC).
 * Every email logged as sent in the last 7 days that this PC does not know is added to send_log as a `foreign` row,
 * from the mailbox of the space. Foreign rows count for the daily and hourly caps, the gap, the one-email-per-address
 * rule and the bounce rate, exactly like local sends; they are never finalized or recovered (they have no claim here).
 * Idempotent: the Message-ID is unique in send_log. Returns the number of rows added.
 */
export async function importSentActivity(client: JiraClient, cfg: SpaceConfig, db: Db, now: DateTime): Promise<number> {
  if (!SPACE_KEY_RE.test(cfg.spaceKey)) throw new Error(`invalid space key: ${cfg.spaceKey}`);
  const since = now.minus({ days: IMPORT_DAYS }).toUTC().toISO()!;
  const jql = `project = "${cfg.spaceKey}" AND updated >= -${IMPORT_DAYS}d AND (labels is EMPTY OR labels != ${CONFIG_LABEL})`;
  let added = 0;
  for await (const issue of client.search(jql, [cfg.fieldMap.email, 'labels'])) {
    const labels = issue.fields.labels;
    if (Array.isArray(labels) && labels.includes(CONFIG_LABEL)) continue;
    const raw = issue.fields[cfg.fieldMap.email];
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!email.includes('@')) continue;
    let outgoing = 0;
    let answered = false;
    for (const entry of await readActivity(client, issue.key)) {
      if (entry.direction === 'in') {
        answered = true;
        continue;
      }
      if (!isSentEmail(entry)) continue;
      // The activity does not say which step an email was: replies come after an answer, the sequence before.
      const kind = answered ? 'reply' : (SEQUENCE[outgoing] ?? 'followup2');
      if (!answered) outgoing++;
      const at = DateTime.fromISO(entry.at);
      if (!at.isValid) continue;
      const sentAt = at.toUTC().toISO()!;
      if (sentAt < since) continue;
      const { changes } = db
        .insert(sendLog)
        .values({
          mailbox: cfg.mailbox,
          spaceKey: cfg.spaceKey,
          issueKey: issue.key,
          recipient: email,
          messageId: entry.messageId,
          kind,
          templateId: null,
          sentAt,
          result: 'foreign',
        })
        .onConflictDoNothing()
        .run();
      added += changes;
    }
  }
  return added;
}
