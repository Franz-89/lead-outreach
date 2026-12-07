import { randomBytes } from 'node:crypto';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** `t_` + 10 random base32 chars. */
export function newTemplateId(): string {
  let random = '';
  // 256 is a multiple of 32, so the modulo introduces no bias.
  for (const b of randomBytes(10)) random += ALPHABET[b % 32];
  return `t_${random}`;
}
