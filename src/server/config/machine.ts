import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './fs-util.js';
import { dataDir } from './paths.js';

export interface Machine {
  id: string;
  name: string;
}

const MachineFile = z.object({ id: z.string().uuid() });

/**
 * Stable per-PC identity: UUID created on first call (file absent), persisted in machine.json.
 * An existing but invalid file throws and is left untouched: silently changing the id
 * could orphan this PC's own sending lease.
 */
export function getMachine(dir: string = dataDir()): Machine {
  const file = join(dir, 'machine.json');
  if (existsSync(file)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Invalid machine identity file ${file}: not valid JSON`, { cause: err });
    }
    const parsed = MachineFile.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Invalid machine identity file ${file}: expected { "id": <uuid> }`);
    }
    return { id: parsed.data.id, name: hostname() };
  }
  const id = randomUUID();
  writeFileAtomic(file, JSON.stringify({ id }, null, 2));
  return { id, name: hostname() };
}
