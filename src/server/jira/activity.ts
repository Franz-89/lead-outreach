import { z } from 'zod';
import type { JiraClient } from './client.js';
import { ACTIVITY_MARKER, adfDoc, adfToText, adfHeading, adfInfoPanel, adfParagraph, findPanelMarker, textToAdf } from './adf.js';

const MAX_BODY_CHARS = 5000;

export interface ActivityInput {
  direction: 'out' | 'in';
  at: string;
  subject: string;
  body: string;
  messageId: string;
  note?: string;
  /** Replaces the default heading ("Inviata" / "Ricevuta") for an entry that is neither. Always starts with `[Lead Outreach]`. */
  heading?: string;
}

export const activityEntrySchema = z.object({
  v: z.literal(1),
  direction: z.enum(['out', 'in']),
  at: z.string().min(1),
  messageId: z.string().min(1),
  subject: z.string(),
  note: z.string().optional(),
});
export type ActivityEntry = z.infer<typeof activityEntrySchema>;

/**
 * True when the entry records an email that left: outgoing, with a real Message-ID and no note. Notes ("invio non
 * confermato", MCP audit entries, ...) are log entries, not emails.
 */
export function isSentEmail(entry: Pick<ActivityEntry, 'direction' | 'messageId' | 'note'>): boolean {
  return entry.direction === 'out' && entry.messageId !== 'n/a' && entry.note === undefined;
}

function truncate(text: string): string {
  return text.length > MAX_BODY_CHARS ? `${text.slice(0, MAX_BODY_CHARS - 1)}…` : text;
}

/** Adds a Jira comment: human-readable text plus an info panel holding the machine-readable entry. */
export async function logActivity(client: JiraClient, issueKey: string, entry: ActivityInput): Promise<void> {
  const marker: ActivityEntry = {
    v: 1,
    direction: entry.direction,
    at: entry.at,
    messageId: entry.messageId,
    subject: entry.subject,
    ...(entry.note !== undefined ? { note: entry.note } : {}),
  };
  const heading = entry.heading ?? (entry.direction === 'out' ? '[Lead Outreach] Inviata' : '[Lead Outreach] Ricevuta');
  const body = adfDoc([
    adfHeading(heading),
    adfParagraph(`Oggetto: ${entry.subject}`),
    ...textToAdf(truncate(entry.body)).content!,
    adfInfoPanel(`${ACTIVITY_MARKER}${JSON.stringify(marker)}`),
  ]);
  await client.addComment(issueKey, body);
}

/** Entries reconstructed from Jira comments, sorted by `at`. Comments without a valid marker are ignored. */
export async function readActivity(client: JiraClient, issueKey: string): Promise<ActivityEntry[]> {
  const entries: ActivityEntry[] = [];
  for await (const comment of client.listComments(issueKey)) {
    const parsed = activityEntrySchema.safeParse(findPanelMarker(comment.body));
    if (parsed.success) entries.push(parsed.data);
  }
  return entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

const HEADER_PREFIXES = ['[Lead Outreach]', 'Oggetto:', ACTIVITY_MARKER];

/** Like `readActivity`, with the plain text of each comment (heading, subject line and marker panel removed). */
export async function readActivityWithText(
  client: JiraClient,
  issueKey: string,
): Promise<(ActivityEntry & { text: string })[]> {
  const entries: (ActivityEntry & { text: string })[] = [];
  for await (const comment of client.listComments(issueKey)) {
    const parsed = activityEntrySchema.safeParse(findPanelMarker(comment.body));
    if (!parsed.success) continue;
    const text = adfToText(comment.body)
      .split('\n')
      .filter((line) => !HEADER_PREFIXES.some((prefix) => line.startsWith(prefix)))
      .join('\n')
      .trim();
    entries.push({ ...parsed.data, text });
  }
  return entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
