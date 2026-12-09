import { describe, expect, it } from 'vitest';
import { composeEmail, renderEmailHtml } from '../../../src/server/mail/compose.js';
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

  it('has text and a full styled HTML document, escaped, no images or tracking', async () => {
    const s = await unfolded(base);
    expect(s).toContain('text/plain');
    expect(s).toContain('text/html');
    expect(s).toContain('<!DOCTYPE html>');
    const html = renderEmailHtml(base.text);
    expect(html).toContain('<p style="margin:0 0 1em 0;">Prima riga<br>seconda riga</p>');
    expect(html).toContain('&lt;paragrafo&gt; &amp; altro');
    expect(s).not.toMatch(/<img|<style|multipart\/related/i);
  });

  it('keeps the text part exactly as given', async () => {
    const s = await unfolded({ ...base, text: 'Solo testo' });
    expect(s).toContain('Solo testo');
  });

  it('rejects more than one recipient', async () => {
    await expect(composeEmail({ ...base, to: 'a@x.it, b@x.it' })).rejects.toThrow();
    await expect(composeEmail({ ...base, to: 'a@x.it; b@x.it' })).rejects.toThrow();
  });
});

describe('renderEmailHtml', () => {
  it('builds one document with the chosen font stack, size and colour inline', () => {
    const html = renderEmailHtml('Ciao\n\nSecondo', { style: { font: 'georgia', sizePx: 16, color: '#112233' } });
    expect(html.startsWith('<!DOCTYPE html><html>')).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('<body style="margin:0;padding:0;">');
    expect(html).toContain("font-family:Georgia, 'Times New Roman', serif;font-size:16px;line-height:1.5;color:#112233;");
    expect(html.match(/<p style="margin:0 0 1em 0;">/g)).toHaveLength(2);
    expect(html).not.toContain('<style');
    expect(html.endsWith('</div></body></html>')).toBe(true);
  });

  it('uses the defaults when the style is missing', () => {
    expect(renderEmailHtml('Ciao')).toContain('font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.5;color:#222222;');
  });

  it('swaps the last plain signature for the HTML one and keeps what follows inside the wrapper', () => {
    const html = renderEmailHtml('Ciao\n\nMario\nAcme\n\nNon mi scriva più.', {
      signature: { text: 'Mario\nAcme', html: '<b>Mario</b>' },
    });
    expect(html).toContain('<div class="signature"><b>Mario</b></div>');
    expect(html).not.toContain('Acme');
    expect(html.indexOf('signature')).toBeLessThan(html.indexOf('Non mi scriva'));
    expect(html.indexOf('Non mi scriva')).toBeLessThan(html.indexOf('</div></body>'));
  });
});
