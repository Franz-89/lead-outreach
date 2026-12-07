import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from '../../../src/server/config/fs-util.js';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'lo-fsutil-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const eperm = () => Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });

describe('writeFileAtomic', () => {
  it('retries a rename refused with EPERM (antivirus or indexer holding the file) and succeeds', () => {
    const dir = tempDir();
    const target = join(dir, 'settings.json');
    let calls = 0;
    const rename = vi.fn((from: string, to: string) => {
      if (++calls < 3) throw eperm();
      renameSync(from, to);
    });
    const wait = vi.fn();
    writeFileAtomic(target, '{"a":1}', { rename, wait });
    expect(rename).toHaveBeenCalledTimes(3);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(readFileSync(target, 'utf8')).toBe('{"a":1}');
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });

  it('gives up after 3 retries, removes the temporary file and throws', () => {
    const dir = tempDir();
    const rename = vi.fn(() => {
      throw eperm();
    });
    expect(() => writeFileAtomic(join(dir, 'settings.json'), 'x', { rename, wait: () => undefined })).toThrow(/EPERM/);
    expect(rename).toHaveBeenCalledTimes(4);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('does not retry other errors', () => {
    const dir = tempDir();
    const rename = vi.fn(() => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    });
    expect(() => writeFileAtomic(join(dir, 'f.json'), 'x', { rename, wait: () => undefined })).toThrow(/ENOSPC/);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir)).toEqual([]);
  });
});
