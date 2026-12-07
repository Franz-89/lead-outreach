import { lookup, type DnsResolver } from './dns-checks.js';

export const ROLE_PREFIXES: readonly string[] = [
  'info',
  'admin',
  'noreply',
  'no-reply',
  'postmaster',
  'abuse',
  'support',
  'sales',
  'marketing',
  'hr',
  'jobs',
];

export interface RecipientOptions {
  skipRoleAddresses: boolean;
  /** Injected exclusion list lookup (e.g. unsubscribed or suppressed addresses). */
  isExcluded?: (address: string) => boolean;
}

export interface RecipientResult {
  ok: boolean;
  reason?: 'syntax' | 'no-mx' | 'role' | 'excluded';
  /** True when DNS failed transiently: the address could not be verified but is not rejected. */
  unverified?: boolean;
}

// Pragmatic: no quoted local parts, no IP literals, at least one dot in the domain.
const SYNTAX = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export async function checkRecipient(
  address: string,
  resolver: DnsResolver,
  options: RecipientOptions,
): Promise<RecipientResult> {
  const addr = address.trim();
  const at = addr.lastIndexOf('@');
  if (!SYNTAX.test(addr) || addr.length > 254 || at > 64) return { ok: false, reason: 'syntax' };
  const local = addr.slice(0, at).toLowerCase();
  const domain = addr.slice(at + 1).toLowerCase();

  if (options.skipRoleAddresses && ROLE_PREFIXES.includes(local)) return { ok: false, reason: 'role' };
  if (options.isExcluded?.(addr)) return { ok: false, reason: 'excluded' };

  const mx = await lookup(() => resolver.resolveMx(domain));
  if (mx.kind === 'error') return { ok: true, unverified: true };
  if (mx.kind === 'ok') {
    // RFC 7505 null MX: the domain explicitly accepts no mail.
    const usable = mx.value.filter((m) => m.exchange !== '' && m.exchange !== '.');
    return usable.length > 0 ? { ok: true } : { ok: false, reason: 'no-mx' };
  }
  // RFC 5321 section 5.1: without MX, the domain's A record is the implicit mail exchanger.
  const a = await lookup(() => resolver.resolve4(domain));
  if (a.kind === 'error') return { ok: true, unverified: true };
  return a.kind === 'ok' ? { ok: true } : { ok: false, reason: 'no-mx' };
}
