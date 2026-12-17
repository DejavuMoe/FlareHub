import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { bulkJobItems, bulkJobs, type BlueprintItem } from '../db/workbench-tables';
import { CloudflareApiError } from '../cloudflare/client';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { findZoneSetting, planAllows, zoneSettingValueError } from '@flarehub/shared';
import { ApiError } from '../lib/errors';
import { applyResourceChange } from './snapshots';
import type { Actor, PlanId, ZoneContext } from './zone-context';
import { jsonEqual, readResources, refId, type ResourceRef } from './zone-resources';
import { publish } from './live-events';

/** Plan Matrix badge (SPEC M4). */
export type Availability = 'available' | 'api_only' | 'pro_required' | 'enterprise_required';

export type TweakValue = string | boolean;

/**
 * A configurable target: either a Power Tweak from the registry or a raw zone setting
 * (`setting:<id>`) used by blueprints.
 */
export interface TargetDef {
  id: string;
  title: string;
  description: string;
  category: 'bot' | 'protocol' | 'cache' | 'security' | 'html' | 'setting';
  /** Exact endpoint used, for display. */
  api: string;
  resource: ResourceRef;
  recommended: TweakValue | null;
  values: TweakValue[] | 'any';
  plans: Record<PlanId, Availability>;
  purgeRecommended: boolean;
  /** Tweak value derived from the resource's state. */
  read(state: unknown): unknown;
  /** Resource state to write for a tweak value. */
  build(value: unknown, current: unknown): unknown;
}

const ALL_AVAILABLE: Record<PlanId, Availability> = {
  free: 'available',
  pro: 'available',
  business: 'available',
  enterprise: 'available',
};
const ALL_API_ONLY: Record<PlanId, Availability> = {
  free: 'api_only',
  pro: 'api_only',
  business: 'api_only',
  enterprise: 'api_only',
};

function settingTweak(
  id: string,
  settingId: string,
  title: string,
  description: string,
  category: TargetDef['category'],
  recommended: 'on' | 'off',
  plans: Record<PlanId, Availability> = ALL_AVAILABLE,
  purgeRecommended = false
): TargetDef {
  return {
    id,
    title,
    description,
    category,
    api: `PATCH /zones/{zone_id}/settings/${settingId}`,
    resource: { type: 'zone_setting', key: settingId },
    recommended,
    values: ['on', 'off'],
    plans,
    purgeRecommended,
    read: (state) => state,
    build: (value) => value,
  };
}

/** Declarative Power Tweaks Registry (SPEC M4, first batch). */
export const POWER_TWEAKS: readonly TargetDef[] = [
  {
    id: 'enable_js',
    title: 'Disable residual bot-detection JavaScript',
    description:
      'Turning Bot Fight Mode off on Free plans can leave /cdn-cgi/challenge-platform/scripts/jsd/main.js injected. The dashboard has no switch for it; PUT /bot_management with {"fight_mode": false, "enable_js": false} removes it. Purge the cache afterwards so cached HTML drops the script tag.',
    category: 'bot',
    api: 'PUT /zones/{zone_id}/bot_management',
    resource: { type: 'bot_management' },
    recommended: false,
    values: [true, false],
    plans: { free: 'api_only', pro: 'api_only', business: 'api_only', enterprise: 'available' },
    purgeRecommended: true,
    read: (state) => (state && typeof state === 'object' ? ((state as { enable_js?: boolean }).enable_js ?? null) : null),
    // Only Bot Fight Mode zones have `fight_mode`; Super Bot Fight Mode and Bot Management zones reject it.
    build: (value, current) => (value === false
      ? { ...(current && typeof current === 'object' && 'fight_mode' in current ? { fight_mode: false } : {}), enable_js: false }
      : { enable_js: true }),
  },
  settingTweak(
    'ech',
    'ech',
    'Encrypted ClientHello (ECH)',
    'Encrypts the TLS ClientHello (including SNI). The dashboard entry is hidden or missing on several plans; the setting endpoint controls it directly.',
    'security',
    'on',
    ALL_API_ONLY
  ),
  {
    id: 'tiered_cache',
    title: 'Tiered Cache',
    description: 'Routes cache misses through upper-tier data centers, sharply reducing origin load.',
    category: 'cache',
    api: 'PATCH /zones/{zone_id}/argo/tiered_caching',
    resource: { type: 'tiered_cache' },
    recommended: 'on',
    values: ['on', 'off'],
    plans: ALL_AVAILABLE,
    purgeRecommended: false,
    read: (state) => state,
    build: (value) => value,
  },
  {
    id: 'leaked_credential_check',
    title: 'Leaked credential checks',
    description:
      'Detects logins that use credentials known to be leaked. Hidden in the dashboard until triggered; the API can query and enable it directly.',
    category: 'security',
    api: 'POST /zones/{zone_id}/leaked-credential-checks',
    resource: { type: 'leaked_credential_checks' },
    recommended: true,
    values: [true, false],
    plans: ALL_API_ONLY,
    purgeRecommended: false,
    read: (state) => (state && typeof state === 'object' ? ((state as { enabled?: boolean }).enabled ?? null) : null),
    build: (value) => ({ enabled: Boolean(value) }),
  },
  settingTweak('http3', 'http3', 'HTTP/3 (QUIC)', 'Serve HTTP/3 to capable clients.', 'protocol', 'on'),
  settingTweak('0rtt', '0rtt', '0-RTT connection resumption', 'Resumed TLS 1.3 connections can send data in the first flight.', 'protocol', 'on'),
  settingTweak('early_hints', 'early_hints', 'Early Hints (103)', 'Sends 103 Early Hints so browsers preload assets while the origin responds.', 'protocol', 'on'),
  settingTweak('brotli', 'brotli', 'Brotli compression', 'Compress responses with Brotli for capable clients.', 'protocol', 'on'),
  settingTweak(
    'email_obfuscation',
    'email_obfuscation',
    'Email Obfuscation (off)',
    'Rewrites e-mail addresses in HTML and injects a decoder script; often breaks SSR hydration or strict CSP.',
    'html',
    'off',
    ALL_AVAILABLE,
    true
  ),
  settingTweak(
    'rocket_loader',
    'rocket_loader',
    'Rocket Loader (off)',
    'Defers and rewrites <script> tags; frequently breaks modern frameworks and CSP nonces.',
    'html',
    'off',
    ALL_AVAILABLE,
    true
  ),
  settingTweak(
    'mirage',
    'mirage',
    'Mirage (off)',
    'Rewrites <img> tags for mobile image optimisation (legacy; Pro and above).',
    'html',
    'off',
    { free: 'pro_required', pro: 'available', business: 'available', enterprise: 'available' },
    true
  ),
];

const TWEAKS_BY_ID = new Map(POWER_TWEAKS.map((t) => [t.id, t]));

const PLAN_IDS: readonly PlanId[] = ['free', 'pro', 'business', 'enterprise'];

/** Resolves a registry tweak or `setting:<id>` (from the shared zone-settings catalogue) into a target definition. */
export function resolveTarget(target: string): TargetDef | null {
  const tweak = TWEAKS_BY_ID.get(target);
  if (tweak) return tweak;
  const m = /^setting:([a-z0-9_]+)$/.exec(target);
  if (!m) return null;
  const setting = findZoneSetting(m[1]!);
  if (!setting) return null;
  const blocked: Availability = setting.minPlan === 'enterprise' ? 'enterprise_required' : 'pro_required';
  const plans = Object.fromEntries(
    PLAN_IDS.map((plan) => [plan, planAllows(plan, setting.minPlan) ? 'available' : blocked])
  ) as Record<PlanId, Availability>;
  return {
    id: target,
    title: `Zone setting ${setting.id}`,
    description: `Zone setting '${setting.id}'.`,
    category: 'setting',
    api: `PATCH /zones/{zone_id}/settings/${setting.id}`,
    resource: { type: 'zone_setting', key: setting.id },
    recommended: null,
    values: 'any',
    plans,
    purgeRecommended: false,
    read: (state) => state,
    build: (value) => value,
  };
}

export function availabilityFor(def: TargetDef, plan: PlanId): Availability {
  return def.plans[plan];
}

export function isBlockedByPlan(a: Availability): boolean {
  return a === 'pro_required' || a === 'enterprise_required';
}

function errorText(err: unknown, ctx: ZoneContext): string {
  return sanitizeUpstreamMessage(err, [ctx.auth.secret]);
}

// ---------------------------------------------------------------------------------------
// Audit (live settings vs registry)
// ---------------------------------------------------------------------------------------

export interface TweakAuditEntry {
  id: string;
  title: string;
  description: string;
  category: string;
  api: string;
  availability: Availability;
  current: unknown;
  recommended: TweakValue | null;
  compliant: boolean | null;
  purgeRecommended: boolean;
  error?: string;
}

export async function auditTweaks(ctx: ZoneContext): Promise<TweakAuditEntry[]> {
  const states = await readResources(
    ctx,
    POWER_TWEAKS.map((t) => t.resource)
  );
  return POWER_TWEAKS.map((t) => {
    const s = states.get(refId(t.resource));
    const availability = availabilityFor(t, ctx.plan);
    const base = {
      id: t.id,
      title: t.title,
      description: t.description,
      category: t.category,
      api: t.api,
      availability,
      recommended: t.recommended,
      purgeRecommended: t.purgeRecommended,
    };
    if (!s || !s.ok) {
      return { ...base, current: null, compliant: null, error: s ? errorText(s.error, ctx) : 'Not read' };
    }
    const current = t.read(s.state);
    return { ...base, current, compliant: current === null ? null : jsonEqual(current, t.recommended) };
  });
}

// ---------------------------------------------------------------------------------------
// Apply a single target
// ---------------------------------------------------------------------------------------

function validateValue(def: TargetDef, value: unknown): void {
  if (def.category === 'setting') {
    const setting = findZoneSetting(def.resource.key ?? '');
    const error = setting ? zoneSettingValueError(setting, value) : `Unknown zone setting '${def.id}'`;
    if (error) throw new ApiError(400, `Invalid value: ${error}`);
    return;
  }
  if (def.values === 'any') {
    if (value === undefined) throw new ApiError(400, `A value is required for ${def.id}`);
    return;
  }
  if (!def.values.some((v) => jsonEqual(v, value))) {
    throw new ApiError(400, `Invalid value for ${def.id}: expected one of ${def.values.map((v) => JSON.stringify(v)).join(', ')}`);
  }
}

export interface ApplyTargetResult {
  target: string;
  changed: boolean;
  before: unknown;
  after: unknown;
  snapshotId: string | null;
  purgeRecommended: boolean;
  /** Raw request body sent to Cloudflare (null when nothing was written). */
  request: unknown;
}

export async function applyTarget(
  ctx: ZoneContext,
  def: TargetDef,
  value: unknown,
  actor: Actor,
  opts: { force?: boolean; currentState?: unknown; action?: string } = {}
): Promise<ApplyTargetResult> {
  validateValue(def, value);
  const availability = availabilityFor(def, ctx.plan);
  if (isBlockedByPlan(availability) && !opts.force) {
    throw new ApiError(
      422,
      `${def.title} is not available on the ${ctx.plan} plan of ${ctx.zone.name} (${availability === 'pro_required' ? 'requires Pro or higher' : 'requires Enterprise'}).`,
      { availability }
    );
  }
  let currentState = opts.currentState;
  if (currentState === undefined) {
    const read = (await readResources(ctx, [def.resource])).get(refId(def.resource));
    if (!read) throw new Error(`Could not read ${def.id}`);
    if (!read.ok) throw read.error;
    currentState = read.state;
  }

  const currentValue = def.read(currentState);
  if (jsonEqual(currentValue, value)) {
    return {
      target: def.id,
      changed: false,
      before: currentValue,
      after: currentValue,
      snapshotId: null,
      purgeRecommended: false,
      request: null,
    };
  }
  const next = def.build(value, currentState);
  const res = await applyResourceChange(ctx, def.resource, next, {
    actor,
    action: opts.action ?? 'tweak.apply',
    summary: `${def.id} → ${JSON.stringify(value)} via ${def.api}`,
    before: currentState,
  });
  return {
    target: def.id,
    changed: res.changed,
    before: currentValue,
    after: def.read(res.after),
    snapshotId: res.snapshotId,
    purgeRecommended: def.purgeRecommended && res.changed,
    request: next,
  };
}

// ---------------------------------------------------------------------------------------
// Blueprints: dry-run & bulk apply
// ---------------------------------------------------------------------------------------

export function validateBlueprintItems(items: BlueprintItem[]): void {
  for (const item of items) {
    const def = resolveTarget(item.target);
    if (!def) throw new ApiError(400, `Unknown blueprint target '${item.target}' (use a Power Tweak id or setting:<id>)`);
    validateValue(def, item.value);
  }
}

export interface DryRunItem {
  target: string;
  title: string;
  api: string;
  availability: Availability;
  before: unknown;
  after: unknown;
  action: 'change' | 'unchanged' | 'skip' | 'error';
  reason?: string;
}

export interface ZoneDryRun {
  cfZoneId: string;
  zoneName: string;
  cfAccountId: string;
  plan: PlanId;
  items: DryRunItem[];
  changes: number;
}

/** Reads every target of a blueprint on one zone and returns the Before/After diff. */
export async function dryRunBlueprintOnZone(ctx: ZoneContext, items: BlueprintItem[]): Promise<ZoneDryRun> {
  const defs = items.map((i) => ({ item: i, def: resolveTarget(i.target)! }));
  const states = await readResources(
    ctx,
    defs.map((d) => d.def.resource)
  );
  const out: DryRunItem[] = defs.map(({ item, def }) => {
    const availability = availabilityFor(def, ctx.plan);
    const base = { target: def.id, title: def.title, api: def.api, availability, after: item.value };
    if (isBlockedByPlan(availability)) {
      return { ...base, before: null, action: 'skip' as const, reason: `Not available on the ${ctx.plan} plan` };
    }
    const s = states.get(refId(def.resource));
    if (!s || !s.ok) {
      return { ...base, before: null, action: 'error' as const, reason: s ? errorText(s.error, ctx) : 'Not read' };
    }
    const before = def.read(s.state);
    return { ...base, before, action: jsonEqual(before, item.value) ? ('unchanged' as const) : ('change' as const) };
  });
  return {
    cfZoneId: ctx.zone.cfZoneId,
    zoneName: ctx.zone.name,
    cfAccountId: ctx.zone.cfAccountId,
    plan: ctx.plan,
    items: out,
    changes: out.filter((i) => i.action === 'change').length,
  };
}

export type BulkJobRow = typeof bulkJobs.$inferSelect;
export type BulkJobItemRow = typeof bulkJobItems.$inferSelect;

export function createBulkJob(opts: {
  kind: string;
  blueprintId?: string | null;
  params: unknown;
  createdBy: string | null;
  items: Array<{ cfZoneId: string; zoneName: string; target: string; beforeJson?: string | null; afterJson?: string | null }>;
}): string {
  const id = randomUUID();
  const now = Date.now();
  db.transaction((tx) => {
    tx.insert(bulkJobs)
      .values({
        id,
        kind: opts.kind,
        blueprintId: opts.blueprintId ?? null,
        status: 'queued',
        totalItems: opts.items.length,
        paramsJson: JSON.stringify(opts.params ?? {}),
        createdBy: opts.createdBy,
        createdAt: now,
      })
      .run();
    opts.items.forEach((item, seq) => {
      tx.insert(bulkJobItems)
        .values({
          id: randomUUID(),
          jobId: id,
          seq,
          cfZoneId: item.cfZoneId,
          zoneName: item.zoneName,
          target: item.target,
          status: 'pending',
          beforeJson: item.beforeJson ?? null,
          afterJson: item.afterJson ?? null,
          updatedAt: now,
        })
        .run();
    });
  });
  publish('jobs');
  return id;
}

export function updateBulkItem(
  itemId: string,
  patch: Partial<Pick<BulkJobItemRow, 'status' | 'beforeJson' | 'afterJson' | 'error' | 'snapshotId'>>
): void {
  db.update(bulkJobItems)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(bulkJobItems.id, itemId))
    .run();
  publish('jobs');
}

const INTERRUPTED_BY_RESTART = 'Interrupted: the server restarted before this item ran';
const INTERRUPTED_BY_SHUTDOWN = 'Interrupted: the server was shutting down before this item ran';

/**
 * Closes a job. Items nobody got to (the run stopped early) are closed as skipped with `interruption` as the
 * reason, and the job ends as `interrupted`, so a job never stays `running` once its run is over.
 */
export function finalizeBulkJob(jobId: string, interruption = INTERRUPTED_BY_SHUTDOWN): BulkJobRow {
  const now = Date.now();
  const left = db
    .update(bulkJobItems)
    .set({ status: 'skipped', error: interruption, updatedAt: now })
    .where(and(eq(bulkJobItems.jobId, jobId), eq(bulkJobItems.status, 'pending')))
    .returning({ id: bulkJobItems.id })
    .all().length;
  const items = db.select().from(bulkJobItems).where(eq(bulkJobItems.jobId, jobId)).all();
  const ok = items.filter((i) => i.status === 'ok' || i.status === 'unchanged').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  const skipped = items.filter((i) => i.status === 'skipped').length;
  // Skipped items (plan-gated, rate-limit deferred, changed since preview) are reported
  // separately and do not make the job a failure.
  const status = left > 0 ? 'interrupted' : failed === 0 ? 'completed' : ok === 0 ? 'failed' : 'completed_with_errors';
  db.update(bulkJobs)
    .set({ status, okItems: ok, failedItems: failed, skippedItems: skipped, finishedAt: now })
    .where(eq(bulkJobs.id, jobId))
    .run();
  publish('jobs');
  return db.select().from(bulkJobs).where(eq(bulkJobs.id, jobId)).get()!;
}

/**
 * Jobs run inside the server process, so a job still `queued` or `running` when the process starts belonged to a
 * process that is gone. They are closed as interrupted rather than resumed: the permissions, the rate-limit budget
 * and the live state they were planned against may all have changed, and applying a blueprint again is safe
 * (items already in place report `unchanged`). Returns how many jobs were closed.
 */
export function recoverInterruptedBulkJobs(): number {
  const stale = db.select({ id: bulkJobs.id }).from(bulkJobs).where(inArray(bulkJobs.status, ['queued', 'running'])).all();
  for (const { id } of stale) finalizeBulkJob(id, INTERRUPTED_BY_RESTART);
  return stale.length;
}

const activeJobs = new Map<string, Promise<unknown>>();
let draining = false;

/** True once shutdown began: a running job finishes the item in hand and starts no other. */
export function bulkJobsDraining(): boolean {
  return draining;
}

/** Registers a running job so shutdown can wait for it. */
export function trackBulkJob<T>(jobId: string, run: Promise<T>): Promise<T> {
  activeJobs.set(jobId, run);
  const done = () => { activeJobs.delete(jobId); };
  run.then(done, done);
  return run;
}

/**
 * Asks running jobs to stop after their current item and waits for them, at most `timeoutMs`. Whatever is still
 * open after that is closed on the next start by `recoverInterruptedBulkJobs`.
 */
export async function drainBulkJobs(timeoutMs: number): Promise<void> {
  draining = true;
  if (!activeJobs.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...activeJobs.values()]),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}

/** Test hook: back to accepting work. */
export function resetBulkJobDrain(): void {
  draining = false;
  activeJobs.clear();
}

export function getBulkJob(jobId: string): { job: BulkJobRow; items: BulkJobItemRow[] } | null {
  const job = db.select().from(bulkJobs).where(eq(bulkJobs.id, jobId)).get();
  if (!job) return null;
  const items = db.select().from(bulkJobItems).where(eq(bulkJobItems.jobId, jobId)).orderBy(asc(bulkJobItems.seq)).all();
  return { job, items };
}

export function markBulkJobRunning(jobId: string): void {
  db.update(bulkJobs).set({ status: 'running', startedAt: Date.now() }).where(eq(bulkJobs.id, jobId)).run();
  publish('jobs');
}

/**
 * Executes a blueprint bulk job zone by zone through the per-identity rate limiter (with
 * `background` priority, so interactive operations keep their headroom). When an identity
 * runs out of budget its remaining items are marked skipped instead of hammering Cloudflare.
 */
export async function runBlueprintJob(
  jobId: string,
  contexts: Map<string, ZoneContext>,
  items: BlueprintItem[],
  actor: Actor
): Promise<BulkJobRow> {
  markBulkJobRunning(jobId);
  const rows = getBulkJob(jobId)?.items ?? [];
  const valueOf = new Map(items.map((i) => [i.target, i.value]));
  const exhaustedIdentities = new Set<string>();

  const byZone = new Map<string, BulkJobItemRow[]>();
  for (const r of rows) byZone.set(r.cfZoneId, [...(byZone.get(r.cfZoneId) ?? []), r]);

  run: for (const [zoneId, zoneItems] of byZone) {
    if (draining) break;
    const ctx = contexts.get(zoneId);
    if (!ctx) {
      for (const r of zoneItems) updateBulkItem(r.id, { status: 'failed', error: 'Zone not accessible' });
      continue;
    }
    const identity = ctx.zone.credentialId;
    let states: Awaited<ReturnType<typeof readResources>> | null = null;
    for (const r of zoneItems) {
      // Shutting down: leave the rest pending, finalizeBulkJob closes them as interrupted.
      if (draining) break run;
      if (exhaustedIdentities.has(identity)) {
        updateBulkItem(r.id, { status: 'skipped', error: 'Deferred: Cloudflare rate-limit budget for this identity is exhausted' });
        continue;
      }
      const def = resolveTarget(r.target);
      if (!def) {
        updateBulkItem(r.id, { status: 'failed', error: `Unknown target ${r.target}` });
        continue;
      }
      if (isBlockedByPlan(availabilityFor(def, ctx.plan))) {
        updateBulkItem(r.id, { status: 'skipped', error: `Not available on the ${ctx.plan} plan` });
        continue;
      }
      try {
        states ??= await readResources(
          ctx,
          zoneItems.map((i) => resolveTarget(i.target)?.resource).filter((x): x is ResourceRef => !!x)
        );
        const s = states.get(refId(def.resource));
        if (!s || !s.ok) throw s ? s.error : new Error('State not read');
        const res = await applyTarget(ctx, def, valueOf.get(r.target), actor, {
          currentState: s.state,
          action: 'blueprint.apply',
        });
        updateBulkItem(r.id, {
          status: res.changed ? 'ok' : 'unchanged',
          beforeJson: JSON.stringify(res.before ?? null),
          afterJson: JSON.stringify(res.after ?? null),
          snapshotId: res.snapshotId,
        });
      } catch (err) {
        if (err instanceof RateLimitExceededError) {
          exhaustedIdentities.add(identity);
          updateBulkItem(r.id, { status: 'skipped', error: err.message });
        } else {
          const message =
            err instanceof ApiError || err instanceof CloudflareApiError ? err.message : errorText(err, ctx);
          updateBulkItem(r.id, { status: 'failed', error: sanitizeUpstreamMessage(message, [ctx.auth.secret]) });
        }
      }
    }
  }
  return finalizeBulkJob(jobId);
}
