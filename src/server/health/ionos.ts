/**
 * IONOS-specific DNS expectations.
 *
 * To be confirmed with IONOS support: neither list is documented authoritatively.
 */

/** SPF include targets accepted as "IONOS sends for this domain". To be confirmed with IONOS support. */
export const IONOS_SPF_INCLUDES: readonly string[] = [
  '_spf-eu.ionos.com',
  '_spf.ionos.com',
  '_spf.perfora.net',
  '_spf.kundenserver.de',
];

/** DKIM selectors tried when a mailbox does not configure its own. To be confirmed with IONOS support. */
export const DEFAULT_DKIM_SELECTORS: readonly string[] = ['s1-ionos', 's2-ionos'];
