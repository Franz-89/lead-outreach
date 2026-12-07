import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { limitsSchema } from '../../../src/server/jira/space-config.js';
import { canSendNow, dailyAllowance, ionosHourlyCap, randomGapSec } from '../../../src/server/scheduler/limits.js';

const limits = limitsSchema.parse({});
const first = '2026-01-01';
const day = (n: number) => DateTime.fromISO(first, { zone: 'Europe/Rome' }).plus({ days: n }).set({ hour: 10 });

describe('dailyAllowance', () => {
  it('follows the warm-up ramp', () => {
    expect(dailyAllowance(first, day(0), limits)).toBe(5);
    expect(dailyAllowance(first, day(7), limits)).toBe(8);
    expect(dailyAllowance(first, day(28), limits)).toBe(20);
    expect(dailyAllowance(first, day(200), limits)).toBe(20);
  });
  it('applies the hard cap', () => {
    expect(dailyAllowance(first, day(200), limitsSchema.parse({ dailyCap: 50 }))).toBe(40);
  });
  it('treats a first use date in the future as week 0', () => {
    expect(dailyAllowance(first, day(-3), limits)).toBe(5);
  });
});

describe('ionosHourlyCap', () => {
  it('maps mailbox age to the hourly cap', () => {
    expect(ionosHourlyCap(first, day(0))).toBe(50);
    expect(ionosHourlyCap(first, day(7))).toBe(50);
    expect(ionosHourlyCap(first, day(10))).toBe(100);
    expect(ionosHourlyCap(first, day(14))).toBe(100);
    expect(ionosHourlyCap(first, day(20))).toBe(400);
    expect(ionosHourlyCap(first, day(30))).toBe(400);
    expect(ionosHourlyCap(first, day(31))).toBe(500);
  });
});

describe('canSendNow', () => {
  const now = DateTime.fromISO('2026-02-02T10:00:00', { zone: 'Europe/Rome' });
  const base = { sentToday: 0, sentLastHour: 0, requiredGapSec: 120 };
  it('allows sending when nothing blocks', () => {
    expect(canSendNow(base, 5, 50, now)).toBe(true);
    expect(canSendNow({ ...base, lastSentAt: now.minus({ seconds: 120 }) }, 5, 50, now)).toBe(true);
  });
  it('blocks when the last send is too recent', () => {
    expect(canSendNow({ ...base, lastSentAt: now.minus({ seconds: 60 }) }, 5, 50, now)).toBe(false);
  });
  it('blocks at the daily allowance or hourly cap', () => {
    expect(canSendNow({ ...base, sentToday: 5 }, 5, 50, now)).toBe(false);
    expect(canSendNow({ ...base, sentLastHour: 50 }, 5, 50, now)).toBe(false);
  });
});

describe('randomGapSec', () => {
  it('stays within the range', () => {
    expect(randomGapSec([90, 420], () => 0)).toBe(90);
    expect(randomGapSec([90, 420], () => 0.999)).toBeLessThanOrEqual(420);
    expect(randomGapSec([90, 420], () => 0.999)).toBeGreaterThanOrEqual(90);
    expect(randomGapSec([90, 420], () => 1)).toBe(420);
  });
});
