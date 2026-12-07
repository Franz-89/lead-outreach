import { randomBytes } from 'node:crypto';
import { z } from 'zod';

export const TEMPLATE_KINDS = ['first', 'followup1', 'followup2'] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const templateSchema = z.object({
  id: z.string().regex(/^t_[a-z2-7]{10}$/),
  spaceKey: z.string().min(1),
  language: z.string().regex(/^[a-z]{2}$/),
  kind: z.enum(TEMPLATE_KINDS),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(3000),
  createdAt: z.string().min(1),
  disabled: z.boolean().optional(),
});
export type Template = z.infer<typeof templateSchema>;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** `t_` + 10 random base32 chars. */
export function newTemplateId(): string {
  let random = '';
  // 256 is a multiple of 32, so the modulo introduces no bias.
  for (const b of randomBytes(10)) random += ALPHABET[b % 32];
  return `t_${random}`;
}
