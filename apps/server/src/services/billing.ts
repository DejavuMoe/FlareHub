import type {
  AccountSubscription, AvailableZonePlan, BillableUsage, BillableUsageLine, BillingOverview, ChangeZonePlanInput,
  SubscriptionState, ZonePlan, ZonePlanSummary,
} from '@flarehub/shared';
import { BILLING_FREQUENCIES, BILLING_STATES, ChangeZonePlanSchema, SUBSCRIPTION_STATES, ZONE_PLANS, monthlyPrice } from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import { normalizePlan, type Actor, type ZoneContext } from './zone-context';

/**
 * Subscriptions and usage of an account, read-only, and the plan of a zone. Payment methods, invoices and every other
 * billing write stay in the Cloudflare dashboard; a zone's plan is the one change made here, because it decides which
 * zone features the rest of FlareHub offers.
 *
 * Billing calls need the credential's "Billing Read" permission (and "Billing Edit" for a plan change). Without it
 * the overview still lists every zone with its plan and list price from the zone listing, marked `billingReadable:
 * false`, rather than failing the page.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null =>
  (values as readonly unknown[]).includes(value) ? (value as T) : null;
const planOf = (value: unknown): ZonePlan | null => oneOf(ZONE_PLANS, typeof value === 'string' ? value.toLowerCase() : value);

/** Answers that mean "this credential may not read billing", as opposed to Cloudflare failing. */
const isPermissionError = (err: unknown) => err instanceof CloudflareApiError && (err.status === 401 || err.status === 403);

export function serializeSubscription(raw: unknown): AccountSubscription | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  const ratePlan = obj(r.rate_plan);
  const zone = obj(r.zone);
  const frequency = oneOf(BILLING_FREQUENCIES, r.frequency);
  const price = num(r.price);
  const zoneId = str(zone.id);
  return {
    id,
    product: str(ratePlan.public_name) ?? str(ratePlan.id) ?? id,
    ratePlanId: str(ratePlan.id),
    scope: str(ratePlan.scope),
    zone: zoneId ? { id: zoneId, name: str(zone.name) } : null,
    price,
    currency: str(r.currency) ?? str(ratePlan.currency) ?? 'USD',
    frequency,
    monthlyPrice: monthlyPrice(price, frequency),
    state: oneOf(SUBSCRIPTION_STATES, r.state) as SubscriptionState | null,
    currentPeriodStart: str(r.current_period_start),
    currentPeriodEnd: str(r.current_period_end),
    contract: ratePlan.is_contract === true || ratePlan.externally_managed === true,
  };
}

export function serializeAvailablePlan(raw: unknown): AvailableZonePlan | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    planId: planOf(r.legacy_id),
    name: str(r.name) ?? str(r.legacy_id) ?? id,
    price: num(r.price) ?? 0,
    currency: str(r.currency) ?? 'USD',
    frequency: oneOf(BILLING_FREQUENCIES, r.frequency),
    current: r.is_subscribed === true,
    canSubscribe: r.can_subscribe === true,
  };
}

const PER_PAGE = 50;
const MAX_PAGES = 20;

async function listSubscriptions(ctx: AccountContext): Promise<AccountSubscription[]> {
  const subscriptions: AccountSubscription[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/subscriptions'), { priority: ctx.priority, query: { page, per_page: PER_PAGE } });
    const batch = Array.isArray(res.result) ? res.result : [];
    subscriptions.push(...batch.map(serializeSubscription).filter((item): item is AccountSubscription => item !== null));
    const info = res.result_info as { total_count?: number } | undefined;
    if (batch.length < PER_PAGE || (info?.total_count !== undefined && subscriptions.length >= info.total_count)) break;
  }
  return subscriptions;
}

interface RawZone {
  id?: string;
  name?: string;
  plan?: { legacy_id?: string; name?: string; price?: number; frequency?: string; externally_managed?: boolean };
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/** Every zone of the account with its plan, list price and (when billing is readable) its plan subscription. */
function zoneSummaries(zones: RawZone[], subscriptions: AccountSubscription[]): ZonePlanSummary[] {
  return zones.filter((zone) => zone.id && zone.name).map((zone) => {
    const plan = obj(zone.plan);
    const planId = planOf(plan.legacy_id) ?? 'free';
    // The subscription of the plan itself, not one of the zone's add-ons (Argo, Load Balancing …).
    const subscription = subscriptions.find((item) => item.zone?.id === zone.id && item.ratePlanId === planId);
    const frequency = subscription?.frequency ?? oneOf(BILLING_FREQUENCIES, plan.frequency);
    const price = subscription?.price ?? num(plan.price) ?? (planId === 'free' ? 0 : null);
    return {
      cfZoneId: zone.id!,
      name: zone.name!,
      planId,
      planName: str(plan.name) ?? planId,
      price,
      currency: subscription?.currency ?? 'USD',
      frequency: planId === 'free' ? null : frequency,
      monthlyPrice: planId === 'free' ? 0 : monthlyPrice(price, frequency),
      contract: subscription?.contract ?? (plan.externally_managed === true || planId === 'enterprise'),
      state: subscription?.state ?? null,
      currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
    };
  }).sort(byName);
}

const round = (value: number) => Math.round(value * 100) / 100;

export async function billingOverview(ctx: AccountContext): Promise<BillingOverview> {
  const [zones, subscriptions] = await Promise.all([
    cfFetchAll<RawZone>(ctx.auth, '/zones', { priority: ctx.priority, query: { 'account.id': ctx.cfAccountId } }),
    listSubscriptions(ctx).catch((err) => {
      if (isPermissionError(err)) return null;
      throw err;
    }),
  ]);
  const billingReadable = subscriptions !== null;
  const subs = subscriptions ?? [];
  const summaries = zoneSummaries(zones, subs);
  const billed = billingReadable
    ? subs.filter((item) => !item.contract && (!item.state || BILLING_STATES.has(item.state)))
    : summaries.filter((zone) => !zone.contract);
  return {
    billingReadable,
    subscriptions: subs.sort((a, b) => (a.zone ? 1 : 0) - (b.zone ? 1 : 0) || a.product.localeCompare(b.product)),
    zones: summaries,
    totals: {
      monthly: round(billed.reduce((sum, item) => sum + (item.monthlyPrice ?? 0), 0)),
      currency: (billingReadable ? subs[0]?.currency : summaries[0]?.currency) ?? 'USD',
      contracts: billingReadable ? subs.filter((item) => item.contract).length : summaries.filter((zone) => zone.contract).length,
    },
  };
}

// =======================================================================================
// Billable usage (pay-as-you-go), current billing period
// =======================================================================================

const dayOf = (value: unknown) => str(value)?.slice(0, 10) ?? null;

/**
 * Billable usage of the current billing period, one line per service: Cloudflare answers one record per service and
 * day, which are summed here. An account without usage data (no pay-as-you-go products, no Billing Read) is reported
 * as unavailable rather than as an error.
 */
export async function billableUsage(ctx: AccountContext): Promise<BillableUsage> {
  let records: Raw[];
  try {
    const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/billable-usage'), { priority: ctx.priority });
    records = (Array.isArray(res.result) ? res.result : []).map(obj);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
      return {
        available: false, reason: isPermissionError(err) ? 'permission' : 'unavailable', message: err.message,
        from: null, to: null, currency: 'USD', total: 0, lines: [],
      };
    }
    throw err;
  }
  const lines = new Map<string, BillableUsageLine>();
  let from: string | null = null;
  let to: string | null = null;
  for (const record of records) {
    const service = str(record.ServiceName);
    if (!service) continue;
    const unit = str(record.ConsumedUnit) ?? str(record.PricingUnit) ?? '';
    const key = `${service}\u0000${unit}`;
    const line = lines.get(key) ?? { service, family: str(record.ServiceFamilyName), unit, quantity: 0, cost: 0 };
    line.quantity += num(record.ConsumedQuantity) ?? 0;
    line.cost += num(record.BilledCost) ?? num(record.ContractedCost) ?? 0;
    lines.set(key, line);
    // A daily record runs from midnight to the next midnight: its start is the day it covers.
    const day = dayOf(record.ChargePeriodStart);
    if (day && (!from || day < from)) from = day;
    if (day && (!to || day > to)) to = day;
  }
  const sorted = [...lines.values()].map((line) => ({ ...line, cost: round(line.cost) }))
    .sort((a, b) => b.cost - a.cost || a.service.localeCompare(b.service));
  return {
    available: true, reason: null, message: null, from, to,
    currency: str(records[0]?.BillingCurrency) ?? 'USD',
    total: round(sorted.reduce((sum, line) => sum + line.cost, 0)),
    lines: sorted,
  };
}

// =======================================================================================
// A zone's plan
// =======================================================================================

const zonePath = (ctx: ZoneContext, suffix = '') => `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}${suffix}`;

export async function availablePlans(ctx: ZoneContext): Promise<AvailableZonePlan[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, '/available_plans'), { priority: ctx.priority });
  const order = (plan: AvailableZonePlan) => (plan.planId ? ZONE_PLANS.indexOf(plan.planId) : ZONE_PLANS.length);
  return (Array.isArray(res.result) ? res.result : []).map(serializeAvailablePlan)
    .filter((plan): plan is AvailableZonePlan => plan !== null)
    .sort((a, b) => order(a) - order(b));
}

const priceLabel = (plan: AvailableZonePlan) => (plan.price ? `${plan.currency} ${plan.price}${plan.frequency ? `/${plan.frequency}` : ''}` : 'no charge');

/**
 * Puts the zone on another plan. A Free zone has no subscription, so moving up creates one (POST); any other zone's
 * subscription is updated (PUT), and updating it to Free ends it. Plans that are not self-serve are refused here,
 * before Cloudflare is asked. Afterwards the zone's cached plan is refreshed so every page sees the new one.
 */
export async function changeZonePlan(ctx: ZoneContext, actor: Actor, input: ChangeZonePlanInput) {
  const parsed = ChangeZonePlanSchema.parse(input);
  if (parsed.confirm.toLowerCase() !== ctx.zone.name.toLowerCase()) {
    throw new ApiError(400, `Type the zone name ${ctx.zone.name} to confirm the plan change`, {
      issues: [{ path: 'confirm', code: 'custom', message: 'Type the zone name to confirm', params: { key: 'mismatch' } }],
    });
  }
  const plans = await availablePlans(ctx);
  const current = plans.find((plan) => plan.current);
  const target = plans.find((plan) => plan.planId === parsed.planId);
  if (!target) throw new ApiError(409, `The ${parsed.planId} plan is not available for ${ctx.zone.name}`);
  if (target.current) throw new ApiError(409, `${ctx.zone.name} is already on the ${target.name} plan`);
  if (!target.canSubscribe) throw new ApiError(409, `The ${target.name} plan is not self-serve: contact Cloudflare to change to it`);

  const fromName = current?.name ?? ctx.zone.planName;
  const hasSubscription = (current?.planId ?? normalizePlan(ctx.zone.planId)) !== 'free';
  const body = { rate_plan: { id: parsed.planId }, ...(target.frequency ? { frequency: target.frequency } : {}) };
  const result = await auditedWrite(
    {
      actor, action: 'zone.plan.change', targetScope: `zone:${ctx.zone.cfZoneId}`, secret: ctx.auth.secret,
      summary: `Changed the plan of ${ctx.zone.name} from ${fromName} to ${target.name} (${priceLabel(target)})`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, '/subscription'), {
        priority: ctx.priority, method: hasSubscription ? 'PUT' : 'POST', body,
      });
      return serializeSubscription(res.result);
    }
  );
  const zone = await refreshZonePlan(ctx);
  return { zone, subscription: result };
}

/** Re-reads the zone's plan from Cloudflare into every cached copy of the zone and its search entry. */
async function refreshZonePlan(ctx: ZoneContext): Promise<{ planId: string; planName: string }> {
  const res = await cfFetch<RawZone>(ctx.auth, zonePath(ctx), { priority: ctx.priority });
  const plan = obj(res.result?.plan);
  const planId = str(plan.legacy_id) ?? 'free';
  const planName = str(plan.name) ?? 'Free Website';
  sqlite.transaction(() => {
    sqlite.run('UPDATE cf_zones SET plan_id = ?, plan_name = ? WHERE cf_zone_id = ?', [planId, planName, ctx.zone.cfZoneId]);
    // The search entry names the plan too (see `upsertCredentialAssets`): written the same way.
    const rows = sqlite.query<{ id: string; cf_account_id: string; name: string; status: string; name_servers_json: string; account_name: string | null }, [string]>(
      `SELECT z.id, z.cf_account_id, z.name, z.status, z.name_servers_json, a.name AS account_name FROM cf_zones z
         LEFT JOIN cf_accounts a ON a.credential_id = z.credential_id AND a.cf_account_id = z.cf_account_id
        WHERE z.cf_zone_id = ?`
    ).all(ctx.zone.cfZoneId);
    for (const row of rows) {
      const nameServers = (JSON.parse(row.name_servers_json) as string[]).join(' ');
      sqlite.run(`DELETE FROM cf_assets_fts WHERE asset_type = 'zone' AND asset_id = ?`, [row.id]);
      sqlite.run(
        `INSERT INTO cf_assets_fts (asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, content) VALUES ('zone', ?, ?, ?, ?, ?, ?)`,
        [row.id, row.cf_account_id, ctx.zone.cfZoneId, row.name, `${planName} · ${row.status} · ${row.account_name ?? row.cf_account_id}`,
          `${row.name} ${ctx.zone.cfZoneId} ${row.cf_account_id} ${planId} ${nameServers}`]
      );
    }
  })();
  return { planId, planName };
}
