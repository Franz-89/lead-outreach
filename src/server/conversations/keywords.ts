import type { JiraClient } from '../jira/client.js';
import { BUILTIN_OPT_OUT } from '../templates/render.js';
import { findConfigIssue, findOrCreateConfigIssue } from '../jira/space-config.js';

/**
 * Safety keywords (spec 12.1): when a reply contains one of these and the AI did not classify it
 * as `richiede_persona`, auto mode must not send (a draft for approval is created instead).
 * Matching is done on lowercase text by the caller.
 */
export const BASE_KEYWORDS: { it: string[]; en: string[] } = {
  it: [
    // call / meeting / appointment
    'chiamare', 'chiamata', 'chiamarmi', 'chiamami', 'richiamare', 'richiamarmi', 'telefono', 'telefonata', 'telefonare',
    'numero di cellulare', 'incontro', 'incontrarci', 'appuntamento', 'colloquio', 'riunione', 'videochiamata',
    'call', 'meeting', 'fissare', 'disponibilità', 'passare da noi', 'venire a trovarci',
    // price / contract / negotiation
    'prezzo', 'prezzi', 'costo', 'costi', 'preventivo', 'listino', 'sconto', 'contratto', 'trattativa',
    'fattura', 'pagamento', 'ordine', 'proposta commerciale',
    // complaint
    'reclamo', 'lamentela', 'disservizio', 'rimborso', 'segnalazione',
    // legal
    'avvocato', 'legale', 'diffida', 'denuncia', 'querela', 'garante', 'privacy', 'gdpr', 'tribunale',
    // unsubscribe
    'disiscrivere', 'disiscrizione', 'cancellare', 'cancellatemi', 'rimuovere', 'non contattare',
    'non scrivermi', 'non inviare', 'stop', 'spam',
  ],
  en: [
    // call / meeting / appointment
    'call', 'phone', 'telephone', 'ring me', 'call me', 'callback', 'meeting', 'meet', 'appointment',
    'interview', 'schedule', 'book a time', 'video call', 'zoom', 'teams', 'availability', 'mobile number',
    // price / contract / negotiation
    'price', 'prices', 'pricing', 'cost', 'quote', 'quotation', 'discount', 'contract', 'negotiation',
    'invoice', 'payment', 'order', 'proposal',
    // complaint
    'complaint', 'complain', 'refund', 'unacceptable', 'report you',
    // legal
    'lawyer', 'attorney', 'legal', 'lawsuit', 'sue', 'gdpr', 'privacy', 'data protection', 'court',
    // unsubscribe
    'unsubscribe', 'remove me', 'take me off', 'opt out', 'do not contact', "don't contact", 'stop emailing',
    'stop', 'spam',
  ],
};

/** Lowercase, accents removed, every run of non-alphanumeric characters collapsed to one space. */
function normalizeForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * True when `text` contains one of the keywords as a whole word (or whole phrase), ignoring case and
 * accents. `source` is a language code (built-in it/en lists) or an explicit list, e.g. the one read
 * with `readKeywords` for languages that have a translated list.
 */
export function keywordHit(text: string, source: string | readonly string[]): boolean {
  const list = typeof source === 'string' ? (source === 'it' || source === 'en' ? BASE_KEYWORDS[source] : []) : source;
  const haystack = ` ${normalizeForMatch(text)} `;
  return list.some((keyword) => {
    const needle = normalizeForMatch(keyword);
    return needle !== '' && haystack.includes(` ${needle} `);
  });
}

const keywordsProperty = (lang: string): string => `lead-outreach.keywords.${lang}`;

/**
 * Safety keywords for a language: the list stored on the space's config issue, else the built-in
 * list for it/en, else null (language not ready: replies are never auto-sent).
 */
export async function readKeywords(client: JiraClient, spaceKey: string, lang: string): Promise<string[] | null> {
  const issueKey = await findConfigIssue(client, spaceKey);
  if (issueKey) {
    const stored = await client.getProperty<string[]>(issueKey, keywordsProperty(lang));
    if (Array.isArray(stored) && stored.length > 0) return stored;
  }
  return lang === 'it' || lang === 'en' ? [...BASE_KEYWORDS[lang]] : null;
}

/** Stores the keyword list (a few KB at most, well under the 32 KB property limit). */
export async function writeKeywords(
  client: JiraClient,
  spaceKey: string,
  lang: string,
  keywords: string[],
): Promise<void> {
  const issueKey = await findOrCreateConfigIssue(client, spaceKey);
  await client.setProperty(issueKey, keywordsProperty(lang), keywords);
}

const optOutProperty = (lang: string): string => `lead-outreach.optout.${lang}`;

/** Visible opt-out line of a language: built-in for it/en, else the one stored on the config issue, else null. */
export async function readOptOut(client: JiraClient, spaceKey: string, lang: string): Promise<string | null> {
  const builtin = BUILTIN_OPT_OUT[lang];
  if (builtin) return builtin;
  const issueKey = await findConfigIssue(client, spaceKey);
  if (!issueKey) return null;
  const stored = await client.getProperty<string>(issueKey, optOutProperty(lang));
  return typeof stored === 'string' && stored.trim() ? stored : null;
}

export async function writeOptOut(client: JiraClient, spaceKey: string, lang: string, line: string): Promise<void> {
  const issueKey = await findOrCreateConfigIssue(client, spaceKey);
  await client.setProperty(issueKey, optOutProperty(lang), line);
}
