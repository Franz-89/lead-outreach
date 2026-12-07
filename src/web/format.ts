import { ApiError } from './api';

const ZONE = 'Europe/Rome';

const dateTime = new Intl.DateTimeFormat('it-IT', { timeZone: ZONE, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const dateOnly = new Intl.DateTimeFormat('it-IT', { timeZone: ZONE, day: '2-digit', month: 'short', year: 'numeric' });
const timeOnly = new Intl.DateTimeFormat('it-IT', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' });

/** Dates are shown in Italian time, whatever the zone of the PC. */
export const fmtDateTime = (iso: string | null | undefined): string => (iso && !Number.isNaN(Date.parse(iso)) ? dateTime.format(new Date(iso)) : '—');
export const fmtDate = (iso: string | null | undefined): string => (iso && !Number.isNaN(Date.parse(iso)) ? dateOnly.format(new Date(iso)) : '—');
export const fmtTime = (iso: string | null | undefined): string => (iso && !Number.isNaN(Date.parse(iso)) ? timeOnly.format(new Date(iso)) : '—');

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.issues?.length) return `${err.message} (${err.issues.map((i) => `${i.path}: ${i.message}`).join('; ')})`;
    return err.message;
  }
  return err instanceof Error ? err.message : 'Errore sconosciuto';
}

export const leadName = (l: { firstName: string | null; lastName: string | null; email: string | null }): string =>
  [l.firstName, l.lastName].filter(Boolean).join(' ') || l.email || '—';

export const KIND_LABEL: Record<string, string> = {
  first: 'Primo contatto',
  followup1: 'Follow-up 1',
  followup2: 'Follow-up 2',
  reply: 'Risposta approvata',
};

export const LANGUAGE_NAMES: Record<string, string> = {
  it: 'Italiano', en: 'Inglese', de: 'Tedesco', fr: 'Francese', es: 'Spagnolo', pt: 'Portoghese', nl: 'Olandese', pl: 'Polacco',
};
export const languageName = (code: string): string => LANGUAGE_NAMES[code] ?? code.toUpperCase();

/** The status names of the app are already Italian; this keeps the first letter capital for display. */
export const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Reasons returned by the approve route, in words. */
export function approveReason(code: string | undefined): string {
  if (!code) return '';
  const m = /^not-approvable: (.+)$/.exec(code);
  if (m) return `Non approvabile: stato «${m[1]}»`;
  const map: Record<string, string> = {
    'no-draft': 'Non c’è nessuna bozza da approvare',
    'draft-changed': 'La bozza è cambiata dopo che l’hai letta: riaprila e controllala prima di approvare',
    'draft-held': 'La bozza è stata fermata da un controllo di sicurezza: può approvarla solo una persona dall’app',
    'lead-not-found': 'Lead non trovato',
    'invalid-lead': 'Il lead non ha un indirizzo email valido',
    'space-not-configured': 'Lo spazio non è configurato',
    jira: 'Jira non ha risposto: riprova',
    error: 'Errore imprevisto',
  };
  return map[code] ?? code;
}

/** Problems of a mailbox come from the server in English for the checks that have a fixed wording. */
export function problemText(p: string): string {
  const bounce = /^bounce rate ([\d.]+% \(\d+\/\d+\)) over 7 days(.*)$/.exec(p);
  if (bounce) return `Rimbalzi ${bounce[1]} negli ultimi 7 giorni${bounce[2] ? ' (campione troppo piccolo per fermare la casella)' : ''}`;
  return p;
}

export const CHECK_LABEL: Record<string, string> = {
  mx: 'Record MX',
  spf: 'SPF',
  dkim: 'DKIM',
  dmarc: 'DMARC',
  smtp: 'Accesso SMTP',
};
export function checkLabel(name: string): string {
  if (name.startsWith('dnsbl:')) return `Lista nera ${name.slice(6)}`;
  return CHECK_LABEL[name] ?? name;
}
