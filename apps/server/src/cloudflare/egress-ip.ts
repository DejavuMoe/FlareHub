import { isIPv4, isIPv6 } from 'node:net';
import type { FetchLike } from './client';

/**
 * Detects the server's public egress IPv4/IPv6 so operators can whitelist it on Cloudflare
 * API tokens (Client IP Address Filtering). Each family is probed against several plain-text
 * echo services with a short timeout; failures degrade to `null` instead of erroring.
 */

const PROBE_TIMEOUT_MS = 3_000;
const CACHE_TTL_MS = 5 * 60 * 1000;

const DEFAULT_PROBES = {
  ipv4: ['https://api.ipify.org', 'https://ipv4.icanhazip.com', 'https://v4.ident.me'],
  ipv6: ['https://api6.ipify.org', 'https://ipv6.icanhazip.com', 'https://v6.ident.me'],
};

export interface EgressIpResult {
  ipv4: string | null;
  ipv6: string | null;
  checkedAt: number;
  cached: boolean;
}

export interface DetectEgressIpOptions {
  fetchImpl?: FetchLike;
  probes?: { ipv4?: string[]; ipv6?: string[] };
  timeoutMs?: number;
  /** Bypass the in-memory cache. */
  force?: boolean;
}

let cache: { value: Omit<EgressIpResult, 'cached'>; expiresAt: number } | null = null;

export function clearEgressIpCache(): void {
  cache = null;
}

function parseProbeEnv(name: string): string[] | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

async function probeFamily(
  urls: string[],
  validate: (ip: string) => boolean,
  fetchImpl: FetchLike,
  timeoutMs: number
): Promise<string | null> {
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: 'text/plain' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const ip = (await res.text()).trim();
      if (validate(ip)) return ip;
    } catch {
      // timeout / no route for this family — try the next probe
    }
  }
  return null;
}

export async function detectServerEgressIp(opts: DetectEgressIpOptions = {}): Promise<EgressIpResult> {
  const now = Date.now();
  if (!opts.force && cache && cache.expiresAt > now) {
    return { ...cache.value, cached: true };
  }

  const fetchImpl: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const v4Probes = opts.probes?.ipv4 ?? parseProbeEnv('FLAREHUB_EGRESS_IPV4_PROBES') ?? DEFAULT_PROBES.ipv4;
  const v6Probes = opts.probes?.ipv6 ?? parseProbeEnv('FLAREHUB_EGRESS_IPV6_PROBES') ?? DEFAULT_PROBES.ipv6;

  const [ipv4, ipv6] = await Promise.all([
    probeFamily(v4Probes, isIPv4, fetchImpl, timeoutMs),
    probeFamily(v6Probes, isIPv6, fetchImpl, timeoutMs),
  ]);

  const value = { ipv4, ipv6, checkedAt: now };
  // Cache successful detections for the full TTL; retry sooner when nothing was found.
  const ttl = ipv4 || ipv6 ? CACHE_TTL_MS : 30_000;
  cache = { value, expiresAt: now + ttl };
  return { ...value, cached: false };
}
