import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const APP_NAME = 'lead-outreach';

/** Per-user data directory. Overridable with LEAD_OUTREACH_DATA_DIR. */
export function dataDir(): string {
  const override = process.env.LEAD_OUTREACH_DATA_DIR;
  if (override) return resolve(override);
  if (process.platform === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), APP_NAME);
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', APP_NAME);
  }
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), APP_NAME);
}
