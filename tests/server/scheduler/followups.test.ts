import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { planClose, planFollowUp } from '../../../src/server/scheduler/followups.js';

const rome = (s: string) => DateTime.fromISO(s, { zone: 'Europe/Rome' });
const same = (a: DateTime, b: DateTime) => expect(a.toMillis()).toBe(b.toMillis());

describe('planFollowUp', () => {
  it('step 1: 4 business days later, already inside a window so it does not move', () => {
    // Tue 2026-12-01 -> Wed 2, Thu 3, Fri 4, Mon 7
    same(planFollowUp(rome('2026-12-01T10:00:00'), 1, [4, 9]), rome('2026-12-07T10:00:00'));
  });

  it('step 2: 9 business days, skipping the 8 December holiday', () => {
    same(planFollowUp(rome('2026-12-01T10:00:00'), 2, [4, 9]), rome('2026-12-15T10:00:00'));
  });

  it('moves to the first window start when the due time is outside every window', () => {
    // Tue 18:00 + 4 business days = Mon 7 18:00 (after the last window); Tue 8 is a holiday.
    same(planFollowUp(rome('2026-12-01T18:00:00'), 1, [4, 9]), rome('2026-12-09T09:00:00'));
    // Lunch gap: due at 13:00 -> 14:30 the same day.
    same(planFollowUp(rome('2026-12-01T13:00:00'), 1, [4, 9]), rome('2026-12-07T14:30:00'));
  });

  it('falls back to the last configured delay when the step has no entry', () => {
    same(planFollowUp(rome('2026-12-01T10:00:00'), 2, [4]), rome('2026-12-07T10:00:00'));
  });
});

describe('planClose', () => {
  it('is 5 business days after the last email', () => {
    // Mon 7 -> Wed 9 (8 holiday), Thu 10, Fri 11, Mon 14, Tue 15
    same(planClose(rome('2026-12-07T10:00:00')), rome('2026-12-15T10:00:00'));
  });
});
