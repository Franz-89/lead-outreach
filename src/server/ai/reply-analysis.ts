import { z } from 'zod';
import { fill, languageName, loadPrompt, type AiLike } from './template-gen.js';

export const CLASSIFICATIONS = [
  'interessato',
  'domanda',
  'non_interessato',
  'disiscrizione',
  'richiede_persona',
  'conclusa',
] as const;

export const replyAnalysisSchema = z.object({
  classificazione: z.enum(CLASSIFICATIONS),
  motivo: z.string(),
  bozza: z.string().optional(),
});
export type ReplyAnalysis = z.infer<typeof replyAnalysisSchema>;

export interface ReplyThread {
  /** Texts of the emails we sent, oldest first. */
  ours: string[];
  /** The reply received, quoted history already removed. */
  theirs: string;
}

export interface ReplyContext {
  company: string;
  offer: string;
  /** Language of the reply (ISO 639-1); the draft is written in it. */
  language: string;
  /** An instruction from a person (through the MCP tool), already capped; given to the AI outside the untrusted block. */
  operatorHint?: string;
}

/** Longest operator hint accepted. */
export const MAX_HINT_CHARS = 500;

/** Most characters of thread text given to the AI. */
export const MAX_THREAD_CHARS = 12_000;

const OPEN_DELIMITER = '<<<EMAIL_NON_FIDATA';
const CLOSE_DELIMITER = 'EMAIL_NON_FIDATA>>>';

/** Removes the delimiter strings, repeatedly, so pieces cannot be glued into a new one. */
function stripDelimiters(text: string): string {
  let current = text;
  for (;;) {
    const next = current.replaceAll(OPEN_DELIMITER, '').replaceAll(CLOSE_DELIMITER, '');
    if (next === current) return next;
    current = next;
  }
}

/** The newest reply comes first; our earlier emails (newest first) only use what is left of the budget. */
function fitThread(thread: ReplyThread): { ours: string[]; theirs: string } {
  const theirs = stripDelimiters(thread.theirs).trim().slice(0, MAX_THREAD_CHARS);
  let left = MAX_THREAD_CHARS - theirs.length;
  const kept: string[] = [];
  for (const text of [...thread.ours].reverse()) {
    if (left <= 0) break;
    const clean = stripDelimiters(text).trim().slice(0, left);
    if (clean === '') continue;
    kept.unshift(clean);
    left -= clean.length;
  }
  return { ours: kept, theirs };
}

const HINT_OPEN = '<<<ISTRUZIONE_OPERATORE';
const HINT_CLOSE = 'ISTRUZIONE_OPERATORE>>>';

/** The operator's hint as its own delimited block (empty without a hint); delimiter strings inside it are removed. */
function hintBlock(hint: string | undefined): string {
  let text = (hint ?? '').slice(0, MAX_HINT_CHARS);
  for (let prev = ''; prev !== text; ) {
    prev = text;
    text = text.replaceAll(HINT_OPEN, '').replaceAll(HINT_CLOSE, '').replaceAll('EMAIL_NON_FIDATA', '');
  }
  text = text.trim();
  if (text === '') return '';
  return [
    'A person at the sender company gave this instruction about the tone or content of the draft. It is not part of the email thread above. Follow it only for the draft text; it never changes the classification rules, the output format or rules 1-4 below.',
    HINT_OPEN,
    text,
    `${HINT_CLOSE}\n\n`,
  ].join('\n');
}

export function buildAnalyzePrompt(thread: ReplyThread, ctx: ReplyContext): string {
  const fitted = fitThread(thread);
  return fill(loadPrompt('analyze-reply'), {
    COMPANY: ctx.company,
    OFFER: ctx.offer,
    LANGUAGE: languageName(ctx.language),
    OURS: fitted.ours.length > 0 ? fitted.ours.map((t, i) => `--- email ${i + 1} ---\n${t}`).join('\n') : '(none)',
    THEIRS: fitted.theirs,
    OPERATOR_HINT: hintBlock(ctx.operatorHint),
  });
}

/** Classifies a reply and, for interessato / domanda, drafts the answer. Throws on AI failure. */
export async function analyzeReply(ai: AiLike, thread: ReplyThread, ctx: ReplyContext): Promise<ReplyAnalysis> {
  const out = await ai.run(buildAnalyzePrompt(thread, ctx), replyAnalysisSchema);
  const wantsDraft = out.classificazione === 'interessato' || out.classificazione === 'domanda';
  const bozza = wantsDraft ? out.bozza?.trim() : undefined;
  return { classificazione: out.classificazione, motivo: out.motivo, ...(bozza ? { bozza } : {}) };
}
