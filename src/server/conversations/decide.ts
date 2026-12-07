import type { ReplyAnalysis } from '../ai/reply-analysis.js';
import type { OutreachStatus } from '../jira/leads.js';
import type { HoldReason } from './drafts.js';

export interface Decision {
  status: OutreachStatus;
  /** Reply text to save as a draft (only for interessato / domanda). */
  draft?: string;
  /** True only when the draft may be sent without a person approving it. */
  sendNow: boolean;
  /** The address must be added to the exclusion list. */
  exclude: boolean;
  /** For a draft: the safety check that stops an auto-send, whatever the mode (only a person may approve it). */
  hold?: HoldReason;
}

export interface DecideContext {
  autoMode: boolean;
  /** The reply contains one of the safety keywords (call, meeting, price, complaint, legal, ...). */
  keywordHit: boolean;
  /** The safety keyword list of the reply language is ready. */
  keywordsAvailable: boolean;
  /** The draft passed the content checks (no link, short, no spam wording, no keyword). Default true. */
  draftOk?: boolean;
  /** The reply is long enough or asks something, so it is not a bare "thanks". Default true. */
  substantive?: boolean;
}

/**
 * Deterministic decision table (spec 12.2). The AI only classifies and drafts; whether anything is sent
 * is decided here. `richiede_persona`, conclusions, refusals and failures never send. A reply that
 * mentions a call or meeting (keyword hit) never sends either, even in auto mode.
 */
export function decide(analysis: ReplyAnalysis | Error, ctx: DecideContext): Decision {
  if (analysis instanceof Error) return { status: 'richiede attenzione', sendNow: false, exclude: false };

  switch (analysis.classificazione) {
    case 'interessato':
    case 'domanda': {
      const draft = analysis.bozza?.trim();
      if (!draft) return { status: 'richiede attenzione', sendNow: false, exclude: false };
      const hold: HoldReason | undefined = ctx.keywordHit
        ? 'keyword'
        : !ctx.keywordsAvailable
          ? 'keywords-missing'
          : !(ctx.draftOk ?? true)
            ? 'draft-check'
            : !(ctx.substantive ?? true)
              ? 'not-substantive'
              : undefined;
      const sendNow = ctx.autoMode && hold === undefined;
      return { status: sendNow ? 'in conversazione' : 'da approvare', draft, sendNow, exclude: false, ...(hold ? { hold } : {}) };
    }
    case 'non_interessato':
    case 'conclusa':
      return { status: 'conclusa', sendNow: false, exclude: false };
    case 'richiede_persona':
      return { status: 'richiede attenzione', sendNow: false, exclude: false };
    case 'disiscrizione':
      return { status: 'disiscritto', sendNow: false, exclude: true };
  }
}
