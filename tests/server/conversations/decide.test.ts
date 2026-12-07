import { describe, expect, it } from 'vitest';
import { decide, type DecideContext } from '../../../src/server/conversations/decide.js';
import { BASE_KEYWORDS, keywordHit } from '../../../src/server/conversations/keywords.js';
import type { ReplyAnalysis } from '../../../src/server/ai/reply-analysis.js';

const auto: DecideContext = { autoMode: true, keywordHit: false, keywordsAvailable: true };
const manual: DecideContext = { autoMode: false, keywordHit: false, keywordsAvailable: true };
const a = (classificazione: ReplyAnalysis['classificazione'], bozza?: string): ReplyAnalysis => ({
  classificazione,
  motivo: 'x',
  ...(bozza !== undefined ? { bozza } : {}),
});

describe('decide', () => {
  it.each(['interessato', 'domanda'] as const)('%s with a draft waits for approval when auto mode is off', (c) => {
    expect(decide(a(c, 'Ciao'), manual)).toEqual({ status: 'da approvare', draft: 'Ciao', sendNow: false, exclude: false });
  });

  it.each(['interessato', 'domanda'] as const)('%s with a draft is sent now in auto mode', (c) => {
    expect(decide(a(c, 'Ciao'), auto)).toEqual({ status: 'in conversazione', draft: 'Ciao', sendNow: true, exclude: false });
  });

  it('interessato with a keyword hit in auto mode is not sent and stays to approve', () => {
    const d = decide(a('interessato', 'Ciao'), { ...auto, keywordHit: true });
    expect(d.sendNow).toBe(false);
    expect(d.status).toBe('da approvare');
    expect(d.draft).toBe('Ciao');
  });

  it('a draft records why it may not be sent without a person, whatever the mode', () => {
    for (const mode of [auto, manual]) {
      expect(decide(a('interessato', 'Ciao'), { ...mode, keywordHit: true }).hold).toBe('keyword');
      expect(decide(a('interessato', 'Ciao'), { ...mode, keywordsAvailable: false }).hold).toBe('keywords-missing');
      expect(decide(a('interessato', 'Ciao'), { ...mode, draftOk: false }).hold).toBe('draft-check');
      expect(decide(a('interessato', 'Ciao'), { ...mode, substantive: false }).hold).toBe('not-substantive');
    }
    expect(decide(a('interessato', 'Ciao'), manual).hold).toBeUndefined();
    expect(decide(a('interessato', 'Ciao'), auto).hold).toBeUndefined();
  });

  it('a language without keywords is never auto-sent', () => {
    const d = decide(a('interessato', 'Hallo'), { ...auto, keywordsAvailable: false });
    expect(d.sendNow).toBe(false);
    expect(d.status).toBe('da approvare');
  });

  it('a draft that failed the content checks, or a bare thanks, is not auto-sent', () => {
    expect(decide(a('domanda', 'Ciao'), { ...auto, draftOk: false })).toMatchObject({ sendNow: false, status: 'da approvare' });
    expect(decide(a('domanda', 'Ciao'), { ...auto, substantive: false })).toMatchObject({ sendNow: false, status: 'da approvare' });
  });

  it('interessato without a draft (or with a blank one) requires attention', () => {
    expect(decide(a('interessato'), auto)).toEqual({ status: 'richiede attenzione', sendNow: false, exclude: false });
    expect(decide(a('domanda', '   '), auto)).toEqual({ status: 'richiede attenzione', sendNow: false, exclude: false });
  });

  it.each(['non_interessato', 'conclusa'] as const)('%s only concludes the lead, never replies', (c) => {
    expect(decide(a(c, 'Grazie!'), auto)).toEqual({ status: 'conclusa', sendNow: false, exclude: false });
  });

  it('richiede_persona never sends, even in auto mode', () => {
    const d = decide(a('richiede_persona', 'Certo, chiamiamoci'), auto);
    expect(d).toEqual({ status: 'richiede attenzione', sendNow: false, exclude: false });
  });

  it('disiscrizione unsubscribes and excludes', () => {
    expect(decide(a('disiscrizione'), auto)).toEqual({ status: 'disiscritto', sendNow: false, exclude: true });
  });

  it('an AI error requires attention', () => {
    expect(decide(new Error('boom'), auto)).toEqual({ status: 'richiede attenzione', sendNow: false, exclude: false });
  });
});

describe('keywordHit', () => {
  it('contains the starting lists verbatim', () => {
    const it = 'chiamare chiamata telefono telefonare incontro incontrarci appuntamento colloquio riunione videochiamata call meeting'.split(' ');
    const en = 'call phone meeting meet appointment interview schedule zoom teams'.split(' ');
    for (const k of it) expect(BASE_KEYWORDS.it).toContain(k);
    for (const k of en) expect(BASE_KEYWORDS.en).toContain(k);
  });

  it('matches whole words, ignoring case and accents', () => {
    expect(keywordHit('Possiamo fare una CHIAMATA domani?', 'it')).toBe(true);
    expect(keywordHit('Vorrei un appuntamento.', 'it')).toBe(true);
    expect(keywordHit('Quanto costa? Mi serve la disponibilita', 'it')).toBe(true);
    expect(keywordHit('Let us SCHEDULE it', 'en')).toBe(true);
  });

  it('does not match inside longer words', () => {
    expect(keywordHit('Il callcenter e telefonico', 'it')).toBe(false);
    expect(keywordHit('We recall the meetings later', 'en')).toBe(false);
    expect(keywordHit('Grazie, mi interessa molto la vostra offerta', 'it')).toBe(false);
  });

  it('uses the list of the requested language', () => {
    expect(keywordHit('Let us have a call', 'it')).toBe(true); // "call" is also in the Italian list
    expect(keywordHit('Wir rufen an, Termin morgen', 'de')).toBe(false); // no built-in German list
    expect(keywordHit('Wir vereinbaren einen Termin', ['termin', 'anruf'])).toBe(true);
  });
});
