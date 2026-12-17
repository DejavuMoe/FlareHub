import { z } from 'zod';
import { keyed } from './validation';

/**
 * Cloudflare account alerting (`/accounts/{account_id}/alerting/v3`): notification policies that send an alert type
 * to email addresses, webhooks and PagerDuty services, the delivery history and silences. Not to be confused with
 * FlareHub's own in-app notifications (approvals, drift), which live in ./mcp.
 */

export const ALERT_MECHANISMS = ['email', 'webhook', 'pagerduty'] as const;
export type AlertMechanism = (typeof ALERT_MECHANISMS)[number];

/** Time ranges the history can be read for. */
export const ALERT_HISTORY_RANGES = ['24h', '7d', '30d'] as const;
export type AlertHistoryRange = (typeof ALERT_HISTORY_RANGES)[number];
export const ALERT_HISTORY_RANGE_MS: Record<AlertHistoryRange, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };

/** Bounds FlareHub keeps a policy within, so one request cannot carry an unbounded list. */
export const ALERT_MAX_EMAILS = 50;
export const ALERT_MAX_FILTER_VALUES = 100;

/** Cloudflare ids of webhooks and PagerDuty services (UUIDs, 32 characters at most). */
const DestinationId = z.string().trim().min(1).max(36).regex(/^[A-Za-z0-9-]+$/);

const Email = z.string().trim().toLowerCase().max(254).email();

/** Filter values are always lists of strings at Cloudflare; empty values are dropped and duplicates folded. */
const FilterValues = z.array(z.string().trim().max(256)).max(ALERT_MAX_FILTER_VALUES)
  .transform((values) => [...new Set(values.filter(Boolean))]);

export const AlertMechanismsSchema = z.object({
  email: z.array(Email).max(ALERT_MAX_EMAILS).default([]).transform((values) => [...new Set(values)]),
  webhooks: z.array(DestinationId).max(50).default([]).transform((values) => [...new Set(values)]),
  pagerduty: z.array(DestinationId).max(50).default([]).transform((values) => [...new Set(values)]),
}).strict();

export const AlertPolicySchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(256),
  description: z.string().trim().max(1024).default(''),
  alertType: z.string().trim().min(1, { message: 'Choose an alert type', ...keyed('required') }).max(100).regex(/^[a-z0-9_]+$/),
  enabled: z.boolean().default(true),
  filters: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), FilterValues).default({})
    .transform((filters) => Object.fromEntries(Object.entries(filters).filter(([, values]) => values.length > 0))),
  mechanisms: AlertMechanismsSchema,
}).strict().superRefine((policy, ctx) => {
  const { email, webhooks, pagerduty } = policy.mechanisms;
  if (!email.length && !webhooks.length && !pagerduty.length) {
    ctx.addIssue({ code: 'custom', path: ['mechanisms'], message: 'Add at least one destination', ...keyed('noDestination') });
  }
});
export type AlertPolicyInput = z.input<typeof AlertPolicySchema>;
export type AlertPolicyValues = z.output<typeof AlertPolicySchema>;

/** Turning a policy on or off (the list's switch). */
export const AlertPolicyEnabledSchema = z.object({ enabled: z.boolean() }).strict();

const HttpsUrl = z.string().trim().min(1, { message: 'Enter the URL', ...keyed('required') }).max(2048).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}, { message: 'Use an HTTPS URL', ...keyed('httpsUrl') });

export const CreateAlertWebhookSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(256),
  url: HttpsUrl,
  /** Sent in the `cf-webhook-auth` header; Cloudflare never returns it. */
  secret: z.string().trim().max(256).optional().transform((value) => value || undefined),
}).strict();
export type CreateAlertWebhookInput = z.input<typeof CreateAlertWebhookSchema>;

/** Only the name can change: the URL and the secret are fixed once the webhook exists. */
export const RenameAlertWebhookSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(256),
}).strict();

const Instant = z.string().trim().datetime({ offset: true });

export const CreateAlertSilenceSchema = z.object({
  policyId: z.string().trim().min(1, { message: 'Choose a policy', ...keyed('required') }).max(64),
  startTime: Instant,
  endTime: Instant,
}).strict().refine((silence) => Date.parse(silence.endTime) > Date.parse(silence.startTime), {
  path: ['endTime'], message: 'The end must come after the start', ...keyed('endAfterStart'),
});
export type CreateAlertSilenceInput = z.input<typeof CreateAlertSilenceSchema>;

export const AlertHistoryQuerySchema = z.object({
  range: z.enum(ALERT_HISTORY_RANGES).default('7d'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  perPage: z.coerce.number().int().min(5).max(100).default(25),
});

// =======================================================================================
// Views
// =======================================================================================

/** One filter an alert type takes, as `available_alerts` describes it. */
export interface AlertFilterOption {
  key: string;
  /** The policy must set at least one value. */
  required: boolean;
  /** More than one value may be set. */
  multiple: boolean;
  /** The values Cloudflare accepts, when it lists them; otherwise any text. */
  values: Array<{ id: string; label: string }> | null;
}

export interface AlertType {
  type: string;
  displayName: string;
  description: string;
  /** Cloudflare's grouping (`SSL/TLS`, `DDoS Protection` …). */
  product: string;
  filters: AlertFilterOption[];
}

export interface AlertPolicy {
  id: string;
  name: string;
  description: string;
  alertType: string;
  enabled: boolean;
  filters: Record<string, string[]>;
  mechanisms: { email: string[]; webhooks: string[]; pagerduty: string[] };
  /** How often the same incident may alert again, where the alert type supports it; kept on edits. */
  alertInterval: string | null;
  created: string | null;
  modified: string | null;
}

export interface AlertWebhook {
  id: string;
  name: string;
  /** Cloudflare's guess of the receiving service (`slack`, `discord`, `generic` …). */
  type: string;
  /** The URL with its path past the first segment hidden: chat webhook URLs carry their own credentials. */
  urlPreview: string;
  createdAt: string | null;
  lastSuccess: string | null;
  lastFailure: string | null;
}

export interface PagerDutyService {
  id: string;
  name: string;
}

export interface AlertEligibility {
  eligible: boolean;
  /** Beta mechanisms can be used, without a delivery guarantee. */
  ready: boolean;
}

export interface AlertsOverview {
  catalogue: AlertType[];
  policies: AlertPolicy[];
  webhooks: AlertWebhook[];
  pagerduty: PagerDutyService[];
  eligibility: Record<AlertMechanism, AlertEligibility>;
}

export interface AlertHistoryEntry {
  id: string;
  /** The policy's name when the alert was sent. */
  name: string;
  description: string;
  alertType: string;
  alertBody: string;
  policyId: string | null;
  mechanism: string;
  mechanismType: AlertMechanism | null;
  sent: string | null;
}

export interface AlertHistoryPage {
  entries: AlertHistoryEntry[];
  page: number;
  perPage: number;
  totalCount: number;
}

export interface AlertSilence {
  id: string;
  policyId: string;
  startTime: string | null;
  endTime: string | null;
  createdAt: string | null;
}

/**
 * Problems with a policy's filters for its alert type, as zod issues at `filters.<key>`: a required filter left
 * empty, a value Cloudflare does not list, several values where it takes one. The form and the server both run it.
 */
export function alertFilterIssues(type: AlertType, filters: Record<string, string[]>) {
  const issues: Array<{ path: string[]; code: 'custom'; message: string; params?: Record<string, unknown> }> = [];
  for (const option of type.filters) {
    const values = (filters[option.key] ?? []).filter(Boolean);
    const path = ['filters', option.key];
    if (option.required && !values.length) {
      issues.push({ path, code: 'custom', message: `${option.key} is required for this alert type`, ...keyed('required') });
    } else if (!option.multiple && values.length > 1) {
      issues.push({ path, code: 'custom', message: `${option.key} takes one value`, ...keyed('oneValue') });
    } else if (option.values?.length && values.some((value) => !option.values!.some((allowed) => allowed.id === value))) {
      issues.push({ path, code: 'custom', message: `${option.key} has a value Cloudflare does not offer`, ...keyed('notOffered') });
    }
  }
  return issues;
}
