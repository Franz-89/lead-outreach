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
 * Ruling: with fewer than this many sends in 7 days a bounce rate alone never
 * turns the light red (yellow at most), to avoid pausing on tiny samples.
 */
export const MIN_SAMPLE_FOR_BOUNCE_PAUSE = 20;

const HARD_CHECKS = new Set(['mx', 'spf', 'dkim']);

export function mailboxStatus(checks: Check[], bounce: BounceStats): MailboxStatus {
  const problems: string[] = [];
  let red = false;
  let yellow = false;

  for (const c of checks) {
    if (c.status === 'fail' && HARD_CHECKS.has(c.check)) {
      red = true;
      problems.push(`${c.check.toUpperCase()}: ${c.detail}`);
    }
  }

  const bigSample = bounce.sent7d >= MIN_SAMPLE_FOR_BOUNCE_PAUSE;
  const pct = `${(bounce.rate * 100).toFixed(1)}% (${bounce.bounced7d}/${bounce.sent7d})`;
  if (bounce.rate >= BOUNCE_PAUSE) {
    if (bigSample) {
      red = true;
      problems.push(`bounce rate ${pct} over 7 days`);
    } else {
      yellow = true;
      problems.push(`bounce rate ${pct} over 7 days (sample too small to pause)`);
    }
  } else if (bounce.rate >= BOUNCE_WARN) {
    yellow = true;
    problems.push(`bounce rate ${pct} over 7 days`);
  }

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
