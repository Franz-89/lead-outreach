import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { DEFAULT_EMAIL_STYLE, type EmailFont, type EmailStyle } from '../../shared/schemas.js';
import { newMessageId } from './message-id.js';

export interface ComposeInput {
  from: { address: string; name: string };
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  unsubscribeSubject: string;
  /** HTML signature of the space: replaces its plain-text twin inside `text` in the HTML part only. */
  signature?: { text: string; html: string };
  /** Font, size and colour of the HTML part; the defaults when missing. */
  style?: EmailStyle;
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Email-safe CSS font stacks, by the keys stored in the space configuration. */
export const EMAIL_FONT_STACKS: Record<EmailFont, string> = {
  arial: 'Arial, Helvetica, sans-serif',
  helvetica: 'Helvetica, Arial, sans-serif',
  verdana: 'Verdana, Geneva, sans-serif',
  tahoma: 'Tahoma, Geneva, sans-serif',
  trebuchet: "'Trebuchet MS', Helvetica, sans-serif",
  georgia: "Georgia, 'Times New Roman', serif",
  times: "'Times New Roman', Times, serif",
  segoe: "'Segoe UI', Arial, sans-serif",
  calibri: 'Calibri, Arial, sans-serif',
};

/** Paragraphs split on blank lines, `<br>` for single newlines; inline styles only. */
function textToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => `<p style="margin:0 0 1em 0;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/**
 * The whole HTML part as one document: the plain signature inside the text is swapped for the HTML one (left as
 * today when it is not found), everything sits in one styled wrapper. Inline styles only.
 */
export function renderEmailHtml(
  text: string,
  opts: { signature?: ComposeInput['signature']; style?: EmailStyle } = {},
): string {
  const style = opts.style ?? DEFAULT_EMAIL_STYLE;
  const { signature } = opts;
  const normalized = text.replace(/\r\n?/g, '\n');
  const needle = signature ? signature.text.replace(/\r\n?/g, '\n') : '';
  const at = signature && needle !== '' ? normalized.lastIndexOf(needle) : -1;
  let inner: string;
  if (signature && at >= 0) {
    const before = textToHtml(normalized.slice(0, at));
    const after = textToHtml(normalized.slice(at + needle.length));
    inner = [before, `<div class="signature">${signature.html}</div>`, after].filter((p) => p !== '').join('\n');
  } else {
    inner = textToHtml(normalized);
  }
  const wrapper = `font-family:${EMAIL_FONT_STACKS[style.font]};font-size:${style.sizePx}px;line-height:1.5;color:${style.color};`;
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"></head>' +
    `<body style="margin:0;padding:0;"><div style="${wrapper}">${inner}</div></body></html>`
  );
}

/** Builds the raw RFC 822 message with a tracked Message-ID. Exactly one recipient is allowed. */
export async function composeEmail(input: ComposeInput): Promise<{ raw: Buffer; messageId: string }> {
  const to = input.to.trim();
  if (!to || /[,;]/.test(to)) throw new Error('composeEmail: exactly one recipient is allowed');
  const at = input.from.address.lastIndexOf('@');
  if (at < 1) throw new Error('composeEmail: invalid sender address');
  const messageId = newMessageId(input.from.address.slice(at + 1));

  const references = input.inReplyTo
    ? [...new Set([...(input.references ?? []), input.inReplyTo])]
    : undefined;

  const mail = new MailComposer({
    from: { name: input.from.name, address: input.from.address },
    to,
    subject: input.subject,
    text: input.text,
    html: renderEmailHtml(input.text, { signature: input.signature, style: input.style }),
    messageId,
    ...(input.inReplyTo ? { inReplyTo: input.inReplyTo, references } : {}),
    headers: {
      'List-Unsubscribe': `<mailto:${input.from.address}?subject=${encodeURIComponent(input.unsubscribeSubject)}>`,
    },
  });
  const raw = await mail.compile().build();
  return { raw, messageId };
}
