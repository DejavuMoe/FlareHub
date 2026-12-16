import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { config } from '../config';

/** Eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
  let text = address.split('%')[0]!; // zone id
  // A dotted IPv4 tail (::ffff:10.0.0.1) is two groups.
  const tail = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(2).map(Number) as [number, number, number, number];
    text = `${tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest].map((part) => parseInt(part, 16));
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

function publicV4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return false; // "this network", private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT, also used by Tailscale
  if (a === 169 && b === 254) return false; // link-local, where cloud metadata services live
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  return a < 224; // multicast and reserved
}

/**
 * Whether an address is on the public internet. Everything a server can reach that an outsider cannot is refused:
 * loopback, private and link-local ranges, carrier-grade NAT, and their IPv6 counterparts and IPv4-mapped forms.
 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return publicV4(a, b);
  }
  if (family !== 6) return false;
  const groups = ipv6Groups(address);
  if (!groups) return false;
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = groups as [number, number, number, number, number, number, number, number];
  const embedsV4 = first === 0 && second === 0 && third === 0 && fourth === 0 && fifth === 0 && (sixth === 0xffff || sixth === 0);
  if (embedsV4) {
    if (sixth === 0 && seventh === 0 && eighth <= 1) return false; // :: and ::1
    return publicV4(seventh >> 8, seventh & 0xff);
  }
  if (first === 0x64 && second === 0xff9b) return publicV4(seventh >> 8, seventh & 0xff); // NAT64
  if ((first & 0xfe00) === 0xfc00) return false; // unique local
  if ((first & 0xffc0) === 0xfe80) return false; // link-local
  return (first & 0xff00) !== 0xff00; // multicast
}

const RESOLVE_TIMEOUT_MS = 3000;

type Resolver = (hostname: string) => Promise<string[]>;
const systemResolver: Resolver = async (hostname) => (await lookup(hostname, { all: true })).map((entry) => entry.address);
let resolver = systemResolver;

/** Test hook: replace DNS resolution (call without arguments to restore). */
export function setWebhookResolver(custom?: Resolver): void {
  resolver = custom ?? systemResolver;
}

export class PrivateDestinationError extends Error {
  constructor(hostname: string) {
    super(`Refusing to send to ${hostname}: it is not a public internet address`);
  }
}

/**
 * Throws unless every address the URL's host resolves to is public. A webhook URL is typed in by an administrator,
 * but the request is made by the server, from inside the network: without this check a channel pointed at
 * `https://169.254.169.254/` or an internal admin panel turns FlareHub into a way to reach them.
 *
 * The check and the request resolve the name separately, so a host that changes its answer in between is not
 * caught here; HTTPS certificate validation and `redirect: 'error'` on the request are what stand in its way.
 *
 * `FLAREHUB_WEBHOOK_ALLOW_PRIVATE=true` turns the check off for installs whose receiver lives on the LAN.
 */
export async function assertPublicDestination(url: string): Promise<void> {
  if (config.webhookAllowPrivate) return;
  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
  // A resolver that does not answer must not hold up whatever is waiting for the notification.
  const addresses = isIP(hostname) ? [hostname] : await Promise.race([
    resolver(hostname),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Could not resolve ${hostname}`)), RESOLVE_TIMEOUT_MS).unref?.()),
  ]);
  if (!addresses.length || !addresses.every(isPublicAddress)) throw new PrivateDestinationError(hostname);
}
