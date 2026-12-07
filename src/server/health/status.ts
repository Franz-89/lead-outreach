import type { BounceStats } from './bounce-rate.js';
import type { Check } from './dns-checks.js';

export interface MailboxStatus {
  light: 'green' | 'yellow' | 'red';
  blocked: boolean;
  problems: string[];
}

/** Rates are compared with >= against these (3/100 is red, 2/100 is yellow). */
export const BOUNCE_WARN = 0.02;
export const BOUNCE_PAUSE = 0.03;
/**
 * Ruling: with fewer than this many sends in 7 days a bounce rate alone does not
 * turn the light red (yellow at most), to avoid pausing on tiny samples, unless
 * there were at least MIN_BOUNCES_FOR_BOUNCE_PAUSE bounces.
 */
export const MIN_SAMPLE_FOR_BOUNCE_PAUSE = 20;
/** This many bounces in 7 days pause the mailbox even on a smaller sample (a fragile new mailbox). */
export const MIN_BOUNCES_FOR_BOUNCE_PAUSE = 3;

/** Checks that must have passed before a mailbox may send (spec section 14 preflight). */
export const HARD_CHECKS: readonly string[] = ['mx', 'spf', 'dkim', 'smtp'];

export interface BounceVerdict {
  level: 'ok' | 'warn' | 'pause';
  problem?: string;
}

export function bounceVerdict(bounce: BounceStats): BounceVerdict {
  const pct = `${(bounce.rate * 100).toFixed(1)}% (${bounce.bounced7d}/${bounce.sent7d})`;
  if (bounce.rate >= BOUNCE_PAUSE) {
    if (bounce.sent7d >= MIN_SAMPLE_FOR_BOUNCE_PAUSE || bounce.bounced7d >= MIN_BOUNCES_FOR_BOUNCE_PAUSE) {
      return { level: 'pause', problem: `bounce rate ${pct} over 7 days` };
    }
    return { level: 'warn', problem: `bounce rate ${pct} over 7 days (sample too small to pause)` };
  }
  if (bounce.rate >= BOUNCE_WARN) return { level: 'warn', problem: `bounce rate ${pct} over 7 days` };
  return { level: 'ok' };
}

/**
 * Fail-closed: a hard check (mx/spf/dkim/smtp) that is missing or only `unknown`
 * has not passed yet, so the mailbox is blocked. Callers that want a transient
 * `unknown` to keep an earlier verdict must resolve that before calling.
 */
export function mailboxStatus(checks: Check[], bounce: BounceStats): MailboxStatus {
  const problems: string[] = [];
  let red = false;
  let yellow = false;

  const pending: string[] = [];
  for (const name of HARD_CHECKS) {
    const c = checks.find((x) => x.check === name);
    if (c?.status === 'fail') {
      red = true;
      problems.push(`${name.toUpperCase()}: ${c.detail}`);
    } else if (!c || c.status !== 'ok') {
      pending.push(name);
    }
  }
  if (pending.length > 0) {
    red = true;
    problems.push(`preflight non ancora superato: ${pending.join(', ')}`);
  }

  const bv = bounceVerdict(bounce);
  if (bv.level === 'pause') red = true;
  else if (bv.level === 'warn') yellow = true;
  if (bv.problem) problems.push(bv.problem);

  const dmarc = checks.find((c) => c.check === 'dmarc');
  if (dmarc && (dmarc.status === 'warn' || dmarc.status === 'fail')) {
    yellow = true;
    problems.push(`DMARC: ${dmarc.detail}`);
  }

  const listed = checks.filter((c) => c.check.startsWith('dnsbl:') && c.status === 'fail');
  if (listed.length > 0) {
    // A blacklisting on top of any other problem is red; on its own it is a warning.
    if (yellow || red) red = true;
    else yellow = true;
    for (const c of listed) problems.push(`${c.check.slice('dnsbl:'.length)}: ${c.detail}`);
  }

  if (red) return { light: 'red', blocked: true, problems };
  return { light: yellow ? 'yellow' : 'green', blocked: false, problems };
}
