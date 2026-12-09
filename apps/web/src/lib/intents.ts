/**
 * Intent parsing for the command palette and quick-add fields: the user types what they want in their own
 * words ("203.0.113.10", "a www 203.0.113.10 proxied", "purge shop.example") and gets the matching action
 * instead of having to find the page that hosts it.
 */
import type { Zone } from './api';

export const DNS_QUICK_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS'] as const;

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z]{2,63}\.?$/i;

export function isIpv4(value: string) {
  return IPV4.test(value);
}

export function isIpv6(value: string) {
  return value.includes(':') && /^[0-9a-f:.]{2,45}$/i.test(value) && value.split(':').length >= 3;
}

export function isIp(value: string) {
  return isIpv4(value) || isIpv6(value);
}

export function isHostname(value: string) {
  return HOSTNAME.test(value);
}

/** The record type a bare value implies: an address → A / AAAA, a hostname → CNAME, anything else → TXT. */
export function inferRecordType(content: string): string | undefined {
  const value = content.trim();
  if (!value) return undefined;
  if (isIpv4(value)) return 'A';
  if (isIpv6(value)) return 'AAAA';
  if (/^("?v=(spf1|DKIM1|DMARC1)\b|"|[a-z0-9-]+=)/i.test(value)) return 'TXT';
  if (isHostname(value)) return 'CNAME';
  return undefined;
}

export type QuickRecord = { type: string; name: string; content: string; proxied: boolean; ttl: number; priority?: number };

const FLAG_PROXIED = /^(proxied|proxy|orange|代理|橙云)$/i;
const FLAG_DNS_ONLY = /^(dns-?only|grey|gray|仅dns|灰云)$/i;

/**
 * Parses one line of "type name content [flags]" — the order every DNS admin already writes records in.
 * The type may be left out when the content makes it obvious. Returns null when the text is not a record.
 *
 *   a www 203.0.113.10 proxied      MX @ 10 mail.example.net      www 203.0.113.10      txt _dmarc "v=DMARC1; p=none"
 */
export function parseQuickRecord(text: string): QuickRecord | null {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;
  let proxied = false;
  let ttl = 1;
  // Trailing flags.
  for (;;) {
    const last = tokens[tokens.length - 1]!;
    const ttlMatch = /^ttl[=:]?(\d+)$/i.exec(last);
    if (FLAG_PROXIED.test(last)) proxied = true;
    else if (FLAG_DNS_ONLY.test(last)) proxied = false;
    else if (ttlMatch) ttl = Number(ttlMatch[1]);
    else break;
    tokens.pop();
    if (tokens.length < 2) return null;
  }
  const explicit = (DNS_QUICK_TYPES as readonly string[]).includes(tokens[0]!.toUpperCase()) ? tokens.shift()!.toUpperCase() : undefined;
  if (tokens.length < 2) return null;
  const name = tokens.shift()!;
  if (!/^(@|\*|[a-z0-9_*]([a-z0-9_.*-]*[a-z0-9_])?\.?)$/i.test(name)) return null;
  let priority: number | undefined;
  if ((explicit === 'MX') && tokens.length >= 2 && /^\d{1,5}$/.test(tokens[0]!)) priority = Number(tokens.shift());
  const content = tokens.join(' ');
  const type = explicit ?? inferRecordType(content);
  if (!type || !content) return null;
  // Without an explicit type only unambiguous shapes count, so ordinary search text is never taken for a record.
  if (!explicit && !(type === 'A' || type === 'AAAA' || (type === 'CNAME' && tokens.length === 1))) return null;
  if ((type === 'A' && !isIpv4(content)) || (type === 'AAAA' && !isIpv6(content))) return null;
  if (type === 'MX' && priority === undefined) priority = 10;
  return { type, name, content, proxied: proxied && ['A', 'AAAA', 'CNAME'].includes(type), ttl, priority };
}

/** A record as a compact JSON tuple, carried in the URL so an intent typed in the palette survives navigation. */
export function encodeQuickRecord(record: QuickRecord) {
  return JSON.stringify([record.type, record.name, record.content, record.proxied ? 1 : 0, record.ttl, record.priority ?? null]);
}

export function decodeQuickRecord(value: string | undefined): QuickRecord | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string' || typeof parsed[2] !== 'string') return null;
    return {
      type: parsed[0].toUpperCase().slice(0, 10), name: parsed[1].slice(0, 255), content: parsed[2].slice(0, 4096), proxied: parsed[3] === 1,
      ttl: typeof parsed[4] === 'number' && parsed[4] > 0 ? parsed[4] : 1,
      priority: typeof parsed[5] === 'number' ? parsed[5] : undefined,
    };
  } catch {
    return null;
  }
}

/** The zone a fully-qualified name belongs to (longest suffix match). */
export function zoneForHostname(hostname: string, zones: readonly Zone[]): Zone | undefined {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  return zones
    .filter((zone) => name === zone.name.toLowerCase() || name.endsWith('.' + zone.name.toLowerCase()))
    .sort((a, b) => b.name.length - a.name.length)[0];
}

const VERBS: Array<{ kind: 'purge' | 'terraform' | 'snapshots' | 'analytics' | 'rules' | 'ssl' | 'dns' | 'settings'; words: RegExp }> = [
  { kind: 'purge', words: /^(purge|清缓存|清除缓存|刷新缓存)$/i },
  { kind: 'terraform', words: /^(tf|terraform|导出)$/i },
  { kind: 'snapshots', words: /^(snapshots?|rollback|快照|回滚)$/i },
  { kind: 'analytics', words: /^(analytics|stats|流量|分析)$/i },
  { kind: 'rules', words: /^(rules?|waf|规则)$/i },
  { kind: 'ssl', words: /^(ssl|tls|证书)$/i },
  { kind: 'dns', words: /^(dns|记录|解析)$/i },
  { kind: 'settings', words: /^(settings?|设置)$/i },
];

export type ZoneVerb = (typeof VERBS)[number]['kind'];

export type Intent =
  /** Find every record that points at a value, across all accounts. */
  | { kind: 'reverse'; value: string }
  /** Create a DNS record in `zone` (from an absolute name, else the zone the user is looking at). */
  | { kind: 'record'; record: QuickRecord; zone: Zone }
  /** Open a zone on a specific tab ("purge shop.example", "shop.example ssl"). */
  | { kind: 'zone'; zone: Zone; verb: ZoneVerb }
  /** A hostname inside a known zone: open that zone's DNS filtered to it. */
  | { kind: 'host'; zone: Zone; hostname: string };

/**
 * What the typed text asks for. `contextZone` is the zone of the page the user is on: a relative record name
 * ("a www 203.0.113.10") is created there.
 */
export function parseIntents(text: string, zones: readonly Zone[], contextZone?: Zone): Intent[] {
  const input = text.trim();
  if (!input) return [];
  const intents: Intent[] = [];

  const record = parseQuickRecord(input);
  if (record) {
    const absolute = zoneForHostname(record.name, zones);
    const zone = absolute ?? contextZone;
    if (zone) intents.push({ kind: 'record', record, zone });
  }

  const words = input.split(/\s+/);
  if (words.length === 2) {
    for (const [verbWord, zoneWord] of [[words[0]!, words[1]!], [words[1]!, words[0]!]] as const) {
      const verb = VERBS.find((item) => item.words.test(verbWord));
      const zone = verb && zones.find((item) => item.name.toLowerCase() === zoneWord.toLowerCase());
      if (verb && zone) { intents.push({ kind: 'zone', zone, verb: verb.kind }); break; }
    }
  }
  if (words.length === 1 && contextZone) {
    const verb = VERBS.find((item) => item.words.test(input));
    if (verb) intents.push({ kind: 'zone', zone: contextZone, verb: verb.kind });
  }

  if (words.length === 1) {
    if (isIp(input)) intents.push({ kind: 'reverse', value: input });
    else if (isHostname(input)) {
      const zone = zoneForHostname(input, zones);
      if (zone && zone.name.toLowerCase() !== input.toLowerCase().replace(/\.$/, '')) intents.push({ kind: 'host', zone, hostname: input.replace(/\.$/, '') });
      intents.push({ kind: 'reverse', value: input.replace(/\.$/, '') });
    }
  }
  return intents;
}
