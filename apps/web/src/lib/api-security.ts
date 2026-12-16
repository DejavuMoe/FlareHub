/**
 * Security API client (zone Security tab). WAF managed rules: the managed rulesets a zone may deploy, the deployed
 * ones with their overrides, and the exceptions that skip them. HTTP DDoS: the overrides that tune Cloudflare's
 * always-on HTTP DDoS protection. Bots: the zone's bot product and its settings. Events: what all of these did to
 * requests (counts, top lists, single events).
 */
import { api, endpoint, type PlanId, type ZoneRef } from './api';

export const MANAGED_ACTIONS = ['block', 'managed_challenge', 'js_challenge', 'challenge', 'log'] as const;
export type ManagedAction = (typeof MANAGED_ACTIONS)[number];
export type ManagedKey = 'cloudflare' | 'owasp' | 'credentials' | 'free';

export const OWASP_ID = '4814384a9e5d4991b9815dcfc25d2f1f';
/** "949110: Inbound Anomaly Score Exceeded": its threshold and action are the OWASP sensitivity and action. */
export const OWASP_SCORE_RULE = '6179ae15870a4bb7b2d480d4843b323c';
/** Cloudflare's names for the OWASP anomaly score thresholds; medium is the default. */
export const OWASP_THRESHOLDS = { high: 25, medium: 40, low: 60 } as const;
export const OWASP_DEFAULT_THRESHOLD = 40;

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

export interface ManagedOverrides {
  action?: string;
  enabled?: boolean;
  categories: CategoryOverride[];
  rules: RuleOverride[];
}

export interface OwaspSettings {
  paranoiaLevel: number;
  scoreThreshold: number | null;
  action: string | null;
}

export interface ManagedRulesetInfo {
  id: string;
  name: string;
  description: string;
  version: string | null;
  lastUpdated: string | null;
  key: ManagedKey | null;
  plans: PlanId[] | null;
  available: boolean;
  deprecated: boolean;
}

export interface ManagedDeployment {
  ruleId: string;
  rulesetId: string;
  name: string;
  enabled: boolean;
  expression: string;
  overrides: ManagedOverrides;
  owasp: OwaspSettings | null;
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
  /** `null`: a skip FlareHub cannot edit (shown, moved and deleted only). */
  skip: SkipTarget | null;
  logging: boolean;
  position: number;
  ineffective: boolean;
}

export interface ManagedOverview {
  zone: ZoneRef;
  entrypointId: string | null;
  regexAllowed: boolean;
  rulesets: ManagedRulesetInfo[];
  deployments: ManagedDeployment[];
  exceptions: WafException[];
  otherRules: number;
}

export interface ManagedRule {
  id: string;
  description: string;
  action: string;
  enabled: boolean;
  categories: string[];
}

export interface ManagedRulesetDetail {
  ruleset: ManagedRulesetInfo;
  rules: ManagedRule[];
  categories: Array<{ name: string; count: number }>;
}

export interface WafWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: Omit<ManagedOverview, 'zone'>;
}

export interface DeploymentInput {
  enabled: boolean;
  expression: string;
  overrides: ManagedOverrides;
  owasp?: OwaspSettings;
}

export interface ExceptionInput {
  description: string;
  expression: string;
  enabled: boolean;
  logging: boolean;
  skip: SkipTarget;
}

export const wafKey = (zoneId: string) => ['zone', zoneId, 'waf-managed'] as const;
export const managedRulesetKey = (zoneId: string, rulesetId: string) => ['zone', zoneId, 'waf-managed', 'ruleset', rulesetId] as const;

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/waf/managed';

export const wafApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<ManagedOverview>(base(zoneId), { signal }),
  ruleset: (zoneId: string, rulesetId: string, signal?: AbortSignal) =>
    api<ManagedRulesetDetail>(endpoint(base(zoneId) + '/rulesets', rulesetId), { signal }),
  deploy: (zoneId: string, rulesetId: string, input: DeploymentInput) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/deployments', rulesetId), { method: 'PUT', body: input }),
  setEnabled: (zoneId: string, rulesetId: string, enabled: boolean) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/deployments', rulesetId), { method: 'PATCH', body: { enabled } }),
  remove: (zoneId: string, rulesetId: string) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/deployments', rulesetId), { method: 'DELETE' }),
  createException: (zoneId: string, input: ExceptionInput) =>
    api<WafWriteResult>(base(zoneId) + '/exceptions', { method: 'POST', body: input }),
  updateException: (zoneId: string, ruleId: string, patch: Partial<ExceptionInput> & { first?: true }) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/exceptions', ruleId), { method: 'PATCH', body: patch }),
  deleteException: (zoneId: string, ruleId: string) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/exceptions', ruleId), { method: 'DELETE' }),
};

// ---- HTTP DDoS Attack Protection overrides ----------------------------------------------------

/** `default` is high, Cloudflare's default; `eoff` is "essentially off". */
export const DDOS_SENSITIVITIES = ['default', 'medium', 'low', 'eoff'] as const;
export type DdosSensitivity = (typeof DDOS_SENSITIVITIES)[number];
/** Log needs Enterprise with Advanced DDoS Protection. */
export const DDOS_ACTIONS = ['block', 'managed_challenge', 'challenge', 'log'] as const;

export interface DdosLevels {
  action?: string;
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
  /** `true`: all requests. */
  expression: string;
  enabled: boolean;
  overrides: DdosOverrides;
  position: number;
  /** An enabled override for all requests comes first, so this one never applies. */
  ineffective: boolean;
}

export interface DdosOverview {
  zone: ZoneRef;
  entrypointId: string | null;
  managed: { id: string; name: string; description: string; version: string | null; lastUpdated: string | null };
  /** Scoped overrides, up to ten of them, and the Log action. */
  advanced: boolean;
  maxOverrides: number;
  regexAllowed: boolean;
  overrides: DdosOverride[];
  otherRules: number;
}

export interface DdosWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: Omit<DdosOverview, 'zone'>;
}

export interface DdosOverrideInput {
  description: string;
  expression: string;
  enabled: boolean;
  overrides: DdosOverrides;
}

export const ddosKey = (zoneId: string) => ['zone', zoneId, 'ddos-http'] as const;
export const ddosRulesKey = (zoneId: string) => ['zone', zoneId, 'ddos-http-rules'] as const;

const ddosBase = (zoneId: string) => endpoint('/zones', zoneId) + '/ddos/http';

export const ddosApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<DdosOverview>(ddosBase(zoneId), { signal }),
  rules: (zoneId: string, signal?: AbortSignal) => api<ManagedRulesetDetail>(ddosBase(zoneId) + '/rules', { signal }),
  create: (zoneId: string, input: DdosOverrideInput) =>
    api<DdosWriteResult>(ddosBase(zoneId) + '/overrides', { method: 'POST', body: input }),
  update: (zoneId: string, ruleId: string, patch: Partial<DdosOverrideInput> & { first?: true }) =>
    api<DdosWriteResult>(endpoint(ddosBase(zoneId) + '/overrides', ruleId), { method: 'PATCH', body: patch }),
  remove: (zoneId: string, ruleId: string) =>
    api<DdosWriteResult>(endpoint(ddosBase(zoneId) + '/overrides', ruleId), { method: 'DELETE' }),
};

// ---- Bot protection ---------------------------------------------------------------------------

/** Bot Fight Mode (Free), Super Bot Fight Mode (Pro; Business and up), or Bot Management (Enterprise subscription). */
export type BotVariant = 'fight_mode' | 'sbfm_pro' | 'sbfm_biz' | 'enterprise';

export interface BotSettings {
  fight_mode?: boolean;
  enable_js?: boolean;
  sbfm_definitely_automated?: string;
  sbfm_likely_automated?: string;
  sbfm_verified_bots?: string;
  sbfm_static_resource_protection?: boolean;
  optimize_wordpress?: boolean;
  auto_update_model?: boolean;
  bm_cookie_enabled?: boolean;
  suppress_session_score?: boolean;
  jsd_api_results_enabled?: boolean;
  ai_bots_protection?: string;
  crawler_protection?: string;
  content_bots_protection?: string;
  ai_agents?: Record<string, string>;
  is_robots_txt_managed?: boolean;
  ai_search?: string;
  ai_training?: string;
  ai_user?: string;
  bot_preference_sync_enabled?: boolean;
  cf_robots_variant?: string;
}

export interface BotOverview {
  zone: ZoneRef;
  variant: BotVariant;
  /** Only the settings Cloudflare reports for the zone's product. */
  settings: BotSettings;
  usingLatestModel: boolean | null;
  /** Settings of an earlier plan's product that are still active. */
  stale: Record<string, unknown> | null;
}

export interface BotWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: Omit<BotOverview, 'zone'>;
}

export const botsKey = (zoneId: string) => ['zone', zoneId, 'bots'] as const;

export const botsApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<BotOverview>(endpoint('/zones', zoneId) + '/bots', { signal }),
  update: (zoneId: string, patch: BotSettings) =>
    api<BotWriteResult>(endpoint('/zones', zoneId) + '/bots', { method: 'PATCH', body: patch }),
};

// ---- Security events ----------------------------------------------------------------------------------------

export type EventRange = '1h' | '24h' | '7d' | '30d';
export type EventFilterKey = 'action' | 'source' | 'ruleId' | 'country' | 'ip' | 'asn' | 'host' | 'path' | 'method' | 'userAgent' | 'ray';
export type EventFilters = Partial<Record<EventFilterKey, string>>;
export type TopList = 'actions' | 'sources' | 'rules' | 'countries' | 'hosts' | 'paths' | 'ips' | 'asns' | 'userAgents';

export interface TopEntry {
  value: string;
  count: number;
  /** Rule description, ASN name. */
  label?: string;
  /** For rules: the service that ran the rule. */
  source?: string;
}

export interface SecurityEvent {
  ray: string;
  at: string;
  action: string;
  source: string;
  ruleId: string;
  rulesetId: string;
  description: string;
  sampleInterval: number;
  ip: string;
  asn: string;
  asnName: string;
  country: string;
  method: string;
  protocol: string;
  host: string;
  path: string;
  query: string;
  referer: string;
  userAgent: string;
  colo: string;
  edgeStatus: number | null;
  originStatus: number | null;
}

export interface SecurityEventsOverview {
  zone: ZoneRef;
  available: boolean;
  /** `groups`: exact counts. `sample`: estimated from `sampleSize` single events. */
  basis: 'groups' | 'sample';
  range: EventRange;
  since: string;
  until: string;
  /** The zone cannot query the whole range: `since` was moved forward. */
  clamped: boolean;
  maxRangeMs: number;
  bucket: 'minute' | 'hour' | 'day';
  filters: EventFilters;
  total: number;
  series: Array<{ ts: number; block: number; challenge: number; other: number }>;
  top: Partial<Record<TopList, TopEntry[]>>;
  events: SecurityEvent[];
  eventsSince: string;
  sampleSize?: number;
  sampleComplete?: boolean;
}

export const securityEventsKey = (zoneId: string, range?: EventRange, filters?: EventFilters) =>
  ['zone', zoneId, 'security-events', ...(range ? [range, filters ?? {}] : [])] as const;

export const securityEventsApi = {
  overview: (zoneId: string, range: EventRange, filters: EventFilters, signal?: AbortSignal) => {
    const query = new URLSearchParams({ range });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return api<SecurityEventsOverview>(`${endpoint('/zones', zoneId)}/security-events?${query}`, { signal });
  },
};

// ---- IP access rules ---------------------------------------------------------------------------------------------

export const ACCESS_RULE_MODES = ['block', 'managed_challenge', 'js_challenge', 'challenge', 'whitelist'] as const;
export type AccessRuleMode = (typeof ACCESS_RULE_MODES)[number];
export const ACCESS_RULE_TARGETS = ['ip', 'ip_range', 'ip6', 'asn', 'country'] as const;
export type AccessRuleTarget = (typeof ACCESS_RULE_TARGETS)[number];
/** Where a rule lives: this zone, every zone of the account, or every zone of the Cloudflare user. */
export type AccessRuleScope = 'zone' | 'account' | 'user';

export interface AccessRule {
  id: string;
  mode: AccessRuleMode | string;
  target: AccessRuleTarget | string;
  value: string;
  notes: string;
  scope: AccessRuleScope;
  createdOn: string | null;
  modifiedOn: string | null;
}

export interface AccessRuleList {
  zone: { name: string; plan: PlanId };
  /** `listed`: the account's own list was read too. `canWrite`: the caller may add and change account rules. */
  account: { id: string; name: string | null; listed: boolean; canWrite: boolean };
  rules: AccessRule[];
}

export interface AccessRuleInput {
  mode: AccessRuleMode;
  configuration: { target: AccessRuleTarget; value: string };
  notes?: string;
}

export type AccessRulePatch = { mode?: AccessRuleMode; notes?: string };

export const accessRulesKey = (zoneId: string) => ['zone', zoneId, 'access-rules'] as const;

const zoneAccessPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/firewall/access-rules`;
const accountAccessPath = (accountId: string) => `${endpoint('/accounts', accountId)}/firewall/access-rules`;
/** Zone rules go to the zone, account rules to the account. */
const ownerPath = (target: { zoneId: string } | { accountId: string }) =>
  'zoneId' in target ? zoneAccessPath(target.zoneId) : accountAccessPath(target.accountId);
export type AccessRuleOwner = { zoneId: string } | { accountId: string };

export const accessRulesApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<AccessRuleList>(zoneAccessPath(zoneId), { signal }),
  create: (owner: AccessRuleOwner, input: AccessRuleInput) =>
    api<{ rule: AccessRule }>(ownerPath(owner), { method: 'POST', body: input }),
  update: (owner: AccessRuleOwner, ruleId: string, patch: AccessRulePatch) =>
    api<{ rule: AccessRule }>(endpoint(ownerPath(owner), ruleId), { method: 'PATCH', body: patch }),
  remove: (owner: AccessRuleOwner, ruleId: string) =>
    api<{ deleted: true; id: string }>(endpoint(ownerPath(owner), ruleId), { method: 'DELETE' }),
};

// ---- User Agent Blocking and Zone Lockdown ------------------------------------------------------------------------

export const UA_RULE_MODES = ['block', 'managed_challenge', 'js_challenge', 'challenge'] as const;
export type UaRuleMode = (typeof UA_RULE_MODES)[number];

export interface UaRule {
  id: string;
  mode: UaRuleMode | string;
  userAgent: string;
  description: string;
  paused: boolean;
}

/** `limit`: rules the zone's plan allows. */
export interface UaRuleList {
  zone: { name: string; plan: PlanId };
  limit: number;
  rules: UaRule[];
}

export interface UaRuleInput {
  mode: UaRuleMode;
  userAgent: string;
  description: string;
  paused: boolean;
}

export interface Lockdown {
  id: string;
  description: string;
  urls: string[];
  /** IP addresses and ranges that may reach the URLs. */
  addresses: string[];
  /** Lower runs first; `null` when none was set. */
  priority: number | null;
  paused: boolean;
  createdOn: string | null;
  modifiedOn: string | null;
}

/** `limit`: rules the zone's plan allows (none on Free). */
export interface LockdownList {
  zone: { name: string; plan: PlanId };
  limit: number;
  rules: Lockdown[];
}

export type LockdownInput = Pick<Lockdown, 'description' | 'urls' | 'addresses' | 'priority' | 'paused'>;

export const uaRulesKey = (zoneId: string) => ['zone', zoneId, 'ua-rules'] as const;
export const lockdownsKey = (zoneId: string) => ['zone', zoneId, 'lockdowns'] as const;

const uaPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/firewall/ua-rules`;
const lockdownPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/firewall/lockdowns`;

export const uaRulesApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<UaRuleList>(uaPath(zoneId), { signal }),
  create: (zoneId: string, input: UaRuleInput) => api<{ rule: UaRule }>(uaPath(zoneId), { method: 'POST', body: input }),
  /** Cloudflare replaces the whole rule: pausing sends the rule with `paused` changed. */
  update: (zoneId: string, ruleId: string, input: UaRuleInput) =>
    api<{ rule: UaRule }>(endpoint(uaPath(zoneId), ruleId), { method: 'PUT', body: input }),
  remove: (zoneId: string, ruleId: string) => api<{ deleted: true; id: string }>(endpoint(uaPath(zoneId), ruleId), { method: 'DELETE' }),
};

export const lockdownsApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<LockdownList>(lockdownPath(zoneId), { signal }),
  create: (zoneId: string, input: LockdownInput) => api<{ rule: Lockdown }>(lockdownPath(zoneId), { method: 'POST', body: input }),
  update: (zoneId: string, ruleId: string, input: LockdownInput) =>
    api<{ rule: Lockdown }>(endpoint(lockdownPath(zoneId), ruleId), { method: 'PUT', body: input }),
  remove: (zoneId: string, ruleId: string) => api<{ deleted: true; id: string }>(endpoint(lockdownPath(zoneId), ruleId), { method: 'DELETE' }),
};

/** What a UA rule or lockdown sends back to Cloudflare: the fields the PUT replaces. */
export const uaRuleInput = (rule: UaRule): UaRuleInput => ({ mode: rule.mode as UaRuleMode, userAgent: rule.userAgent, description: rule.description, paused: rule.paused });
export const lockdownInput = (rule: Lockdown): LockdownInput => ({
  description: rule.description, urls: rule.urls, addresses: rule.addresses, priority: rule.priority, paused: rule.paused,
});

// ---- Zone Hold and security.txt -------------------------------------------------------------------------------

/** `released`: off until `releasedUntil`, when Cloudflare turns it back on. */
export type HoldState = 'on' | 'released' | 'off';

export interface ZoneHold {
  state: HoldState;
  includeSubdomains: boolean;
  releasedUntil: string | null;
}

/** `available`: whether the plan offers holds (Enterprise). */
export interface ZoneHoldView {
  zone: { name: string; plan: PlanId };
  available: boolean;
  hold: ZoneHold;
}

export interface SecurityTxt {
  enabled: boolean;
  contact: string[];
  expires: string;
  encryption: string[];
  acknowledgments: string[];
  canonical: string[];
  policy: string[];
  hiring: string[];
  preferredLanguages: string;
}

/** `securityTxt` is null when the zone has none. */
export interface SecurityTxtView {
  zone: { name: string };
  url: string;
  securityTxt: SecurityTxt | null;
}

export const zoneHoldKey = (zoneId: string) => ['zone', zoneId, 'hold'] as const;
export const securityTxtKey = (zoneId: string) => ['zone', zoneId, 'security-txt'] as const;

const holdPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/hold`;
const securityTxtPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/security-txt`;

export const zoneHoldApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<ZoneHoldView>(holdPath(zoneId), { signal }),
  /** Turns the hold on, or back on after a release. */
  enable: (zoneId: string, includeSubdomains: boolean) => api<{ hold: ZoneHold }>(holdPath(zoneId), { method: 'POST', body: { includeSubdomains } }),
  setSubdomains: (zoneId: string, includeSubdomains: boolean) => api<{ hold: ZoneHold }>(holdPath(zoneId), { method: 'PATCH', body: { includeSubdomains } }),
  release: (zoneId: string, until: string) => api<{ hold: ZoneHold }>(`${holdPath(zoneId)}?until=${encodeURIComponent(until)}`, { method: 'DELETE' }),
  remove: (zoneId: string) => api<{ hold: ZoneHold }>(holdPath(zoneId), { method: 'DELETE' }),
};

export const securityTxtApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<SecurityTxtView>(securityTxtPath(zoneId), { signal }),
  save: (zoneId: string, file: SecurityTxt) => api<{ securityTxt: SecurityTxt }>(securityTxtPath(zoneId), { method: 'PUT', body: file }),
  remove: (zoneId: string) => api<{ deleted: true }>(securityTxtPath(zoneId), { method: 'DELETE' }),
};

// ---- Leaked credentials detection ----------------------------------------------------------------

/** A custom detection location: ruleset expressions that find the username (and optionally the password) in a request. */
export interface CredentialDetection {
  id: string;
  username: string;
  password: string | null;
}

export interface CredentialDetectionInput {
  username: string;
  password?: string;
}

/** `detections` is null where custom locations are not available (below Enterprise, or not entitled). */
export interface LeakedCredentialsView {
  zone: { name: string; plan: PlanId };
  enabled: boolean;
  customAvailable: boolean;
  detections: CredentialDetection[] | null;
  fields: Array<{ field: string; minPlan: PlanId }>;
}

export const leakedCredentialsKey = (zoneId: string) => ['zone', zoneId, 'leaked-credentials'] as const;

const leakedPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/leaked-credentials`;

export const leakedCredentialsApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<LeakedCredentialsView>(leakedPath(zoneId), { signal }),
  setEnabled: (zoneId: string, enabled: boolean) =>
    api<{ enabled: boolean; snapshotId: string | null; changed: boolean }>(`${leakedPath(zoneId)}/status`, { method: 'PUT', body: { enabled } }),
  create: (zoneId: string, input: CredentialDetectionInput) =>
    api<{ detection: CredentialDetection }>(`${leakedPath(zoneId)}/detections`, { method: 'POST', body: input }),
  update: (zoneId: string, id: string, input: CredentialDetectionInput) =>
    api<{ detection: CredentialDetection }>(`${leakedPath(zoneId)}/detections/${encodeURIComponent(id)}`, { method: 'PUT', body: input }),
  remove: (zoneId: string, id: string) => api<{ deleted: string }>(`${leakedPath(zoneId)}/detections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

// ---- Client-side security (Page Shield) and API Shield -------------------------------------------------------

/** A list, or why the zone does not have it: below the plan that has it, or not part of what the zone pays for. */
export type ShieldList<T> =
  | { available: true; items: T[]; total: number }
  | { available: false; reason: 'plan'; minPlan: PlanId }
  | { available: false; reason: 'not_entitled' };

export interface ClientScript {
  id: string;
  url: string;
  host: string;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  firstPageUrl: string | null;
  pageCount: number;
  /** Malicious categories (Advanced), or null when Cloudflare reports nothing. */
  malicious: string[] | null;
  /** Lowest 1–99 score (Advanced); lower is more suspicious. */
  score: number | null;
}

export interface ClientConnection {
  id: string;
  url: string;
  host: string;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  firstPageUrl: string | null;
  pageCount: number;
  malicious: string[] | null;
}

export interface ClientCookie {
  id: string;
  name: string;
  host: string;
  type: 'first_party' | 'unknown';
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  secure: boolean | null;
  httpOnly: boolean | null;
  sameSite: 'lax' | 'strict' | 'none' | null;
  path: string | null;
  domain: string | null;
  maxAge: number | null;
  expires: string | null;
  pageCount: number;
}

export interface ClientPolicy {
  id: string;
  description: string;
  action: string;
  enabled: boolean;
  expression: string;
  value: string;
}

export interface ClientSecurityView {
  zone: { name: string; plan: PlanId };
  settings: { enabled: boolean; useCloudflareReportingEndpoint: boolean; useConnectionUrlPath: boolean; updatedAt: string | null } | null;
  scripts: ShieldList<ClientScript>;
  connections: ShieldList<ClientConnection>;
  cookies: ShieldList<ClientCookie>;
  policies: ShieldList<ClientPolicy>;
}

export type MitigationAction = 'none' | 'log' | 'block';

export interface ApiOperation {
  id: string;
  method: string;
  host: string;
  endpoint: string;
  lastUpdated: string | null;
  schema: { name: string | null; action: MitigationAction | null } | null;
}

export interface DiscoveredOperation {
  id: string;
  method: string;
  host: string;
  endpoint: string;
  lastUpdated: string | null;
  origin: string[];
  state: string;
  traffic: { requests: number; periodSeconds: number } | null;
}

export interface ApiSchema {
  id: string;
  name: string;
  kind: string;
  validationEnabled: boolean;
  createdAt: string | null;
}

export interface ApiShieldView {
  zone: { name: string; plan: PlanId };
  limits: { endpoints: number; schemas: number };
  operations: ShieldList<ApiOperation>;
  discovery: ShieldList<DiscoveredOperation>;
  schemas: ShieldList<ApiSchema>;
  validation: { defaultAction: MitigationAction; override: 'none' | null } | null;
  sessionIdentifiers: Array<{ type: string; name: string }> | null;
}

export const clientSecurityKey = (zoneId: string) => ['zone', zoneId, 'client-security'] as const;
export const apiShieldKey = (zoneId: string) => ['zone', zoneId, 'api-shield'] as const;

export const clientSecurityApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<ClientSecurityView>(`${endpoint('/zones', zoneId)}/client-security`, { signal }),
  setEnabled: (zoneId: string, enabled: boolean) => api<{ enabled: boolean; snapshotId: string | null; changed: boolean }>(
    `${endpoint('/zones', zoneId)}/client-security/status`, { method: 'PUT', body: { enabled } }),
};

export const apiShieldApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<ApiShieldView>(`${endpoint('/zones', zoneId)}/api-shield`, { signal }),
};
