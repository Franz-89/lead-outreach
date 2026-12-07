import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './fs-util.js';
import { dataDir } from './paths.js';

export const MailboxLocalSchema = z
  .object({
    address: z.string().min(1),
    displayName: z.string(),
    smtpHost: z.string().default('smtp.ionos.it'),
    smtpPort: z.number().int().positive().default(465),
    imapHost: z.string().default('imap.ionos.it'),
    imapPort: z.number().int().positive().default(993),
    /** DKIM selectors to check for this mailbox; defaults to the IONOS ones (health/ionos.ts). */
    dkimSelectors: z.array(z.string().min(1)).min(1).optional(),
    firstUseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected ISO date YYYY-MM-DD'),
  })
  .strict();

// Strict everywhere: secrets must never end up in settings.json.
export const LocalSettingsSchema = z
  .object({
    jira: z.object({ baseUrl: z.string().min(1), email: z.string().min(1) }).strict().optional(),
    ai: z.object({ provider: z.enum(['claude', 'codex']) }).strict().default({ provider: 'claude' }),
    mailboxes: z.array(MailboxLocalSchema).default([]),
    /** Spaces whose sending this PC paused by hand; the pause survives a restart. */
    pausedSpaces: z.array(z.string()).optional(),
    /** Spaces whose sending lease was handed over from the UI: never taken back without an explicit take. */
    handedOverSpaces: z.array(z.string()).optional(),
  })
  .strict();

export type MailboxLocal = z.infer<typeof MailboxLocalSchema>;
export type LocalSettings = z.infer<typeof LocalSettingsSchema>;

const settingsPath = (dir: string): string => join(dir, 'settings.json');

export function loadSettings(dir: string = dataDir()): LocalSettings {
  const file = settingsPath(dir);
  const raw: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return LocalSettingsSchema.parse(raw);
}

/** Validates, writes atomically, and returns the normalised settings. */
export function saveSettings(settings: unknown, dir: string = dataDir()): LocalSettings {
  const parsed = LocalSettingsSchema.parse(settings);
  writeFileAtomic(settingsPath(dir), JSON.stringify(parsed, null, 2));
  return parsed;
}
