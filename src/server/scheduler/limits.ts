import { DateTime } from 'luxon';
import type { SpaceConfig } from '../jira/space-config.js';
import { SCHEDULE_ZONE } from './calendar.js';

type Limits = SpaceConfig['limits'];

/** Whole calendar days in Europe/Rome from `firstUseDate` (ISO date) to `today`; negative if in the future. */
function daysSinceFirstUse(firstUseDate: string, today: DateTime): number {
  const first = DateTime.fromISO(firstUseDate, { zone: SCHEDULE_ZONE }).startOf('day');
  const current = today.setZone(SCHEDULE_ZONE).startOf('day');
  return Math.round(current.diff(first, 'days').days);
}

/** Daily send allowance: warm-up ramp by week of use, bounded by the daily and hard caps. */
export function dailyAllowance(firstUseDate: string, today: DateTime, limits: Limits): number {
  const week = Math.max(0, Math.floor(daysSinceFirstUse(firstUseDate, today) / 7));
  return Math.min(limits.warmup[week] ?? limits.dailyCap, limits.dailyCap, limits.hardCap);
}

/** IONOS hourly cap by mailbox age: 50 (days 0-7), 100 (8-14), 400 (15-30), 500 after. */
export function ionosHourlyCap(firstUseDate: string, now: DateTime): 50 | 100 | 400 | 500 {
  const days = daysSinceFirstUse(firstUseDate, now);
  if (days <= 7) return 50;
  if (days <= 14) return 100;
  if (days <= 30) return 400;
  return 500;
}

export interface SendState {
  sentToday: number;
  sentLastHour: number;
  lastSentAt?: DateTime;
  requiredGapSec: number;
}

export function canSendNow(state: SendState, allowance: number, hourlyCap: number, now: DateTime): boolean {
  if (state.sentToday >= allowance) return false;
  if (state.sentLastHour >= hourlyCap) return false;
  if (state.lastSentAt && state.lastSentAt.plus({ seconds: state.requiredGapSec }) > now) return false;
  return true;
}

/** Random pause in seconds within [min, max], inclusive. */
export function randomGapSec(range: [number, number], rng: () => number = Math.random): number {
  const [min, max] = range;
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}
