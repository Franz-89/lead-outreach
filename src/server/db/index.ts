import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../config/paths.js';
import * as schema from './schema.js';

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

/** Runtime database file inside the per-user data directory. */
export function defaultDbFile(): string {
  return join(dataDir(), 'lead-outreach.sqlite');
}

/**
 * Migrations folder. Overridable with LEAD_OUTREACH_MIGRATIONS_DIR. The default
 * is <project root>/drizzle, which is three levels up from both src/server/db
 * and dist/server/db.
 */
function migrationsDir(): string {
  const override = process.env.LEAD_OUTREACH_MIGRATIONS_DIR;
  if (override) return override;
  return fileURLToPath(new URL('../../../drizzle', import.meta.url));
}

export function openDb(file: string | ':memory:'): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const sqlite = new Database(file);
  if (file !== ':memory:') sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: migrationsDir() });
  return db;
}
