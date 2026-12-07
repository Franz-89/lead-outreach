import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface WriteAtomicOptions {
  /** Injectable for tests. */
  rename?: (from: string, to: string) => void;
  /** Blocking pause between rename attempts; injectable for tests. */
  wait?: (ms: number) => void;
}

/** On Windows an antivirus or the search indexer can hold the target for a moment: the rename is refused. */
const TRANSIENT_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRIES = 3;
const RENAME_WAIT_MS = 50;

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Writes a file by creating a temp sibling and renaming it over the target. A rename refused with EPERM/EBUSY/EACCES
 * is retried 3 times; when it still fails the temp file is removed and the error is thrown.
 */
export function writeFileAtomic(path: string, content: string, opts: WriteAtomicOptions = {}): void {
  const rename = opts.rename ?? renameSync;
  const wait = opts.wait ?? sleepSync;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      rename(tmp, path);
      return;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (attempt < RENAME_RETRIES && typeof code === 'string' && TRANSIENT_RENAME.has(code)) {
        wait(RENAME_WAIT_MS * (attempt + 1));
        continue;
      }
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}
