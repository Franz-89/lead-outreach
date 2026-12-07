import { DateTime } from 'luxon';
import Holidays from 'date-holidays';
import type { SpaceConfig } from '../jira/space-config.js';

export const SCHEDULE_ZONE = 'Europe/Rome';

type Windows = SpaceConfig['limits']['windows'];

const holidays = new Holidays('IT');
const holidaysByYear = new Map<number, Set<string>>();

function holidayDates(year: number): Set<string> {
  let set = holidaysByYear.get(year);
  if (!set) {
    set = new Set(
      holidays
        .getHolidays(year)
        .filter((h) => h.type === 'public')
        // `date` is "YYYY-MM-DD HH:mm:ss" in the holiday's local time.
        .map((h) => h.date.slice(0, 10)),
    );
    holidaysByYear.set(year, set);
  }
  return set;
}

const rome = (d: DateTime): DateTime => d.setZone(SCHEDULE_ZONE);

/** Monday to Friday, excluding Italian public holidays. */
export function isBusinessDay(d: DateTime): boolean {
  const r = rome(d);
  if (r.weekday > 5) return false;
  return !holidayDates(r.year).has(r.toISODate()!);
}

/** Moves forward by `n` business days (n >= 0), keeping the time of day. */
export function addBusinessDays(from: DateTime, n: number): DateTime {
  let cur = rome(from);
  let left = n;
  while (left > 0) {
    cur = cur.plus({ days: 1 });
    if (isBusinessDay(cur)) left -= 1;
  }
  return cur;
}

function atTime(day: DateTime, hhmm: string): DateTime {
  const [hour, minute] = hhmm.split(':').map(Number) as [number, number];
  return day.set({ hour, minute, second: 0, millisecond: 0 });
}

/** True when `now` is on a business day and inside a window (end exclusive). */
export function isInWindow(now: DateTime, windows: Windows): boolean {
  const r = rome(now);
  if (!isBusinessDay(r)) return false;
  return windows.some(([start, end]) => r >= atTime(r, start) && r < atTime(r, end));
}

/** `now` when inside a window, otherwise the start of the next window on a business day. */
export function nextWindowStart(now: DateTime, windows: Windows): DateTime {
  const r = rome(now);
  if (isInWindow(r, windows)) return r;
  const starts = windows.map(([start]) => start).sort();
  // Windows exist on at most 366 days ahead of any business-day gap; bound the search anyway.
  for (let i = 0; i < 400; i++) {
    const day = r.plus({ days: i });
    if (!isBusinessDay(day)) continue;
    for (const start of starts) {
      const candidate = atTime(day, start);
      if (candidate > r) return candidate;
    }
  }
  throw new Error('no sending window found');
}
