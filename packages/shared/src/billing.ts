import { z } from 'zod';

/**
 * Subscriptions and usage of an account (read-only) and a zone's plan, the one billing write FlareHub makes:
 * `/accounts/{account_id}/subscriptions`, `/accounts/{account_id}/billable-usage`, `/zones/{zone_id}/available_plans`
 * and `/zones/{zone_id}/subscription`. Payment methods and invoices stay in the Cloudflare dashboard.
 */

export const BILLING_FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type BillingFrequency = (typeof BILLING_FREQUENCIES)[number];

export const SUBSCRIPTION_STATES = ['Trial', 'Provisioned', 'Paid', 'AwaitingPayment', 'Cancelled', 'Failed', 'Expired'] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];

/** States that still bill. */
export const BILLING_STATES: ReadonlySet<string> = new Set(['Trial', 'Provisioned', 'Paid', 'AwaitingPayment']);

export const ZONE_PLANS = ['free', 'pro', 'business', 'enterprise'] as const;
export type ZonePlan = (typeof ZONE_PLANS)[number];

/** Months one billing period covers, to put every subscription on a monthly footing. */
const MONTHS: Record<BillingFrequency, number> = { weekly: 12 / 52, monthly: 1, quarterly: 3, yearly: 12 };

/** The monthly equivalent of a price billed at `frequency`; null when either is unknown. */
export function monthlyPrice(price: number | null, frequency: BillingFrequency | null): number | null {
  if (price === null || frequency === null) return null;
  return Math.round((price / MONTHS[frequency]) * 100) / 100;
}

/**
 * A change of a zone's plan. The zone name must be typed back: a plan change is billed at once and a downgrade
 * resets settings the lower plan does not have, so it is confirmed like deleting a zone.
 */
export const ChangeZonePlanSchema = z.object({
  planId: z.enum(ZONE_PLANS),
  confirm: z.string().trim().min(1).max(253),
}).strict();
export type ChangeZonePlanInput = z.input<typeof ChangeZonePlanSchema>;

export interface AccountSubscription {
  id: string;
  /** What is bought, as Cloudflare names it (`Business Plan`, `Workers Paid`). */
  product: string;
  ratePlanId: string | null;
  /** `zone` for a zone's plan or add-on; `account` (or null) otherwise. */
  scope: string | null;
  zone: { id: string; name: string | null } | null;
  price: number | null;
  currency: string;
  frequency: BillingFrequency | null;
  /** `price` on a monthly footing (a yearly plan divided by twelve). */
  monthlyPrice: number | null;
  state: SubscriptionState | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  /** Billed by an Enterprise contract outside self-serve billing: the price is not what is paid. */
  contract: boolean;
}

export interface ZonePlanSummary {
  cfZoneId: string;
  name: string;
  planId: ZonePlan;
  planName: string;
  price: number | null;
  currency: string;
  frequency: BillingFrequency | null;
  monthlyPrice: number | null;
  contract: boolean;
  /** From the zone's subscription; null for Free zones (which have none) or when billing cannot be read. */
  state: SubscriptionState | null;
  currentPeriodEnd: string | null;
}

export interface BillingOverview {
  /** False when the credential has no Billing Read permission: zones still list their plans and list prices. */
  billingReadable: boolean;
  subscriptions: AccountSubscription[];
  zones: ZonePlanSummary[];
  totals: {
    /** Sum of what bills each month: active subscriptions, or the zones' list prices when billing cannot be read. */
    monthly: number;
    currency: string;
    /** Subscriptions or zones billed by contract, left out of `monthly`. */
    contracts: number;
  };
}

export interface BillableUsageLine {
  service: string;
  family: string | null;
  unit: string;
  quantity: number;
  cost: number;
}

export interface BillableUsage {
  /** False when Cloudflare reports no usage data for the account (no pay-as-you-go products, or no access). */
  available: boolean;
  reason: 'permission' | 'unavailable' | null;
  /** Cloudflare's message when `available` is false. */
  message: string | null;
  /** First and last day the records cover (the current billing period). */
  from: string | null;
  to: string | null;
  currency: string;
  total: number;
  lines: BillableUsageLine[];
}

export interface AvailableZonePlan {
  id: string;
  planId: ZonePlan | null;
  name: string;
  price: number;
  currency: string;
  frequency: BillingFrequency | null;
  current: boolean;
  /** False for plans that are not self-serve, like Enterprise. */
  canSubscribe: boolean;
}
