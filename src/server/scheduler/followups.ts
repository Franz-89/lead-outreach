import type { DateTime } from 'luxon';
import type { SpaceConfig } from '../../shared/schemas.js';
import { addBusinessDays, nextWindowStart } from './calendar.js';

type Windows = SpaceConfig['limits']['windows'];

const DEFAULT_WINDOWS: Windows = [
  ['09:00', '12:00'],
  ['14:30', '17:30'],
];
const DEFAULT_FOLLOW_UP_DAYS = [4, 9];

/** Business days after the last follow-up before the sequence ends with `nessuna risposta`. */
export const CLOSE_AFTER_BUSINESS_DAYS = 5;

/**
 * When follow-up `step` is due: `followUpDays[step - 1]` business days after the previous email,
 * moved to the first window start if it falls outside every window. A missing entry falls back to
 * the last configured one (or the 4/9 defaults when none is configured).
 */
export function planFollowUp(
  lastSentAt: DateTime,
  step: 1 | 2,
  followUpDays: number[],
  windows: Windows = DEFAULT_WINDOWS,
): DateTime {
  const days = followUpDays[step - 1] ?? followUpDays.at(-1) ?? DEFAULT_FOLLOW_UP_DAYS[step - 1]!;
  return nextWindowStart(addBusinessDays(lastSentAt, days), windows);
}

/** When the sequence ends after follow-up 2 without a reply. */
export function planClose(lastSentAt: DateTime): DateTime {
  return addBusinessDays(lastSentAt, CLOSE_AFTER_BUSINESS_DAYS);
}
