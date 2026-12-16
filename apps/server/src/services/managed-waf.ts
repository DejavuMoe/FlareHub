import { cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { regexAllowed, usesRegex, writeEntrypointRule } from './rulesets';
import { applyResourceChange } from './snapshots';
import type { Actor, PlanId, ZoneContext } from './zone-context';
import { jsonEqual, readResource, writableRule, zonePath, type RulesetState } from './zone-resources';

/**
 * WAF managed rules of a zone. They live in the zone's entry point ruleset of the `http_request_firewall_managed`
 * phase:
 * - a deployment is an `execute` rule naming a managed ruleset, with `overrides` for the whole ruleset, for tags
 *   (`categories`) and for single rules;
 * - an exception is a `skip` rule; it only affects the `execute` rules after it, so new exceptions go first.
 * Writes go through the rule-level endpoints (rule ids stay stable), each with a snapshot of the phase and an audit
 * entry; a zone without the entry point yet gets it through the snapshot-tracked PUT.
 */

export const MANAGED_PHASE = 'http_request_firewall_managed';
const REF = { type: 'ruleset' as const, key: MANAGED_PHASE };

export const OWASP_ID = '4814384a9e5d4991b9815dcfc25d2f1f';
/** "949110: Inbound Anomaly Score Exceeded", the OWASP rule that acts once the score reaches the threshold. */
export const OWASP_SCORE_RULE = '6179ae15870a4bb7b2d480d4843b323c';
/** Cloudflare's sensitivity names for the OWASP anomaly score threshold. */
export const OWASP_THRESHOLDS = { high: 25, medium: 40, low: 60 } as const;
/** Paranoia level the dashboard deploys with; FlareHub deploys OWASP the same way. */
const OWASP_DEFAULT_LEVEL = 1;

export type ManagedKey = 'cloudflare' | 'owasp' | 'credentials' | 'free';

const PAID: PlanId[] = ['pro', 'business', 'enterprise'];

/** Managed rulesets known by id, with the plans that may deploy them. Others are listed as Cloudflare names them. */
const KNOWN: Record<string, { key: ManagedKey; plans: PlanId[]; deprecated?: boolean }> = {
  efb7b8c949ac4650a09736fc376e9aee: { key: 'cloudflare', plans: PAID },
  [OWASP_ID]: { key: 'owasp', plans: PAID },
  c2e184081120413c86c3ab7e14069605: { key: 'credentials', plans: PAID, deprecated: true },
  '77454fe2d30c4220b5701f6fdfb893ba': { key: 'free', plans: ['free', ...PAID] },
};

/** Actions the dashboard offers for managed rule overrides. */
export const MANAGED_ACTIONS = ['block', 'managed_challenge', 'js_challenge', 'challenge', 'log'] as const;

export interface CategoryOverride {
  category: string;
  action?: string;
  enabled?: boolean;
}

export interface RuleOverride {
  id: string;
  action?: string;
  enabled?: boolean;
  score_threshold?: number;
}

export interface Overrides {
  action?: string;
  enabled?: boolean;
  categories: CategoryOverride[];
  rules: RuleOverride[];
}

export interface OwaspSettings {
  /** 1 (fewest false positives) to 4 (strictest): levels above it are switched off. */
  paranoiaLevel: number;
  /** Anomaly score threshold; `null` keeps Cloudflare's default (40, medium). */
  scoreThreshold: number | null;
  /** Action once the threshold is reached; `null` keeps Cloudflare's default (block). */
  action: string | null;
}

export interface ManagedRulesetInfo {
  id: string;
  name: string;
  description: string;
  version: string | null;
  lastUpdated: string | null;
  key: ManagedKey | null;
  /** Plans that may deploy it, when known. */
  plans: PlanId[] | null;
  /** Whether this zone's plan may deploy it (true when unknown: Cloudflare decides). */
  available: boolean;
  deprecated: boolean;
}

export interface Deployment {
  ruleId: string;
  rulesetId: string;
  name: string;
  enabled: boolean;
  /** Which requests it runs on; `true` is all of them. */
  expression: string;
  overrides: Overrides;
  owasp: OwaspSettings | null;
  /** 1-based position in the phase. */
  position: number;
}

export type SkipTarget =
  | { kind: 'all' }
  | { kind: 'rulesets'; rulesetIds: string[] }
  | { kind: 'rules'; rules: Record<string, string[]> };

export interface WafException {
  ruleId: string;
  description: string;
  expression: string;
  enabled: boolean;
  /** `null` for a skip FlareHub cannot describe: everything else about the exception can be edited, its skip is kept. */
  skip: SkipTarget | null;
  logging: boolean;
  position: number;
  /** No deployment it skips comes after it, so it has no effect. */
  ineffective: boolean;
}

export interface ManagedOverview {
  entrypointId: string | null;
  regexAllowed: boolean;
  rulesets: ManagedRulesetInfo[];
  deployments: Deployment[];
  exceptions: WafException[];
  /** Rules of the phase that are neither: left as they are. */
  otherRules: number;
}

// ---- Reading -----------------------------------------------------------------------------------

interface CfRuleset {
  id: string;
  name?: string;
  description?: string;
  kind?: string;
  phase?: string;
  version?: string;
  last_updated?: string;
  rules?: Array<Record<string, unknown>>;
}

const str = (value: unknown) => (typeof value === 'string' ? value : '');
const obj = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const optionalAction = (value: unknown) => (typeof value === 'string' && value ? { action: value } : {});
const optionalEnabled = (value: unknown) => (typeof value === 'boolean' ? { enabled: value } : {});

/** The managed rulesets this zone can see in the phase, as Cloudflare lists them. */
export async function listManagedRulesets(ctx: ZoneContext): Promise<ManagedRulesetInfo[]> {
  const found: ManagedRulesetInfo[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await cfFetch<CfRuleset[]>(ctx.auth, zonePath(ctx, '/rulesets'), { priority: ctx.priority, query: { cursor } });
    found.push(...managedRulesetsOf(ctx.plan, page.result));
    cursor = (page.result_info as { cursors?: { after?: string } } | undefined)?.cursors?.after;
    if (cursor && seen.has(cursor)) break;
    if (cursor) seen.add(cursor);
  } while (cursor);
  return found;
}

/** The phase's managed rulesets in one page of Cloudflare's zone rulesets list. */
export function managedRulesetsOf(plan: PlanId, page: unknown): ManagedRulesetInfo[] {
  return (Array.isArray(page) ? page as CfRuleset[] : [])
    .filter((ruleset) => ruleset.kind === 'managed' && ruleset.phase === MANAGED_PHASE)
    .map((ruleset) => rulesetInfo(plan, ruleset));
}

function rulesetInfo(plan: PlanId, ruleset: CfRuleset): ManagedRulesetInfo {
  const known = KNOWN[ruleset.id];
  return {
    id: ruleset.id,
    name: ruleset.name || ruleset.id,
    description: ruleset.description ?? '',
    version: ruleset.version ?? null,
    lastUpdated: ruleset.last_updated ?? null,
    key: known?.key ?? null,
    plans: known?.plans ?? null,
    available: known ? known.plans.includes(plan) : true,
    deprecated: Boolean(known?.deprecated),
  };
}

export function parseOverrides(raw: unknown): Overrides {
  const source = obj(raw);
  const categories = Array.isArray(source.categories) ? source.categories : [];
  const rules = Array.isArray(source.rules) ? source.rules : [];
  return {
    ...optionalAction(source.action),
    ...optionalEnabled(source.enabled),
    categories: categories.map(obj).filter((entry) => str(entry.category)).map((entry) => ({
      category: str(entry.category), ...optionalAction(entry.action), ...optionalEnabled(entry.enabled),
    })),
    rules: rules.map(obj).filter((entry) => str(entry.id)).map((entry) => ({
      id: str(entry.id), ...optionalAction(entry.action), ...optionalEnabled(entry.enabled),
      ...(typeof entry.score_threshold === 'number' ? { score_threshold: entry.score_threshold } : {}),
    })),
  };
}

const PARANOIA = /^paranoia-level-([1-4])$/;

export function owaspSettings(overrides: Overrides): OwaspSettings {
  const off = overrides.categories
    .filter((entry) => PARANOIA.test(entry.category) && entry.enabled === false)
    .map((entry) => Number(PARANOIA.exec(entry.category)![1]));
  const score = overrides.rules.find((rule) => rule.id === OWASP_SCORE_RULE);
  return {
    paranoiaLevel: off.length ? Math.max(1, Math.min(...off) - 1) : 4,
    scoreThreshold: score?.score_threshold ?? null,
    action: score?.action ?? null,
  };
}

/** Overrides with OWASP's paranoia level and score settings applied; other overrides are kept. */
export function applyOwasp(overrides: Overrides, settings: OwaspSettings): Overrides {
  const categories = overrides.categories.filter((entry) => !PARANOIA.test(entry.category));
  for (let level = settings.paranoiaLevel + 1; level <= 4; level++) categories.push({ category: `paranoia-level-${level}`, enabled: false });
  const others = overrides.rules.filter((rule) => rule.id !== OWASP_SCORE_RULE);
  const current = overrides.rules.find((rule) => rule.id === OWASP_SCORE_RULE);
  const { score_threshold: _threshold, action: _action, ...rest } = current ?? { id: OWASP_SCORE_RULE };
  const score: RuleOverride = {
    ...rest, id: OWASP_SCORE_RULE,
    ...(settings.scoreThreshold !== null ? { score_threshold: settings.scoreThreshold } : {}),
    ...(settings.action !== null ? { action: settings.action } : {}),
  };
  const keep = Object.keys(score).length > 1;
  return { ...overrides, categories, rules: keep ? [...others, score] : others };
}

/** What a skip rule skips, or `null` when it carries more than FlareHub edits (so an edit never drops a part of it). */
function parseSkip(params: Record<string, unknown>): SkipTarget | null {
  if (Object.keys(params).length !== 1) return null;
  if (params.ruleset === 'current') return { kind: 'all' };
  if (Array.isArray(params.rulesets)) return { kind: 'rulesets', rulesetIds: params.rulesets.map(str).filter(Boolean) };
  const rules = obj(params.rules);
  if (Object.keys(rules).length) {
    return { kind: 'rules', rules: Object.fromEntries(Object.entries(rules).map(([id, ids]) => [id, Array.isArray(ids) ? ids.map(str).filter(Boolean) : []])) };
  }
  return null;
}

function skipParams(skip: SkipTarget): Record<string, unknown> {
  switch (skip.kind) {
    case 'all': return { ruleset: 'current' };
    case 'rulesets': return { rulesets: skip.rulesetIds };
    case 'rules': return { rules: skip.rules };
  }
}

/** Ruleset ids a skip applies to (`null`: every deployment after it). */
function skipTargets(skip: SkipTarget | null): Set<string> | null {
  if (!skip || skip.kind === 'all') return null;
  return new Set(skip.kind === 'rulesets' ? skip.rulesetIds : Object.keys(skip.rules));
}

export function buildOverview(plan: PlanId, state: RulesetState, listed: ManagedRulesetInfo[]): ManagedOverview {
  const names = new Map(listed.map((ruleset) => [ruleset.id, ruleset.name]));
  const deployments: Deployment[] = [];
  const exceptions: WafException[] = [];
  let otherRules = 0;
  state.rules.forEach((rule, index) => {
    const params = obj(rule.action_parameters);
    const common = { ruleId: str(rule.id), expression: str(rule.expression), enabled: rule.enabled !== false, position: index + 1 };
    if (rule.action === 'execute' && str(params.id)) {
      const overrides = parseOverrides(params.overrides);
      const rulesetId = str(params.id);
      deployments.push({
        ...common, rulesetId, name: names.get(rulesetId) ?? (str(rule.description) || rulesetId),
        overrides, owasp: rulesetId === OWASP_ID ? owaspSettings(overrides) : null,
      });
    } else if (rule.action === 'skip') {
      exceptions.push({
        ...common, description: str(rule.description), skip: parseSkip(params),
        logging: obj(rule.logging).enabled !== false, ineffective: false,
      });
    } else otherRules++;
  });
  for (const exception of exceptions) {
    const targets = skipTargets(exception.skip);
    exception.ineffective = !deployments.some((deployment) => deployment.position > exception.position && (!targets || targets.has(deployment.rulesetId)));
  }
  // A deployed ruleset Cloudflare did not list (e.g. retired) still shows up, by the name its rule carries.
  const rulesets = [...listed];
  for (const deployment of deployments) {
    if (!rulesets.some((ruleset) => ruleset.id === deployment.rulesetId)) {
      rulesets.push(rulesetInfo(plan, { id: deployment.rulesetId, name: deployment.name }));
    }
  }
  return { entrypointId: state.id ?? null, regexAllowed: regexAllowed(plan), rulesets, deployments, exceptions, otherRules };
}

export async function readManagedWaf(ctx: ZoneContext) {
  const [state, listed] = await Promise.all([readResource(ctx, REF) as Promise<RulesetState>, listManagedRulesets(ctx)]);
  return { state, listed, overview: buildOverview(ctx.plan, state, listed) };
}

export interface ManagedRule {
  id: string;
  description: string;
  action: string;
  enabled: boolean;
  categories: string[];
}

/** A managed ruleset's rules and tags (tag → number of rules), to choose overrides and exceptions from. */
export async function readManagedRuleset(ctx: ZoneContext, rulesetId: string) {
  const res = await cfFetch<CfRuleset>(ctx.auth, zonePath(ctx, `/rulesets/${encodeURIComponent(rulesetId)}`), { priority: ctx.priority });
  const ruleset = res.result;
  if (!ruleset || ruleset.kind !== 'managed') throw new ApiError(404, `Ruleset ${rulesetId} is not a managed ruleset`);
  const rules: ManagedRule[] = (ruleset.rules ?? []).map((rule) => ({
    id: str(rule.id),
    description: str(rule.description),
    action: str(rule.action),
    enabled: rule.enabled !== false,
    categories: Array.isArray(rule.categories) ? rule.categories.map(str).filter(Boolean) : [],
  }));
  const counts = new Map<string, number>();
  for (const rule of rules) for (const category of rule.categories) counts.set(category, (counts.get(category) ?? 0) + 1);
  return {
    ruleset: rulesetInfo(ctx.plan, ruleset),
    rules,
    categories: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// ---- Writing -----------------------------------------------------------------------------------

export interface WafWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: ManagedOverview;
}

function rejectRegex(ctx: ZoneContext, expression: string, what: string) {
  if (regexAllowed(ctx.plan)) return;
  const regex = usesRegex(expression);
  if (regex.uses) {
    throw new ApiError(422, `${what} uses the regular-expression operator '${regex.operator}', which is not available on the ${ctx.plan} plan.`, {
      issues: [{ code: 'regex_not_allowed', message: `'${regex.operator}' needs the Business plan or higher` }], plan: ctx.plan,
    });
  }
}

/** The overrides object Cloudflare expects: empty parts left out. */
function overridesBody(overrides: Overrides): Record<string, unknown> | undefined {
  const body: Record<string, unknown> = {
    ...optionalAction(overrides.action), ...optionalEnabled(overrides.enabled),
    ...(overrides.categories.length ? { categories: overrides.categories } : {}),
    ...(overrides.rules.length ? { rules: overrides.rules } : {}),
  };
  return Object.keys(body).length ? body : undefined;
}

function describeOverrides(rulesetId: string, overrides: Overrides): string {
  if (rulesetId === OWASP_ID) {
    const owasp = owaspSettings(overrides);
    return `PL${owasp.paranoiaLevel}, threshold ${owasp.scoreThreshold ?? 'default'}, ${owasp.action ?? 'default action'}`;
  }
  const parts = [
    overrides.action && `action ${overrides.action}`,
    overrides.enabled !== undefined && `all rules ${overrides.enabled ? 'on' : 'off'}`,
    overrides.categories.length && `${overrides.categories.length} tag override(s)`,
    overrides.rules.length && `${overrides.rules.length} rule override(s)`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'no overrides';
}

/** Applies one change: creates the entry point with it when the zone has none yet, else one rule-level write. */
async function write(
  ctx: ZoneContext,
  actor: Actor,
  read: Awaited<ReturnType<typeof readManagedWaf>>,
  change: { method: 'POST' | 'PATCH' | 'DELETE'; ruleId?: string; body?: Record<string, unknown>; action: string; summary: string },
): Promise<WafWriteResult> {
  const { state, listed } = read;
  if (!state.id) {
    if (change.method !== 'POST' || !change.body) throw new ApiError(404, 'This zone has no managed rules configured yet');
    const { position: _position, ...rule } = change.body;
    const res = await applyResourceChange(ctx, REF, { id: null, description: state.description ?? '', rules: [rule] }, {
      actor, action: change.action, summary: change.summary, before: state,
    });
    const after = (res.after ?? state) as RulesetState;
    return { snapshotId: res.snapshotId, changed: res.changed, overview: buildOverview(ctx.plan, after, listed) };
  }
  const { snapshotId, after } = await writeEntrypointRule(ctx, MANAGED_PHASE, state, change, actor);
  return { snapshotId, changed: true, overview: buildOverview(ctx.plan, after, listed) };
}

export interface DeploymentInput {
  enabled: boolean;
  expression: string;
  overrides: Overrides;
  owasp?: OwaspSettings;
}

/** Deploys a managed ruleset, or updates its deployment in place (keeping its position). */
export async function saveDeployment(ctx: ZoneContext, actor: Actor, rulesetId: string, input: DeploymentInput): Promise<WafWriteResult> {
  const read = await readManagedWaf(ctx);
  const info = read.overview.rulesets.find((ruleset) => ruleset.id === rulesetId);
  if (!info) throw new ApiError(404, `Managed ruleset ${rulesetId} is not available to this zone`);
  const existing = read.overview.deployments.find((deployment) => deployment.rulesetId === rulesetId);
  if (!existing && !info.available) {
    throw new ApiError(422, `${info.name} needs the ${info.plans?.[0] ?? 'pro'} plan or higher; this zone is on ${ctx.plan}.`, {
      issues: [{ code: 'plan_required', message: `${info.name} is not available on the ${ctx.plan} plan` }], plan: ctx.plan, requires: info.plans,
    });
  }
  rejectRegex(ctx, input.expression, `The scope of ${info.name}`);
  let overrides = input.overrides;
  if (rulesetId === OWASP_ID) {
    // A fresh OWASP deployment starts at paranoia level 1, as the dashboard deploys it.
    const settings = input.owasp ?? (existing ? null : { paranoiaLevel: OWASP_DEFAULT_LEVEL, scoreThreshold: null, action: null });
    if (settings) overrides = applyOwasp(overrides, settings);
  }

  const current = existing ? writableRule(read.state.rules[existing.position - 1]) : null;
  const params = { ...obj(current?.action_parameters), id: rulesetId } as Record<string, unknown>;
  const body = overridesBody(overrides);
  if (body) params.overrides = body;
  else delete params.overrides;
  const rule: Record<string, unknown> = {
    ...(current ?? {}),
    action: 'execute',
    expression: input.expression,
    enabled: input.enabled,
    description: str(current?.description) || info.name,
    action_parameters: params,
  };
  if (current && jsonEqual(current, rule)) return { snapshotId: null, changed: false, overview: read.overview };

  const onlyToggle = current && jsonEqual({ ...current, enabled: input.enabled }, rule);
  const verb = !existing ? 'Deploy' : onlyToggle ? (input.enabled ? 'Enable' : 'Disable') : 'Update';
  const action = !existing ? 'waf.managed.deploy' : onlyToggle ? (input.enabled ? 'waf.managed.enable' : 'waf.managed.disable') : 'waf.managed.update';
  const scope = input.expression.trim() === 'true' ? '' : ' on matching requests';
  return write(ctx, actor, read, {
    method: existing ? 'PATCH' : 'POST', ruleId: existing?.ruleId, body: rule, action,
    summary: onlyToggle ? `${verb} ${info.name}` : `${verb} ${info.name}${scope} (${describeOverrides(rulesetId, overrides)})`,
  });
}

/** Turns a deployment on or off without touching its overrides. */
export async function setDeploymentEnabled(ctx: ZoneContext, actor: Actor, rulesetId: string, enabled: boolean): Promise<WafWriteResult> {
  const read = await readManagedWaf(ctx);
  const existing = read.overview.deployments.find((deployment) => deployment.rulesetId === rulesetId);
  if (!existing) throw new ApiError(404, `Managed ruleset ${rulesetId} is not deployed on this zone`);
  return saveDeployment(ctx, actor, rulesetId, { enabled, expression: existing.expression, overrides: existing.overrides });
}

export async function removeDeployment(ctx: ZoneContext, actor: Actor, rulesetId: string): Promise<WafWriteResult> {
  const read = await readManagedWaf(ctx);
  const existing = read.overview.deployments.find((deployment) => deployment.rulesetId === rulesetId);
  if (!existing) throw new ApiError(404, `Managed ruleset ${rulesetId} is not deployed on this zone`);
  return write(ctx, actor, read, { method: 'DELETE', ruleId: existing.ruleId, action: 'waf.managed.remove', summary: `Remove ${existing.name}` });
}

export interface ExceptionInput {
  description: string;
  expression: string;
  enabled: boolean;
  logging: boolean;
  skip: SkipTarget;
}

function describeSkip(skip: SkipTarget, names: Map<string, string>): string {
  switch (skip.kind) {
    case 'all': return 'all managed rules';
    case 'rulesets': return skip.rulesetIds.map((id) => names.get(id) ?? id).join(', ');
    case 'rules': {
      const count = Object.values(skip.rules).reduce((sum, ids) => sum + ids.length, 0);
      return `${count} rule(s) of ${Object.keys(skip.rules).map((id) => names.get(id) ?? id).join(', ')}`;
    }
  }
}

function checkSkip(skip: SkipTarget, overview: ManagedOverview) {
  const known = new Set(overview.rulesets.map((ruleset) => ruleset.id));
  const ids = skip.kind === 'rulesets' ? skip.rulesetIds : skip.kind === 'rules' ? Object.keys(skip.rules) : [];
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw new ApiError(400, `Not a managed ruleset of this zone: ${unknown.join(', ')}`);
}

/** The skip rule; without `skip` it keeps the parameters `base` has (a skip FlareHub cannot describe stays as it is). */
function exceptionRule(input: Omit<ExceptionInput, 'skip'> & { skip: SkipTarget | null }, base: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...base,
    action: 'skip',
    expression: input.expression,
    description: input.description,
    enabled: input.enabled,
    action_parameters: input.skip ? skipParams(input.skip) : obj(base.action_parameters),
    // An existing rule without `logging` logs (Cloudflare's default): leaving it out is not a change.
    ...('action' in base && base.logging === undefined && input.logging ? {} : { logging: { enabled: input.logging } }),
  };
}

/** Adds an exception in front of every deployment, so it applies to all of them. */
export async function createException(ctx: ZoneContext, actor: Actor, input: ExceptionInput): Promise<WafWriteResult> {
  const read = await readManagedWaf(ctx);
  rejectRegex(ctx, input.expression, 'The exception');
  checkSkip(input.skip, read.overview);
  const names = new Map(read.overview.rulesets.map((ruleset) => [ruleset.id, ruleset.name]));
  return write(ctx, actor, read, {
    method: 'POST', body: { ...exceptionRule(input), position: { index: 1 } }, action: 'waf.exception.create',
    summary: `Add WAF exception${input.description ? ` '${input.description.slice(0, 80)}'` : ''} skipping ${describeSkip(input.skip, names)}`,
  });
}

export interface ExceptionPatch extends Partial<ExceptionInput> {
  /** Move it to the top of the phase, so it applies to every deployment. */
  first?: boolean;
}

export async function updateException(ctx: ZoneContext, actor: Actor, ruleId: string, patch: ExceptionPatch): Promise<WafWriteResult> {
  const read = await readManagedWaf(ctx);
  const existing = read.overview.exceptions.find((exception) => exception.ruleId === ruleId);
  if (!existing) throw new ApiError(404, `Exception ${ruleId} was not found`);
  const { first, ...fields } = patch;
  const move = first === true && existing.position !== 1;
  const current = writableRule(read.state.rules[existing.position - 1]);
  const label = (existing.description || fields.description) ? `'${(fields.description ?? existing.description).slice(0, 80)}'` : 'WAF exception';
  // Moving alone keeps the rule as it is, even one whose skip FlareHub cannot describe.
  if (Object.keys(fields).length === 0) {
    if (!move) return { snapshotId: null, changed: false, overview: read.overview };
    return write(ctx, actor, read, {
      method: 'PATCH', ruleId, body: { ...current, position: { index: 1 } }, action: 'waf.exception.move',
      summary: `Move WAF exception ${label} to the top`,
    });
  }
  const skip = fields.skip ?? existing.skip;
  const input = {
    description: fields.description ?? existing.description, expression: fields.expression ?? existing.expression,
    enabled: fields.enabled ?? existing.enabled, logging: fields.logging ?? existing.logging, skip,
  };
  if (fields.expression !== undefined) rejectRegex(ctx, input.expression, 'The exception');
  if (fields.skip) checkSkip(fields.skip, read.overview);
  const rule = exceptionRule(input, current);
  if (jsonEqual(current, rule) && !move) return { snapshotId: null, changed: false, overview: read.overview };
  const onlyToggle = !move && jsonEqual({ ...current, enabled: input.enabled }, rule);
  return write(ctx, actor, read, {
    method: 'PATCH', ruleId, body: move ? { ...rule, position: { index: 1 } } : rule,
    action: onlyToggle ? (input.enabled ? 'waf.exception.enable' : 'waf.exception.disable') : 'waf.exception.update',
    summary: onlyToggle ? `${input.enabled ? 'Enable' : 'Disable'} WAF exception ${label}` : `Update WAF exception ${label}${move ? ' and move it to the top' : ''}`,
  });
}

export async function deleteException(ctx: ZoneContext, actor: Actor, ruleId: string): Promise<WafWriteResult> {
  const read = await readManagedWaf(ctx);
  const existing = read.overview.exceptions.find((exception) => exception.ruleId === ruleId);
  if (!existing) throw new ApiError(404, `Exception ${ruleId} was not found`);
  return write(ctx, actor, read, {
    method: 'DELETE', ruleId, action: 'waf.exception.delete',
    summary: `Delete WAF exception${existing.description ? ` '${existing.description.slice(0, 80)}'` : ''}`,
  });
}
