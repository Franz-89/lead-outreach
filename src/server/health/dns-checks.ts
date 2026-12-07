import * as nodeDns from 'node:dns/promises';
import { DEFAULT_DKIM_SELECTORS, IONOS_SPF_INCLUDES } from './ionos.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'unknown';
export type CheckName = 'mx' | 'spf' | 'dkim' | 'dmarc' | 'smtp' | `dnsbl:${string}`;

export interface Check {
  check: CheckName;
  status: CheckStatus;
  detail: string;
}

export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
  resolve4(name: string): Promise<string[]>;
}

export const systemResolver: DnsResolver = {
  resolveTxt: (name) => nodeDns.resolveTxt(name),
  resolveMx: (name) => nodeDns.resolveMx(name),
  resolve4: (name) => nodeDns.resolve4(name),
};

export type Lookup<T> = { kind: 'ok'; value: T } | { kind: 'none' } | { kind: 'error'; code: string };

/**
 * Runs a DNS query. ENOTFOUND / ENODATA mean "no such record"; anything else
 * (timeouts, SERVFAIL, ...) is a transient error that callers must map to `unknown`.
 */
export async function lookup<T>(query: () => Promise<T>): Promise<Lookup<T>> {
  try {
    const value = await query();
    if (Array.isArray(value) && value.length === 0) return { kind: 'none' };
    return { kind: 'ok', value };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') return { kind: 'none' };
    return { kind: 'error', code: typeof code === 'string' ? code : 'UNKNOWN' };
  }
}

const joinTxt = (records: string[][]): string[] => records.map((chunks) => chunks.join(''));

export interface CheckDomainOptions {
  /** DKIM selectors for this mailbox; defaults to the IONOS ones. */
  dkimSelectors?: readonly string[];
}

async function checkMx(domain: string, resolver: DnsResolver): Promise<Check> {
  const r = await lookup(() => resolver.resolveMx(domain));
  if (r.kind === 'error') return { check: 'mx', status: 'unknown', detail: `MX lookup failed (${r.code})` };
  if (r.kind === 'none') return { check: 'mx', status: 'fail', detail: 'no MX record' };
  return { check: 'mx', status: 'ok', detail: r.value.map((m) => m.exchange).join(', ') };
}

async function checkSpf(domain: string, resolver: DnsResolver): Promise<Check> {
  const r = await lookup(() => resolver.resolveTxt(domain));
  if (r.kind === 'error') return { check: 'spf', status: 'unknown', detail: `SPF lookup failed (${r.code})` };
  const spf = r.kind === 'ok' ? joinTxt(r.value).filter((t) => /^v=spf1(\s|$)/i.test(t.trim())) : [];
  if (spf.length === 0) return { check: 'spf', status: 'fail', detail: 'no SPF record' };
  if (spf.length > 1) return { check: 'spf', status: 'fail', detail: 'multiple SPF records (invalid per RFC 7208)' };
  const record = spf[0]!.toLowerCase();
  const include = IONOS_SPF_INCLUDES.find((i) => record.split(/\s+/).includes(`include:${i}`));
  if (include) return { check: 'spf', status: 'ok', detail: `include:${include}` };
  return { check: 'spf', status: 'fail', detail: `SPF has no IONOS include: ${spf[0]!.trim()}` };
}

async function checkDkim(domain: string, resolver: DnsResolver, selectors: readonly string[]): Promise<Check> {
  let errored: string | undefined;
  for (const selector of selectors) {
    const r = await lookup(() => resolver.resolveTxt(`${selector}._domainkey.${domain}`));
    if (r.kind === 'error') {
      errored = r.code;
      continue;
    }
    if (r.kind === 'ok' && joinTxt(r.value).some((t) => /(^|;)\s*p=\s*\S/i.test(t))) {
      return { check: 'dkim', status: 'ok', detail: `selector ${selector}` };
    }
  }
  if (errored) return { check: 'dkim', status: 'unknown', detail: `DKIM lookup failed (${errored})` };
  return { check: 'dkim', status: 'fail', detail: `no DKIM key at selectors: ${selectors.join(', ')}` };
}

async function checkDmarc(domain: string, resolver: DnsResolver): Promise<Check> {
  const r = await lookup(() => resolver.resolveTxt(`_dmarc.${domain}`));
  if (r.kind === 'error') return { check: 'dmarc', status: 'unknown', detail: `DMARC lookup failed (${r.code})` };
  const found = r.kind === 'ok' && joinTxt(r.value).some((t) => /^v=DMARC1/i.test(t.trim()));
  return found
    ? { check: 'dmarc', status: 'ok', detail: 'DMARC record present' }
    : { check: 'dmarc', status: 'warn', detail: 'no DMARC record' };
}

export async function checkDomain(
  domain: string,
  resolver: DnsResolver,
  options: CheckDomainOptions = {},
): Promise<Check[]> {
  const selectors = options.dkimSelectors?.length ? options.dkimSelectors : DEFAULT_DKIM_SELECTORS;
  return Promise.all([
    checkMx(domain, resolver),
    checkSpf(domain, resolver),
    checkDkim(domain, resolver, selectors),
    checkDmarc(domain, resolver),
  ]);
}
