import { describe, expect, it } from 'vitest';
import { composeEmail } from '../../../src/server/mail/compose.js';
import { isOurMessageId, newMessageId } from '../../../src/server/mail/message-id.js';

const base = {
  from: { address: 'Info@hermescasa.example', name: 'Hermes Casa' },
  to: 'lead@example.com',
  subject: 'Ciao',
  text: 'Prima riga\nseconda riga\n\nNuovo <paragrafo> & altro',
  unsubscribeSubject: 'Cancellami & basta',
};

// Raw message with folded header lines joined back together.
const unfolded = async (input: Parameters<typeof composeEmail>[0]): Promise<string> =>
  (await composeEmail(input)).raw.toString().replace(/\r\n[ \t]+/g, ' ');

describe('message ids', () => {
  it('matches the global format', () => {
    expect(newMessageId('hermescasa.example')).toMatch(/^<lo\.[a-z2-7]{26}@hermescasa\.example>$/);
  });
  it('generates distinct ids', () => {
    expect(newMessageId('a.it')).not.toBe(newMessageId('a.it'));
  });
  it('recognises only our ids', () => {
    expect(isOurMessageId(newMessageId('x.it'))).toBe(true);
    expect(isOurMessageId('<abc@x.it>')).toBe(false);
    expect(isOurMessageId('lo.abcdefghijklmnopqrstuvwxyz@x.it')).toBe(false);
    expect(isOurMessageId('<lo.abcdefghijklmnopqrstuvwxy1@x.it>')).toBe(false);
  });
});

describe('composeEmail', () => {
  it('sets the returned Message-ID with the lowercase sender domain', async () => {
    const { raw, messageId } = await composeEmail(base);
    expect(messageId).toMatch(/^<lo\.[a-z2-7]{26}@hermescasa\.example>$/);
    expect(raw.toString()).toContain(`Message-ID: ${messageId}`);
  });

  it('adds In-Reply-To and References for replies', async () => {
    const s = await unfolded({ ...base, inReplyTo: '<b@x.it>', references: ['<a@x.it>'] });
    expect(s).toContain('In-Reply-To: <b@x.it>');
    expect(s).toContain('References: <a@x.it> <b@x.it>');
  });

  it('omits reply headers on a first email', async () => {
    const s = await unfolded(base);
    expect(s).not.toContain('In-Reply-To');
    expect(s).not.toContain('References');
  });

  it('includes List-Unsubscribe', async () => {
    const s = await unfolded(base);
    expect(s).toContain(
      `List-Unsubscribe: <mailto:Info@hermescasa.example?subject=${encodeURIComponent(base.unsubscribeSubject)}>`,
    );
  });

  it('has text and minimal escaped HTML, no images or tracking', async () => {
    const s = await unfolded(base);
    expect(s).toContain('text/plain');
    expect(s).toContain('text/html');
    expect(s).toContain('<p>Prima riga<br>seconda riga</p>');
    expect(s).toContain('&lt;paragrafo&gt; &amp; altro');
    expect(s).not.toMatch(/<img|style=|multipart\/related/i);
  });

  it('rejects more than one recipient', async () => {
    await expect(composeEmail({ ...base, to: 'a@x.it, b@x.it' })).rejects.toThrow();
    await expect(composeEmail({ ...base, to: 'a@x.it; b@x.it' })).rejects.toThrow();
  });
});
