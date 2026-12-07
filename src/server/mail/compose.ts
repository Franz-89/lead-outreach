import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { newMessageId } from './message-id.js';

export interface ComposeInput {
  from: { address: string; name: string };
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  unsubscribeSubject: string;
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Minimal HTML: paragraphs split on blank lines, `<br>` for single newlines. No styles, images or tracking. */
function textToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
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
    html: textToHtml(input.text),
    messageId,
    ...(input.inReplyTo ? { inReplyTo: input.inReplyTo, references } : {}),
    headers: {
      'List-Unsubscribe': `<mailto:${input.from.address}?subject=${encodeURIComponent(input.unsubscribeSubject)}>`,
    },
  });
  const raw = await mail.compile().build();
  return { raw, messageId };
}
