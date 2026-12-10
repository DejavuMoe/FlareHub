import dns from 'node:dns';

/**
 * Takes hostname resolution offline. The live rule probe (`POST /api/zones/:id/rulesets/probe`)
 * resolves the probed hostname with `node:dns/promises`, which has no injectable transport.
 * Demo hostnames are fictional, so every lookup is answered locally with ENOTFOUND instead of
 * asking the system resolver; the probe then reports "Live probe failed".
 *
 * `node:dns/promises` hands out the functions of `dns.promises` as they are when it is first
 * linked, so `blockDnsLookups()` has to run before any module that imports it is loaded: that
 * is why index.ts calls it and only then imports the server dynamically.
 */

/** Hostnames whose lookup was refused, oldest first. */
export const refusedLookups: string[] = [];

async function refusedLookup(hostname: string): Promise<never> {
  refusedLookups.push(String(hostname));
  if (refusedLookups.length > 200) refusedLookups.splice(0, refusedLookups.length - 200);
  console.warn(`[demo] refused DNS lookup ${String(hostname)}`);
  const error = new Error(`getaddrinfo ENOTFOUND ${String(hostname)}`) as Error & { code: string; syscall: string; hostname: string };
  error.code = 'ENOTFOUND';
  error.syscall = 'getaddrinfo';
  error.hostname = String(hostname);
  throw error;
}

export function blockDnsLookups(): void {
  (dns.promises as unknown as { lookup: unknown }).lookup = refusedLookup;
}

/** True when `node:dns/promises` really hands out the offline lookup (checked without resolving anything). */
export async function dnsLookupsOffline(): Promise<boolean> {
  const { lookup } = await import('node:dns/promises');
  return (lookup as unknown) === refusedLookup;
}
