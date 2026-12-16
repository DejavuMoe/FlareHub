import {
  ACCOUNT_WAF_LIMITS, ACCOUNT_WAF_PHASE, deploymentExpression, deploymentScope,
  type CreateAccountRulesetInput, type CreateDeploymentInput, type UpdateDeploymentInput,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { accountPath, type AccountContext } from './dev-platform';
import { accountPlan } from './rule-lists';
import { validateRule, type RuleInput, type RulePosition } from './rulesets';
import { normalizePlan, type PlanId } from './zone-context';
import { writableRule } from './zone-resources';

// ---------------------------------------------------------------------------------------
// Account-level WAF (Enterprise): custom rulesets of the account in the `http_request_firewall_custom` phase, and
// their deployments, the `execute` rules of the account entry point of that phase. Cloudflare runs them only for
// the account's Enterprise zones.
// ---------------------------------------------------------------------------------------

type RawRule = Record<string, unknown>;

interface RawRuleset {
  id: string;
  name?: string;
  description?: string;
  kind?: string;
  phase?: string;
  version?: string;
  last_updated?: string;
  rules?: RawRule[];
}

export interface AccountRuleset {
  id: string;
  name: string;
  description: string;
  version: string | null;
  last_updated: string | null;
  rules: RawRule[];
}

export interface Deployment {
  /** The entry point rule. */
  id: string;
  rulesetId: string | null;
  description: string;
  enabled: boolean;
  expression: string;
  /** The zones it runs for (`zones: null`: every Enterprise zone); `null` for an expression written elsewhere. */
  scope: { zones: string[] | null } | null;
  last_updated: string | null;
}

export interface AccountWafOverview {
  plan: PlanId;
  /** Account rulesets need an Enterprise zone in the account. */
  available: boolean;
  limits: typeof ACCOUNT_WAF_LIMITS;
  rulesets: AccountRuleset[];
  entrypointId: string | null;
  deployments: Deployment[];
  /** The account's Enterprise zones, which a deployment can name. */
  zones: string[];
}

const PHASE = ACCOUNT_WAF_PHASE;
const rulesetsPath = (ctx: AccountContext) => accountPath(ctx, '/rulesets');
const rulesetPath = (ctx: AccountContext, id: string) => accountPath(ctx, `/rulesets/${encodeURIComponent(id)}`);
const rulePath = (ctx: AccountContext, rulesetId: string, ruleId?: string) =>
  `${rulesetPath(ctx, rulesetId)}/rules${ruleId ? `/${encodeURIComponent(ruleId)}` : ''}`;
const entrypointPath = (ctx: AccountContext) => accountPath(ctx, `/rulesets/phases/${PHASE}/entrypoint`);

/** The account's Enterprise zones FlareHub knows (from the last zone sync). */
export function enterpriseZones(cfAccountId: string): string[] {
  const rows = sqlite.query<{ name: string; plan_id: string | null }, [string]>(
    'SELECT DISTINCT name, plan_id FROM cf_zones WHERE cf_account_id = ?'
  ).all(cfAccountId);
  return [...new Set(rows.filter((row) => normalizePlan(row.plan_id) === 'enterprise').map((row) => row.name))].sort();
}

function toRuleset(raw: RawRuleset): AccountRuleset {
  return {
    id: raw.id,
    name: raw.name ?? '',
    description: raw.description ?? '',
    version: raw.version ?? null,
    last_updated: raw.last_updated ?? null,
    rules: Array.isArray(raw.rules) ? raw.rules : [],
  };
}

function toDeployment(rule: RawRule): Deployment {
  const expression = typeof rule.expression === 'string' ? rule.expression : '';
  const params = rule.action_parameters as { id?: unknown } | undefined;
  return {
    id: String(rule.id ?? ''),
    rulesetId: typeof params?.id === 'string' ? params.id : null,
    description: typeof rule.description === 'string' ? rule.description : '',
    enabled: rule.enabled !== false,
    expression,
    scope: deploymentScope(expression),
    last_updated: typeof rule.last_updated === 'string' ? rule.last_updated : null,
  };
}

const ruleIdOf = (rule: RawRule) => (typeof rule.id === 'string' ? rule.id : '');

const upstream404 = (err: unknown) => err instanceof CloudflareApiError && err.status === 404;

async function entrypoint(ctx: AccountContext): Promise<RawRuleset | null> {
  try {
    return (await cfFetch<RawRuleset>(ctx.auth, entrypointPath(ctx), { priority: ctx.priority })).result;
  } catch (err) {
    if (upstream404(err)) return null;
    throw err;
  }
}

const isCustom = (raw: RawRuleset) => raw.kind === 'custom' && raw.phase === PHASE;

/** The account's custom rulesets of the WAF phase, with their rules. */
export async function listAccountRulesets(ctx: AccountContext): Promise<AccountRuleset[]> {
  const res = await cfFetch<RawRuleset[]>(ctx.auth, rulesetsPath(ctx), { priority: ctx.priority });
  const custom = (Array.isArray(res.result) ? res.result : []).filter(isCustom);
  const full = await Promise.all(custom.map((item) => cfFetch<RawRuleset>(ctx.auth, rulesetPath(ctx, item.id), { priority: ctx.priority })));
  return full.map((item) => toRuleset(item.result)).sort((a, b) => a.name.localeCompare(b.name));
}

/** Account rulesets run only on Enterprise zones: without one in the account they would do nothing. */
export function requireEnterprise(ctx: AccountContext) {
  const plan = accountPlan(ctx.cfAccountId);
  if (plan !== 'enterprise') {
    throw new ApiError(422, 'Account rulesets need an Enterprise zone in the account', { code: 'plan_required', plan });
  }
}

export async function accountWafOverview(ctx: AccountContext): Promise<AccountWafOverview> {
  const plan = accountPlan(ctx.cfAccountId);
  const base = { plan, limits: ACCOUNT_WAF_LIMITS, zones: enterpriseZones(ctx.cfAccountId) };
  // Without an Enterprise zone there is nothing Cloudflare would run: ask nothing.
  if (plan !== 'enterprise') return { ...base, available: false, rulesets: [], entrypointId: null, deployments: [] };
  const [rulesets, entry] = await Promise.all([listAccountRulesets(ctx), entrypoint(ctx)]);
  return {
    ...base,
    available: true,
    rulesets,
    entrypointId: entry?.id ?? null,
    deployments: (entry?.rules ?? []).filter((rule) => rule.action === 'execute').map(toDeployment),
  };
}

/** One custom ruleset of the WAF phase (any other ruleset of the account answers 404). */
export async function getAccountRuleset(ctx: AccountContext, id: string): Promise<AccountRuleset> {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new ApiError(400, 'Invalid ruleset id');
  try {
    const res = await cfFetch<RawRuleset>(ctx.auth, rulesetPath(ctx, id), { priority: ctx.priority });
    if (isCustom(res.result)) return toRuleset(res.result);
  } catch (err) {
    if (!upstream404(err)) throw err;
  }
  throw new ApiError(404, `Custom ruleset '${id}' not found`);
}

// ---- Rulesets ------------------------------------------------------------------------------------------------

/** Refuses a new ruleset when the account already holds as many as it may. */
export async function assertRulesetRoom(ctx: AccountContext): Promise<void> {
  const count = (await listAccountRulesets(ctx)).length;
  if (count >= ACCOUNT_WAF_LIMITS.rulesets) {
    throw new ApiError(422, `An account holds at most ${ACCOUNT_WAF_LIMITS.rulesets} custom rulesets`, { code: 'quota_exceeded', limit: ACCOUNT_WAF_LIMITS.rulesets });
  }
}

export async function createAccountRuleset(ctx: AccountContext, input: CreateAccountRulesetInput): Promise<AccountRuleset> {
  const res = await cfFetch<RawRuleset>(ctx.auth, rulesetsPath(ctx), {
    method: 'POST', priority: ctx.priority,
    body: { name: input.name.trim(), description: (input.description ?? '').trim(), kind: 'custom', phase: PHASE, rules: [] },
  });
  return toRuleset(res.result);
}

/** Renames or re-describes a ruleset; its rules go back unchanged (the API replaces a ruleset whole). */
export async function updateAccountRuleset(ctx: AccountContext, before: AccountRuleset, input: CreateAccountRulesetInput): Promise<AccountRuleset> {
  const res = await cfFetch<RawRuleset>(ctx.auth, rulesetPath(ctx, before.id), {
    method: 'PUT', priority: ctx.priority,
    body: { name: input.name.trim(), description: (input.description ?? '').trim(), kind: 'custom', phase: PHASE, rules: before.rules.map(writableRule) },
  });
  return toRuleset(res.result);
}

/** Deployments of a ruleset: Cloudflare refuses to delete a ruleset still executed by the entry point. */
export async function deploymentsOf(ctx: AccountContext, rulesetId: string): Promise<Deployment[]> {
  const entry = await entrypoint(ctx);
  return (entry?.rules ?? []).filter((rule) => rule.action === 'execute').map(toDeployment).filter((item) => item.rulesetId === rulesetId);
}

/** Cloudflare refuses to delete a ruleset the entry point still executes: say which deployments to remove first. */
export async function assertNotDeployed(ctx: AccountContext, ruleset: AccountRuleset): Promise<void> {
  const deployed = await deploymentsOf(ctx, ruleset.id);
  if (deployed.length) {
    throw new ApiError(409, `Ruleset '${ruleset.name}' is deployed; remove its ${deployed.length} deployment(s) first`, {
      code: 'ruleset_deployed', deployments: deployed.map((item) => item.id),
    });
  }
}

export async function deleteAccountRuleset(ctx: AccountContext, ruleset: AccountRuleset): Promise<void> {
  await cfFetch(ctx.auth, rulesetPath(ctx, ruleset.id), { method: 'DELETE', priority: ctx.priority });
}

// ---- Rules of a ruleset ----------------------------------------------------------------------------------------

/** What the rule editor expects back from a write: the zone rules API's `RuleOperationResult`. */
export interface AccountRuleResult {
  phase: string;
  snapshotId: null;
  changed: boolean;
  rule: RawRule | null;
  ruleset: { id: string; description: string; rules: RawRule[] };
  quota: { used: number; limit: number; remaining: number };
}

function result(ruleset: AccountRuleset, rule: RawRule | null, changed = true): AccountRuleResult {
  const used = ruleset.rules.length;
  const limit = ACCOUNT_WAF_LIMITS.rulesPerRuleset;
  return {
    phase: PHASE, snapshotId: null, changed, rule,
    ruleset: { id: ruleset.id, description: ruleset.description, rules: ruleset.rules },
    quota: { used, limit, remaining: Math.max(0, limit - used) },
  };
}

function reject(rule: RawRule, index: number, label?: string) {
  const issues = validateRule(PHASE, 'enterprise', rule, index, label);
  if (issues.length) throw new ApiError(422, issues.map((issue) => issue.message).join(' '), { issues, plan: 'enterprise', phase: PHASE });
}

function cleanRule(input: object): RawRule {
  const out: RawRule = {};
  for (const [key, value] of Object.entries(input)) if (value !== undefined) out[key] = value;
  return out;
}

const emptyObject = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;

function quotaLeft(ruleset: AccountRuleset) {
  const limit = ACCOUNT_WAF_LIMITS.rulesPerRuleset;
  if (ruleset.rules.length >= limit) {
    throw new ApiError(422, `A custom ruleset holds at most ${limit} rules`, { code: 'quota_exceeded', limit });
  }
}

function checkPosition(rules: RawRule[], position: RulePosition | undefined, selfId: string | null, max: number) {
  if (!position) return;
  if ('index' in position) {
    if (!Number.isInteger(position.index) || position.index < 1 || position.index > max) throw new ApiError(400, `Position index must be between 1 and ${max}`);
    return;
  }
  const anchor = 'before' in position ? position.before : position.after;
  if (anchor === selfId) throw new ApiError(400, 'A rule cannot be positioned relative to itself');
  if (!rules.some((rule) => ruleIdOf(rule) === anchor)) throw new ApiError(400, `Anchor rule ${anchor} is not in this ruleset`);
}

/** The rule a write added: the one whose id was not there before. */
function added(before: AccountRuleset, after: AccountRuleset): RawRule | null {
  const ids = new Set(before.rules.map(ruleIdOf));
  return after.rules.find((rule) => !ids.has(ruleIdOf(rule))) ?? null;
}

export function findRule(ruleset: AccountRuleset, ruleId: string): { rule: RawRule; index: number } {
  const index = ruleset.rules.findIndex((rule) => ruleIdOf(rule) === ruleId);
  if (index < 0) throw new ApiError(404, `Rule ${ruleId} was not found in ruleset '${ruleset.name}'`);
  return { rule: ruleset.rules[index]!, index };
}

/** The body of a new rule, checked against the quota, the plan and the position before anything is sent. */
export function newRuleBody(ruleset: AccountRuleset, input: RuleInput, position?: RulePosition): RawRule {
  quotaLeft(ruleset);
  const rule = cleanRule(input);
  if (emptyObject(rule.action_parameters)) delete rule.action_parameters;
  const slot = position && 'index' in position ? position.index - 1 : ruleset.rules.length;
  reject(rule, slot, `New rule${rule.description ? ` ('${String(rule.description)}')` : ''}`);
  checkPosition(ruleset.rules, position, null, ruleset.rules.length + 1);
  return { ...rule, ...(position ? { position } : {}) };
}

/** The body of a copy of a rule, right below it and disabled unless asked otherwise. */
export function duplicateRuleBody(ruleset: AccountRuleset, ruleId: string, options: { description?: string; enabled?: boolean }): RawRule {
  quotaLeft(ruleset);
  const { rule: target } = findRule(ruleset, ruleId);
  const { ref: _ref, ...copy } = writableRule(target);
  const name = typeof copy.description === 'string' && copy.description ? copy.description : String(copy.action ?? 'Rule');
  return { ...copy, description: (options.description ?? `${name} (copy)`).slice(0, 500), enabled: options.enabled ?? false, position: { after: ruleId } };
}

/** Adds a rule (a body from {@link newRuleBody} or {@link duplicateRuleBody}). */
export async function addAccountRule(ctx: AccountContext, ruleset: AccountRuleset, body: RawRule): Promise<AccountRuleResult> {
  const res = await cfFetch<RawRuleset>(ctx.auth, rulePath(ctx, ruleset.id), { method: 'POST', priority: ctx.priority, body });
  const after = toRuleset(res.result);
  return result(after, added(ruleset, after));
}

export type RuleUpdateVerb = 'Enable' | 'Disable' | 'Move' | 'Update';

export interface RuleUpdatePlan {
  ruleId: string;
  verb: RuleUpdateVerb;
  /** The rule as it will be (for summaries). */
  rule: RawRule;
  body: RawRule;
}

/**
 * Works out a change, toggle or move of a rule without sending it: `null` when nothing would change. Plan checks run
 * only when the rule's content changes (toggling or moving never re-checks).
 */
export function planAccountRuleUpdate(
  ruleset: AccountRuleset, ruleId: string, patchInput: Partial<RuleInput>, position?: RulePosition
): RuleUpdatePlan | null {
  const { rule: target, index } = findRule(ruleset, ruleId);
  const current = writableRule(target);
  if (emptyObject(current.action_parameters)) delete current.action_parameters;
  const patch = cleanRule(patchInput);
  const merged: RawRule = { ...current, ...patch };
  // A new action invalidates the previous action's parameters and logging unless new ones are given.
  if (patch.action !== undefined && patch.action !== current.action) {
    if (patch.action_parameters === undefined) delete merged.action_parameters;
    if (patch.logging === undefined) delete merged.logging;
  }
  if (emptyObject(merged.action_parameters)) delete merged.action_parameters;
  if (['expression', 'action', 'action_parameters', 'ratelimit'].some((key) => key in patch)) reject(merged, index);
  checkPosition(ruleset.rules, position, ruleId, ruleset.rules.length);
  const moves = !!position && !('index' in position && position.index === index + 1);
  const same = JSON.stringify(current) === JSON.stringify(merged);
  if (same && !moves) return null;
  const keys = Object.keys(patch);
  const verb: RuleUpdateVerb = keys.length === 1 && keys[0] === 'enabled' && !moves
    ? (patch.enabled === false ? 'Disable' : 'Enable')
    : same ? 'Move' : 'Update';
  return { ruleId, verb, rule: merged, body: { ...merged, ...(moves ? { position } : {}) } };
}

export async function applyAccountRuleUpdate(ctx: AccountContext, ruleset: AccountRuleset, plan: RuleUpdatePlan): Promise<AccountRuleResult> {
  const res = await cfFetch<RawRuleset>(ctx.auth, rulePath(ctx, ruleset.id, plan.ruleId), {
    method: 'PATCH', priority: ctx.priority, body: plan.body,
  });
  const after = toRuleset(res.result);
  return result(after, after.rules.find((rule) => ruleIdOf(rule) === plan.ruleId) ?? null);
}

/** The answer to an update that changes nothing. */
export function unchangedRule(ruleset: AccountRuleset, ruleId: string): AccountRuleResult {
  return result(ruleset, findRule(ruleset, ruleId).rule, false);
}

export async function deleteAccountRule(ctx: AccountContext, ruleset: AccountRuleset, ruleId: string): Promise<AccountRuleResult> {
  const res = await cfFetch<RawRuleset>(ctx.auth, rulePath(ctx, ruleset.id, ruleId), { method: 'DELETE', priority: ctx.priority });
  return result(toRuleset(res.result), null);
}

export function ruleLabel(rule: RawRule | null | undefined): string {
  const desc = typeof rule?.description === 'string' ? rule.description.trim() : '';
  return desc ? `'${desc.slice(0, 80)}'` : `${String(rule?.action ?? 'rule')} rule`;
}

// ---- Deployments -----------------------------------------------------------------------------------------------

/** A deployment may only name Enterprise zones of the account (others would never run it). */
export function checkZones(ctx: AccountContext, zones: string[] | null | undefined) {
  if (!zones) return;
  const known = new Set(enterpriseZones(ctx.cfAccountId));
  const unknown = [...new Set(zones.filter((zone) => !known.has(zone)))];
  if (unknown.length) {
    throw new ApiError(422, `Not an Enterprise zone of this account: ${unknown.join(', ')}`, { code: 'zone_not_enterprise', zones: unknown });
  }
}

/** Deploys a ruleset; the caller checks the zones first ({@link checkZones}). */
export async function createDeployment(ctx: AccountContext, input: CreateDeploymentInput): Promise<Deployment> {
  const rule = {
    action: 'execute',
    action_parameters: { id: input.rulesetId },
    expression: deploymentExpression(input.zones),
    description: (input.description ?? '').trim(),
    enabled: input.enabled ?? true,
  };
  const entry = await entrypoint(ctx);
  if (entry) {
    const res = await cfFetch<RawRuleset>(ctx.auth, rulePath(ctx, entry.id), { method: 'POST', priority: ctx.priority, body: rule });
    const ids = new Set((entry.rules ?? []).map(ruleIdOf));
    return toDeployment((res.result.rules ?? []).find((item) => !ids.has(ruleIdOf(item))) ?? rule);
  }
  // The first deployment creates the entry point.
  const res = await cfFetch<RawRuleset>(ctx.auth, rulesetsPath(ctx), {
    method: 'POST', priority: ctx.priority,
    body: { name: 'default', description: '', kind: 'root', phase: PHASE, rules: [rule] },
  });
  return toDeployment((res.result.rules ?? [])[0] ?? rule);
}

export interface FoundDeployment {
  entryId: string;
  rule: RawRule;
  deployment: Deployment;
}

export async function findDeployment(ctx: AccountContext, id: string): Promise<FoundDeployment> {
  const entry = await entrypoint(ctx);
  const rule = (entry?.rules ?? []).find((item) => ruleIdOf(item) === id && item.action === 'execute');
  if (!entry || !rule) throw new ApiError(404, `Deployment '${id}' not found`);
  return { entryId: entry.id, rule, deployment: toDeployment(rule) };
}

/** Changes a deployment; the caller checks the zones first ({@link checkZones}). */
export async function updateDeployment(ctx: AccountContext, found: FoundDeployment, input: UpdateDeploymentInput): Promise<Deployment> {
  const next = writableRule(found.rule);
  if (input.zones !== undefined) next.expression = deploymentExpression(input.zones);
  if (input.enabled !== undefined) next.enabled = input.enabled;
  if (input.description !== undefined) next.description = input.description.trim();
  const res = await cfFetch<RawRuleset>(ctx.auth, rulePath(ctx, found.entryId, found.deployment.id), {
    method: 'PATCH', priority: ctx.priority, body: next,
  });
  return toDeployment((res.result.rules ?? []).find((item) => ruleIdOf(item) === found.deployment.id) ?? { ...found.rule, ...next });
}

export async function deleteDeployment(ctx: AccountContext, found: FoundDeployment): Promise<void> {
  await cfFetch(ctx.auth, rulePath(ctx, found.entryId, found.deployment.id), { method: 'DELETE', priority: ctx.priority });
}

/** "every Enterprise zone" or "a.example, b.example", for audit summaries. */
export function describeScope(zones: string[] | null | undefined): string {
  if (!zones) return 'every Enterprise zone';
  return zones.length > 3 ? `${zones.slice(0, 3).join(', ')} and ${zones.length - 3} more` : zones.join(', ');
}
