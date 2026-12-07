import { randomBytes } from 'node:crypto';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const OUR_ID = /^<lo\.[a-z2-7]{26}@[^>\s]+>$/;

/** `<lo.{26 base32 chars}@{domain}>`; the domain is lowercased. */
export function newMessageId(domain: string): string {
  const bytes = randomBytes(26);
  let random = '';
  // 256 is a multiple of 32, so the modulo introduces no bias.
  for (const b of bytes) random += ALPHABET[b % 32];
  return `<lo.${random}@${domain.toLowerCase()}>`;
}

export function isOurMessageId(id: string): boolean {
  return OUR_ID.test(id);
}
