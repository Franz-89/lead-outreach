import { createHash } from 'node:crypto';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';

export type InboundResult =
  | { kind: 'ignored' }
  /**
   * A new message (no thread id of ours) whose subject is the unsubscribe subject: what a mail client sends
   * when the person clicks the List-Unsubscribe mailto. Only the sender address identifies the lead.
   */
  | { kind: 'unsubscribe-request'; from: string; messageId: string; subject: string; text: string }
  | { kind: 'bounce'; originalMessageId?: string; recipient?: string }
  | { kind: 'autoreply'; inReplyTo: string; returnDate?: string }
  | {
      kind: 'reply';
      inReplyTo: string;
      messageId: string;
      from: string;
      subject: string;
      text: string;
      textTrimmed: string;
      isUnsubscribe: boolean;
    };

export interface ClassifyOptions {
  /** Subject that marks an unsubscribe request (compared trimmed, case-insensitive, without Re:/R:/Fwd:). */
  unsubscribeSubject?: string;
  /** Reference time for resolving return dates without a year. */
  now?: Date;
}

export const MAX_TEXT_LENGTH = 12000;

const ID_PATTERN = /<[^<>\s]+>/g;

const headerText = (parsed: ParsedMail, name: string): string => {
  const v = parsed.headers.get(name);
  if (v == null) return '';
  return typeof v === 'string' ? v : typeof v === 'object' && 'value' in v ? String(v.value) : String(v);
};

/** Every `<...>` id found in the given header values, in order and de-duplicated. */
function extractIds(...values: (string | string[] | undefined)[]): string[] {
  const ids: string[] = [];
  for (const value of values) {
    for (const part of Array.isArray(value) ? value : [value]) {
      for (const m of part?.match(ID_PATTERN) ?? []) if (!ids.includes(m)) ids.push(m);
    }
  }
  return ids;
}

const BARE_ID = /lo\.[a-z2-7]{26}@[^\s<>,;"&]+/g;

/**
 * Ids from the In-Reply-To and References headers. Besides well-formed `<id>` tokens, scans the raw
 * header text (also after decoding `&lt;`/`&gt;`) for bare tracked ids, so mangled brackets don't drop a real reply.
 */
function threadIds(parsed: ParsedMail): string[] {
  const values = [parsed.inReplyTo, parsed.references]
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((v): v is string => typeof v === 'string');
  const ids = extractIds(values);
  for (const value of values) {
    const decoded = value.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
    for (const m of decoded.match(BARE_ID) ?? []) {
      const id = `<${m}>`;
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** The thread ids (In-Reply-To and References) of a raw message; works on a header block alone. */
export async function referencedIds(raw: Buffer): Promise<string[]> {
  return threadIds(await simpleParser(raw));
}

function firstAddress(obj: AddressObject | AddressObject[] | undefined): string | undefined {
  const o = Array.isArray(obj) ? obj[0] : obj;
  return o?.value[0]?.address?.toLowerCase();
}

function isBounce(parsed: ParsedMail, sender: string | undefined, inThread: boolean): boolean {
  const ct = parsed.headers.get('content-type') as { value?: string; params?: Record<string, string> } | undefined;
  if (ct?.value?.toLowerCase() === 'multipart/report' && ct.params?.['report-type']?.toLowerCase() === 'delivery-status') {
    return true;
  }
  // The sender alone is not enough: a person can write from postmaster@ in reply to one of our emails.
  const local = sender?.split('@')[0];
  return (local === 'mailer-daemon' || local === 'postmaster') && !inThread;
}

const HEADER_BLOCK_LIMIT = 8192;

/** First 8 KB of a part, cut at the first blank line (the end of its header block). */
function headerBlock(text: string): string {
  const head = text.slice(0, HEADER_BLOCK_LIMIT);
  const end = /\r?\n\r?\n/.exec(head);
  return end ? head.slice(0, end.index) : head;
}

function parseBounce(parsed: ParsedMail, knownIds: (id: string) => boolean): InboundResult {
  const parts = parsed.attachments.filter((a) =>
    ['message/rfc822', 'text/rfc822-headers', 'message/delivery-status'].includes(a.contentType.toLowerCase()),
  );
  const original = parts.find((a) => a.contentType.toLowerCase() !== 'message/delivery-status');
  const originalHeaders = headerBlock(original?.content.toString('utf8') ?? '');
  const originalMessageId = /^message-id:[ \t]*(<[^<>\s]+>)/im.exec(originalHeaders)?.[1];
  // A bounce only counts when it points at one of our emails; otherwise it could hit the wrong lead.
  if (!originalMessageId || !knownIds(originalMessageId)) return { kind: 'ignored' };

  const status = parts.find((a) => a.contentType.toLowerCase() === 'message/delivery-status');
  const finalRecipient = /^final-recipient:[ \t]*(?:rfc822;)?[ \t]*<?([^\s<>;]+)>?/im.exec(
    status?.content.toString('utf8', 0, HEADER_BLOCK_LIMIT) ?? '',
  )?.[1];
  const toLine = originalHeaders.split(/\r?\n/).find((l) => /^to:/i.test(l));
  const toAddress = toLine
    ?.slice(3)
    .split(/[\s<>,;]+/)
    .find((t) => t.includes('@'));
  const recipient = finalRecipient ?? toAddress;
  return { kind: 'bounce', originalMessageId, ...(recipient ? { recipient: recipient.toLowerCase() } : {}) };
}

function isAutoReply(parsed: ParsedMail): boolean {
  const autoSubmitted = headerText(parsed, 'auto-submitted').trim().toLowerCase();
  return (
    (autoSubmitted !== '' && autoSubmitted !== 'no') ||
    parsed.headers.has('x-autoreply') ||
    parsed.headers.has('x-autorespond') ||
    headerText(parsed, 'precedence').trim().toLowerCase() === 'auto_reply'
  );
}

const MONTHS: Record<string, number> = {
  gennaio: 1, gen: 1, january: 1, jan: 1,
  febbraio: 2, feb: 2, february: 2,
  marzo: 3, mar: 3, march: 3,
  aprile: 4, apr: 4, april: 4,
  maggio: 5, mag: 5, may: 5,
  giugno: 6, giu: 6, june: 6, jun: 6,
  luglio: 7, lug: 7, july: 7, jul: 7,
  agosto: 8, ago: 8, august: 8, aug: 8,
  settembre: 9, set: 9, sett: 9, september: 9, sep: 9, sept: 9,
  ottobre: 10, ott: 10, october: 10, oct: 10,
  novembre: 11, nov: 11, november: 11,
  dicembre: 12, dic: 12, december: 12, dec: 12,
};
const MONTH_NAMES = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');
const NUMERIC_DATE = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?![\d/])/;
const NAMED_DATE = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th|°)?\\s+(?:of\\s+)?(${MONTH_NAMES})\\b\\.?(?:,?\\s+(\\d{4}))?`, 'i');

function toIso(day: number, month: number, yearText: string | undefined, now: Date): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  let year: number;
  if (yearText) {
    year = yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
  } else {
    year = now.getUTCFullYear();
    const todayKey = (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
    if (month * 100 + day < todayKey) year += 1;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return date.toISOString().slice(0, 10);
}

/** Best-effort extraction of a return date (dd/mm[/yyyy] or "d month", Italian or English). */
export function findReturnDate(text: string, now: Date = new Date()): string | undefined {
  const candidates: { index: number; iso: string | undefined }[] = [];
  const numeric = NUMERIC_DATE.exec(text);
  if (numeric) candidates.push({ index: numeric.index, iso: toIso(Number(numeric[1]), Number(numeric[2]), numeric[3], now) });
  const named = NAMED_DATE.exec(text);
  if (named) {
    candidates.push({
      index: named.index,
      iso: toIso(Number(named[1]), MONTHS[named[2]!.toLowerCase()]!, named[3], now),
    });
  }
  return candidates.filter((c) => c.iso).sort((a, b) => a.index - b.index)[0]?.iso;
}

const SEPARATOR = /^\s*(?:-{2,}\s*(?:Original Message|Messaggio originale)\s*-{2,}|_{5,})\s*$/i;
const ATTRIBUTION = /^\s*(?:On\s.+\swrote:|Il giorno\s.+\sha scritto:)\s*$/i;
const ATTRIBUTION_START = /^\s*(?:On\s|Il giorno\s)/i;

/** Removes quoted lines and everything from the first attribution/separator line, then caps the length. */
export function trimQuotedText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (SEPARATOR.test(line) || ATTRIBUTION.test(line)) break;
    // Some clients wrap the attribution over two lines.
    if (ATTRIBUTION_START.test(line) && ATTRIBUTION.test(`${line} ${lines[i + 1] ?? ''}`)) break;
    if (/^\s*>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join('\n').trim().slice(0, MAX_TEXT_LENGTH);
}

const stripPrefixes = (subject: string): string => subject.replace(/^\s*(?:(?:re|r|fwd?|i)\s*:\s*)+/i, '').trim();

export async function classifyInbound(
  raw: Buffer,
  knownIds: (id: string) => boolean,
  opts: ClassifyOptions = {},
): Promise<InboundResult> {
  const parsed = await simpleParser(raw);
  const sender = firstAddress(parsed.from);

  const inReplyTo = threadIds(parsed).find((id) => knownIds(id));
  if (isBounce(parsed, sender, inReplyTo !== undefined)) return parseBounce(parsed, knownIds);

  const text = (parsed.text ?? '').replace(/\r\n?/g, '\n');
  const subject = parsed.subject ?? '';
  const wanted = opts.unsubscribeSubject?.trim().toLowerCase();
  const isUnsubscribe = wanted !== undefined && wanted !== '' && stripPrefixes(subject).toLowerCase() === wanted;
  const messageId = parsed.messageId ?? `<sha256:${createHash('sha256').update(raw).digest('hex')}@local>`;

  if (!inReplyTo) {
    // The List-Unsubscribe mailto of our emails starts a new message: it has no In-Reply-To or References.
    // Mail clients may mark this generated message as auto-submitted: the exact subject is the guard.
    if (isUnsubscribe && sender) {
      return { kind: 'unsubscribe-request', from: sender, messageId, subject, text: trimQuotedText(text) };
    }
    return { kind: 'ignored' };
  }

  if (isAutoReply(parsed)) {
    const returnDate = findReturnDate(text, opts.now);
    return { kind: 'autoreply', inReplyTo, ...(returnDate ? { returnDate } : {}) };
  }

  return {
    kind: 'reply',
    inReplyTo,
    messageId,
    from: sender ?? '',
    subject,
    text,
    textTrimmed: trimQuotedText(text),
    isUnsubscribe,
  };
}
