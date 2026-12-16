import { FORMATS } from '@flarehub/shared';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { PlanId } from './zone-context';

// ---------------------------------------------------------------------------------------
// User Agent Blocking and Zone Lockdown: the two older single-purpose firewall tools. Cloudflare recommends custom
// rules for both, but existing zones still have them and the dashboard still offers them.
// ---------------------------------------------------------------------------------------

export const UA_RULES_PATH = '/firewall/ua_rules';
export const LOCKDOWNS_PATH = '/firewall/lockdowns';

/** The four actions the dashboard offers for a user agent rule. */
export const UA_RULE_MODES = ['block', 'managed_challenge', 'js_challenge', 'challenge'] as const;

/** Rules per zone ("Availability"): User Agent Blocking is on every plan, Zone Lockdown only on paid plans. */
export const UA_RULE_LIMITS: Record<PlanId, number> = { free: 10, pro: 50, business: 250, enterprise: 1000 };
export const LOCKDOWN_LIMITS: Record<PlanId, number> = { free: 0, pro: 3, business: 10, enterprise: 200 };

const Description = z.string().trim().max(1024);

export const UaRuleInputSchema = z.object({
  mode: z.enum(UA_RULE_MODES),
  /** Matched exactly; wildcards are not supported. */
  userAgent: z.string().trim().min(1).max(1024).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'User agent contains control characters'),
  description: Description.default(''),
  paused: z.boolean().default(false),
}).strict();
export type UaRuleInput = z.infer<typeof UaRuleInputSchema>;

export interface UaRuleView {
  id: string;
  mode: string;
  userAgent: string;
  description: string;
  paused: boolean;
}

const str = (value: unknown) => (typeof value === 'string' ? value : null);

export function serializeUaRule(raw: unknown): UaRuleView | null {
  if (!raw || typeof raw !== 'object') return null;
  const rule = raw as Record<string, unknown>;
  const id = str(rule.id);
  if (!id) return null;
  const configuration = (rule.configuration && typeof rule.configuration === 'object' ? rule.configuration : {}) as Record<string, unknown>;
  return {
    id,
    mode: str(rule.mode) ?? 'unknown',
    userAgent: str(configuration.value) ?? '',
    description: str(rule.description) ?? '',
    paused: rule.paused === true,
  };
}

/** What Cloudflare takes: `PUT` needs the id in the body as well. */
export function uaRuleBody(input: UaRuleInput, id?: string) {
  return {
    ...(id ? { id } : {}),
    mode: input.mode,
    configuration: { target: 'ua', value: input.userAgent },
    description: input.description,
    paused: input.paused,
  };
}

// ---- Zone Lockdown ----------------------------------------------------------------------

/** One allowed address: an IPv4 or IPv6 address, or an IPv4 /16 or /24 range (IPv6 /32, /48, /64 as for IP access rules). */
export function lockdownAddress(value: string): { target: 'ip' | 'ip_range'; value: string } | null {
  const trimmed = value.trim();
  if (isIP(trimmed) && !trimmed.includes('%')) return { target: 'ip', value: trimmed };
  const [address, prefix, extra] = trimmed.split('/');
  if (!address || !prefix || extra !== undefined || address.includes('%')) return null;
  const family = isIP(address);
  if ((family === 4 && ['16', '24'].includes(prefix)) || (family === 6 && ['32', '48', '64'].includes(prefix))) return { target: 'ip_range', value: trimmed };
  return null;
}

/**
 * A URL pattern as Cloudflare stores it: no scheme, lower-case host, `*` wildcards allowed. The host must be the zone
 * or one of its subdomains (a leading `*.` counts), so a rule never names a host the zone cannot serve.
 */
export function lockdownUrl(raw: string, zoneName: string): string | null {
  const value = raw.trim().replace(/^https?:\/\//i, '');
  if (!value || value.length > 2048 || /\s|[\u0000-\u001f\u007f]/.test(value)) return null;
  const slash = value.indexOf('/');
  const host = (slash < 0 ? value : value.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? '' : value.slice(slash);
  const zone = zoneName.toLowerCase();
  const bare = host.replace(/^\*\./, '');
  const inZone = host === zone || host.endsWith('.' + zone) || bare === zone;
  if (!inZone || !FORMATS.urlPatternHost.test(host)) return null;
  return host + path;
}

export function lockdownInputSchema(zoneName: string) {
  return z.object({
    description: Description.default(''),
    urls: z.array(z.string().max(2048)).min(1).max(100).transform((urls, ctx) => {
      const out: string[] = [];
      for (const url of urls) {
        const normalized = lockdownUrl(url, zoneName);
        if (!normalized) {
          ctx.addIssue({ code: 'custom', message: `Not a URL on ${zoneName}: ${url.slice(0, 120)}` });
          return z.NEVER;
        }
        if (!out.includes(normalized)) out.push(normalized);
      }
      return out;
    }),
    addresses: z.array(z.string().max(64)).min(1).max(500).transform((values, ctx) => {
      const out: Array<{ target: 'ip' | 'ip_range'; value: string }> = [];
      for (const value of values) {
        const parsed = lockdownAddress(value);
        if (!parsed) {
          ctx.addIssue({ code: 'custom', message: `Not an IP address or allowed range: ${value.slice(0, 64)}` });
          return z.NEVER;
        }
        if (!out.some((entry) => entry.value === parsed.value)) out.push(parsed);
      }
      return out;
    }),
    priority: z.number().int().min(0).max(1_000_000).nullable().default(null),
    paused: z.boolean().default(false),
  }).strict();
}
export type LockdownInput = z.output<ReturnType<typeof lockdownInputSchema>>;

export interface LockdownView {
  id: string;
  description: string;
  urls: string[];
  addresses: string[];
  priority: number | null;
  paused: boolean;
  createdOn: string | null;
  modifiedOn: string | null;
}

export function serializeLockdown(raw: unknown): LockdownView | null {
  if (!raw || typeof raw !== 'object') return null;
  const rule = raw as Record<string, unknown>;
  const id = str(rule.id);
  if (!id) return null;
  const configurations = Array.isArray(rule.configurations) ? rule.configurations : [];
  return {
    id,
    description: str(rule.description) ?? '',
    urls: Array.isArray(rule.urls) ? rule.urls.filter((url): url is string => typeof url === 'string') : [],
    addresses: configurations.map((entry) => str((entry as Record<string, unknown> | null)?.value)).filter((value): value is string => Boolean(value)),
    priority: typeof rule.priority === 'number' ? rule.priority : null,
    paused: rule.paused === true,
    createdOn: str(rule.created_on),
    modifiedOn: str(rule.modified_on),
  };
}

export function lockdownBody(input: LockdownInput) {
  return {
    description: input.description,
    urls: input.urls,
    configurations: input.addresses,
    paused: input.paused,
    ...(input.priority !== null ? { priority: input.priority } : {}),
  };
}
