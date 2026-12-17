import type { DemoAccount, DemoPlan } from './data';
import { fail, notFound, ok, page, route } from './router';
import { clone, daysAgo, hex, hoursAgo, isoAgo, ms, newId, nowIso, rng } from './util';

// ---------------------------------------------------------------------------------------
// Account alerting (`/accounts/{account_id}/alerting/v3`): the alert type catalogue (what the account's plans allow),
// notification policies, webhook and PagerDuty destinations, delivery history and silences.
// Northwind has several policies, two webhooks, two PagerDuty services and a month of history; Aurora one policy;
// Kite none. Webhook secrets are stored but never returned, as at Cloudflare. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface FilterOption {
  Key: string;
  ComparisonOperator: string;
  Optional: boolean;
  /** `min,max` value count, `n` for unbounded. */
  Range: string;
  AvailableValues: Array<{ ID: string; Description: string }> | null;
}

interface CatalogueEntry {
  product: string;
  type: string;
  display_name: string;
  description: string;
  /** Lowest zone plan in the account that unlocks the alert type. */
  plan: DemoPlan;
  filter_options: FilterOption[];
}

const PLAN_RANK: Record<DemoPlan, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };

const opt = (Key: string, Range: string, values?: Array<[string, string]>, ComparisonOperator = '=='): FilterOption => ({
  Key, ComparisonOperator, Optional: Range.startsWith('0'), Range, AvailableValues: values ? values.map(([ID, Description]) => ({ ID, Description })) : null,
});

const CATALOGUE: CatalogueEntry[] = [
  {
    product: 'SSL/TLS', type: 'universal_ssl_event_type', display_name: 'Universal SSL Alert', plan: 'free',
    description: 'Receive a notification when a Universal SSL certificate is issued, renewed or fails validation.',
    filter_options: [opt('zones', '1,n')],
  },
  {
    product: 'SSL/TLS', type: 'dedicated_ssl_certificate_event_type', display_name: 'Advanced Certificate Alert', plan: 'free',
    description: 'Receive a notification when an advanced certificate is validated, issued, renewed or expires.',
    filter_options: [opt('zones', '1,n')],
  },
  {
    product: 'DDoS Protection', type: 'dos_attack_l7', display_name: 'HTTP DDoS Attack Alert', plan: 'free',
    description: 'Receive a notification when Cloudflare detects and mitigates an HTTP DDoS attack against your zones.',
    filter_options: [opt('zones', '0,n')],
  },
  {
    product: 'DDoS Protection', type: 'advanced_ddos_attack_l7_alert', display_name: 'Advanced HTTP DDoS Attack Alert', plan: 'enterprise',
    description: 'Receive a notification when an HTTP DDoS attack above your threshold targets the chosen hostnames.',
    filter_options: [opt('zones', '1,n'), opt('requests_per_second', '1,1', undefined, '>='), opt('target_hostname', '0,n')],
  },
  {
    product: 'Origin Monitoring', type: 'http_alert_origin_error', display_name: 'Origin Error Rate Alert', plan: 'business',
    description: 'Receive a notification when your origin returns HTTP 5xx errors at a rate above the service-level objective.',
    filter_options: [opt('zones', '1,n'), opt('slo', '0,1', [['99.0', 'SLO of 99.0%'], ['99.5', 'SLO of 99.5%'], ['99.9', 'SLO of 99.9%']], '>=')],
  },
  {
    product: 'Origin Monitoring', type: 'real_origin_monitoring', display_name: 'Passive Origin Monitoring', plan: 'pro',
    description: 'Receive a notification when Cloudflare cannot reach your origin for a sustained period.',
    filter_options: [opt('zones', '0,n')],
  },
  {
    product: 'Health Checks', type: 'health_check_status_notification', display_name: 'Health Checks status notification', plan: 'pro',
    description: 'Receive a notification when a standalone health check changes between healthy and unhealthy.',
    filter_options: [opt('health_check_id', '0,n'), opt('status', '0,n', [['Healthy', 'Health check is healthy'], ['Unhealthy', 'Health check is unhealthy']])],
  },
  {
    product: 'Load Balancing', type: 'load_balancing_health_alert', display_name: 'Load Balancing Health Alert', plan: 'pro',
    description: 'Receive a notification when a pool or an origin in a pool changes health.',
    filter_options: [
      opt('pool_id', '0,n'),
      opt('new_health', '0,n', [['Healthy', 'Became healthy'], ['Unhealthy', 'Became unhealthy']]),
      opt('event_source', '0,n', [['pool', 'Pool'], ['origin', 'Origin']]),
    ],
  },
  {
    product: 'Billing', type: 'billing_usage_alert', display_name: 'Usage Based Billing', plan: 'free',
    description: 'Receive a notification when the usage of a billable product goes over the limit you set.',
    filter_options: [
      opt('product', '1,1', [
        ['worker_requests', 'Workers requests'], ['worker_durable_objects_requests', 'Durable Objects requests'],
        ['r2_storage', 'R2 storage (GB)'], ['stream_minutes_viewed', 'Stream minutes viewed'],
      ]),
      opt('limit', '1,1', undefined, '>='),
    ],
  },
  {
    product: 'Billing', type: 'billing_budget_alert', display_name: 'Budget Alert', plan: 'free',
    description: 'Receive a notification when the month-to-date spend goes over a budget in US dollars.',
    filter_options: [opt('total_spend_dollars', '1,1', undefined, '>=')],
  },
  {
    product: 'Cloudflare Status', type: 'maintenance_event_notification', display_name: 'Maintenance Notification', plan: 'free',
    description: 'Receive a notification about scheduled maintenance in Cloudflare data centers.',
    filter_options: [opt('airport_code', '0,n')],
  },
  {
    product: 'Cloudflare Status', type: 'incident_alert', display_name: 'Incident Alert', plan: 'free',
    description: 'Receive a notification when Cloudflare declares or updates an incident on its status page.',
    filter_options: [opt('incident_impact', '0,n', [
      ['INCIDENT_IMPACT_NONE', 'No impact'], ['INCIDENT_IMPACT_MINOR', 'Minor'], ['INCIDENT_IMPACT_MAJOR', 'Major'], ['INCIDENT_IMPACT_CRITICAL', 'Critical'],
    ])],
  },
  {
    product: 'Pages', type: 'pages_event_alert', display_name: 'Pages Project Updates', plan: 'free',
    description: 'Receive a notification when a Pages deployment starts, succeeds or fails.',
    filter_options: [
      opt('project_id', '0,n'),
      opt('environment', '0,n', [['ENVIRONMENT_PREVIEW', 'Preview'], ['ENVIRONMENT_PRODUCTION', 'Production']]),
      opt('event', '0,n', [['EVENT_DEPLOYMENT_STARTED', 'Deployment started'], ['EVENT_DEPLOYMENT_FAILED', 'Deployment failed'], ['EVENT_DEPLOYMENT_SUCCESS', 'Deployment succeeded']]),
    ],
  },
  {
    product: 'Cloudflare Tunnel', type: 'tunnel_health_event', display_name: 'Tunnel Health Alert', plan: 'free',
    description: 'Receive a notification when a Cloudflare Tunnel becomes healthy, degraded or down.',
    filter_options: [
      opt('tunnel_id', '0,n'),
      opt('new_status', '0,n', [['TUNNEL_STATUS_TYPE_HEALTHY', 'Healthy'], ['TUNNEL_STATUS_TYPE_DEGRADED', 'Degraded'], ['TUNNEL_STATUS_TYPE_DOWN', 'Down']]),
    ],
  },
  {
    product: 'Logpush', type: 'failing_logpush_job_disabled_alert', display_name: 'Failing Logpush Job Disabled', plan: 'free',
    description: 'Receive a notification when Cloudflare disables a Logpush job that kept failing to deliver.',
    filter_options: [],
  },
];

const bestPlan = (account: DemoAccount) => Math.max(0, ...account.zones.map((zone) => PLAN_RANK[zone.plan]));
const catalogueOf = (account: DemoAccount) => CATALOGUE.filter((entry) => PLAN_RANK[entry.plan] <= bestPlan(account));

/** Email everywhere; webhooks with any paid zone; PagerDuty with a Business or Enterprise zone. */
function eligibility(account: DemoAccount) {
  const plan = bestPlan(account);
  return { email: true, webhook: plan >= PLAN_RANK.pro, pagerduty: plan >= PLAN_RANK.business };
}

// ---------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------

interface Policy {
  id: string;
  name: string;
  description: string;
  alert_type: string;
  enabled: boolean;
  filters: Record<string, string[]>;
  mechanisms: { email?: Array<{ id: string }>; webhooks?: Array<{ id: string }>; pagerduty?: Array<{ id: string }> };
  alert_interval?: string;
  created: string;
  modified: string;
}

interface Webhook {
  id: string;
  name: string;
  url: string;
  secret: string | null;
  type: string;
  created_at: string;
  last_success: string | null;
  last_failure: string | null;
}

interface HistoryEntry {
  id: string;
  name: string;
  description: string;
  alert_type: string;
  alert_body: string;
  policy_id: string;
  mechanism: string;
  mechanism_type: 'email' | 'webhook' | 'pagerduty';
  sent: string;
}

interface Silence {
  id: string;
  policy_id: string;
  start_time: string;
  end_time: string;
  created_at: string;
  updated_at: string;
}

interface AlertingState {
  policies: Policy[];
  webhooks: Webhook[];
  pagerduty: Array<{ id: string; name: string }>;
  history: HistoryEntry[];
  silences: Silence[];
}

const store = new Map<string, AlertingState>();

const webhookType = (url: string) => {
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  if (host === 'hooks.slack.com') return 'slack';
  if (host === 'discord.com' || host === 'discordapp.com') return 'discord';
  if (host === 'chat.googleapis.com') return 'gchat';
  if (host.endsWith('feishu.cn') || host.endsWith('larksuite.com')) return 'feishu';
  if (host.endsWith('opsgenie.com')) return 'opsgenie';
  if (host.endsWith('datadoghq.com') || host.endsWith('datadoghq.eu')) return 'datadog';
  if (host.includes('splunk')) return 'splunk';
  return 'generic';
};

const BODIES: Record<string, (zone: string) => string> = {
  http_alert_origin_error: (zone) => `Origin error rate for ${zone} is 2.4%, above the 99.9% SLO (5xx responses: 1,912 of 79,604 in the last 5 minutes).`,
  dos_attack_l7: (zone) => `Cloudflare is mitigating an HTTP DDoS attack against ${zone}: peak 184,000 requests per second, rule "HTTP requests with unusual HTTP headers".`,
  universal_ssl_event_type: (zone) => `The Universal SSL certificate for ${zone} and *.${zone} was renewed and is now active.`,
  health_check_status_notification: (zone) => `Health check "checkout-api" on ${zone} is now Unhealthy: 3 of 3 regions report connection timeouts.`,
  billing_usage_alert: () => 'Workers requests this month reached 10,240,113, over your limit of 10,000,000.',
  maintenance_event_notification: () => 'Scheduled maintenance in Frankfurt (FRA) from 02:00 to 06:00 UTC. Traffic will be served by nearby data centers.',
};

function seedPolicy(account: DemoAccount, name: string, alertType: string, ageDays: number, extra: Partial<Policy>): Policy {
  return {
    id: hex(`alert-policy:${account.id}:${name}`), name, description: '', alert_type: alertType, enabled: true, filters: {}, mechanisms: {},
    created: daysAgo(ageDays), modified: daysAgo(Math.max(0, ageDays - 12)), ...extra,
  };
}

function seedHistory(account: DemoAccount, state: AlertingState, count: number): void {
  const random = rng(`alert-history:${account.id}`);
  const enabled = state.policies.filter((policy) => policy.enabled);
  const zoneName = (policy: Policy) => account.zones.find((zone) => zone.id === policy.filters.zones?.[0])?.name ?? account.zones[0]?.name ?? 'example.com';
  for (let i = 0; i < count && enabled.length; i++) {
    const policy = enabled[Math.floor(random() * enabled.length)]!;
    const sent = isoAgo(Math.floor(random() * ms.days(30)));
    const body = (BODIES[policy.alert_type] ?? (() => `${policy.name} fired.`))(zoneName(policy));
    const targets: Array<[HistoryEntry['mechanism_type'], string]> = [
      ...(policy.mechanisms.email ?? []).map(({ id }) => ['email', id] as [HistoryEntry['mechanism_type'], string]),
      ...(policy.mechanisms.webhooks ?? []).map(({ id }) => ['webhook', id] as [HistoryEntry['mechanism_type'], string]),
      ...(policy.mechanisms.pagerduty ?? []).map(({ id }) => ['pagerduty', id] as [HistoryEntry['mechanism_type'], string]),
    ];
    for (const [type, mechanism] of targets) {
      state.history.push({
        id: hex(`alert-history:${account.id}:${i}:${mechanism}`), name: policy.name, description: policy.description, alert_type: policy.alert_type,
        alert_body: body, policy_id: policy.id, mechanism, mechanism_type: type, sent,
      });
    }
  }
}

function stateOf(account: DemoAccount): AlertingState {
  let state = store.get(account.id);
  if (state) return state;
  state = { policies: [], webhooks: [], pagerduty: [], history: [], silences: [] };
  const zone = (name: string) => account.zones.find((item) => item.name === name)?.id;
  if (account.key === 'northwind') {
    const slack: Webhook = {
      id: hex(`alert-webhook:${account.id}:slack`), name: 'Ops Slack #incidents', url: 'https://hooks.slack.com/services/T0NWTRADE/B0OPS4LRT/q8vX2mJr7kPz1sWd',
      secret: null, type: 'slack', created_at: daysAgo(410), last_success: hoursAgo(3), last_failure: null,
    };
    const bridge: Webhook = {
      id: hex(`alert-webhook:${account.id}:bridge`), name: 'Status page bridge', url: 'https://status-bridge.northwind.example/hooks/cloudflare',
      secret: 'nw-bridge-7d1f0c', type: 'generic', created_at: daysAgo(220), last_success: daysAgo(1), last_failure: daysAgo(9),
    };
    state.webhooks.push(slack, bridge);
    const platform = { id: hex(`alert-pd:${account.id}:platform`), name: 'Platform on-call' };
    const payments = { id: hex(`alert-pd:${account.id}:payments`), name: 'Payments escalation' };
    state.pagerduty.push(platform, payments);
    const shopZones = [zone('northwind-shop.example'), zone('northwind.example')].filter((id): id is string => Boolean(id));
    state.policies.push(
      seedPolicy(account, 'Storefront origin errors', 'http_alert_origin_error', 300, {
        description: 'Pages the platform on-call when the shop origin fails.', filters: { zones: shopZones, slo: ['99.9'] },
        mechanisms: { email: [{ id: 'oncall@northwind.example' }], webhooks: [{ id: slack.id }], pagerduty: [{ id: platform.id }] },
      }),
      seedPolicy(account, 'HTTP DDoS attacks', 'dos_attack_l7', 380, {
        mechanisms: { email: [{ id: 'security@northwind.example' }], webhooks: [{ id: slack.id }] },
      }),
      seedPolicy(account, 'Certificate renewals', 'universal_ssl_event_type', 520, {
        filters: { zones: account.zones.filter((item) => item.status === 'active').map((item) => item.id) },
        mechanisms: { email: [{ id: 'it@northwind.example' }, { id: 'riley@northwind.example' }] },
      }),
      seedPolicy(account, 'Checkout API health', 'health_check_status_notification', 150, {
        description: 'Mirrors checkout health onto the public status page.', filters: { status: ['Unhealthy'] },
        mechanisms: { webhooks: [{ id: bridge.id }], pagerduty: [{ id: payments.id }] }, alert_interval: '30m',
      }),
      seedPolicy(account, 'Workers requests over 10M', 'billing_usage_alert', 90, {
        enabled: false, filters: { product: ['worker_requests'], limit: ['10000000'] }, mechanisms: { email: [{ id: 'billing@northwind.example' }] },
      }),
      seedPolicy(account, 'Maintenance in Frankfurt and Amsterdam', 'maintenance_event_notification', 60, {
        filters: { airport_code: ['FRA', 'AMS'] }, mechanisms: { email: [{ id: 'oncall@northwind.example' }] },
      }),
    );
    seedHistory(account, state, 40);
    const checkout = state.policies[3]!;
    state.silences.push({
      id: hex(`alert-silence:${account.id}:checkout`), policy_id: checkout.id, start_time: hoursAgo(2), end_time: isoAgo(-ms.hours(6)),
      created_at: hoursAgo(2), updated_at: hoursAgo(2),
    });
  } else if (account.key === 'aurora') {
    state.policies.push(seedPolicy(account, 'Certificate renewals', 'universal_ssl_event_type', 200, {
      filters: { zones: [zone('aurora-studio.example')].filter((id): id is string => Boolean(id)) },
      mechanisms: { email: [{ id: 'studio@aurora-studio.example' }] },
    }));
    seedHistory(account, state, 4);
  }
  state.history.sort((a, b) => b.sent.localeCompare(a.sent));
  store.set(account.id, state);
  return state;
}

// ---------------------------------------------------------------------------------------
// Validation, as Cloudflare answers it
// ---------------------------------------------------------------------------------------

const asObject = (body: unknown) => (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ids = (value: unknown) => (Array.isArray(value) ? value : []).map((entry) => String(asObject(entry).id ?? ''));

/** Checks a policy body; `current` is the stored policy for an update (Cloudflare keeps fields a PUT leaves out). */
function validatedPolicy(account: DemoAccount, body: unknown, current?: Policy): Omit<Policy, 'id' | 'created' | 'modified'> {
  const input = asObject(body);
  const state = stateOf(account);
  const name = input.name ?? current?.name;
  if (typeof name !== 'string' || !name.trim()) fail(400, 17001, 'name is required');
  const alertType = input.alert_type ?? current?.alert_type;
  if (typeof alertType !== 'string' || !alertType) fail(400, 17002, 'alert_type is required');
  const entry = catalogueOf(account).find((item) => item.type === alertType);
  if (!entry) fail(400, 17003, `alert_type ${alertType} is not available to this account`);
  const enabled = input.enabled ?? current?.enabled;
  if (typeof enabled !== 'boolean') fail(400, 17004, 'enabled is required');
  const mechanisms = asObject(input.mechanisms ?? current?.mechanisms);
  const email = ids(mechanisms.email);
  const webhooks = ids(mechanisms.webhooks);
  const pagerduty = ids(mechanisms.pagerduty);
  if (!email.length && !webhooks.length && !pagerduty.length) fail(400, 17005, 'mechanisms must contain at least one destination');
  const bad = email.find((address) => !EMAIL.test(address));
  if (bad) fail(400, 17006, `${bad} is not a valid email address`);
  const allowed = eligibility(account);
  if (webhooks.length && !allowed.webhook) fail(403, 17007, 'Webhook destinations are not available on this account plan');
  if (pagerduty.length && !allowed.pagerduty) fail(403, 17008, 'PagerDuty destinations are not available on this account plan');
  const unknownHook = webhooks.find((id) => !state.webhooks.some((hook) => hook.id === id));
  if (unknownHook) fail(400, 17009, `webhook ${unknownHook} does not exist`);
  const unknownService = pagerduty.find((id) => !state.pagerduty.some((service) => service.id === id));
  if (unknownService) fail(400, 17010, `PagerDuty service ${unknownService} does not exist`);

  const rawFilters = asObject(input.filters ?? current?.filters ?? {});
  const filters: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(rawFilters)) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) fail(400, 17011, `filters.${key} must be an array of strings`);
    if (!entry.filter_options.some((option) => option.Key === key)) fail(400, 17012, `filter ${key} is not supported by ${alertType}`);
    filters[key] = value as string[];
  }
  for (const option of entry.filter_options) {
    const values = filters[option.Key] ?? [];
    const [min, max] = option.Range.split(',');
    if (values.length < Number(min)) fail(400, 17013, `filter ${option.Key} is required for ${alertType}`);
    if (max !== 'n' && values.length > Number(max)) fail(400, 17014, `filter ${option.Key} takes at most ${max} value(s)`);
    const offered = option.AvailableValues;
    const odd = offered ? values.find((value) => !offered.some((item) => item.ID === value)) : undefined;
    if (odd) fail(400, 17015, `${odd} is not a valid value for ${option.Key}`);
    if (option.Key === 'zones') {
      const foreign = values.find((id) => !account.zones.some((zone) => zone.id === id));
      if (foreign) fail(400, 17016, `zone ${foreign} does not belong to this account`);
    }
  }
  const description = input.description ?? current?.description ?? '';
  const interval = input.alert_interval ?? current?.alert_interval;
  return {
    name: name.trim(), description: typeof description === 'string' ? description : '', alert_type: alertType, enabled, filters,
    mechanisms: { email: email.map((id) => ({ id })), webhooks: webhooks.map((id) => ({ id })), pagerduty: pagerduty.map((id) => ({ id })) },
    ...(typeof interval === 'string' && interval ? { alert_interval: interval } : {}),
  };
}

function findPolicy(account: DemoAccount, id: string): Policy {
  return stateOf(account).policies.find((policy) => policy.id === id) ?? notFound('Policy');
}

function findWebhook(account: DemoAccount, id: string): Webhook {
  return stateOf(account).webhooks.find((hook) => hook.id === id) ?? notFound('Webhook');
}

const listedWebhook = ({ secret: _secret, ...rest }: Webhook) => clone(rest);

function parseInstant(value: unknown, field: string): number {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) fail(400, 17031, `${field} must be an RFC 3339 timestamp`);
  return time;
}

// ---------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------

export function registerAlertRoutes(): void {
  const base = '/accounts/:accountId/alerting/v3';

  route('GET', `${base}/available_alerts`, (req) => {
    const grouped: Record<string, unknown[]> = {};
    for (const { product, plan: _plan, ...entry } of catalogueOf(req.account)) (grouped[product] ??= []).push(clone(entry));
    return grouped;
  });

  route('GET', `${base}/destinations/eligible`, (req) => {
    const allowed = eligibility(req.account);
    return {
      email: [{ type: 'email', eligible: allowed.email, ready: true }],
      webhooks: [{ type: 'webhook', eligible: allowed.webhook, ready: true }],
      pagerduty: [{ type: 'pagerduty', eligible: allowed.pagerduty, ready: true }],
    };
  });

  // Policies
  route('GET', `${base}/policies`, (req) => clone(stateOf(req.account).policies));
  route('POST', `${base}/policies`, (req) => {
    const fields = validatedPolicy(req.account, req.body);
    const policy: Policy = { ...fields, id: newId('alert-policy'), created: nowIso(), modified: nowIso() };
    stateOf(req.account).policies.push(policy);
    return { id: policy.id };
  });
  route('GET', `${base}/policies/:policyId`, (req) => clone(findPolicy(req.account, req.params.policyId!)));
  route('PUT', `${base}/policies/:policyId`, (req) => {
    const current = findPolicy(req.account, req.params.policyId!);
    const fields = validatedPolicy(req.account, req.body, current);
    if (!('alert_interval' in fields)) delete current.alert_interval;
    Object.assign(current, fields, { modified: nowIso() });
    return { id: current.id };
  });
  route('DELETE', `${base}/policies/:policyId`, (req) => {
    const state = stateOf(req.account);
    const current = findPolicy(req.account, req.params.policyId!);
    state.policies.splice(state.policies.indexOf(current), 1);
    state.silences = state.silences.filter((silence) => silence.policy_id !== current.id);
    return ok(null, { result_info: { page: 1, per_page: 20, count: 0, total_count: 0 } });
  });
  route('POST', `${base}/policies/:policyId/test`, (req) => {
    const state = stateOf(req.account);
    const policy = findPolicy(req.account, req.params.policyId!);
    const sent = nowIso();
    const targets: Array<[HistoryEntry['mechanism_type'], string]> = [
      ...(policy.mechanisms.email ?? []).map(({ id }) => ['email', id] as [HistoryEntry['mechanism_type'], string]),
      ...(policy.mechanisms.webhooks ?? []).map(({ id }) => ['webhook', id] as [HistoryEntry['mechanism_type'], string]),
      ...(policy.mechanisms.pagerduty ?? []).map(({ id }) => ['pagerduty', id] as [HistoryEntry['mechanism_type'], string]),
    ];
    for (const [type, mechanism] of targets) {
      state.history.unshift({
        id: newId('alert-history'), name: policy.name, description: policy.description, alert_type: policy.alert_type,
        alert_body: `This is a test notification for the policy "${policy.name}".`, policy_id: policy.id, mechanism, mechanism_type: type, sent,
      });
      const hook = type === 'webhook' ? state.webhooks.find((item) => item.id === mechanism) : undefined;
      if (hook) hook.last_success = sent;
    }
    return null;
  });

  // Webhooks. Cloudflare sends a test message when a webhook is created and refuses it when that fails.
  route('GET', `${base}/destinations/webhooks`, (req) => stateOf(req.account).webhooks.map(listedWebhook));
  route('POST', `${base}/destinations/webhooks`, (req) => {
    const input = asObject(req.body);
    if (!eligibility(req.account).webhook) fail(403, 17020, 'Webhook destinations are not available on this account plan');
    if (typeof input.name !== 'string' || !input.name.trim()) fail(400, 17021, 'name is required');
    if (typeof input.url !== 'string' || !URL.canParse(input.url)) fail(400, 17022, 'url must be a valid URL');
    const url = new URL(input.url);
    if (url.protocol !== 'https:') fail(400, 17023, 'url must use https');
    if (url.hostname.endsWith('.invalid') || url.hostname.startsWith('unreachable.')) {
      fail(400, 17024, `Failed to send a test message to the webhook: could not connect to ${url.hostname}`);
    }
    if (input.secret !== undefined && typeof input.secret !== 'string') fail(400, 17025, 'secret must be a string');
    const now = nowIso();
    const hook: Webhook = {
      id: newId('alert-webhook'), name: input.name.trim(), url: input.url, secret: typeof input.secret === 'string' && input.secret ? input.secret : null,
      type: webhookType(input.url), created_at: now, last_success: now, last_failure: null,
    };
    stateOf(req.account).webhooks.push(hook);
    return ok({ id: hook.id }, { status: 201 });
  });
  route('GET', `${base}/destinations/webhooks/:webhookId`, (req) => listedWebhook(findWebhook(req.account, req.params.webhookId!)));
  route('PUT', `${base}/destinations/webhooks/:webhookId`, (req) => {
    const hook = findWebhook(req.account, req.params.webhookId!);
    const input = asObject(req.body);
    if (input.url !== undefined || input.secret !== undefined) fail(400, 17026, 'url and secret cannot be changed; delete the webhook and create a new one');
    if (typeof input.name !== 'string' || !input.name.trim()) fail(400, 17021, 'name is required');
    hook.name = input.name.trim();
    return { id: hook.id };
  });
  route('DELETE', `${base}/destinations/webhooks/:webhookId`, (req) => {
    const state = stateOf(req.account);
    const hook = findWebhook(req.account, req.params.webhookId!);
    const users = state.policies.filter((policy) => policy.mechanisms.webhooks?.some(({ id }) => id === hook.id));
    if (users.length) fail(400, 17027, `The webhook is used by ${users.length} notification ${users.length === 1 ? 'policy' : 'policies'}; remove it from them first`);
    state.webhooks.splice(state.webhooks.indexOf(hook), 1);
    return ok(null);
  });

  // PagerDuty: connecting runs through PagerDuty's app install in the Cloudflare dashboard; disconnecting removes
  // every service and takes them out of the policies that used them.
  route('GET', `${base}/destinations/pagerduty`, (req) => clone(stateOf(req.account).pagerduty));
  route('DELETE', `${base}/destinations/pagerduty`, (req) => {
    const state = stateOf(req.account);
    state.pagerduty = [];
    for (const policy of state.policies) policy.mechanisms.pagerduty = [];
    return ok(null);
  });

  // History, newest first, within `since` / `before`.
  route('GET', `${base}/history`, (req) => {
    const perPage = req.query.get('per_page');
    if (perPage !== null && (Number(perPage) < 5 || Number(perPage) > 1000 || !Number.isFinite(Number(perPage)))) {
      fail(400, 17030, 'per_page must be between 5 and 1000');
    }
    const since = req.query.get('since') !== null ? parseInstant(req.query.get('since'), 'since') : -Infinity;
    const before = req.query.get('before') !== null ? parseInstant(req.query.get('before'), 'before') : Infinity;
    const entries = stateOf(req.account).history.filter((entry) => {
      const time = Date.parse(entry.sent);
      return time >= since && time < before;
    });
    return page(entries.map((entry) => clone(entry)), req.query, 25);
  });

  // Silences
  route('GET', `${base}/silences`, (req) => clone(stateOf(req.account).silences));
  route('POST', `${base}/silences`, (req) => {
    if (!Array.isArray(req.body) || !req.body.length) fail(400, 17040, 'Expected a non-empty array of silences');
    const state = stateOf(req.account);
    const created: Silence[] = [];
    for (const raw of req.body as unknown[]) {
      const input = asObject(raw);
      if (typeof input.policy_id !== 'string' || !state.policies.some((policy) => policy.id === input.policy_id)) fail(400, 17041, 'policy_id does not name a policy');
      const start = parseInstant(input.start_time, 'start_time');
      const end = parseInstant(input.end_time, 'end_time');
      if (end <= start) fail(400, 17042, 'end_time must be after start_time');
      if (end <= Date.now()) fail(400, 17043, 'end_time must be in the future');
      const now = nowIso();
      created.push({
        id: newId('alert-silence'), policy_id: input.policy_id, start_time: new Date(start).toISOString(), end_time: new Date(end).toISOString(),
        created_at: now, updated_at: now,
      });
    }
    state.silences.push(...created);
    return null;
  });
  route('DELETE', `${base}/silences/:silenceId`, (req) => {
    const state = stateOf(req.account);
    const at = state.silences.findIndex((silence) => silence.id === req.params.silenceId);
    if (at < 0) notFound('Silence');
    state.silences.splice(at, 1);
    return ok(null);
  });
}
