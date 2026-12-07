import type { Lead } from '../jira/leads.js';
import type { Template } from '../../shared/schemas.js';

export interface Sender {
  name: string;
  company: string;
  signature: string;
}

export type RenderResult =
  | { subject: string; text: string }
  | { error: 'missing-field'; field: string }
  | { error: 'unknown-placeholder'; field: string }
  | { error: 'residual-brace' };

const PLACEHOLDER_RE = /\{([^{}]*)\}/g;

/** Trimmed value; empty or whitespace-only counts as missing. */
function present(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

function valueFor(key: string, lead: Lead, sender: Sender): { known: boolean; value?: string } {
  switch (key) {
    case 'nome':
      return { known: true, value: present(lead.firstName) };
    case 'cognome':
      return { known: true, value: present(lead.lastName) };
    case 'azienda':
      return { known: true, value: present(lead.company) };
    case 'mittente':
      return { known: true, value: present(sender.name) };
    case 'firma':
      return { known: true, value: present(sender.signature) };
    default:
      return { known: false };
  }
}

type Rendered = { value: string } | { error: 'missing-field' | 'unknown-placeholder'; field: string };

/** Single pass: substituted values are inserted literally and never re-parsed. */
function renderField(source: string, lead: Lead, sender: Sender): Rendered {
  let failure: { error: 'missing-field' | 'unknown-placeholder'; field: string } | undefined;
  const value = source.replace(PLACEHOLDER_RE, (_match, inner: string) => {
    if (failure) return '';
    const bar = inner.indexOf('|');
    const key = (bar === -1 ? inner : inner.slice(0, bar)).trim();
    const fallback = bar === -1 ? undefined : present(inner.slice(bar + 1));
    const resolved = valueFor(key, lead, sender);
    if (!resolved.known) {
      failure = { error: 'unknown-placeholder', field: key };
      return '';
    }
    const result = resolved.value ?? fallback;
    if (result === undefined) {
      failure = { error: 'missing-field', field: key };
      return '';
    }
    return result;
  });
  return failure ?? { value };
}

/**
 * Renders subject and body. Never returns text containing `{` or `}`: a stray brace in the
 * template, in a fallback or inside a lead value yields `residual-brace` instead.
 */
export function renderTemplate(t: Pick<Template, 'subject' | 'body'>, lead: Lead, sender: Sender): RenderResult {
  const subject = renderField(t.subject, lead, sender);
  if ('error' in subject) return subject;
  const text = renderField(t.body, lead, sender);
  if ('error' in text) return text;
  if (/[{}]/.test(subject.value) || /[{}]/.test(text.value)) return { error: 'residual-brace' };
  return { subject: subject.value, text: text.value };
}

/** Built-in visible opt-out lines. Other languages are produced by the AI and stored per space. */
export const BUILTIN_OPT_OUT: Record<string, string> = {
  it: 'Se non desidera ricevere altre comunicazioni, risponda a questa email scrivendo «disiscrivimi».',
  en: 'If you would rather not hear from us again, just reply with «unsubscribe».',
};

/** Appends the opt-out line after the body, separated by a blank line (text and HTML share it). */
export function appendOptOut(text: string, line: string): string {
  return `${text.trimEnd()}

${line.trim()}`;
}
