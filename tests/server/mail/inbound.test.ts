import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyInbound } from '../../../src/server/mail/inbound.js';
import { isOurMessageId } from '../../../src/server/mail/message-id.js';

const fixture = (name: string): Buffer => readFileSync(new URL(`../../fixtures/mail/${name}`, import.meta.url));
const ours = (id: string): boolean => isOurMessageId(id);
const NOW = new Date('2026-12-07T12:00:00Z');

describe('classifyInbound', () => {
  it('classifies an IONOS-style DSN as bounce with the original id and recipient', async () => {
    const r = await classifyInbound(fixture('bounce-ionos.eml'), ours);
    expect(r).toEqual({
      kind: 'bounce',
      originalMessageId: '<lo.abcdefghijklmnopqrstuvwxyz@example.com>',
      recipient: 'nobody@example.it',
    });
  });

  it('ignores a bounce whose original id is not ours', async () => {
    const r = await classifyInbound(fixture('bounce-ionos.eml'), () => false);
    expect(r).toEqual({ kind: 'ignored' });
  });

  it('classifies Auto-Submitted replies as autoreply with a return date', async () => {
    const r = await classifyInbound(fixture('out-of-office.eml'), ours, { now: NOW });
    expect(r).toEqual({
      kind: 'autoreply',
      inReplyTo: '<lo.abcdefghijklmnopqrstuvwxyz@example.com>',
      returnDate: '2026-12-15',
    });
  });

  it('ignores a foreign email', async () => {
    expect(await classifyInbound(fixture('foreign.eml'), ours)).toEqual({ kind: 'ignored' });
  });

  it('returns a reply with the quote stripped', async () => {
    const r = await classifyInbound(fixture('reply-long-quote-it.eml'), ours);
    expect(r.kind).toBe('reply');
    if (r.kind !== 'reply') return;
    expect(r.messageId).toBe('<reply-1@example.it>');
    expect(r.from).toBe('mario@example.it');
    expect(r.isUnsubscribe).toBe(false);
    expect(r.text).toContain('ha scritto');
    expect(r.textTrimmed).toBe(
      'Buongiorno, grazie per il messaggio.\nMi interessa, possiamo sentirci la prossima settimana?',
    );
  });

  it('flags the unsubscribe subject, ignoring Re: prefixes and case', async () => {
    const r = await classifyInbound(fixture('unsubscribe.eml'), ours, { unsubscribeSubject: 'unsubscribe' });
    expect(r).toMatchObject({ kind: 'reply', isUnsubscribe: true });
    const r2 = await classifyInbound(fixture('unsubscribe.eml'), ours, { unsubscribeSubject: 'Cancella' });
    expect(r2).toMatchObject({ kind: 'reply', isUnsubscribe: false });
  });

  it('a List-Unsubscribe mailto message without In-Reply-To is an unsubscribe request from the sender', async () => {
    const r = await classifyInbound(fixture('unsubscribe-mailto.eml'), ours, { unsubscribeSubject: 'Disiscrizione' });
    expect(r).toMatchObject({ kind: 'unsubscribe-request', from: 'mario@example.it', messageId: '<gmail-unsub-1@mail.gmail.com>' });
    // Any other new message without our thread ids stays ignored.
    expect(await classifyInbound(fixture('unsubscribe-mailto.eml'), ours, { unsubscribeSubject: 'Cancella' })).toEqual({ kind: 'ignored' });
  });

  it('an unsubscribe mailto message carrying Auto-Submitted is still an unsubscribe request', async () => {
    const raw = Buffer.from(fixture('unsubscribe-mailto.eml').toString('utf8').replace('Subject:', 'Auto-Submitted: auto-generated\nSubject:'));
    expect(await classifyInbound(raw, ours, { unsubscribeSubject: 'Disiscrizione' })).toMatchObject({ kind: 'unsubscribe-request', from: 'mario@example.it' });
  });

  it('an out-of-office message without In-Reply-To and another subject stays ignored', async () => {
    const raw = Buffer.from(fixture('unsubscribe-mailto.eml').toString('utf8').replace('Subject: Disiscrizione', 'Auto-Submitted: auto-replied\nSubject: Fuori sede'));
    expect(await classifyInbound(raw, ours, { unsubscribeSubject: 'Disiscrizione' })).toEqual({ kind: 'ignored' });
  });

  it('cuts at English and Outlook-style separators and caps at 12000 chars', async () => {
    const mk = (body: string): Buffer =>
      Buffer.from(
        `From: a@example.it\r\nTo: b@example.com\r\nSubject: Re: x\r\nMessage-ID: <m@example.it>\r\nIn-Reply-To: <lo.abcdefghijklmnopqrstuvwxyz@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`,
      );
    const en = await classifyInbound(mk('Sure.\r\n\r\nOn Mon, Dec 7, 2026 at 9:59 AM Me <b@example.com> wrote:\r\n> hi'), ours);
    expect(en).toMatchObject({ kind: 'reply', textTrimmed: 'Sure.' });
    const orig = await classifyInbound(mk('Va bene.\r\n-----Messaggio originale-----\r\nDa: x'), ours);
    expect(orig).toMatchObject({ kind: 'reply', textTrimmed: 'Va bene.' });
    const long = await classifyInbound(mk('a'.repeat(20000)), ours);
    expect(long.kind === 'reply' && long.textTrimmed.length).toBe(12000);
  });

  it('parses return dates in several formats', async () => {
    const mk = (body: string): Buffer =>
      Buffer.from(
        `From: a@example.it\r\nSubject: OOO\r\nMessage-ID: <m@example.it>\r\nIn-Reply-To: <lo.abcdefghijklmnopqrstuvwxyz@example.com>\r\nX-Autoreply: yes\r\nContent-Type: text/plain\r\n\r\n${body}`,
      );
    const date = async (body: string) => {
      const r = await classifyInbound(mk(body), ours, { now: NOW });
      return r.kind === 'autoreply' ? r.returnDate : 'NOT-AUTOREPLY';
    };
    expect(await date('Back on 3 January')).toBe('2027-01-03');
    expect(await date('Rientro il 8 gennaio')).toBe('2027-01-08');
    expect(await date('Rientro il 12/12')).toBe('2026-12-12');
    expect(await date('Rientro il 05/01')).toBe('2027-01-05');
    expect(await date('Rientro il 5/1/2027')).toBe('2027-01-05');
    expect(await date('Sono fuori ufficio')).toBeUndefined();
  });

  const OUR = '<lo.abcdefghijklmnopqrstuvwxyz@example.com>';
  const raw = (headers: string, body = 'Ciao'): Buffer =>
    Buffer.from(`From: a@example.it\r\nSubject: Re: x\r\nMessage-ID: <m@example.it>\r\n${headers}\r\nContent-Type: text/plain\r\n\r\n${body}`);

  it('classifies a huge DSN To line quickly', async () => {
    const dsn = fixture('bounce-ionos.eml')
      .toString()
      .replace('To: nobody@example.it', `To: ${'a'.repeat(200_000)}`);
    const t = Date.now();
    const r = await classifyInbound(Buffer.from(dsn), ours);
    expect(Date.now() - t).toBeLessThan(100);
    expect(r.kind).toBe('bounce');
  });

  it('ignores a bounce without an original id', async () => {
    const dsn = fixture('bounce-ionos.eml').toString().replace(/^Message-ID: <lo\.[^\n]*\n/m, '');
    expect(await classifyInbound(Buffer.from(dsn), ours)).toEqual({ kind: 'ignored' });
  });

  it('finds our id from References only, without brackets, or HTML-escaped', async () => {
    for (const h of [
      `References: <x@y.z> ${OUR}`,
      'In-Reply-To: lo.abcdefghijklmnopqrstuvwxyz@example.com',
      'In-Reply-To: &lt;lo.abcdefghijklmnopqrstuvwxyz@example.com&gt;',
      'In-Reply-To: < lo.abcdefghijklmnopqrstuvwxyz@example.com >',
    ]) {
      expect(await classifyInbound(raw(h), ours), h).toMatchObject({ kind: 'reply', inReplyTo: OUR });
    }
  });

  it('treats a postmaster reply in our thread as a reply, not a bounce', async () => {
    const r = await classifyInbound(raw(`In-Reply-To: ${OUR}`).toString().replace('a@example.it', 'postmaster@example.it') as unknown as Buffer, ours);
    expect(r.kind).toBe('reply');
  });

  it('synthesizes a Message-ID when missing', async () => {
    const b = Buffer.from(`From: a@example.it\r\nSubject: x\r\nIn-Reply-To: ${OUR}\r\n\r\nCiao`);
    const r = await classifyInbound(b, ours);
    expect(r).toMatchObject({ kind: 'reply', messageId: expect.stringMatching(/^<sha256:[0-9a-f]{64}@local>$/) });
  });
});
