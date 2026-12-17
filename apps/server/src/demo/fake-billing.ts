import { PLAN_NAMES, type DemoAccount, type DemoPlan, type DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, notFound, page, route } from './router';
import { NOW, clone, hex, ms, nowIso, randInt } from './util';

// ---------------------------------------------------------------------------------------
// Subscriptions, zone plans and billable usage. A zone's plan subscription follows the zone's live `plan` (the field
// `GET /zones` reports), so a plan change here is what every other fake route sees. Free zones have no subscription,
// Enterprise zones are billed by contract and cannot change plan themselves, and the Enterprise plan is not
// self-serve. Error codes other than 1207 (documented for "no zone subscription") are the fake's own.
// ---------------------------------------------------------------------------------------

type Frequency = 'weekly' | 'monthly' | 'quarterly' | 'yearly';
const FREQUENCIES: Frequency[] = ['weekly', 'monthly', 'quarterly', 'yearly'];
const PLANS: DemoPlan[] = ['free', 'pro', 'business', 'enterprise'];

/** List prices: Pro and Business are cheaper billed yearly. */
const PRICES: Record<DemoPlan, Record<Frequency, number>> = {
  free: { weekly: 0, monthly: 0, quarterly: 0, yearly: 0 },
  pro: { weekly: 6, monthly: 25, quarterly: 75, yearly: 240 },
  business: { weekly: 60, monthly: 250, quarterly: 750, yearly: 2400 },
  enterprise: { weekly: 0, monthly: 0, quarterly: 0, yearly: 0 },
};

const PERIOD_MONTHS: Record<Frequency, number> = { weekly: 0.25, monthly: 1, quarterly: 3, yearly: 12 };

interface ZoneBilling {
  frequency: Frequency;
  state: string;
  start: string;
  end: string;
}

/** Per zone: how its plan subscription is billed. Created on first use from the seeded plan. */
const zoneBilling = new Map<string, ZoneBilling>();
onZoneDeleted((zone) => zoneBilling.delete(zone.id));

/** A period of `frequency` that renews `daysLeft` days from now. */
function period(frequency: Frequency, daysLeft: number): Pick<ZoneBilling, 'start' | 'end'> {
  const end = NOW + ms.days(daysLeft);
  return { start: new Date(end - ms.days(Math.round(PERIOD_MONTHS[frequency] * 30))).toISOString(), end: new Date(end).toISOString() };
}

function billingOf(zone: DemoZone): ZoneBilling | null {
  if (zone.plan === 'free') return null;
  let billing = zoneBilling.get(zone.id);
  if (!billing) {
    // Seeded variety: Aurora pays its Pro zone yearly, Kite's last payment is still open, Enterprise is a yearly contract.
    const frequency: Frequency = zone.plan === 'enterprise' || zone.name === 'aurora-press.example' ? 'yearly' : 'monthly';
    const daysLeft = frequency === 'yearly' ? randInt(`renewal:${zone.id}`, 40, 300) : randInt(`renewal:${zone.id}`, 2, 27);
    billing = { frequency, state: zone.accountKey === 'kite' ? 'AwaitingPayment' : 'Paid', ...period(frequency, daysLeft) };
    zoneBilling.set(zone.id, billing);
  }
  return billing;
}

function zoneSubscription(zone: DemoZone, billing: ZoneBilling, plan: DemoPlan = zone.plan): Record<string, unknown> {
  return {
    id: hex(`subscription:${zone.id}`),
    state: billing.state,
    price: PRICES[plan][billing.frequency],
    currency: 'USD',
    frequency: billing.frequency,
    current_period_start: billing.start,
    current_period_end: billing.end,
    rate_plan: {
      id: plan, public_name: PLAN_NAMES[plan], currency: 'USD', scope: 'zone', sets: [],
      is_contract: plan === 'enterprise', externally_managed: plan === 'enterprise',
    },
    component_values: [],
    zone: { id: zone.id, name: zone.name },
  };
}

/** Account-level products, by account. */
function accountProducts(account: DemoAccount): Array<Record<string, unknown>> {
  const product = (key: string, name: string, price: number, state: string, daysLeft: number) => {
    const { start, end } = period('monthly', daysLeft);
    return {
      id: hex(`subscription:${account.id}:${key}`), state, price, currency: 'USD', frequency: 'monthly',
      current_period_start: start, current_period_end: end,
      rate_plan: { id: key, public_name: name, currency: 'USD', scope: 'account', sets: [], is_contract: false, externally_managed: false },
      component_values: [], zone: { id: null, name: null },
    };
  };
  if (account.key === 'northwind') {
    return [
      product('workers_paid', 'Workers Paid', 5, 'Paid', 9),
      product('load_balancing', 'Load Balancing', 5, 'Paid', 9),
      product('stream_basic', 'Stream', 5, 'Cancelled', 4),
    ];
  }
  if (account.key === 'aurora') return [product('workers_paid', 'Workers Paid', 5, 'Paid', 16)];
  return [];
}

function availablePlans(zone: DemoZone) {
  return PLANS.map((plan) => ({
    id: hex(`plan:${plan}`),
    name: PLAN_NAMES[plan],
    legacy_id: plan,
    price: PRICES[plan].monthly,
    currency: 'USD',
    frequency: 'monthly',
    is_subscribed: plan === zone.plan,
    // Enterprise is sold by contract, and a contract zone changes plan through its account team.
    can_subscribe: plan !== 'enterprise' && zone.plan !== 'enterprise',
    externally_managed: plan === 'enterprise',
  }));
}

/** Checks a create / update body the way Cloudflare does; returns the requested plan and frequency. */
function requested(zone: DemoZone, body: unknown): { plan: DemoPlan; frequency: Frequency | null } {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
  const plan = input.rate_plan?.id;
  if (typeof plan !== 'string' || !PLANS.includes(plan as DemoPlan)) fail(400, 1201, 'rate_plan.id must name a zone plan');
  if (input.frequency !== undefined && !FREQUENCIES.includes(input.frequency)) fail(400, 1202, 'frequency must be weekly, monthly, quarterly or yearly');
  if (zone.plan === 'enterprise') fail(403, 1205, 'This zone is billed by an Enterprise contract: contact your account team to change its plan');
  if (plan === 'enterprise') fail(403, 1204, 'The Enterprise plan is not available for self-serve subscription: contact sales');
  if (plan === zone.plan) fail(400, 1208, `The zone is already subscribed to the ${PLAN_NAMES[zone.plan]} plan`);
  return { plan: plan as DemoPlan, frequency: (input.frequency as Frequency | undefined) ?? null };
}

/** Moves the zone to `plan`; the subscription starts over when the zone had none. */
function applyPlan(zone: DemoZone, plan: DemoPlan, frequency: Frequency | null) {
  const before = billingOf(zone);
  zone.plan = plan;
  zone.modifiedOn = nowIso();
  if (plan === 'free') {
    zoneBilling.delete(zone.id);
    // Downgrading to Free ends the subscription: the answer is its last state.
    return zoneSubscription(zone, { ...(before as ZoneBilling), state: 'Cancelled' }, 'free');
  }
  const billing: ZoneBilling = before
    ? { ...before, frequency: frequency ?? before.frequency }
    : { frequency: frequency ?? 'monthly', state: 'Paid', ...period(frequency ?? 'monthly', Math.round(PERIOD_MONTHS[frequency ?? 'monthly'] * 30)) };
  zoneBilling.set(zone.id, billing);
  return zoneSubscription(zone, billing);
}

// ---------------------------------------------------------------------------------------
// Billable usage: one record per service and day of the current billing period (it started 12 days ago)
// ---------------------------------------------------------------------------------------

interface Meter {
  service: string;
  family: string;
  unit: string;
  pricingUnit: string;
  /** Daily quantity range. */
  daily: [number, number];
  /** Included in the plan each billing period. */
  included: number;
  unitPrice: number;
}

const METERS: Record<string, Meter> = {
  requests: { service: 'Workers Standard Requests', family: 'Workers', unit: 'Requests', pricingUnit: 'Count', daily: [1_200_000, 1_900_000], included: 10_000_000, unitPrice: 0.3 / 1_000_000 },
  cpu: { service: 'Workers Standard CPU Time', family: 'Workers', unit: 'CPU milliseconds', pricingUnit: 'Count', daily: [4_000_000, 9_000_000], included: 30_000_000, unitPrice: 0.02 / 1_000_000 },
  kv: { service: 'Workers KV Reads', family: 'Workers KV', unit: 'Reads', pricingUnit: 'Count', daily: [300_000, 700_000], included: 10_000_000, unitPrice: 0.5 / 1_000_000 },
  r2: { service: 'R2 Storage', family: 'R2', unit: 'GB-months', pricingUnit: 'GB-months', daily: [380, 460], included: 10_000, unitPrice: 0.015 / 1000 },
};

/** Meters of each account; quantities of `r2` are thousandths of a GB-month. */
const USAGE: Record<DemoAccount['tier'], string[]> = { rich: ['requests', 'cpu', 'kv', 'r2'], some: ['requests', 'r2'], none: [] };
const PERIOD_DAYS = 12;

function usageRecords(account: DemoAccount): Array<Record<string, unknown>> {
  const day = ms.days(1);
  const periodStart = Math.floor(NOW / day) * day - PERIOD_DAYS * day;
  const records: Array<Record<string, unknown>> = [];
  for (const key of USAGE[account.tier]) {
    const meter = METERS[key]!;
    const scale = key === 'r2' ? 1000 : 1;
    let cumulated = 0;
    let cost = 0;
    for (let index = 0; index <= PERIOD_DAYS; index++) {
      const quantity = randInt(`usage:${account.id}:${key}:${index}`, ...meter.daily);
      const billable = Math.max(0, cumulated + quantity - meter.included) - Math.max(0, cumulated - meter.included);
      cumulated += quantity;
      const dayCost = Math.round(billable * meter.unitPrice * 10_000) / 10_000;
      cost += dayCost;
      const start = periodStart + index * day;
      records.push({
        ServiceProviderName: 'Cloudflare, Inc.', InvoiceIssuerName: 'Cloudflare, Inc.', HostProviderName: 'Cloudflare, Inc.',
        BillingAccountId: account.id, BillingAccountName: account.name, BillingCurrency: 'USD',
        BillingPeriodStart: new Date(periodStart).toISOString(),
        ServiceName: meter.service, ServiceFamilyName: meter.family,
        ChargeCategory: 'Usage', ChargeClass: null, ChargeDescription: `${meter.service} usage measured in ${meter.unit}`,
        ChargePeriodStart: new Date(start).toISOString(), ChargePeriodEnd: new Date(start + day).toISOString(),
        ConsumedQuantity: quantity / scale, ConsumedUnit: meter.unit,
        PricingQuantity: Math.round(billable / scale), PricingUnit: meter.pricingUnit,
        CumulatedPricingQuantity: Math.round(Math.max(0, cumulated - meter.included) / scale),
        ListCost: dayCost, ContractedCost: dayCost, EffectiveCost: dayCost, BilledCost: dayCost,
        CumulatedContractedCost: Math.round(cost * 10_000) / 10_000,
        SubscriptionId: null, ZoneId: null, ZoneName: null,
      });
    }
  }
  return records;
}

export function registerBillingRoutes(): void {
  route('GET', '/accounts/:accountId/subscriptions', (req) => {
    const zones = req.account.zones.flatMap((zone) => {
      const billing = billingOf(zone);
      return billing ? [zoneSubscription(zone, billing)] : [];
    });
    return page([...accountProducts(req.account), ...zones], req.query, 25);
  });

  route('GET', '/accounts/:accountId/billable-usage', (req) => {
    const from = req.query.get('from');
    const to = req.query.get('to');
    if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))) fail(400, 1001, 'from and to must be dates (YYYY-MM-DD)');
    return usageRecords(req.account).filter((record) => {
      const day = String(record.ChargePeriodStart).slice(0, 10);
      return (!from || day >= from) && (!to || day <= to);
    });
  });

  route('GET', '/zones/:zoneId/subscription', (req) => {
    const billing = billingOf(req.zone);
    if (!billing) fail(404, 1207, 'This zone has no subscription: zones on the Free plan are not subscribed');
    return zoneSubscription(req.zone, billing);
  });
  route('POST', '/zones/:zoneId/subscription', (req) => {
    const { plan, frequency } = requested(req.zone, req.body);
    if (billingOf(req.zone)) fail(400, 1206, 'The zone already has a subscription: update it instead');
    return applyPlan(req.zone, plan, frequency);
  });
  route('PUT', '/zones/:zoneId/subscription', (req) => {
    if (!billingOf(req.zone)) fail(404, 1207, 'This zone has no subscription: zones on the Free plan are not subscribed');
    const { plan, frequency } = requested(req.zone, req.body);
    return applyPlan(req.zone, plan, frequency);
  });

  route('GET', '/zones/:zoneId/available_plans', (req) => clone(availablePlans(req.zone)));
  route('GET', '/zones/:zoneId/available_plans/:planId', (req) =>
    clone(availablePlans(req.zone).find((plan) => plan.id === req.params.planId) ?? notFound('Plan')));
}
