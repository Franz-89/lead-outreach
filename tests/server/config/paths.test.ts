import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dataDir } from '../../../src/server/config/paths.js';

const original = process.env.LEAD_OUTREACH_DATA_DIR;
afterEach(() => {
  if (original === undefined) delete process.env.LEAD_OUTREACH_DATA_DIR;
  else process.env.LEAD_OUTREACH_DATA_DIR = original;
});

describe('dataDir', () => {
  it('honours LEAD_OUTREACH_DATA_DIR', () => {
    process.env.LEAD_OUTREACH_DATA_DIR = '/some/where';
    expect(dataDir()).toBe(resolve('/some/where'));
  });
  it('defaults to a lead-outreach folder', () => {
    delete process.env.LEAD_OUTREACH_DATA_DIR;
    expect(dataDir()).toMatch(/lead-outreach$/);
  });
});
