import { describe, expect, it } from 'vitest';
import { composeEmail } from '../../../src/server/mail/compose.js';
import { resolveSignature, sanitizeSignatureHtml, signatureToText } from '../../../src/server/mail/signature.js';

describe('sanitizeSignatureHtml', () => {
  it('strips scripts, handlers, javascript: links and data: images', () => {
    const out = sanitizeSignatureHtml(
      '<script>alert(1)</script><p onclick="x()">Hi <a href="javascript:alert(1)">bad</a><img src="data:image/png;base64,AAAA"><iframe src="https://x.test"></iframe><form><input></form></p>',
    );
    expect(out).not.toMatch(/script|onclick|javascript:|data:|iframe|form|input/i);
    expect(out).toContain('Hi');
  });

  it('keeps bold, links, images, tables and safe colours; drops unsafe styles', () => {
    const out = sanitizeSignatureHtml(
      '<table><tr><td style="color:#c00; background-image:url(https://x.test/a.png)"><b>Mario</b> <a href="https://a.test" target="_blank">site</a><img src="https://a.test/l.png" alt="logo" width="80"></td></tr></table>',
    );
    expect(out).toContain('<b>Mario</b>');
    expect(out).toContain('color:#c00');
    expect(out).not.toContain('background-image');
    expect(out).toContain('<img src="https://a.test/l.png"');
    expect(out).toContain('rel="noopener"');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('<table>');
  });

  it('drops target unless _blank', () => {
    expect(sanitizeSignatureHtml('<a href="https://a.test" target="_top">x</a>')).not.toContain('target');
  });
});

describe('signatureToText', () => {
  it('turns blocks and br into newlines and collapses blank lines', () => {
    expect(signatureToText('<p>Mario</p><p></p><p></p><div>Acme<br>Milano</div>')).toBe('Mario\n\nAcme\nMilano');
  });
  it('renders links as text (url), a bare url once, mailto and tel as text', () => {
    expect(signatureToText('<a href="https://a.test/x">Sito</a>')).toBe('Sito (https://a.test/x)');
    expect(signatureToText('<a href="https://a.test/x">https://a.test/x</a>')).toBe('https://a.test/x');
    expect(signatureToText('<a href="mailto:m@a.test">m@a.test</a> <a href="tel:+390000">Chiama</a>')).toBe('m@a.test Chiama');
  });
  it('uses alt text for images, decodes entities and trims', () => {
    expect(signatureToText('  <img src="https://a.test/l.png" alt="Acme"> &amp; Co &lt;3 <img src="https://a.test/b.png">  ')).toBe('Acme & Co <3');
  });
});

describe('resolveSignature', () => {
  it('falls back to the plain signature when the HTML is empty', () => {
    expect(resolveSignature({ company: 'Acme', signatureHtml: '' }, 'Mario')).toEqual({ text: 'Mario\nAcme' });
    expect(resolveSignature({ company: 'Acme', signatureHtml: '' }, '')).toEqual({ text: 'Acme' });
  });
  it('returns sanitized html and its text', () => {
    const r = resolveSignature({ company: 'Acme', signatureHtml: '<script>x</script><b>Mario</b><br>Acme' }, 'Mario');
    expect(r.html).toBe('<b>Mario</b><br />Acme');
    expect(r.text).toBe('Mario\nAcme');
  });
});

describe('composeEmail with an HTML signature', () => {
  const base = {
    from: { address: 'info@acme.it', name: 'Acme' },
    to: 'lead@example.com',
    subject: 'Ciao',
    unsubscribeSubject: 'stop',
  };
  const signature = { text: 'Mario\nAcme', html: '<b>Mario</b><br>Acme' };
  const decode = (raw: Buffer): string => raw.toString().replace(/=\r?\n/g, '').replace(/=3D/g, '=');

  it('swaps the plain signature for the HTML one in the html part only', async () => {
    const text = 'Buongiorno\n\nMario\nAcme\n\nPer non ricevere altre email, rispondi STOP.';
    const { raw } = await composeEmail({ ...base, text, signature });
    const s = decode(raw);
    expect(s).toContain('<div class="signature"><b>Mario</b><br>Acme</div>');
    expect(s).toContain('<p style="margin:0 0 1em 0;">Buongiorno</p>');
    expect(s).toContain('<p style="margin:0 0 1em 0;">Per non ricevere altre email, rispondi STOP.</p>');
    expect(s).not.toContain('<p>Mario<br>Acme</p>');
    expect(s).toMatch(/Mario\r?\nAcme/);
  });

  it('keeps the plain html when the signature was edited out of the text', async () => {
    const { raw } = await composeEmail({ ...base, text: 'Solo testo', signature });
    const s = decode(raw);
    expect(s).not.toContain('class="signature"');
    expect(s).toContain('<p style="margin:0 0 1em 0;">Solo testo</p>');
  });
});
