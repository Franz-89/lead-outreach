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
}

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

export function buildAnalyzePrompt(thread: ReplyThread, ctx: ReplyContext): string {
  const fitted = fitThread(thread);
  return fill(loadPrompt('analyze-reply'), {
    COMPANY: ctx.company,
    OFFER: ctx.offer,
    LANGUAGE: languageName(ctx.language),
    OURS: fitted.ours.length > 0 ? fitted.ours.map((t, i) => `--- email ${i + 1} ---\n${t}`).join('\n') : '(none)',
    THEIRS: fitted.theirs,
  });
}

/** Classifies a reply and, for interessato / domanda, drafts the answer. Throws on AI failure. */
export async function analyzeReply(ai: AiLike, thread: ReplyThread, ctx: ReplyContext): Promise<ReplyAnalysis> {
  const out = await ai.run(buildAnalyzePrompt(thread, ctx), replyAnalysisSchema);
  const wantsDraft = out.classificazione === 'interessato' || out.classificazione === 'domanda';
  const bozza = wantsDraft ? out.bozza?.trim() : undefined;
  return { classificazione: out.classificazione, motivo: out.motivo, ...(bozza ? { bozza } : {}) };
}
