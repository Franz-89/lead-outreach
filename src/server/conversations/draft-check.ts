import { contentProblem } from '../ai/template-gen.js';
import { keywordHit } from './keywords.js';

export const MAX_DRAFT_WORDS = 250;
/** A reply with at least this many words (or a question mark) is more than a bare "thanks". */
export const MIN_SUBSTANTIVE_WORDS = 15;

/** Why an AI draft must not be sent without a person, or null when it is safe for auto mode. */
export function draftProblem(draft: string, keywords: readonly string[]): string | null {
  if (draft.trim().split(/\s+/).length > MAX_DRAFT_WORDS) return 'draft too long';
  const content = contentProblem(draft);
  if (content) return content;
  if (keywordHit(draft, keywords)) return 'safety keyword in draft';
  return null;
}

/** The lead's own text asks something or says enough to deserve an answer. */
export function isSubstantive(replyText: string): boolean {
  return replyText.includes('?') || replyText.trim().split(/\s+/).filter(Boolean).length >= MIN_SUBSTANTIVE_WORDS;
}
