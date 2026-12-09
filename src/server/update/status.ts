import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

/** update-status.json, written by the launcher. Lenient on extra keys so a newer launcher never breaks the page. */
export const UpdateStatusSchema = z.object({
  current: z.string(),
  checkedAt: z.string().nullable(),
  latest: z.string().nullable(),
  state: z.enum(['idle', 'checking', 'downloading', 'installing', 'error']),
  error: z.string().nullable(),
  rejected: z.array(z.string()),
  autoUpdate: z.boolean(),
});
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

/** The status file named by `LEAD_OUTREACH_UPDATE_STATUS`; null when missing, unreadable or invalid. */
export function readUpdateStatus(file: string | undefined = process.env.LEAD_OUTREACH_UPDATE_STATUS): UpdateStatus | null {
  if (!file || !existsSync(file)) return null;
  try {
    const parsed = UpdateStatusSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
