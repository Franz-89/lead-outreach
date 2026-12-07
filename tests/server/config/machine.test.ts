import { hostname } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { getMachine } from '../../../src/server/config/machine.js';
import { makeTempDir } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));
function temp(): string {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

describe('getMachine', () => {
  it('returns the same id on two calls', () => {
    const dir = temp();
    expect(getMachine(dir).id).toBe(getMachine(dir).id);
  });
  it('returns a different id for a different data dir', () => {
    expect(getMachine(temp()).id).not.toBe(getMachine(temp()).id);
  });
  it('uses a UUID id and the hostname as name', () => {
    const m = getMachine(temp());
    expect(m.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(m.name).toBe(hostname());
  });
});
