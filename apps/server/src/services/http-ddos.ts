import { cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { readManagedRuleset } from './managed-waf';
import { regexAllowed, usesRegex, writeEntrypointRule } from './rulesets';
import { applyResourceChange } from './snapshots';
import type { Actor, PlanId, ZoneContext } from './zone-context';
import { jsonEqual, readResource, writableRule, zonePath, type RulesetState } from './zone-resources';

/**
 * HTTP DDoS Attack Protection overrides. Cloudflare runs its HTTP DDoS managed ruleset on every zone; the zone's
 * entry point ruleset of the `ddos_l7` phase only adjusts it: each override is an `execute` rule naming the managed
 * ruleset, with a sensitivity level and an action for the whole ruleset, for tags (`categories`) and for single
 * rules. Rule and tag overrides win over the ruleset-wide ones. Protection itself cannot be switched off.
 *
 * Without Enterprise and the Advanced DDoS Protection subscription a zone gets one override that applies to all
 * requests; with it, up to ten overrides scoped by expression, evaluated in order (the first match applies), and the
 * `log` action. FlareHub cannot see the subscription, so Enterprise zones may use all of it and Cloudflare decides.
 */

export const DDOS_PHASE = 'ddos_l7';
const REF = { type: 'ruleset' as const, key: DDOS_PHASE };

/** "Cloudflare HTTP DDoS Attack Protection": used when Cloudflare's rulesets list does not name it. */
export const DDOS_RULESET_ID = '4d21379b4f9f4bb088e0729962c8b3cf';
/** High (Cloudflare's default), medium, low and "essentially off". */
export const DDOS_SENSITIVITIES = ['default', 'medium', 'low', 'eoff'] as const;
export const DDOS_ACTIONS = ['block', 'managed_challenge', 'challenge', 'log'] as const;
export const DDOS_MAX_OVERRIDES = 10;

export type DdosSensitivity = (typeof DDOS_SENSITIVITIES)[number];
export type DdosAction = (typeof DDOS_ACTIONS)[number];

export interface DdosLevels {
  action?: DdosAction;
  sensitivity_level?: DdosSensitivity;
}
export interface DdosCategoryOverride extends DdosLevels { category: string }
export interface DdosRuleOverride extends DdosLevels { id: string }
export interface DdosOverrides extends DdosLevels {
  categories: DdosCategoryOverride[];
  rules: DdosRuleOverride[];
}

export interface DdosOverride {
  ruleId: string;
  description: string;
  /** Which requests it applies to; `true` is all of them. */
  expression: string;
  enabled: boolean;
  overrides: DdosOverrides;
  /** 1-based position in the phase: the first matching override applies. */
  position: number;
  /** An enabled override for all requests comes before it, so it never applies. */
  ineffective: boolean;
}

export interface DdosOverview {
  entrypointId: string | null;
  managed: { id: string; name: string; description: string; version: string | null; lastUpdated: string | null };
  /** Scoped overrides, more than one override and the `log` action (Enterprise with Advanced DDoS Protection). */
  advanced: boolean;
  maxOverrides: number;
  regexAllowed: boolean;
  overrides: DdosOverride[];
  /** Rules of the phase that are not overrides of the HTTP DDoS ruleset: left as they are. */
  otherRules: number;
}

const str = (value: unknown) => (typeof value === 'string' ? value : '');
const obj = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const isSensitivity = (value: unknown): value is DdosSensitivity => (DDOS_SENSITIVITIES as readonly unknown[]).includes(value);
const isAction = (value: unknown): value is DdosAction => (DDOS_ACTIONS as readonly unknown[]).includes(value);
const levels = (source: Record<string, unknown>): DdosLevels => ({
  ...(isAction(source.action) ? { action: source.action } : {}),
  ...(isSensitivity(source.sensitivity_level) ? { sensitivity_level: source.sensitivity_level } : {}),
});

export const isAdvanced = (plan: PlanId) => plan === 'enterprise';

// ---- Reading -----------------------------------------------------------------------------------

interface CfRuleset {
  id: string;
  name?: string;
  description?: string;
  kind?: string;
  phase?: string;
  version?: string;
  last_updated?: string;
}

/** The HTTP DDoS managed ruleset in one page of Cloudflare's zone rulesets list, if it is there. */
export function ddosRulesetOf(page: unknown): DdosOverview['managed'] | null {
  const found = (Array.isArray(page) ? page as CfRuleset[] : []).find((ruleset) => ruleset.kind === 'managed' && ruleset.phase === DDOS_PHASE);
  return found ? {
    id: found.id, name: found.name || 'HTTP DDoS Attack Protection', description: found.description ?? '',
    version: found.version ?? null, lastUpdated: found.last_updated ?? null,
  } : null;
}

const FALLBACK: DdosOverview['managed'] = {
  id: DDOS_RULESET_ID, name: 'HTTP DDoS Attack Protection', description: '', version: null, lastUpdated: null,
};

export function parseDdosOverrides(raw: unknown): DdosOverrides {
  const source = obj(raw);
  const categories = Array.isArray(source.categories) ? source.categories : [];
  const rules = Array.isArray(source.rules) ? source.rules : [];
  return {
    ...levels(source),
    categories: categories.map(obj).filter((entry) => str(entry.category)).map((entry) => ({ category: str(entry.category), ...levels(entry) })),
    rules: rules.map(obj).filter((entry) => str(entry.id)).map((entry) => ({ id: str(entry.id), ...levels(entry) })),
  };
}

export function buildDdosOverview(plan: PlanId, state: RulesetState, managed: DdosOverview['managed'] | null): DdosOverview {
  const overrides: DdosOverride[] = [];
  let otherRules = 0;
  let rulesetId = managed?.id ?? null;
  let catchAll = false;
  state.rules.forEach((rule, index) => {
    const params = obj(rule.action_parameters);
    const target = str(params.id);
    // Without a listed ruleset, the first execute rule of the phase names it.
    if (rule.action === 'execute' && target && (!rulesetId || target === rulesetId)) {
      rulesetId = target;
      const expression = str(rule.expression).trim() || 'true';
      const enabled = rule.enabled !== false;
      overrides.push({
        ruleId: str(rule.id), description: str(rule.description), expression, enabled,
        overrides: parseDdosOverrides(params.overrides), position: index + 1, ineffective: catchAll,
      });
      if (enabled && expression === 'true') catchAll = true;
    } else otherRules++;
  });
  const advanced = isAdvanced(plan);
  return {
    entrypointId: state.id ?? null,
    managed: managed ?? (rulesetId && rulesetId !== DDOS_RULESET_ID ? { ...FALLBACK, id: rulesetId } : FALLBACK),
    advanced,
    maxOverrides: advanced ? DDOS_MAX_OVERRIDES : 1,
    regexAllowed: regexAllowed(plan),
    overrides,
    otherRules,
  };
}

async function findDdosRuleset(ctx: ZoneContext): Promise<DdosOverview['managed'] | null> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await cfFetch<CfRuleset[]>(ctx.auth, zonePath(ctx, '/rulesets'), { priority: ctx.priority, query: { cursor } });
    const found = ddosRulesetOf(page.result);
    if (found) return found;
    cursor = (page.result_info as { cursors?: { after?: string } } | undefined)?.cursors?.after;
    if (cursor && seen.has(cursor)) break;
    if (cursor) seen.add(cursor);
  } while (cursor);
  return null;
}

export async function readHttpDdos(ctx: ZoneContext) {
  const [state, managed] = await Promise.all([readResource(ctx, REF) as Promise<RulesetState>, findDdosRuleset(ctx)]);
  return { state, overview: buildDdosOverview(ctx.plan, state, managed) };
}

/** The managed ruleset's rules and tags, to choose rule and tag overrides from. */
export async function readDdosRules(ctx: ZoneContext) {
  const { overview } = await readHttpDdos(ctx);
  return readManagedRuleset(ctx, overview.managed.id);
}

// ---- Writing -----------------------------------------------------------------------------------

export interface DdosWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: DdosOverview;
}

export interface DdosOverrideInput {
  description: string;
  expression: string;
  enabled: boolean;
  overrides: DdosOverrides;
}

export interface DdosOverridePatch extends Partial<DdosOverrideInput> {
  /** Move it to the top of the phase, in front of an override for all requests. */
  first?: boolean;
}

function planRequired(ctx: ZoneContext, message: string, code = 'plan_required'): ApiError {
  return new ApiError(422, `${message} This zone is on the ${ctx.plan} plan.`, {
    issues: [{ code, message }], plan: ctx.plan, requires: ['enterprise'],
  });
}

function checkInput(ctx: ZoneContext, input: DdosOverrideInput) {
  const advanced = isAdvanced(ctx.plan);
  const scoped = input.expression.trim() !== 'true';
  if (scoped && !advanced) throw planRequired(ctx, 'Overrides for some requests only need Enterprise with Advanced DDoS Protection; on other plans the override applies to all requests.');
  const all = [input.overrides, ...input.overrides.categories, ...input.overrides.rules];
  if (!advanced && all.some((entry) => entry.action === 'log')) {
    throw planRequired(ctx, 'The Log action needs Enterprise with Advanced DDoS Protection.');
  }
  if (scoped && !regexAllowed(ctx.plan)) {
    const regex = usesRegex(input.expression);
    if (regex.uses) throw new ApiError(422, `The scope uses the regular-expression operator '${regex.operator}', which is not available on the ${ctx.plan} plan.`, {
      issues: [{ code: 'regex_not_allowed', message: `'${regex.operator}' needs the Business plan or higher` }], plan: ctx.plan,
    });
  }
  const tags = new Set<string>();
  for (const entry of input.overrides.categories) {
    if (tags.has(entry.category)) throw new ApiError(400, `Tag '${entry.category}' is overridden twice`);
    tags.add(entry.category);
  }
  const ids = new Set<string>();
  for (const entry of input.overrides.rules) {
    if (ids.has(entry.id)) throw new ApiError(400, `Rule ${entry.id} is overridden twice`);
    ids.add(entry.id);
  }
}

/** Tag and rule entries that change nothing are dropped. */
function normalize(overrides: DdosOverrides): DdosOverrides {
  const keep = <T extends DdosLevels>(entries: T[]) => entries.filter((entry) => entry.action || entry.sensitivity_level);
  return { ...overrides, categories: keep(overrides.categories), rules: keep(overrides.rules) };
}

/** The overrides object Cloudflare expects: empty parts left out. */
function overridesBody(overrides: DdosOverrides): Record<string, unknown> | undefined {
  const body: Record<string, unknown> = {
    ...levels(overrides as unknown as Record<string, unknown>),
    ...(overrides.categories.length ? { categories: overrides.categories } : {}),
    ...(overrides.rules.length ? { rules: overrides.rules } : {}),
  };
  return Object.keys(body).length ? body : undefined;
}

function summarize(input: DdosOverrideInput): string {
  const { overrides } = input;
  const parts = [
    overrides.sensitivity_level && `sensitivity ${overrides.sensitivity_level}`,
    overrides.action && `action ${overrides.action}`,
    overrides.categories.length && `${overrides.categories.length} tag override(s)`,
    overrides.rules.length && `${overrides.rules.length} rule override(s)`,
  ].filter(Boolean);
  const scope = input.expression.trim() === 'true' ? 'all requests' : 'matching requests';
  return `${scope}: ${parts.length ? parts.join(', ') : 'Cloudflare defaults'}`;
}

async function write(
  ctx: ZoneContext,
  actor: Actor,
  read: Awaited<ReturnType<typeof readHttpDdos>>,
  change: { method: 'POST' | 'PATCH' | 'DELETE'; ruleId?: string; body?: Record<string, unknown>; action: string; summary: string },
): Promise<DdosWriteResult> {
  const { state, overview } = read;
  if (!state.id) {
    if (change.method !== 'POST' || !change.body) throw new ApiError(404, 'This zone has no HTTP DDoS overrides yet');
    const { position: _position, ...rule } = change.body;
    const res = await applyResourceChange(ctx, REF, { id: null, description: state.description ?? '', rules: [rule] }, {
      actor, action: change.action, summary: change.summary, before: state,
    });
    const after = (res.after ?? state) as RulesetState;
    return { snapshotId: res.snapshotId, changed: res.changed, overview: buildDdosOverview(ctx.plan, after, overview.managed) };
  }
  const { snapshotId, after } = await writeEntrypointRule(ctx, DDOS_PHASE, state, change, actor);
  return { snapshotId, changed: true, overview: buildDdosOverview(ctx.plan, after, overview.managed) };
}

function overrideRule(input: DdosOverrideInput, rulesetId: string, base: Record<string, unknown> = {}): Record<string, unknown> {
  const params: Record<string, unknown> = { ...obj(base.action_parameters), id: rulesetId };
  const body = overridesBody(input.overrides);
  if (body) params.overrides = body;
  else delete params.overrides;
  return {
    ...base,
    action: 'execute',
    expression: input.expression.trim(),
    description: input.description,
    // Cloudflare enables a rule unless told otherwise; an unchanged rule stays byte-for-byte the same.
    ...(input.enabled && base.enabled === undefined ? {} : { enabled: input.enabled }),
    action_parameters: params,
  };
}

const label = (description: string) => (description ? `'${description.slice(0, 80)}'` : 'HTTP DDoS override');

export async function createDdosOverride(ctx: ZoneContext, actor: Actor, raw: DdosOverrideInput): Promise<DdosWriteResult> {
  const input = { ...raw, overrides: normalize(raw.overrides) };
  const read = await readHttpDdos(ctx);
  const { overview } = read;
  if (overview.overrides.length >= overview.maxOverrides) {
    throw overview.advanced
      ? new ApiError(422, `A zone can have at most ${DDOS_MAX_OVERRIDES} HTTP DDoS overrides.`, { issues: [{ code: 'limit_reached', message: 'Override limit reached' }] })
      : planRequired(ctx, 'More than one HTTP DDoS override needs Enterprise with Advanced DDoS Protection; edit the existing one instead.');
  }
  checkInput(ctx, input);
  // The first matching override applies: scoped ones go first, one for all requests last.
  const scoped = input.expression.trim() !== 'true';
  return write(ctx, actor, read, {
    method: 'POST', body: { ...overrideRule(input, overview.managed.id), ...(scoped ? { position: { index: 1 } } : {}) },
    action: 'ddos.override.create', summary: `Add HTTP DDoS override ${label(input.description)} (${summarize(input)})`,
  });
}

export async function updateDdosOverride(ctx: ZoneContext, actor: Actor, ruleId: string, patch: DdosOverridePatch): Promise<DdosWriteResult> {
  const read = await readHttpDdos(ctx);
  const existing = read.overview.overrides.find((override) => override.ruleId === ruleId);
  if (!existing) throw new ApiError(404, `HTTP DDoS override ${ruleId} was not found`);
  const { first, ...fields } = patch;
  const move = first === true && existing.position !== 1;
  const input: DdosOverrideInput = {
    description: fields.description ?? existing.description,
    expression: fields.expression ?? existing.expression,
    enabled: fields.enabled ?? existing.enabled,
    overrides: normalize(fields.overrides ?? existing.overrides),
  };
  // Re-checking an unchanged scope would lock a zone that moved down a plan out of editing its sensitivity.
  checkInput(ctx, { ...input, expression: fields.expression ?? 'true', overrides: fields.overrides ?? { categories: [], rules: [] } });
  const current = writableRule(read.state.rules[existing.position - 1]);
  const rule = overrideRule(input, read.overview.managed.id, current);
  const unchanged = jsonEqual(current, rule);
  if (unchanged && !move) return { snapshotId: null, changed: false, overview: read.overview };
  const name = label(input.description);
  const kind = unchanged ? 'move' : !move && jsonEqual({ ...current, enabled: input.enabled }, rule) ? (input.enabled ? 'enable' : 'disable') : 'update';
  const summary = {
    move: `Move HTTP DDoS override ${name} to the top`,
    enable: `Enable HTTP DDoS override ${name}`,
    disable: `Disable HTTP DDoS override ${name}`,
    update: `Update HTTP DDoS override ${name} (${summarize(input)})${move ? ' and move it to the top' : ''}`,
  }[kind];
  return write(ctx, actor, read, {
    method: 'PATCH', ruleId, body: move ? { ...rule, position: { index: 1 } } : rule, action: `ddos.override.${kind}`, summary,
  });
}

export async function deleteDdosOverride(ctx: ZoneContext, actor: Actor, ruleId: string): Promise<DdosWriteResult> {
  const read = await readHttpDdos(ctx);
  const existing = read.overview.overrides.find((override) => override.ruleId === ruleId);
  if (!existing) throw new ApiError(404, `HTTP DDoS override ${ruleId} was not found`);
  return write(ctx, actor, read, {
    method: 'DELETE', ruleId, action: 'ddos.override.delete',
    summary: `Remove HTTP DDoS override ${label(existing.description)}: Cloudflare defaults apply again${read.overview.overrides.length > 1 ? ' to the requests it matched' : ''}`,
  });
}
