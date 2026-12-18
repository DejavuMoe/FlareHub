import {
  RULE_PACK_PHASE_IDS, RulePackSchema, findZoneSetting, planAllows, rulePackRef, rulePackRefPrefix, rulePackRuleDescription,
  type Capability, type PlanTier, type RulePack, type RulePackApplyResult, type RulePackDetail, type RulePackItem,
  type RulePackItemOutcome, type RulePackItemResult, type RulePackPreview, type RulePackPreviewItem, type RulePackRemoveResult,
  type RulePackRuleItem, type RulePackSummary,
} from '@flarehub/shared';
import { recordAudit } from '../audit/logger';
import { CloudflareApiError } from '../cloudflare/client';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { BUILTIN_RULE_PACKS } from '../data/rule-packs';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import {
  applyTarget, bulkJobsDraining, finalizeBulkJob, getBulkJob, isBlockedByPlan, markBulkJobRunning, resolveTarget, updateBulkItem,
  type BulkJobItemRow, type BulkJobRow, type TargetDef,
} from './power-tweaks';
import { RULESET_PHASES, applyRuleOperation, validateRule, type RuleInput } from './rulesets';
import type { Actor, ZoneContext } from './zone-context';
import { capabilityForResource, readResource, readResources, refId, type RulesetState } from './zone-resources';

// ---------------------------------------------------------------------------------------
// Rule packs (SPEC: Power Tweaks): named, versioned bundles of settings, Power Tweaks and ruleset rules.
//
// Built-in packs live in `data/rule-packs.ts`; packs an admin imports are stored whole in `rule_packs`. Applying a
// pack goes through the same audited, snapshotted write paths as the tweaks tab (`applyTarget`) and the rules editor
// (`applyRuleOperation`), so every change can be rolled back from the Snapshots tab. Rules carry the `ref`
// `fhpack_<pack>_<item>`: applying again finds them and only changes what differs.
// ---------------------------------------------------------------------------------------

const PLAN_ORDER: readonly PlanTier[] = ['free', 'pro', 'business', 'enterprise'];
const higherPlan = (a: PlanTier, b: PlanTier): PlanTier => (PLAN_ORDER.indexOf(a) >= PLAN_ORDER.indexOf(b) ? a : b);

/** Built-in packs, validated once at startup: a broken built-in pack is a bug and stops the server. */
const BUILTIN = new Map<string, RulePack>(BUILTIN_RULE_PACKS.map((input) => {
  const pack = RulePackSchema.parse(input);
  return [pack.id, pack];
}));

export function builtinPackIds(): string[] {
  return [...BUILTIN.keys()];
}

interface PackRow {
  id: string;
  name: string;
  version: string;
  pack_json: string;
  created_by: string | null;
  created_by_name: string | null;
  created_at: number;
  updated_at: number;
}

const SELECT = 'SELECT p.*, COALESCE(u.display_name, u.email) AS created_by_name FROM rule_packs p LEFT JOIN users u ON u.id = p.created_by';

// ---------------------------------------------------------------------------------------
// Plans and capabilities per item
// ---------------------------------------------------------------------------------------

/** The tweak or zone setting an item writes (rules have none). */
function targetOf(item: RulePackItem): TargetDef | null {
  if (item.kind === 'setting') return resolveTarget(`setting:${item.setting}`);
  if (item.kind === 'tweak') return resolveTarget(item.tweak);
  return null;
}

/** Lowest plan FlareHub knows the item needs, whatever the pack says. */
function intrinsicPlan(item: RulePackItem): PlanTier {
  if (item.kind === 'setting') return findZoneSetting(item.setting)?.minPlan ?? 'free';
  if (item.kind === 'tweak') {
    const def = targetOf(item);
    return PLAN_ORDER.find((plan) => def && !isBlockedByPlan(def.plans[plan])) ?? 'enterprise';
  }
  // The Log action of custom rules is Enterprise only; regular expressions need Business; Free rate limiting
  // counts by IP over 10 seconds only.
  if (item.phase === 'http_request_firewall_custom' && item.rule.action === 'log') return 'enterprise';
  const issues = validateRule(item.phase, 'free', desiredRule('x', item), 0);
  if (issues.some((issue) => issue.code === 'regex_not_allowed')) return 'business';
  if (issues.some((issue) => issue.code === 'ratelimit_free_restriction')) return 'pro';
  return 'free';
}

export function itemMinPlan(pack: RulePack, item: RulePackItem): PlanTier {
  return [pack.requires?.plan ?? 'free', item.requires?.plan ?? 'free', intrinsicPlan(item)].reduce(higherPlan);
}

/** The capability the item's write needs: the same one the tweaks tab, the settings page or the rules editor checks. */
export function itemCapability(item: RulePackItem): Capability {
  if (item.kind === 'rule') return 'rulesets:write';
  if (item.kind === 'tweak') return 'tweaks:write';
  return capabilityForResource('zone_setting', item.setting);
}

function itemTarget(item: RulePackItem): string {
  return item.kind === 'setting' ? item.setting : item.kind === 'tweak' ? item.tweak : item.phase;
}

function itemApi(item: RulePackItem): string {
  if (item.kind === 'rule') return `POST/PATCH /zones/{zone_id}/rulesets/{ruleset_id}/rules (${item.phase})`;
  return targetOf(item)?.api ?? '';
}

/** Resource written, as snapshots name it (`zone_setting:ssl`, `tiered_cache`, `ruleset:<phase>`). */
function itemResource(item: RulePackItem): string {
  if (item.kind === 'rule') return refId({ type: 'ruleset', key: item.phase });
  const def = targetOf(item);
  return def ? refId(def.resource) : itemTarget(item);
}

// ---------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------

/** The rule an item puts on a zone: the pack's rule with its `ref` and a description that names the pack. */
export function desiredRule(packId: string, item: RulePackRuleItem): Record<string, unknown> {
  const rule = item.rule;
  const out: Record<string, unknown> = {
    description: rulePackRuleDescription(packId, rule.description || item.title),
    expression: rule.expression,
    action: rule.action,
    enabled: rule.enabled ?? true,
    ref: rulePackRef(packId, item.id),
  };
  if (rule.action_parameters && Object.keys(rule.action_parameters).length) out.action_parameters = rule.action_parameters;
  if (rule.ratelimit) out.ratelimit = rule.ratelimit;
  if (rule.logging) out.logging = rule.logging;
  return out;
}

/** Whether `actual` holds everything in `expected` (Cloudflare may add defaults to parameters it returns). */
function holds(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) => holds((actual as Record<string, unknown>)[key], value));
  }
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function ruleMatches(current: Record<string, unknown>, desired: Record<string, unknown>): boolean {
  return ['description', 'expression', 'action', 'ref'].every((key) => current[key] === desired[key])
    && (current.enabled !== false) === desired.enabled
    && holds(current.action_parameters ?? {}, desired.action_parameters ?? {})
    && holds(current.ratelimit ?? {}, desired.ratelimit ?? {})
    && holds(current.logging ?? {}, desired.logging ?? {});
}

/** The rule as people compare it (no ids, versions or timestamps). */
function ruleView(rule: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, version: _version, last_updated: _updated, categories: _categories, ...rest } = rule;
  return rest;
}

// ---------------------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------------------

function summarize(pack: RulePack, row: PackRow | null): RulePackSummary {
  return {
    id: pack.id,
    name: pack.name,
    description: pack.description,
    author: pack.author,
    version: pack.version,
    homepage: pack.homepage ?? null,
    source: row ? 'imported' : 'builtin',
    minPlan: pack.items.map((item) => itemMinPlan(pack, item)).reduce(higherPlan, 'free'),
    counts: {
      settings: pack.items.filter((item) => item.kind !== 'rule').length,
      rules: pack.items.filter((item) => item.kind === 'rule').length,
    },
    importedBy: row?.created_by_name ?? null,
    importedAt: row?.created_at ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

/** A stored pack is re-checked on every read: a row that no longer passes (edited by hand, older format) is left out. */
function fromRow(row: PackRow): RulePackDetail | null {
  try {
    const parsed = RulePackSchema.safeParse(JSON.parse(row.pack_json));
    return parsed.success ? { ...summarize(parsed.data, row), pack: parsed.data } : null;
  } catch {
    return null;
  }
}

export function listPacks(): RulePackSummary[] {
  const builtin = [...BUILTIN.values()].map((pack) => summarize(pack, null));
  const imported = sqlite.query<PackRow, []>(`${SELECT} ORDER BY p.name COLLATE NOCASE`).all()
    .map(fromRow).filter((pack): pack is RulePackDetail => !!pack).map(({ pack: _pack, ...summary }) => summary);
  return [...builtin, ...imported];
}

export function getPack(id: string): RulePackDetail | null {
  const builtin = BUILTIN.get(id);
  if (builtin) return { ...summarize(builtin, null), pack: builtin };
  const row = sqlite.query<PackRow, [string]>(`${SELECT} WHERE p.id = ?`).get(id);
  return row ? fromRow(row) : null;
}

export function requirePack(id: string | undefined): RulePackDetail {
  const pack = id ? getPack(id) : null;
  if (!pack) throw new ApiError(404, 'Rule pack not found');
  return pack;
}

async function auditGlobal(actor: Actor, action: string, summary: string): Promise<void> {
  await recordAudit({
    actorUserId: actor.userId,
    actorMcpTokenId: actor.mcpTokenId ?? null,
    action,
    targetScope: 'global',
    summary,
    status: 'ok',
    ip: actor.ip ?? null,
  });
}

/**
 * Stores an imported pack. A built-in pack's id is refused; an imported pack with the same id is replaced only when
 * asked to (`replace`), otherwise 409 tells the client to ask.
 */
export async function importPack(pack: RulePack, replace: boolean, actor: Actor): Promise<{ pack: RulePackDetail; replaced: string | null }> {
  if (BUILTIN.has(pack.id)) {
    throw new ApiError(409, `'${pack.id}' is the id of a built-in pack; give the imported pack another id`, { code: 'pack_builtin' });
  }
  const existing = sqlite.query<PackRow, [string]>(`${SELECT} WHERE p.id = ?`).get(pack.id);
  if (existing && !replace) {
    throw new ApiError(409, `A pack with the id '${pack.id}' is already imported (version ${existing.version})`, {
      code: 'pack_exists', version: existing.version, name: existing.name,
    });
  }
  const now = Date.now();
  const json = JSON.stringify(pack);
  if (existing) {
    sqlite.query('UPDATE rule_packs SET name = ?, version = ?, pack_json = ?, created_by = ?, updated_at = ? WHERE id = ?')
      .run(pack.name, pack.version, json, actor.userId, now, pack.id);
    await auditGlobal(actor, 'rule_pack.replace', `Rule pack '${pack.name}' (${pack.id}) replaced: version ${existing.version} → ${pack.version}, ${pack.items.length} item(s)`);
  } else {
    sqlite.query('INSERT INTO rule_packs (id, name, version, pack_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(pack.id, pack.name, pack.version, json, actor.userId, now, now);
    await auditGlobal(actor, 'rule_pack.import', `Rule pack '${pack.name}' (${pack.id}) version ${pack.version} imported with ${pack.items.length} item(s)`);
  }
  return { pack: getPack(pack.id)!, replaced: existing?.version ?? null };
}

/** Deletes an imported pack. Rules it put on zones stay; their `ref` still lets the rules editor show where they came from. */
export async function deletePack(id: string, actor: Actor): Promise<void> {
  if (BUILTIN.has(id)) throw new ApiError(409, 'Built-in packs cannot be deleted', { code: 'pack_builtin' });
  const row = sqlite.query<PackRow, [string]>(`${SELECT} WHERE p.id = ?`).get(id);
  if (!row) throw new ApiError(404, 'Rule pack not found');
  sqlite.query('DELETE FROM rule_packs WHERE id = ?').run(id);
  await auditGlobal(actor, 'rule_pack.delete', `Rule pack '${row.name}' (${id}) version ${row.version} deleted`);
}

// ---------------------------------------------------------------------------------------
// Preview: every item against one zone
// ---------------------------------------------------------------------------------------

function errorText(err: unknown, ctx: ZoneContext): string {
  const message = err instanceof ApiError || err instanceof CloudflareApiError || err instanceof RateLimitExceededError
    ? err.message : String(err instanceof Error ? err.message : err);
  return sanitizeUpstreamMessage(message, [ctx.auth.secret]);
}

const planName = (plan: PlanTier) => plan[0]!.toUpperCase() + plan.slice(1);

/**
 * Reads what every item writes and says, per item, whether applying changes anything, and why an item cannot be
 * applied here (plan, rule quota of the phase, plan-specific rule features).
 *
 * Rule quota: with `selected` (an apply, a dry run), the selected new rules take the free slots of their phase in the
 * pack's order and those beyond are blocked; an item left out is blocked when it would not fit after them. Without it
 * (the preview the user picks from) a new rule is blocked only when its phase is already full, and `quota` lets the
 * client count what the chosen ones add up to.
 */
export async function previewPack(ctx: ZoneContext, detail: RulePackDetail, selected?: readonly string[]): Promise<RulePackPreview> {
  const { pack } = detail;
  const defs = new Map(pack.items.map((item) => [item.id, targetOf(item)]));
  const phases = [...new Set(pack.items.flatMap((item) => (item.kind === 'rule' ? [item.phase] : [])))];
  const states = await readResources(ctx, [
    ...[...defs.values()].flatMap((def) => (def ? [def.resource] : [])),
    ...phases.map((phase) => ({ type: 'ruleset' as const, key: phase })),
  ]);
  const prefix = rulePackRefPrefix(pack.id);
  const rulesOf = (phase: string): Array<Record<string, unknown>> => {
    const state = states.get(refId({ type: 'ruleset', key: phase }));
    return state?.ok ? (state.state as RulesetState).rules : [];
  };
  const limitOf = (phase: string) => RULESET_PHASES[phase]!.limits[ctx.plan];
  const readable = phases.filter((phase) => states.get(refId({ type: 'ruleset', key: phase }))?.ok);
  const quota = readable.map((phase) => ({ phase, used: rulesOf(phase).length, limit: limitOf(phase) }));

  const items = pack.items.map((item): RulePackPreviewItem => {
    const minPlan = itemMinPlan(pack, item);
    const base = {
      id: item.id,
      kind: item.kind,
      title: item.title,
      explain: item.explain,
      optional: item.optional ?? false,
      target: itemTarget(item),
      api: itemApi(item),
      minPlan,
      capability: itemCapability(item),
      ruleAction: null,
      reason: null,
      blockedBy: null,
    } satisfies Partial<RulePackPreviewItem>;
    const desired = item.kind === 'rule' ? desiredRule(pack.id, item) : item.value;
    const blocked = (blockedBy: 'plan' | 'quota' | 'rules', reason: string, current: unknown = null): RulePackPreviewItem =>
      ({ ...base, status: 'blocked', blockedBy, reason, current, desired });

    if (!planAllows(ctx.plan, minPlan)) {
      return blocked('plan', `Needs the ${planName(minPlan)} plan or higher; ${ctx.zone.name} is on ${planName(ctx.plan)}.`);
    }
    if (item.kind !== 'rule') {
      const def = defs.get(item.id)!;
      const state = states.get(refId(def.resource));
      if (!state?.ok) return { ...base, status: 'error', reason: state ? errorText(state.error, ctx) : 'Not read', current: null, desired };
      const current = def.read(state.state);
      return { ...base, status: JSON.stringify(current) === JSON.stringify(desired) ? 'unchanged' : 'change', current, desired };
    }

    const state = states.get(refId({ type: 'ruleset', key: item.phase }));
    if (!state?.ok) return { ...base, status: 'error', reason: state ? errorText(state.error, ctx) : 'Not read', current: null, desired };
    const ref = rulePackRef(pack.id, item.id);
    const existing = rulesOf(item.phase).find((rule) => rule.ref === ref);
    const current = existing ? ruleView(existing) : null;
    const rule = desired as Record<string, unknown>;
    if (existing && ruleMatches(existing, rule)) return { ...base, status: 'unchanged', current, desired };
    const issues = validateRule(item.phase, ctx.plan, rule, 0, `'${item.title}'`);
    if (issues.length) return blocked('rules', issues.map((issue) => issue.message).join(' '), current);
    return { ...base, status: 'change', ruleAction: existing ? 'update' : 'create', current, desired };
  });

  // New rules against the rule quota of their phase.
  const wanted = selected ? new Set(selected) : null;
  const inUse = new Map(quota.map((entry) => [entry.phase, entry.used]));
  const adding = new Map<string, number>();
  const overQuota = (item: RulePackPreviewItem, phase: string, count: number): RulePackPreviewItem => {
    const limit = limitOf(phase);
    const reason = `${RULESET_PHASES[phase]!.label} on the ${planName(ctx.plan)} plan allow ${limit} rule(s) and ${count} are in use`
      + `${count > inUse.get(phase)! ? ` once the earlier rules of this pack are added` : ''}.`;
    return { ...item, status: 'blocked', blockedBy: 'quota', reason, ruleAction: null };
  };
  const creates = items.flatMap((item, index) => {
    const def = pack.items[index]!;
    return item.status === 'change' && item.ruleAction === 'create' && def.kind === 'rule' ? [{ index, phase: def.phase }] : [];
  });
  for (const { index, phase } of creates) {
    if (!wanted?.has(items[index]!.id)) continue;
    const count = inUse.get(phase)! + (adding.get(phase) ?? 0);
    if (count + 1 > limitOf(phase)) items[index] = overQuota(items[index]!, phase, count);
    else adding.set(phase, (adding.get(phase) ?? 0) + 1);
  }
  for (const { index, phase } of creates) {
    if (wanted?.has(items[index]!.id)) continue;
    const count = inUse.get(phase)! + (adding.get(phase) ?? 0);
    if (count + 1 > limitOf(phase)) items[index] = overQuota(items[index]!, phase, count);
  }

  const installedRules = phases.flatMap((phase) => rulesOf(phase)
    .filter((rule) => typeof rule.ref === 'string' && rule.ref.startsWith(prefix))
    .map((rule) => ({
      phase,
      ref: rule.ref as string,
      itemId: (rule.ref as string).slice(prefix.length),
      description: typeof rule.description === 'string' ? rule.description : '',
    })));

  const { pack: _pack, ...summary } = detail;
  return { pack: summary, zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, items, installedRules, quota };
}

// ---------------------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------------------

/** Selected item ids that the pack does not have. */
export function unknownItems(pack: RulePack, itemIds: string[]): string[] {
  const known = new Set(pack.items.map((item) => item.id));
  return itemIds.filter((id) => !known.has(id));
}

export interface ApplyOptions {
  /** Called as each item settles (bulk jobs record it at once). */
  onItem?: (result: RulePackItemResult) => void;
  /** Checked before each item; true leaves the remaining items untouched (server shutdown). */
  shouldStop?: () => boolean;
  /** Write the per-zone summary audit row (default true). */
  auditSummary?: boolean;
}

function tally(results: RulePackItemResult[]): Record<RulePackItemOutcome, number> {
  const out: Record<RulePackItemOutcome, number> = { changed: 0, unchanged: 0, skipped: 0, failed: 0 };
  for (const result of results) out[result.status]++;
  return out;
}

/**
 * Applies the chosen items of a pack to one zone, in the pack's order. Items the zone cannot take (plan, quota,
 * plan-specific rule features) are skipped with the reason; an item that fails does not stop the others, except a
 * spent Cloudflare rate-limit budget, which skips the rest. Settings and tweaks go through `applyTarget`, rules through
 * `applyRuleOperation`: each write is snapshotted and audited there; one summary row records the pack apply itself.
 */
export async function applyPack(
  ctx: ZoneContext,
  detail: RulePackDetail,
  itemIds: string[],
  actor: Actor,
  options: ApplyOptions = {}
): Promise<RulePackApplyResult> {
  const { pack } = detail;
  const wanted = new Set(itemIds);
  const preview = await previewPack(ctx, detail, itemIds);
  const byId = new Map(preview.items.map((item) => [item.id, item]));
  const results: RulePackItemResult[] = [];
  let stopped: string | null = null;

  for (const item of pack.items) {
    if (!wanted.has(item.id)) continue;
    if (options.shouldStop?.()) break;
    const planned = byId.get(item.id)!;
    const base = { id: item.id, resource: itemResource(item), snapshotId: null, error: null };
    let result: RulePackItemResult;
    if (stopped) {
      result = { ...base, status: 'skipped', error: stopped };
    } else if (planned.status === 'blocked' || planned.status === 'error') {
      result = { ...base, status: planned.status === 'blocked' ? 'skipped' : 'failed', error: planned.reason };
    } else if (planned.status === 'unchanged') {
      result = { ...base, status: 'unchanged' };
    } else {
      try {
        if (item.kind === 'rule') {
          const desired = desiredRule(pack.id, item);
          // Read again: an earlier item may have changed the phase.
          const state = (await readResource(ctx, { type: 'ruleset', key: item.phase })) as RulesetState;
          const existing = state.rules.find((rule) => rule.ref === desired.ref);
          if (existing && ruleMatches(existing, desired)) {
            result = { ...base, status: 'unchanged' };
          } else {
            const op = existing
              ? { kind: 'update' as const, ruleId: String(existing.id), patch: { ...desired, action_parameters: (desired.action_parameters ?? {}) as Record<string, unknown> } }
              : { kind: 'create' as const, rule: desired as unknown as RuleInput };
            const res = await applyRuleOperation(ctx, item.phase, op, actor);
            result = { ...base, status: res.changed ? 'changed' : 'unchanged', snapshotId: res.snapshotId };
          }
        } else {
          const res = await applyTarget(ctx, targetOf(item)!, item.value, actor, { action: 'rule_pack.apply' });
          result = { ...base, status: res.changed ? 'changed' : 'unchanged', snapshotId: res.snapshotId };
        }
      } catch (err) {
        if (err instanceof RateLimitExceededError) stopped = err.message;
        result = { ...base, status: err instanceof RateLimitExceededError ? 'skipped' : 'failed', error: errorText(err, ctx) };
      }
    }
    results.push(result);
    options.onItem?.(result);
  }

  const summary = tally(results);
  if (options.auditSummary !== false) {
    await recordAudit({
      actorUserId: actor.userId,
      actorMcpTokenId: actor.mcpTokenId ?? null,
      action: 'rule_pack.apply',
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `Rule pack '${pack.name}' ${pack.version} applied to ${ctx.zone.name}: ${summary.changed} changed, ${summary.unchanged} unchanged, ${summary.skipped} skipped, ${summary.failed} failed`,
      status: summary.failed ? 'error' : 'ok',
      ip: actor.ip ?? null,
    });
  }
  return { pack: { id: pack.id, name: pack.name, version: pack.version }, items: results, summary };
}

/**
 * Deletes the rules a pack put on a zone (only `items` when given). Looks in every phase a pack can use, so rules of
 * items a newer version of the pack dropped, or of a deleted pack, are found too.
 */
export async function removePackRules(ctx: ZoneContext, packId: string, itemIds: string[] | undefined, actor: Actor): Promise<RulePackRemoveResult> {
  const prefix = rulePackRefPrefix(packId);
  const wanted = itemIds ? new Set(itemIds.map((id) => rulePackRef(packId, id))) : null;
  const removed: RulePackRemoveResult['removed'] = [];
  const failed: RulePackRemoveResult['failed'] = [];
  for (const phase of RULE_PACK_PHASE_IDS) {
    let state: RulesetState;
    try {
      state = (await readResource(ctx, { type: 'ruleset', key: phase })) as RulesetState;
    } catch (err) {
      // A phase the zone cannot read (not entitled) holds none of the pack's rules.
      if (err instanceof CloudflareApiError && (err.status === 403 || err.status === 404)) continue;
      throw err;
    }
    const mine = state.rules.filter((rule) => typeof rule.ref === 'string' && rule.ref.startsWith(prefix) && (!wanted || wanted.has(rule.ref)));
    for (const rule of mine) {
      try {
        const res = await applyRuleOperation(ctx, phase, { kind: 'delete', ruleId: String(rule.id) }, actor);
        removed.push({ phase, ref: rule.ref as string, snapshotId: res.snapshotId });
      } catch (err) {
        failed.push({ phase, ref: rule.ref as string, error: errorText(err, ctx) });
      }
    }
  }
  if (removed.length || failed.length) {
    await recordAudit({
      actorUserId: actor.userId,
      actorMcpTokenId: actor.mcpTokenId ?? null,
      action: 'rule_pack.remove',
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `Rules of pack '${packId}' removed from ${ctx.zone.name}: ${removed.length} removed${failed.length ? `, ${failed.length} failed` : ''}`,
      status: failed.length ? 'error' : 'ok',
      ip: actor.ip ?? null,
    });
  }
  return { removed, failed };
}

// ---------------------------------------------------------------------------------------
// Many zones: a bulk job (`rule_pack_apply`) on the Blueprints job machinery
// ---------------------------------------------------------------------------------------

/** Bulk job item target of a pack item. */
export const jobTarget = (packId: string, itemId: string) => `${packId}/${itemId}`;

/**
 * Runs a pack roll-out zone by zone with background priority. Each zone's items are applied like a single-zone apply
 * (same skips, same audit), and each job item is closed as soon as its write settles. A zone whose credential ran out
 * of Cloudflare budget has its remaining items skipped, as do the zones sharing that credential.
 */
export async function runRulePackJob(
  jobId: string,
  contexts: Map<string, ZoneContext>,
  detail: RulePackDetail,
  itemIds: string[],
  actor: Actor
): Promise<BulkJobRow> {
  markBulkJobRunning(jobId);
  const rows = getBulkJob(jobId)?.items ?? [];
  const byZone = new Map<string, BulkJobItemRow[]>();
  for (const row of rows) byZone.set(row.cfZoneId, [...(byZone.get(row.cfZoneId) ?? []), row]);
  const exhausted = new Set<string>();

  for (const [zoneId, zoneRows] of byZone) {
    if (bulkJobsDraining()) break;
    const ctx = contexts.get(zoneId);
    if (!ctx) {
      for (const row of zoneRows) updateBulkItem(row.id, { status: 'failed', error: 'Zone not accessible' });
      continue;
    }
    if (exhausted.has(ctx.zone.credentialId)) {
      for (const row of zoneRows) updateBulkItem(row.id, { status: 'skipped', error: 'Deferred: Cloudflare rate-limit budget for this identity is exhausted' });
      continue;
    }
    const rowOf = new Map(zoneRows.map((row) => [row.target, row]));
    const settled = new Set<string>();
    try {
      await applyPack(ctx, detail, itemIds, actor, {
        shouldStop: bulkJobsDraining,
        onItem: (result) => {
          const row = rowOf.get(jobTarget(detail.pack.id, result.id));
          if (!row) return;
          settled.add(row.id);
          if (result.status === 'skipped' && result.error && /rate.?limit/i.test(result.error)) exhausted.add(ctx.zone.credentialId);
          updateBulkItem(row.id, {
            status: result.status === 'changed' ? 'ok' : result.status,
            error: result.error,
            snapshotId: result.snapshotId,
          });
        },
      });
    } catch (err) {
      // The preview read failed as a whole (zone gone, credential revoked).
      if (err instanceof RateLimitExceededError) exhausted.add(ctx.zone.credentialId);
      const message = errorText(err, ctx);
      for (const row of zoneRows) {
        if (!settled.has(row.id)) updateBulkItem(row.id, { status: err instanceof RateLimitExceededError ? 'skipped' : 'failed', error: message });
      }
    }
  }
  return finalizeBulkJob(jobId);
}
