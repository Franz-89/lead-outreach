import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { addBusinessDays, isBusinessDay, isInWindow, nextWindowStart } from '../../../src/server/scheduler/calendar.js';

const rome = (iso: string) => DateTime.fromISO(iso, { zone: 'Europe/Rome' });
const windows: [string, string][] = [
  ['09:00', '12:00'],
  ['14:30', '17:30'],
];

describe('isBusinessDay', () => {
  it('excludes Italian public holidays and weekends', () => {
    expect(isBusinessDay(rome('2026-12-25T10:00'))).toBe(false);
    expect(isBusinessDay(rome('2026-12-08T10:00'))).toBe(false);
    expect(isBusinessDay(rome('2026-12-05T10:00'))).toBe(false);
    expect(isBusinessDay(rome('2026-12-07T10:00'))).toBe(true);
  });
});

describe('addBusinessDays', () => {
  it('skips weekends and holidays', () => {
    const r = addBusinessDays(rome('2026-12-04T10:30'), 4);
    expect(r.toISO()).toBe(rome('2026-12-11T10:30').toISO());
  });
  it('returns the same instant for n = 0', () => {
    expect(addBusinessDays(rome('2026-12-04T10:30'), 0).toISO()).toBe(rome('2026-12-04T10:30').toISO());
  });
});

describe('nextWindowStart', () => {
  it('goes to the afternoon window from the lunch gap', () => {
    expect(nextWindowStart(rome('2026-12-07T12:30'), windows).toISO()).toBe(rome('2026-12-07T14:30').toISO());
  });
  it('goes to Monday morning from Friday evening', () => {
    expect(nextWindowStart(rome('2026-12-04T18:00'), windows).toISO()).toBe(rome('2026-12-07T09:00').toISO());
  });
  it('skips a holiday even inside window hours', () => {
    expect(nextWindowStart(rome('2026-12-08T10:00'), windows).toISO()).toBe(rome('2026-12-09T09:00').toISO());
  });
  it('returns now when inside a window, and treats the end as exclusive', () => {
    const inside = rome('2026-12-07T10:00');
    expect(nextWindowStart(inside, windows).toISO()).toBe(inside.toISO());
    expect(nextWindowStart(rome('2026-12-07T12:00'), windows).toISO()).toBe(rome('2026-12-07T14:30').toISO());
  });
});

describe('isInWindow', () => {
  it('is true on the first business day after the DST change', () => {
    expect(isInWindow(rome('2027-03-30T09:00'), windows)).toBe(true);
  });
  it('is false on Easter Monday and on Saturday', () => {
    expect(isInWindow(rome('2027-03-29T09:00'), windows)).toBe(false);
    expect(isInWindow(rome('2026-12-05T10:00'), windows)).toBe(false);
  });
  it('is false outside windows and at the exclusive end', () => {
    expect(isInWindow(rome('2026-12-07T12:00'), windows)).toBe(false);
    expect(isInWindow(rome('2026-12-07T13:00'), windows)).toBe(false);
  });
});
