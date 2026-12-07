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

/** Stable per-PC identity: UUID created on first call, persisted in machine.json. */
export function getMachine(dir: string = dataDir()): Machine {
  const file = join(dir, 'machine.json');
  if (existsSync(file)) {
    const parsed = MachineFile.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    if (parsed.success) return { id: parsed.data.id, name: hostname() };
  }
  const id = randomUUID();
  writeFileAtomic(file, JSON.stringify({ id }, null, 2));
  return { id, name: hostname() };
}
