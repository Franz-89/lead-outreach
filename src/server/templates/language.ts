import type { Lead } from '../jira/leads.js';
import type { SpaceConfig } from '../../shared/schemas.js';

/** ISO 3166 alpha-2 -> language. Multilingual countries (CH, BE, ...) are deliberately absent. */
const COUNTRY_CODE_LANGUAGE: Record<string, string> = {
  it: 'it', de: 'de', at: 'de', fr: 'fr', es: 'es', pt: 'pt', nl: 'nl', pl: 'pl', ro: 'ro',
  gb: 'en', uk: 'en', us: 'en', br: 'pt', mx: 'es', ar: 'es',
};

/** Italian/English country names (lowercase, no accents) -> language. */
const COUNTRY_NAME_LANGUAGE: Record<string, string> = {
  italia: 'it', italy: 'it',
  germania: 'de', germany: 'de',
  austria: 'de',
  francia: 'fr', france: 'fr',
  spagna: 'es', spain: 'es',
  'regno unito': 'en', 'united kingdom': 'en',
  'stati uniti': 'en', 'united states': 'en',
  portogallo: 'pt', portugal: 'pt',
  'paesi bassi': 'nl', netherlands: 'nl',
  polonia: 'pl', poland: 'pl',
  romania: 'ro',
};

/** Country-code TLDs -> language. Generic TLDs (.com, .net, .org, .eu, ...) are absent on purpose. */
const TLD_LANGUAGE: Record<string, string> = {
  it: 'it', de: 'de', at: 'de', fr: 'fr', es: 'es', pt: 'pt', nl: 'nl', pl: 'pl', ro: 'ro',
  uk: 'en', us: 'en', br: 'pt', mx: 'es', ar: 'es',
};

function fromLanguageField(raw: string | undefined): string | undefined {
  const m = /^([a-z]{2})(?:[-_][a-z]{2,4})?$/.exec(raw?.trim().toLowerCase() ?? '');
  return m?.[1];
}

function fromCountry(raw: string | undefined): string | undefined {
  const c = raw
    ?.trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!c) return undefined;
  return c.length === 2 ? COUNTRY_CODE_LANGUAGE[c] : COUNTRY_NAME_LANGUAGE[c];
}

function fromEmailTld(email: string): string | undefined {
  const domain = email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase();
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  return TLD_LANGUAGE[tld];
}

/** Lead language field, then country, then email TLD, then the space default. */
export function resolveLanguage(
  lead: Pick<Lead, 'email' | 'language' | 'country'>,
  cfg: Pick<SpaceConfig, 'defaultLanguage'>,
): string {
  return (
    fromLanguageField(lead.language) ??
    fromCountry(lead.country) ??
    fromEmailTld(lead.email) ??
    cfg.defaultLanguage
  );
}
