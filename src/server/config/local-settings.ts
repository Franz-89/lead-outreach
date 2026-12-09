import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { EVENT_TYPES } from '../../shared/schemas.js';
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

/** A webhook URL: http or https only. */
export const webhookUrlSchema = z
  .string()
  .max(2000)
  .refine((u) => {
    try {
      return ['http:', 'https:'].includes(new URL(u).protocol);
    } catch {
      return false;
    }
  }, 'the URL must start with http:// or https://');

/** An outgoing webhook. The signing secret lives in the keyring under `secretKey`, never here. */
export const WebhookLocalSchema = z
  .object({
    id: z.string().regex(/^wh_[a-z0-9]{10}$/),
    url: webhookUrlSchema,
    /** Keyring key of the signing secret: `webhook:{id}`. */
    secretKey: z.string().min(1),
    events: z.array(z.enum(EVENT_TYPES)),
    enabled: z.boolean().default(false),
  })
  .strict();

// Strict everywhere: secrets must never end up in settings.json.
export const LocalSettingsSchema = z
  .object({
    jira: z.object({ baseUrl: z.string().min(1), email: z.string().min(1) }).strict().optional(),
    ai: z.object({ provider: z.enum(['claude', 'codex']) }).strict().default({ provider: 'claude' }),
    mailboxes: z.array(MailboxLocalSchema).default([]),
    /** Outgoing webhooks (spec 13-bis); all disabled until switched on. */
    webhooks: z.array(WebhookLocalSchema).optional(),
    /** Spaces whose sending lease was handed over from the UI: never taken back without an explicit take. */
    handedOverSpaces: z.array(z.string()).optional(),
    /** Automatic updates from GitHub releases; read by the launcher too (plain JSON). */
    autoUpdate: z.boolean().default(true),
  })
  .strict();

export type MailboxLocal = z.infer<typeof MailboxLocalSchema>;
export type WebhookLocal = z.infer<typeof WebhookLocalSchema>;
export type LocalSettings = z.infer<typeof LocalSettingsSchema>;

const settingsPath = (dir: string): string => join(dir, 'settings.json');

export function loadSettings(dir: string = dataDir()): LocalSettings {
  const file = settingsPath(dir);
  const raw: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  // Older versions kept the pause here; it now lives in the shared configuration of the space (Jira).
  if (raw !== null && typeof raw === 'object' && 'pausedSpaces' in raw) delete (raw as Record<string, unknown>).pausedSpaces;
  return LocalSettingsSchema.parse(raw);
}

/** Validates, writes atomically, and returns the normalised settings. */
export function saveSettings(settings: unknown, dir: string = dataDir()): LocalSettings {
  const parsed = LocalSettingsSchema.parse(settings);
  writeFileAtomic(settingsPath(dir), JSON.stringify(parsed, null, 2));
  return parsed;
}
