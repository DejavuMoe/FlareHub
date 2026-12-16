import { randomUUID } from 'node:crypto';
import { CUSTOM_ERROR_LIMITS, CUSTOM_ERRORS_PHASE, ERROR_CONTENT_MAX_BYTES, ERROR_CONTENT_TYPES, errorContentBytes } from '@flarehub/shared';
import { eq } from 'drizzle-orm';
import { recordAudit } from '../audit/logger';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { db } from '../db';
import { configSnapshots } from '../db/workbench-tables';
import { ApiError } from '../lib/errors';
import { listErrorAssets } from './custom-errors';
import { applyResourceChange, captureSnapshot } from './snapshots';
import type { Actor, PlanId, ZoneContext } from './zone-context';
import { jsonEqual, readResource, writableRule, zonePath, type RulesetState } from './zone-resources';

/**
 * Plan-aware guard for the Rulesets Engine (SPEC §2.5): rule quotas per phase and plan, and
 * expression features (regex) that the Free plan rejects. Validated locally so users get an
 * actionable message instead of a Cloudflare 400/403 after submitting.
 */
export interface PhaseInfo {
  label: string;
  limits: Record<PlanId, number>;
}

const STANDARD: Record<PlanId, number> = { free: 10, pro: 25, business: 50, enterprise: 300 };

export const RULESET_PHASES: Record<string, PhaseInfo> = {
  http_request_firewall_custom: {
    label: 'Custom WAF Rules',
    limits: { free: 5, pro: 20, business: 100, enterprise: 1000 },
  },
  http_config_settings: { label: 'Configuration Rules', limits: STANDARD },
  http_request_cache_settings: { label: 'Cache Rules', limits: STANDARD },
  http_request_dynamic_redirect: { label: 'Single Redirects', limits: STANDARD },
  http_request_transform: { label: 'URL Rewrite Rules', limits: STANDARD },
  http_request_late_transform: { label: 'Request Header Transform Rules', limits: STANDARD },
  http_response_headers_transform: { label: 'Response Header Transform Rules', limits: STANDARD },
  http_request_origin: { label: 'Origin Rules', limits: { free: 10, pro: 25, business: 50, enterprise: 300 } },
  http_ratelimit: { label: 'Rate Limiting Rules', limits: { free: 1, pro: 2, business: 5, enterprise: 100 } },
  http_response_compression: { label: 'Compression Rules', limits: STANDARD },
  http_custom_errors: { label: 'Custom Error Rules', limits: CUSTOM_ERROR_LIMITS },
};

export const SUPPORTED_PHASES = Object.keys(RULESET_PHASES);

/** Plans whose rule expressions may use regular expressions (`matches` / `~`, `regex_replace`). */
const REGEX_PLANS: ReadonlySet<PlanId> = new Set<PlanId>(['business', 'enterprise']);

export function regexAllowed(plan: PlanId): boolean {
  return REGEX_PLANS.has(plan);
}

export interface RulesetIssue {
  code: 'unknown_phase' | 'quota_exceeded' | 'regex_not_allowed' | 'invalid_rule' | 'ratelimit_free_restriction';
  message: string;
  ruleIndex?: number;
}

/** Removes string literals (`"..."`, raw `r"..."` / `r#"..."#`) so operators inside strings are ignored. */
export function stripStringLiterals(expression: string): string {
  return expression
    .replace(/r(#+)"[\s\S]*?"\1/g, '""')
    .replace(/r"[^"]*"/g, '""')
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/** True when a Rules language expression uses a regex operator or function. */
export function usesRegex(expression: string): { uses: boolean; operator?: string } {
  const code = stripStringLiterals(expression);
  if (/\bmatches\b/.test(code)) return { uses: true, operator: 'matches' };
  if (/(^|[\s)])~(\s|$|")/.test(code)) return { uses: true, operator: '~' };
  if (/\bregex_replace\s*\(/.test(code)) return { uses: true, operator: 'regex_replace()' };
  return { uses: false };
}

function ruleLabel(rule: Record<string, unknown>, index: number): string {
  const desc = typeof rule.description === 'string' && rule.description ? ` ('${rule.description}')` : '';
  return `Rule #${index + 1}${desc}`;
}

/** Collects expressions of a rule, including those embedded in action parameters. */
function expressionsOf(rule: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof rule.expression === 'string') out.push(rule.expression);
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || !v || typeof v !== 'object') return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'expression' && typeof val === 'string') out.push(val);
      else walk(val, depth + 1);
    }
  };
  walk(rule.action_parameters, 0);
  const counting = (rule.ratelimit as { counting_expression?: unknown } | undefined)?.counting_expression;
  if (typeof counting === 'string' && counting) out.push(counting);
  return out;
}

function quotaIssue(phase: string, plan: PlanId, count: number): RulesetIssue | null {
  const info = RULESET_PHASES[phase]!;
  const limit = info.limits[plan];
  if (count <= limit) return null;
  const excess = count - limit;
  return {
    code: 'quota_exceeded',
    message: `The ${plan} plan allows at most ${limit} ${info.label} (${phase}); you submitted ${count}. Remove ${excess} rule(s), merge conditions with 'or' / 'in {…}' into fewer rules, or upgrade the plan.`,
  };
}

/** Plan / shape checks for one rule. `label` names the rule in messages ("Rule #2 ('…')"). */
export function validateRule(
  phase: string,
  plan: PlanId,
  rule: Record<string, unknown>,
  index: number,
  label = ruleLabel(rule, index)
): RulesetIssue[] {
  const issues: RulesetIssue[] = [];
  if (!rule || typeof rule !== 'object') {
    return [{ code: 'invalid_rule', message: `Rule #${index + 1} must be an object`, ruleIndex: index }];
  }
  if (typeof rule.expression !== 'string' || !rule.expression.trim()) {
    issues.push({ code: 'invalid_rule', message: `${label} needs a non-empty 'expression'`, ruleIndex: index });
  }
  if (typeof rule.action !== 'string' || !rule.action) {
    issues.push({ code: 'invalid_rule', message: `${label} needs an 'action'`, ruleIndex: index });
  }
  if (!regexAllowed(plan)) {
    for (const expr of expressionsOf(rule)) {
      const r = usesRegex(expr);
      if (r.uses) {
        issues.push({
          code: 'regex_not_allowed',
          message: `${label} uses the regular-expression operator '${r.operator}', which is not available on the ${plan} plan. Rewrite it with 'contains', 'wildcard', 'starts_with()' / 'ends_with()' or 'in {…}', or upgrade to Business.`,
          ruleIndex: index,
        });
        break;
      }
    }
  }
  if (phase === 'http_custom_errors') issues.push(...serveErrorIssues(rule, index, label));
  if (phase === 'http_ratelimit' && plan === 'free') {
    const rl = (rule.ratelimit ?? {}) as { period?: unknown; characteristics?: unknown; mitigation_timeout?: unknown };
    if (rl.period !== undefined && rl.period !== 10) {
      issues.push({
        code: 'ratelimit_free_restriction',
        message: `${label}: the Free plan only supports a 10-second rate-limiting period (got ${String(rl.period)}).`,
        ruleIndex: index,
      });
    }
    const chars = Array.isArray(rl.characteristics) ? (rl.characteristics as unknown[]) : [];
    const extra = chars.filter((ch) => ch !== 'ip.src' && ch !== 'cf.colo.id');
    if (extra.length) {
      issues.push({
        code: 'ratelimit_free_restriction',
        message: `${label}: the Free plan only counts requests by IP ('ip.src' + 'cf.colo.id'); remove ${extra.map(String).join(', ')}.`,
        ruleIndex: index,
      });
    }
  }
  return issues;
}

/** A custom error rule serves either an asset or an inline body of a known type, optionally with its own status. */
function serveErrorIssues(rule: Record<string, unknown>, index: number, label: string): RulesetIssue[] {
  const issue = (message: string): RulesetIssue => ({ code: 'invalid_rule', message: `${label}: ${message}`, ruleIndex: index });
  if (rule.action !== 'serve_error') return [issue(`custom error rules use the 'serve_error' action`)];
  const params = (rule.action_parameters && typeof rule.action_parameters === 'object' ? rule.action_parameters : {}) as Record<string, unknown>;
  const issues: RulesetIssue[] = [];
  const asset = typeof params.asset_name === 'string' && params.asset_name !== '';
  const content = typeof params.content === 'string' && params.content !== '';
  if (asset === content) issues.push(issue(`set either 'asset_name' or 'content'`));
  if (!(ERROR_CONTENT_TYPES as readonly unknown[]).includes(params.content_type)) {
    issues.push(issue(`'content_type' must be one of ${ERROR_CONTENT_TYPES.join(', ')}`));
  }
  if (content && errorContentBytes(params.content as string) > ERROR_CONTENT_MAX_BYTES) {
    issues.push(issue(`the inline response is larger than ${ERROR_CONTENT_MAX_BYTES / 1024} KB`));
  }
  const status = params.status_code;
  if (status !== undefined && (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 999)) {
    issues.push(issue(`'status_code' must be a whole number from 400 to 999`));
  }
  return issues;
}

/**
 * Custom error rules may only serve assets the zone holds; Cloudflare refuses the write otherwise, so say which rule
 * names which missing asset first. Asks Cloudflare for the assets only when a rule names one.
 */
export async function missingAssetIssues(
  ctx: ZoneContext,
  phase: string,
  rules: Array<{ rule: Record<string, unknown>; index: number; label?: string }>
): Promise<RulesetIssue[]> {
  if (phase !== CUSTOM_ERRORS_PHASE) return [];
  const named = rules.flatMap(({ rule, index, label }) => {
    const asset = (rule?.action_parameters as { asset_name?: unknown } | undefined)?.asset_name;
    return typeof asset === 'string' && asset ? [{ asset, index, label: label ?? ruleLabel(rule, index) }] : [];
  });
  if (!named.length) return [];
  const held = new Set((await listErrorAssets(ctx)).map((asset) => asset.name));
  return named.filter((item) => !held.has(item.asset)).map((item) => ({
    code: 'invalid_rule' as const,
    message: `${item.label}: custom error asset '${item.asset}' does not exist on this zone`,
    ruleIndex: item.index,
  }));
}

export function validateRuleset(phase: string, plan: PlanId, rules: Array<Record<string, unknown>>): RulesetIssue[] {
  if (!RULESET_PHASES[phase]) {
    return [
      {
        code: 'unknown_phase',
        message: `Unsupported phase '${phase}'. Supported phases: ${SUPPORTED_PHASES.join(', ')}.`,
      },
    ];
  }
  const issues: RulesetIssue[] = [];
  const quota = quotaIssue(phase, plan, rules.length);
  if (quota) issues.push(quota);
  rules.forEach((rule, index) => issues.push(...validateRule(phase, plan, rule, index)));
  return issues;
}

// ---------------------------------------------------------------------------------------
// Rule-level operations
// ---------------------------------------------------------------------------------------
//
// Single-rule changes use Cloudflare's rule endpoints (verified in the API schema):
//   POST   /zones/{zone_id}/rulesets/{ruleset_id}/rules              (create; optional `position`)
//   PATCH  /zones/{zone_id}/rulesets/{ruleset_id}/rules/{rule_id}    (update / enable / move via `position`)
//   DELETE /zones/{zone_id}/rulesets/{ruleset_id}/rules/{rule_id}
// All three answer with the whole ruleset. Unlike a PUT of the phase entry point (whose writable
// rule shape drops `id`), they keep every other rule's id, version and `last_updated` intact, so
// deep links and the "last updated" column stay meaningful. The snapshot/audit semantics of
// `applyResourceChange` are kept explicitly: the phase is read first, its pre-write state is
// snapshotted (rollback from the Snapshots tab re-PUTs it), the call is audited, and a failed call
// drops the snapshot. A phase without an entry point ruleset yet is created through the
// snapshot-tracked PUT of the entry point (`applyResourceChange`).

export type RulePosition = { index: number } | { before: string } | { after: string };

/** Writable rule fields accepted from clients (everything else is read-only on Cloudflare's side). */
export interface RuleInput {
  description?: string;
  expression: string;
  action: string;
  action_parameters?: Record<string, unknown>;
  enabled?: boolean;
  ratelimit?: Record<string, unknown>;
  logging?: { enabled: boolean };
  exposed_credential_check?: Record<string, unknown>;
  ref?: string;
}

export type RuleOperation =
  | { kind: 'create'; rule: RuleInput; position?: RulePosition }
  | { kind: 'update'; ruleId: string; patch: Partial<RuleInput>; position?: RulePosition }
  | { kind: 'duplicate'; ruleId: string; description?: string; enabled?: boolean }
  | { kind: 'delete'; ruleId: string };

export interface RuleOperationResult {
  phase: string;
  snapshotId: string | null;
  changed: boolean;
  rule: Record<string, unknown> | null;
  ruleset: RulesetState;
  quota: { used: number; limit: number; remaining: number };
}

/** Rule content keys whose change re-runs the plan checks (toggling or moving never does). */
const CONTENT_KEYS = ['expression', 'action', 'action_parameters', 'ratelimit'] as const;

interface RulesetResult {
  id?: string;
  description?: string;
  rules?: Array<Record<string, unknown>>;
}

function toState(result: RulesetResult | null | undefined, fallback: RulesetState): RulesetState {
  return {
    id: result?.id ?? fallback.id ?? null,
    description: result?.description ?? fallback.description ?? '',
    rules: Array.isArray(result?.rules) ? result!.rules : [],
  };
}

function ruleId(rule: Record<string, unknown>): string {
  return typeof rule.id === 'string' ? rule.id : '';
}

function describeRule(rule: Record<string, unknown>): string {
  const desc = typeof rule.description === 'string' && rule.description.trim() ? rule.description.trim() : '';
  return desc ? `'${desc.slice(0, 80)}'` : `${String(rule.action ?? 'rule')} rule`;
}

function errorStatus(err: unknown): number | null {
  if (err instanceof CloudflareApiError) return err.status || null;
  if (err instanceof RateLimitExceededError) return 429;
  return null;
}

/** Rejects plan / shape violations before anything is sent to Cloudflare (same 422 shape as PUT). */
function rejectIssues(phase: string, plan: PlanId, issues: RulesetIssue[]): void {
  if (issues.length) throw new ApiError(422, issues.map((i) => i.message).join(' '), { issues, plan, phase });
}

/** Resolves an anchor-based position against the current rules; returns the 0-based target slot. */
function checkPosition(rules: Array<Record<string, unknown>>, position: RulePosition | undefined, selfId: string | null, max: number): void {
  if (!position) return;
  if ('index' in position) {
    if (!Number.isInteger(position.index) || position.index < 1 || position.index > max) {
      throw new ApiError(400, `Position index must be between 1 and ${max}`);
    }
    return;
  }
  const anchor = 'before' in position ? position.before : position.after;
  if (anchor === selfId) throw new ApiError(400, 'A rule cannot be positioned relative to itself');
  if (!rules.some((rule) => ruleId(rule) === anchor)) throw new ApiError(400, `Anchor rule ${anchor} is not in this phase`);
}

function isEmptyObject(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
}

function cleanRule(input: Partial<RuleInput> & Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) if (value !== undefined) out[key] = value;
  return out;
}

/**
 * Applies one rule-level change to the entry point ruleset of `phase` with a pre-write snapshot
 * of the whole phase and an audit entry (see the block comment above).
 */
export async function applyRuleOperation(
  ctx: ZoneContext,
  phase: string,
  op: RuleOperation,
  actor: Actor
): Promise<RuleOperationResult> {
  const info = RULESET_PHASES[phase];
  if (!info) throw new ApiError(400, `Unsupported phase '${phase}'`, { supported: SUPPORTED_PHASES });
  const limit = info.limits[ctx.plan];
  const ref = { type: 'ruleset' as const, key: phase };
  const before = (await readResource(ctx, ref)) as RulesetState;
  const rules = before.rules;
  const beforeIds = new Set(rules.map(ruleId));
  const quotaOf = (state: RulesetState) => ({ used: state.rules.length, limit, remaining: Math.max(0, limit - state.rules.length) });

  let index = -1;
  let target: Record<string, unknown> | null = null;
  if (op.kind !== 'create') {
    index = rules.findIndex((rule) => ruleId(rule) === op.ruleId);
    if (index < 0) throw new ApiError(404, `Rule ${op.ruleId} was not found in ${info.label} (${phase})`);
    target = rules[index]!;
  }

  let method: 'POST' | 'PATCH' | 'DELETE';
  let targetId: string | undefined;
  let body: Record<string, unknown> | undefined;
  let action: string;
  let summary: string;

  switch (op.kind) {
    case 'create': {
      const rule = cleanRule(op.rule as RuleInput & Record<string, unknown>);
      if (isEmptyObject(rule.action_parameters)) delete rule.action_parameters;
      const slot = op.position && 'index' in op.position ? op.position.index - 1 : rules.length;
      const label = `New rule${rule.description ? ` ('${String(rule.description)}')` : ''}`;
      rejectIssues(phase, ctx.plan, [
        ...[quotaIssue(phase, ctx.plan, rules.length + 1)].filter((issue): issue is RulesetIssue => !!issue),
        ...validateRule(phase, ctx.plan, rule, slot, label),
      ]);
      rejectIssues(phase, ctx.plan, await missingAssetIssues(ctx, phase, [{ rule, index: slot, label }]));
      checkPosition(rules, op.position, null, rules.length + 1);
      summary = `Create rule ${describeRule(rule)} in ${info.label} (${phase})`;
      if (!before.id) {
        // No entry point ruleset yet: PUT creates it (snapshot-tracked like every phase write).
        const res = await applyResourceChange(ctx, ref, { id: null, description: before.description ?? '', rules: [rule] }, {
          actor, action: 'rulesets.rule.create', summary, before,
        });
        const after = (res.after ?? before) as RulesetState;
        return { phase, snapshotId: res.snapshotId, changed: res.changed, rule: after.rules.find((r) => !beforeIds.has(ruleId(r))) ?? after.rules[0] ?? null, ruleset: after, quota: quotaOf(after) };
      }
      method = 'POST';
      body = { ...rule, ...(op.position ? { position: op.position } : {}) };
      action = 'rulesets.rule.create';
      break;
    }
    case 'duplicate': {
      const { ref: _ref, ...copy } = writableRule(target);
      const description = op.description ?? `${typeof copy.description === 'string' && copy.description ? copy.description : String(copy.action ?? 'Rule')} (copy)`;
      const rule = { ...copy, description: description.slice(0, 500), enabled: op.enabled ?? false };
      rejectIssues(phase, ctx.plan, [quotaIssue(phase, ctx.plan, rules.length + 1)].filter((issue): issue is RulesetIssue => !!issue));
      summary = `Duplicate rule ${describeRule(target!)} in ${info.label} (${phase})`;
      method = 'POST';
      body = { ...rule, position: { after: op.ruleId } };
      action = 'rulesets.rule.duplicate';
      break;
    }
    case 'update': {
      const current = writableRule(target);
      if (isEmptyObject(current.action_parameters)) delete current.action_parameters;
      const patch = cleanRule(op.patch as Partial<RuleInput> & Record<string, unknown>);
      const merged: Record<string, unknown> = { ...current, ...patch };
      // A new action invalidates the previous action's parameters / logging unless new ones are given.
      if (patch.action !== undefined && patch.action !== current.action) {
        if (patch.action_parameters === undefined) delete merged.action_parameters;
        if (patch.logging === undefined) delete merged.logging;
      }
      // `action_parameters: {}` clears them (an editor removed every parameter).
      if (isEmptyObject(merged.action_parameters)) delete merged.action_parameters;
      const touchesContent = CONTENT_KEYS.some((key) => key in patch);
      if (touchesContent) {
        rejectIssues(phase, ctx.plan, validateRule(phase, ctx.plan, merged, index));
        rejectIssues(phase, ctx.plan, await missingAssetIssues(ctx, phase, [{ rule: merged, index }]));
      }
      checkPosition(rules, op.position, op.ruleId, rules.length);
      const moves = !!op.position && !('index' in op.position && op.position.index === index + 1);
      if (jsonEqual(current, merged) && !moves) {
        return { phase, snapshotId: null, changed: false, rule: target, ruleset: before, quota: quotaOf(before) };
      }
      const keys = Object.keys(patch);
      const onlyToggle = keys.length === 1 && keys[0] === 'enabled' && !moves;
      action = onlyToggle
        ? (patch.enabled === false ? 'rulesets.rule.disable' : 'rulesets.rule.enable')
        : !keys.length || jsonEqual(current, merged) ? 'rulesets.rule.move' : 'rulesets.rule.update';
      const verb = { 'rulesets.rule.disable': 'Disable', 'rulesets.rule.enable': 'Enable', 'rulesets.rule.move': 'Move', 'rulesets.rule.update': 'Update' }[action]!;
      summary = `${verb} rule ${describeRule(merged)} in ${info.label} (${phase})` +
        (moves && op.position && 'index' in op.position ? ` to position ${op.position.index}` : '');
      method = 'PATCH';
      targetId = op.ruleId;
      body = { ...merged, ...(moves ? { position: op.position } : {}) };
      break;
    }
    case 'delete': {
      summary = `Delete rule ${describeRule(target!)} from ${info.label} (${phase})`;
      method = 'DELETE';
      targetId = op.ruleId;
      action = 'rulesets.rule.delete';
      break;
    }
  }

  const { snapshotId, after } = await writeEntrypointRule(ctx, phase, before, { method, ruleId: targetId, body, action, summary }, actor);
  let rule: Record<string, unknown> | null = null;
  if (op.kind === 'create' || op.kind === 'duplicate') rule = after.rules.find((r) => !beforeIds.has(ruleId(r))) ?? null;
  else if (op.kind === 'update') rule = after.rules.find((r) => ruleId(r) === op.ruleId) ?? null;
  return { phase, snapshotId, changed: true, rule, ruleset: after, quota: quotaOf(after) };
}

/** One write to a rule of a phase's entry point ruleset (see {@link writeEntrypointRule}). */
export interface EntrypointRuleWrite {
  method: 'POST' | 'PATCH' | 'DELETE';
  /** The rule to change; omitted to create one. */
  ruleId?: string;
  body?: Record<string, unknown>;
  /** Audit action, e.g. `rulesets.rule.update`. */
  action: string;
  summary: string;
}

/**
 * Sends one rule-level write to the entry point ruleset of `phase` (which must exist: `before.id`), with a pre-write
 * snapshot of the whole phase (rollback from the Snapshots tab re-PUTs it) and an audit entry. A failed call drops
 * the snapshot and is audited as an error.
 */
export async function writeEntrypointRule(
  ctx: ZoneContext,
  phase: string,
  before: RulesetState,
  write: EntrypointRuleWrite,
  actor: Actor
): Promise<{ snapshotId: string; after: RulesetState }> {
  if (!before.id) throw new Error(`The ${phase} entry point does not exist yet`);
  const { method, body, action, summary } = write;
  const path = zonePath(ctx, `/rulesets/${encodeURIComponent(before.id)}/rules${write.ruleId ? `/${encodeURIComponent(write.ruleId)}` : ''}`);
  const auditId = randomUUID();
  const started = Date.now();
  const snapshotId = captureSnapshot(
    ctx.zone.cfZoneId,
    'ruleset',
    summary,
    { ref: { type: 'ruleset', key: phase }, state: before },
    auditId,
    actor.userId
  );
  try {
    const res = await cfFetch<RulesetResult>(ctx.auth, path, {
      method, priority: ctx.priority, ...(body ? { body } : {}),
    });
    const after = toState(res.result, before);
    await recordAudit({
      id: auditId,
      actorUserId: actor.userId,
      actorMcpTokenId: actor.mcpTokenId ?? null,
      action,
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `${summary} (${ctx.zone.name}; snapshot ${snapshotId})`,
      status: 'ok',
      durationMs: Date.now() - started,
      ip: actor.ip ?? null,
    });
    return { snapshotId, after };
  } catch (err) {
    db.delete(configSnapshots).where(eq(configSnapshots.id, snapshotId)).run();
    await recordAudit({
      id: auditId,
      actorUserId: actor.userId,
      actorMcpTokenId: actor.mcpTokenId ?? null,
      action,
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `${summary} failed (${ctx.zone.name}): ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`,
      status: 'error',
      cfStatusCode: errorStatus(err),
      durationMs: Date.now() - started,
      ip: actor.ip ?? null,
    });
    throw err;
  }
}
