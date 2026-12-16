import { FORMATS } from '@flarehub/shared';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { PlanId } from './zone-context';

// ---------------------------------------------------------------------------------------
// IP access rules: allow, challenge or block an IP address, CIDR range, ASN or country for one zone or for
// every zone of an account. Shared by the zone and account routes and the MCP read tool.
// ---------------------------------------------------------------------------------------

export const ACCESS_RULES_PATH = '/firewall/access_rules/rules';
export const ACCESS_RULE_MODES = ['block', 'challenge', 'managed_challenge', 'js_challenge', 'whitelist'] as const;
export const ACCESS_RULE_TARGETS = ['ip', 'ip6', 'ip_range', 'asn', 'country'] as const;
export type AccessRuleMode = (typeof ACCESS_RULE_MODES)[number];
export type AccessRuleTarget = (typeof ACCESS_RULE_TARGETS)[number];

/** Who a rule belongs to: this zone, every zone of the account, or every zone of the Cloudflare user. */
export type AccessRuleScope = 'zone' | 'account' | 'user';

export interface AccessRuleView {
  id: string;
  mode: string;
  target: string;
  value: string;
  notes: string;
  scope: AccessRuleScope;
  createdOn: string | null;
  modifiedOn: string | null;
}

/** IPv4 ranges must be /16 or /24 and IPv6 ranges /32, /48, /64 or /128 (Cloudflare's limits). */
function validValue(target: AccessRuleTarget, value: string): boolean {
  if (target === 'ip') return isIP(value) === 4;
  if (target === 'ip6') return isIP(value) === 6 && !value.includes('%');
  if (target === 'asn') return /^AS[1-9]\d{0,9}$/i.test(value) && Number(value.slice(2)) <= 4294967295;
  // ISO 3166-1 alpha-2, T1 for Tor exit nodes, XX for unknown.
  if (target === 'country') return FORMATS.countryCode.test(value);
  const [address, prefix, extra] = value.split('/');
  if (!address || !prefix || extra !== undefined || address.includes('%')) return false;
  const family = isIP(address);
  return (family === 4 && ['16', '24'].includes(prefix)) || (family === 6 && ['32', '48', '64', '128'].includes(prefix));
}

const Notes = z.string().trim().max(500);

export const AccessRuleCreateSchema = z.object({
  mode: z.enum(ACCESS_RULE_MODES),
  configuration: z.object({
    target: z.enum(ACCESS_RULE_TARGETS),
    value: z.string().trim().min(1).max(100),
  }).strict()
    .refine(({ target, value }) => validValue(target, value), 'Invalid value for the IP access rule target')
    .transform(({ target, value }) => ({ target, value: target === 'asn' || target === 'country' ? value.toUpperCase() : value })),
  notes: Notes.optional(),
}).strict();
export type AccessRuleCreate = z.infer<typeof AccessRuleCreateSchema>;

/** Only the action and the notes of a rule can change; a new target is a new rule. */
export const AccessRulePatchSchema = z.object({
  mode: z.enum(ACCESS_RULE_MODES).optional(),
  notes: Notes.optional(),
}).strict().refine((body) => body.mode !== undefined || body.notes !== undefined, 'Provide a mode or notes');
export type AccessRulePatch = z.infer<typeof AccessRulePatchSchema>;

/** "Country block is only available on Enterprise plans" (Cloudflare's IP access rule parameters). */
export function countryBlockRefused(rule: Pick<AccessRuleCreate, 'mode' | 'configuration'>, plan: PlanId): boolean {
  return rule.mode === 'block' && rule.configuration.target === 'country' && plan !== 'enterprise';
}
export const COUNTRY_BLOCK_MESSAGE = 'Blocking a country needs the Enterprise plan. Use a challenge, or block the country with a custom rule.';

const str = (value: unknown) => (typeof value === 'string' ? value : null);

/**
 * A rule as Cloudflare returns it, reduced to what FlareHub shows. Cloudflare reports the owner as `scope.type`:
 * `zone`, `organization` (an account; newer answers may say `account`) or `user`. Without one, the rule belongs to
 * whatever was listed (`fallback`).
 */
export function serializeAccessRule(raw: unknown, fallback: AccessRuleScope): AccessRuleView | null {
  if (!raw || typeof raw !== 'object') return null;
  const rule = raw as Record<string, unknown>;
  const id = str(rule.id);
  if (!id) return null;
  const configuration = (rule.configuration && typeof rule.configuration === 'object' ? rule.configuration : {}) as Record<string, unknown>;
  const type = str((rule.scope as Record<string, unknown> | undefined)?.type);
  const scope: AccessRuleScope = type === 'zone' ? 'zone'
    : type === 'organization' || type === 'account' ? 'account'
      : type === 'user' ? 'user' : fallback;
  return {
    id,
    mode: str(rule.mode) ?? 'unknown',
    target: str(configuration.target) ?? 'unknown',
    value: str(configuration.value) ?? '',
    notes: str(rule.notes) ?? '',
    scope,
    createdOn: str(rule.created_on),
    modifiedOn: str(rule.modified_on),
  };
}

/** The zone's list, then any account rule it did not already include (the zone list may report inherited rules). */
export function mergeAccessRules(zoneRules: unknown[], accountRules: unknown[] = []): AccessRuleView[] {
  const rules = zoneRules.map((rule) => serializeAccessRule(rule, 'zone')).filter((rule): rule is AccessRuleView => rule !== null);
  const seen = new Set(rules.map((rule) => rule.id));
  for (const raw of accountRules) {
    const rule = serializeAccessRule(raw, 'account');
    if (rule && !seen.has(rule.id)) {
      seen.add(rule.id);
      rules.push(rule);
    }
  }
  return rules;
}

/** One line for the audit log: what changed, in words. */
export function describePatch(patch: AccessRulePatch): string {
  const parts: string[] = [];
  if (patch.mode !== undefined) parts.push('action ' + patch.mode);
  if (patch.notes !== undefined) parts.push(patch.notes ? 'notes "' + patch.notes.slice(0, 80) + '"' : 'notes cleared');
  return parts.join(', ');
}
