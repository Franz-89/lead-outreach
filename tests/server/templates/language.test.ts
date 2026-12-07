import { describe, expect, it } from 'vitest';
import { resolveLanguage } from '../../../src/server/templates/language.js';

const cfg = { defaultLanguage: 'it' };
const r = (email: string, extra: { language?: string; country?: string } = {}) => resolveLanguage({ email, ...extra }, cfg);

describe('resolveLanguage', () => {
  it('uses the lead language field first', () => {
    expect(r('a@b.de', { language: 'FR', country: 'Italia' })).toBe('fr');
  });
  it('falls back to country (code or name, accents ignored)', () => {
    expect(r('a@b.com', { country: 'DE' })).toBe('de');
    expect(r('a@b.com', { country: 'Germania' })).toBe('de');
    expect(r('a@b.com', { country: 'Regno Unito' })).toBe('en');
    expect(r('a@b.com', { country: 'UK' })).toBe('en');
    expect(r('a@b.com', { country: 'GB' })).toBe('en');
    expect(r('a@b.com', { country: 'Espana' })).toBe('it'); // unknown name -> default
  });
  it('skips multilingual countries to the TLD rule', () => {
    expect(r('a@b.fr', { country: 'CH' })).toBe('fr');
    expect(r('a@b.com', { country: 'Belgium' })).toBe('it');
  });
  it('uses the email TLD', () => {
    expect(r('a@b.de')).toBe('de');
    expect(r('a@b.co.uk')).toBe('en');
    expect(r('a@b.com.br')).toBe('pt');
    expect(r('a@b.mx')).toBe('es');
  });
  it('ignores generic TLDs and uses the default', () => {
    for (const tld of ['com', 'net', 'org', 'eu']) expect(r(`a@b.${tld}`)).toBe('it');
  });
});
