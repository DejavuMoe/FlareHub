import { z } from 'zod';
import { pattern } from './validation';

/**
 * Account-level WAF (Enterprise): custom rulesets kept in the account (`/accounts/{account_id}/rulesets`, kind
 * `custom`, phase `http_request_firewall_custom`) and deployed through the account entry point of that phase with
 * `execute` rules. Cloudflare runs account rulesets only for zones on an Enterprise plan, so every deployment
 * expression includes `cf.zone.plan eq "ENT"`.
 */

export const ACCOUNT_WAF_PHASE = 'http_request_firewall_custom';

export const ACCOUNT_WAF_LIMITS = {
  /** Custom rulesets an account may hold. */
  rulesets: 10,
  /** Rules in one custom ruleset. */
  rulesPerRuleset: 100,
} as const;

const Name = z.string().trim().min(1).max(200);
const Description = z.string().trim().max(500);
const RulesetId = z.string().trim().regex(/^[0-9a-f]{32}$/, 'Expected a ruleset id');
const ZoneName = z.string().trim().toLowerCase().regex(...pattern('hostname'));

export const CreateAccountRulesetSchema = z.object({
  name: Name,
  description: Description.default(''),
}).strict();
export type CreateAccountRulesetInput = z.input<typeof CreateAccountRulesetSchema>;

export const UpdateAccountRulesetSchema = CreateAccountRulesetSchema;
export type UpdateAccountRulesetInput = z.input<typeof UpdateAccountRulesetSchema>;

/** `zones: null` deploys to every Enterprise zone of the account; a list limits it to those zones. */
export const CreateDeploymentSchema = z.object({
  rulesetId: RulesetId,
  zones: z.array(ZoneName).min(1).max(100).nullable(),
  enabled: z.boolean().default(true),
  description: Description.default(''),
}).strict();
export type CreateDeploymentInput = z.input<typeof CreateDeploymentSchema>;

export const UpdateDeploymentSchema = z.object({
  zones: z.array(ZoneName).min(1).max(100).nullable().optional(),
  enabled: z.boolean().optional(),
  description: Description.optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change' });
export type UpdateDeploymentInput = z.input<typeof UpdateDeploymentSchema>;

const ENTERPRISE = 'cf.zone.plan eq "ENT"';

/** The expression of a deployment to every Enterprise zone (`null`) or to the zones named. */
export function deploymentExpression(zones: string[] | null): string {
  if (!zones) return `(${ENTERPRISE})`;
  const names = [...new Set(zones.map((zone) => zone.trim().toLowerCase()))].sort();
  return `(cf.zone.name in {${names.map((name) => JSON.stringify(name)).join(' ')}} and ${ENTERPRISE})`;
}

/**
 * Reads back the scope of a deployment FlareHub wrote: every Enterprise zone (`zones: null`) or the zones named.
 * Anything else (an expression written elsewhere) gives `null`: shown as it is, not edited as a zone list.
 */
export function deploymentScope(expression: string): { zones: string[] | null } | null {
  const text = expression.trim();
  if (text === `(${ENTERPRISE})` || text === ENTERPRISE) return { zones: null };
  const match = /^\(cf\.zone\.name in \{((?:\s*"[^"\\]+")+)\s*\} and cf\.zone\.plan eq "ENT"\)$/.exec(text);
  if (!match) return null;
  return { zones: [...match[1]!.matchAll(/"([^"\\]+)"/g)].map((m) => m[1]!) };
}
