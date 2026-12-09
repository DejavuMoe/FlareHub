import { QueryClient, queryOptions } from '@tanstack/react-query';
import type { Capability, CfAuthType, ScopeType } from '@flarehub/shared';

export interface Binding {
  roleId: string;
  scopeType: ScopeType;
  scopeId: string | null;
}

export interface Principal {
  userId: string;
  email: string;
  displayName: string;
  isOwner: boolean;
  totpEnabled: boolean;
  bindings: Array<Binding & { roleName: string; capabilities: Capability[] }>;
}

export interface AuthStatus {
  needsBootstrap: boolean;
  setupTokenRequired?: boolean;
  authenticated: boolean;
  user?: Principal;
}

export interface Account {
  id: string;
  cfAccountId: string;
  name: string;
}

export interface Zone {
  id: string;
  cfZoneId: string;
  cfAccountId: string;
  credentialId: string;
  accountName: string | null;
  name: string;
  planId: string;
  planName: string;
  status: string;
  paused: boolean;
  syncedAt: number;
}

export interface AssetMatch {
  id: string;
  type: 'zone' | 'dns' | 'account';
  title: string;
  subtitle: string;
  cfZoneId: string | null;
  cfAccountId: string | null;
}

export interface Credential {
  id: string;
  name: string;
  authType: CfAuthType;
  status: string;
  lastVerifiedAt: number | null;
  rateLimit?: { used: number; limit: number; warning: boolean };
}

export interface Role {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  capabilities: Capability[];
  userCount: number;
}

export interface User {
  id: string;
  email: string;
  displayName: string;
  status: 'active' | 'disabled';
  isOwner: boolean;
  bindings: Binding[];
}

export interface Passkey {
  id: string;
  name: string;
  createdAt: number;
}

export interface AuditEntry {
  id: string;
  createdAt: number;
  action: string;
  actorUserId: string | null;
  actorEmail: string | null;
  actorMcpTokenId: string | null;
  targetScope: string;
  summary: string;
  status: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code?: string,
    /** Server-provided (English) error message, shown as secondary detail. */
    public detail?: string,
    /** Remaining JSON body fields of the error response (e.g. `requiresConfirmation`, `results`). */
    public details: Record<string, unknown> = {},
  ) {
    super(code ?? String(status));
  }
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status < 500),
    },
    mutations: { gcTime: 0 },
  },
});

const authKey = ['auth', 'status'] as const;

function clearPrivateData() {
  const privateQueries = {
    predicate: (query: { queryKey: readonly unknown[] }) =>
      query.queryKey[0] !== 'auth' || query.queryKey[1] !== 'status',
  };
  void queryClient.cancelQueries(privateQueries);
  queryClient.removeQueries(privateQueries);
  queryClient.getMutationCache().clear();
}

export function clearSession() {
  void queryClient.cancelQueries({ queryKey: authKey });
  queryClient.setQueryData<AuthStatus>(authKey, { authenticated: false, needsBootstrap: false });
  clearPrivateData();
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Return the response body as text instead of parsing JSON. */
  text?: boolean;
}

export async function api<T = void>(path: string, { method = 'GET', body, signal, text }: RequestOptions = {}): Promise<T> {
  const response = await fetch('/api' + path, {
    method,
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? { Accept: text ? '*/*' : 'application/json' } : {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const sessionError = ['Unauthorized', 'Session expired or invalid', 'User disabled or not found'].includes(error?.error);
    if (response.status === 401 && sessionError && !signal?.aborted &&
        queryClient.getQueryData<AuthStatus>(authKey)?.authenticated) {
      clearSession();
    }
    let code = typeof error?.code === 'string' ? error.code : undefined;
    if (error?.totpRequired) code = error.error === 'Invalid TOTP code' ? 'invalid_totp' : 'totp_required';
    if (path.startsWith('/auth/totp/') && ['Invalid TOTP code', 'Verification failed'].includes(error?.error)) {
      code = 'invalid_totp';
    }
    if (path === '/credentials' && error?.verification?.valid === false) code = 'verify_failed';
    if (path === '/auth/bootstrap' && response.status === 403) code = 'setup_token_required';
    const { error: message, ...details } = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
    const detail = !path.startsWith('/auth') && typeof message === 'string' ? message : undefined;
    throw new ApiError(response.status, code, detail, details);
  }
  if (response.status === 204) return undefined as T;
  if (text) return response.text() as Promise<T>;
  return response.json() as Promise<T>;
}

export const authQuery = queryOptions({
  queryKey: authKey,
  queryFn: async ({ signal }) => {
    const status = await api<AuthStatus>('/auth/status', { signal });
    if (status.authenticated && !status.user) {
      status.user = (await api<{ user: Principal }>('/auth/me', { signal })).user;
    }
    const previous = queryClient.getQueryData<AuthStatus>(authKey);
    if (previous?.authenticated && previous.user?.userId !== status.user?.userId) clearPrivateData();
    return status;
  },
});

export const accountsQuery = queryOptions({
  queryKey: ['assets', 'accounts'],
  queryFn: ({ signal }) => api<{ accounts: Account[] }>('/assets/accounts', { signal }),
});

export const zonesQuery = queryOptions({
  queryKey: ['assets', 'zones'],
  queryFn: ({ signal }) => api<{ zones: Zone[] }>('/assets/zones', { signal }),
});

export const credentialsQuery = queryOptions({
  queryKey: ['credentials', 'list'],
  queryFn: ({ signal }) => api<{ credentials: Credential[] }>('/credentials', { signal }),
});

export function hasCapability(user: Principal, capability: Capability) {
  return user.isOwner || user.bindings.some((binding) => binding.capabilities.includes(capability));
}

export function endpoint(path: string, id: string) {
  return path + '/' + encodeURIComponent(id);
}

export function refreshAssets() {
  return queryClient.invalidateQueries({ queryKey: ['assets'] });
}

// =======================================================================================
// V1 workbench API (PR #3 MCP/approvals/notifications, PR #4 zone workbench & engines)
// =======================================================================================

export type PlanId = 'free' | 'pro' | 'business' | 'enterprise';
export type RiskLevel = 'L0' | 'L1' | 'L2';
export type OnOff = 'on' | 'off';

export interface ZoneRef {
  cfZoneId: string;
  name: string;
  plan: PlanId;
}

/** Per-field result of SSL / cache settings writes. */
export interface FieldResult {
  field: string;
  ok: boolean;
  changed?: boolean;
  snapshotId?: string | null;
  before?: unknown;
  after?: unknown;
  error?: string;
}

function zonePath(zoneId: string, suffix = '') {
  return endpoint('/zones', zoneId) + suffix;
}

function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? '?' + text : '';
}

// ---------------------------------------------------------------------------------------
// DNS — /api/zones/:zoneId/dns, /api/dns
// ---------------------------------------------------------------------------------------

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  proxiable?: boolean;
  ttl: number;
  priority?: number;
  comment?: string | null;
  tags?: string[];
  data?: Record<string, unknown>;
}

export interface DnsRecordInput {
  type: string;
  name: string;
  content?: string;
  ttl?: number;
  proxied?: boolean;
  priority?: number;
  comment?: string | null;
  tags?: string[];
  data?: Record<string, unknown>;
}

export interface DnsList {
  zone: ZoneRef;
  source: 'cache' | 'cloudflare';
  syncedAt: number | null;
  revalidating: boolean;
  records: DnsRecord[];
}

export type DnsBatchAction = 'set_proxied' | 'set_ttl' | 'delete';
export interface DnsBatchInput {
  action: DnsBatchAction;
  recordIds: string[];
  proxied?: boolean;
  ttl?: number;
}
export interface DnsBatchResult {
  snapshotId: string | null;
  updated: number;
  deleted: number;
  skipped: string[];
}

export type DnsFormat = 'bind' | 'json';
export interface DnsImportInput {
  format: DnsFormat;
  content: string | unknown[] | Record<string, unknown>;
  removeMissing?: boolean;
}
export interface ParsedRecord extends DnsRecordInput {
  content: string;
  ttl: number;
}
export interface ImportSummary {
  added: number;
  modified: number;
  unchanged: number;
  removed: number;
}
export interface DnsImportPreview {
  zone: string;
  removeMissing: boolean;
  parseErrors: Array<{ line: number; message: string }>;
  added: ParsedRecord[];
  modified: Array<{ id: string; before: DnsRecord; after: ParsedRecord; changes: string[] }>;
  unchanged: DnsRecord[];
  removed: DnsRecord[];
  summary: ImportSummary;
}
export interface DnsImportResult {
  applied: boolean;
  snapshotId: string | null;
  summary: ImportSummary & { removedApplied?: number };
  created?: number;
  updated?: number;
  deleted?: number;
}

export type MatchMode = 'exact' | 'contains';
export interface ReverseSearchResult {
  query: string;
  mode: MatchMode;
  total: number;
  zones: Array<{ cfZoneId: string; zoneName: string; cfAccountId: string; count: number }>;
  accounts: string[];
  results: Array<{
    cfZoneId: string;
    cfAccountId: string;
    zoneName: string;
    record: { id: string; type: string; name: string; content: string; proxied: boolean; ttl: number };
  }>;
  note: string;
}
export interface BulkReplaceInput {
  find: string;
  replace: string;
  mode?: MatchMode;
  types?: string[];
  zoneIds?: string[];
}
export interface ReplacementChange {
  cfZoneId: string;
  zoneName: string;
  recordId: string;
  type: string;
  name: string;
  before: string;
  after: string;
  writable: boolean;
}
export interface BulkReplacePreview {
  dryRun: true;
  find: string;
  replace: string;
  mode: MatchMode;
  total: number;
  writable: number;
  zones: number;
  changes: ReplacementChange[];
}
export type BulkItemStatus = 'pending' | 'ok' | 'unchanged' | 'skipped' | 'failed';
export interface BulkReplaceExecution {
  jobId: string;
  status: BulkJobStatus;
  report: { total: number; ok: number; failed: number; skipped: number };
  items: Array<{
    cfZoneId: string;
    zoneName: string;
    recordId: string;
    before: string;
    after: string;
    status: BulkItemStatus;
    error: string | null;
    snapshotId: string | null;
  }>;
}

export const dnsApi = {
  list: (zoneId: string, opts: { refresh?: boolean; type?: string; q?: string } = {}, signal?: AbortSignal) =>
    api<DnsList>(zonePath(zoneId, '/dns') + qs({ refresh: opts.refresh ? 'true' : undefined, type: opts.type, q: opts.q }), { signal }),
  create: (zoneId: string, record: DnsRecordInput) =>
    api<{ record: DnsRecord | null; snapshotId: string | null }>(zonePath(zoneId, '/dns'), { method: 'POST', body: record }),
  update: (zoneId: string, recordId: string, patch: Partial<DnsRecordInput>) =>
    api<{ record: DnsRecord | null; snapshotId: string | null }>(
      endpoint(zonePath(zoneId, '/dns'), recordId), { method: 'PATCH', body: patch },
    ),
  remove: (zoneId: string, recordId: string) =>
    api<{ deleted: string[]; snapshotId: string | null }>(endpoint(zonePath(zoneId, '/dns'), recordId), { method: 'DELETE' }),
  batch: (zoneId: string, input: DnsBatchInput) =>
    api<DnsBatchResult>(zonePath(zoneId, '/dns/batch'), { method: 'POST', body: input }),
  exportBind: (zoneId: string) => api<string>(zonePath(zoneId, '/dns/export') + qs({ format: 'bind' }), { text: true }),
  exportJson: (zoneId: string) =>
    api<{ zone: string; exportedAt: string; records: DnsRecord[] }>(zonePath(zoneId, '/dns/export') + qs({ format: 'json' })),
  importPreview: (zoneId: string, input: DnsImportInput) =>
    api<DnsImportPreview>(zonePath(zoneId, '/dns/import/preview'), { method: 'POST', body: input }),
  importApply: (zoneId: string, input: DnsImportInput) =>
    api<DnsImportResult>(zonePath(zoneId, '/dns/import/apply'), { method: 'POST', body: input }),
  reverseSearch: (params: { q: string; mode?: MatchMode; types?: string[]; limit?: number }, signal?: AbortSignal) =>
    api<ReverseSearchResult>('/dns/reverse-search' + qs({
      q: params.q, mode: params.mode, types: params.types?.join(','), limit: params.limit,
    }), { signal }),
  bulkReplacePreview: (input: BulkReplaceInput) =>
    api<BulkReplacePreview>('/dns/bulk-replace/preview', { method: 'POST', body: input }),
  bulkReplaceExecute: (input: BulkReplaceInput & { selection?: Array<{ zoneId: string; recordId: string }> }) =>
    api<BulkReplaceExecution>('/dns/bulk-replace/execute', { method: 'POST', body: input }),
};

// ---------------------------------------------------------------------------------------
// SSL/TLS & Cache — /api/zones/:zoneId/ssl, /api/zones/:zoneId/cache
// ---------------------------------------------------------------------------------------

export type SslMode = 'off' | 'flexible' | 'full' | 'strict';
export type TlsVersion = '1.0' | '1.1' | '1.2' | '1.3';
export interface Hsts {
  enabled: boolean;
  max_age: number;
  include_subdomains: boolean;
  preload: boolean;
  nosniff: boolean;
}
export interface SslState {
  zone: ZoneRef;
  ssl: SslMode | null;
  universalSsl: boolean;
  alwaysUseHttps: OnOff | null;
  minTlsVersion: TlsVersion | null;
  tls13: 'on' | 'off' | 'zrt' | null;
  automaticHttpsRewrites: OnOff | null;
  hsts: Partial<Hsts> | null;
  ech: OnOff | null;
}
export interface SslPatch {
  ssl?: SslMode;
  universalSsl?: boolean;
  alwaysUseHttps?: OnOff;
  minTlsVersion?: TlsVersion;
  tls13?: 'on' | 'off' | 'zrt';
  automaticHttpsRewrites?: OnOff;
  hsts?: Hsts;
  ech?: OnOff;
  confirm?: boolean;
}
export type PurgeInput =
  | { purge_everything: true }
  | { files: string[] }
  | { tags: string[] }
  | { hosts: string[] }
  | { prefixes: string[] };
export interface PurgeResult {
  purged: 'purge_everything' | 'files' | 'tags' | 'hosts' | 'prefixes';
  count: number | null;
  id: string | null;
}
export interface CacheSettings {
  zone: ZoneRef;
  developmentMode: { value: OnOff | null; timeRemaining: number };
  browserCacheTtl: number | null;
  cacheLevel: string | null;
  tieredCache: OnOff | string;
  smartTieredCache: OnOff | string | null;
}
export interface CacheSettingsPatch {
  developmentMode?: OnOff;
  browserCacheTtl?: number;
  tieredCache?: OnOff;
  smartTieredCache?: OnOff;
}

export const sslApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<SslState>(zonePath(zoneId, '/ssl'), { signal }),
  update: (zoneId: string, patch: SslPatch) =>
    api<{ results: FieldResult[] }>(zonePath(zoneId, '/ssl'), { method: 'PATCH', body: patch }),
};

export interface ZoneSettingState {
  id: string;
  value: unknown;
  available: boolean;
  error?: string;
}
export interface ZoneSettingApplyResult {
  target: string;
  changed: boolean;
  before: unknown;
  after: unknown;
  snapshotId: string | null;
}
export const zoneSettingsApi = {
  list: (zoneId: string, signal?: AbortSignal) =>
    api<{ plan: PlanId; settings: ZoneSettingState[] }>(zonePath(zoneId, '/settings'), { signal }),
  update: (zoneId: string, settingId: string, value: unknown) =>
    api<ZoneSettingApplyResult>(zonePath(zoneId, '/settings/' + encodeURIComponent(settingId)), { method: 'PATCH', body: { value } }),
};

export const cacheApi = {
  purge: (zoneId: string, input: PurgeInput) =>
    api<PurgeResult>(zonePath(zoneId, '/cache/purge'), { method: 'POST', body: input }),
  settings: (zoneId: string, signal?: AbortSignal) => api<CacheSettings>(zonePath(zoneId, '/cache/settings'), { signal }),
  updateSettings: (zoneId: string, patch: CacheSettingsPatch) =>
    api<{ results: FieldResult[] }>(zonePath(zoneId, '/cache/settings'), { method: 'PATCH', body: patch }),
};

// ---------------------------------------------------------------------------------------
// Rulesets — /api/zones/:zoneId/rulesets
// ---------------------------------------------------------------------------------------

export const RULESET_PHASES = [
  'http_request_firewall_custom',
  'http_request_cache_settings',
  'http_config_settings',
  'http_request_dynamic_redirect',
  'http_request_transform',
  'http_request_late_transform',
  'http_response_headers_transform',
  'http_request_origin',
  'http_ratelimit',
] as const;
export type RulesetRule = Record<string, unknown>;
export interface RulesetPhase {
  phase: string;
  label: string;
  rulesetId?: string | null;
  used: number | null;
  limit: number;
  remaining: number | null;
  rules: RulesetRule[];
  error?: string;
}
export interface RulesetsResponse {
  zone: ZoneRef;
  regexAllowed: boolean;
  phases: RulesetPhase[];
}
export interface RulesetPutResult {
  phase: string;
  snapshotId: string | null;
  changed: boolean;
  ruleset: { id?: string | null; rules: RulesetRule[]; description?: string };
  quota: { used: number; limit: number; remaining: number };
}

export const rulesetsApi = {
  list: (zoneId: string, phase?: string, signal?: AbortSignal) =>
    api<RulesetsResponse>(zonePath(zoneId, '/rulesets') + qs({ phase }), { signal }),
  put: (zoneId: string, phase: string, input: { description?: string; rules: RulesetRule[] }) =>
    api<RulesetPutResult>(endpoint(zonePath(zoneId, '/rulesets'), phase), { method: 'PUT', body: input }),
};

// ---------------------------------------------------------------------------------------
// Rules UX (PR #13) — templates, natural-language explain, dry-run & live probe
// ---------------------------------------------------------------------------------------

export const RULE_TEMPLATE_CATEGORIES = ['security', 'performance', 'seo', 'compliance'] as const;
export type RuleTemplateCategory = (typeof RULE_TEMPLATE_CATEGORIES)[number];
/** A bilingual text, or a plain string when the server only ships one language. */
export type LocalizedText = string | { zh?: string; 'zh-CN'?: string; en?: string };
export interface RuleTemplate {
  id: string;
  category: RuleTemplateCategory | string;
  phase: string;
  title?: LocalizedText;
  name?: LocalizedText;
  description?: LocalizedText;
  /** Works on the Free plan (no regex, no paid-only fields). */
  freePlan?: boolean;
  free?: boolean;
  plans?: string[];
  minPlan?: string;
  tags?: string[];
  /** The rule to insert; older payloads put expression / action at the top level instead. */
  rule?: RulesetRule;
  expression?: string;
  action?: string;
  action_parameters?: Record<string, unknown>;
  actionParameters?: Record<string, unknown>;
  /** Rate-limiting counter configuration (http_ratelimit templates). */
  ratelimit?: { characteristics: string[]; period: number; requests_per_period: number; mitigation_timeout: number };
}
export type RuleClause = string | {
  field?: string;
  operator?: string;
  value?: unknown;
  negated?: boolean;
  zh?: string;
  en?: string;
  text?: LocalizedText;
};
export interface RuleExplanation {
  zh: string;
  en: string;
  clauses: RuleClause[];
}
export interface DryRunRequest {
  url: string;
  method?: string;
  ip?: string;
  country?: string;
  userAgent?: string;
  headers?: Record<string, string>;
  cookie?: string;
}
/** One rule as evaluated by the server's `evaluateRulesetDryRun` (rule-evaluator.ts). */
export interface DryRunEvaluation {
  ruleId: string;
  description: string;
  enabled: boolean;
  matched: boolean;
  action: string;
  explanationZh: string;
  explanationEn: string;
  /** Set when the rule could not be evaluated (unparseable expression, field unavailable in dry run, …). */
  error?: string;
}
export interface DryRunResult {
  matchedRules?: DryRunEvaluation[];
  evaluations: DryRunEvaluation[];
  finalAction: string | null;
  stoppedAtRuleId: string | null;
}
export interface ProbeResult {
  status: number;
  statusText: string;
  latencyMs: number;
  cfCacheStatus: string | null;
  cfRay: string | null;
  server: string | null;
  location: string | null;
  headers: Record<string, string> | Array<[string, string]>;
}

export const rulesToolsApi = {
  templates: (signal?: AbortSignal) => api<{ templates: RuleTemplate[] }>('/rules/templates', { signal }),
  explain: (expression: string, signal?: AbortSignal) =>
    api<RuleExplanation>('/rules/explain', { method: 'POST', body: { expression }, signal }),
  dryRun: (zoneId: string, input: { phase?: string; rules?: RulesetRule[]; request: DryRunRequest }) =>
    api<DryRunResult>(zonePath(zoneId, '/rulesets/dry-run'), { method: 'POST', body: input }),
  probe: (zoneId: string, input: { url: string; method?: string }) =>
    api<ProbeResult>(zonePath(zoneId, '/rulesets/probe'), { method: 'POST', body: input }),
};

// ---------------------------------------------------------------------------------------
// DNSSEC & IP Access Rules (PR #13)
// ---------------------------------------------------------------------------------------

export type DnssecStatus = 'active' | 'pending' | 'disabled' | 'pending-disabled' | 'error' | string;
export interface DnssecState {
  status: DnssecStatus;
  ds?: string | null;
  digest?: string | null;
  digest_type?: string | null;
  digest_algorithm?: string | null;
  algorithm?: string | null;
  key_tag?: number | null;
  key_type?: string | null;
  flags?: number | null;
  public_key?: string | null;
  modified_on?: string | null;
}

/** Accepts `{ dnssec }`, `{ result }` or the bare Cloudflare object. */
function unwrapDnssec(value: unknown): DnssecState {
  const record = (value ?? {}) as Record<string, unknown>;
  const inner = (record.dnssec ?? record.result ?? record) as DnssecState;
  return { ...inner, status: inner.status ?? 'disabled' };
}

export const dnssecApi = {
  get: (zoneId: string, signal?: AbortSignal) =>
    api<unknown>(zonePath(zoneId, '/dnssec'), { signal }).then(unwrapDnssec),
  update: (zoneId: string, status: 'active' | 'disabled') =>
    // The server's DNSSEC patch schema is strict: only `{ status }` is accepted (extra keys → 400).
    api<unknown>(zonePath(zoneId, '/dnssec'), { method: 'PATCH', body: { status } })
      .then(unwrapDnssec),
};

export const ACCESS_RULE_MODES = ['block', 'challenge', 'managed_challenge', 'js_challenge', 'whitelist'] as const;
export type AccessRuleMode = (typeof ACCESS_RULE_MODES)[number];
export const ACCESS_RULE_TARGETS = ['ip', 'ip_range', 'asn', 'country', 'ip6'] as const;
export type AccessRuleTarget = (typeof ACCESS_RULE_TARGETS)[number];
export interface AccessRule {
  id: string;
  mode: AccessRuleMode | string;
  configuration: { target: AccessRuleTarget | string; value: string };
  notes?: string;
  created_on?: string;
  modified_on?: string;
  scope?: { type?: string };
}
export interface AccessRuleInput {
  mode: AccessRuleMode;
  configuration: { target: AccessRuleTarget; value: string };
  notes?: string;
}

export const accessRulesApi = {
  list: (zoneId: string, signal?: AbortSignal) =>
    api<{ rules?: AccessRule[]; accessRules?: AccessRule[]; result?: AccessRule[] }>(zonePath(zoneId, '/firewall/access-rules'), { signal })
      .then((data) => data.rules ?? data.accessRules ?? data.result ?? []),
  create: (zoneId: string, input: AccessRuleInput) =>
    api<unknown>(zonePath(zoneId, '/firewall/access-rules'), { method: 'POST', body: input }),
  remove: (zoneId: string, ruleId: string) =>
    api<unknown>(endpoint(zonePath(zoneId, '/firewall/access-rules'), ruleId), { method: 'DELETE' }),
};

// ---------------------------------------------------------------------------------------
// Analytics — /api/zones/:zoneId/analytics
// ---------------------------------------------------------------------------------------

export type AnalyticsRange = '24h' | '7d' | '30d' | 'archive';
export type Granularity = 'hour' | 'day';
export interface HttpPoint {
  ts: number;
  requests: number;
  cachedRequests: number;
  bytes: number;
  cachedBytes: number;
  threats: number;
  statusCodes: Record<string, number>;
}
export interface DnsPoint {
  ts: number;
  queryCount: number;
  rcodes: Record<string, number>;
  qtypes: Record<string, number>;
}
export interface ArchivePolicy {
  cfZoneId: string;
  enabled: boolean;
  granularity: Granularity;
  retentionDays: number;
  lastPulledAt: number | null;
  lastError: string | null;
}
export interface ZoneAnalytics {
  range: AnalyticsRange;
  source: 'cloudflare' | 'archive';
  granularity: Granularity;
  since: string | null;
  until: string | null;
  http: HttpPoint[];
  dns: DnsPoint[];
  totals: {
    requests: number;
    cachedRequests: number;
    cacheHitRatio: number;
    bytes: number;
    cachedBytes: number;
    threats: number;
    dnsQueries: number;
    statusCodes: Record<string, number>;
  };
  notes: string[];
  policy?: ArchivePolicy;
}

export const analyticsApi = {
  get: (zoneId: string, range: AnalyticsRange, signal?: AbortSignal) =>
    api<ZoneAnalytics>(zonePath(zoneId, '/analytics') + qs({ range }), { signal }),
  policy: (zoneId: string, signal?: AbortSignal) =>
    api<{ policy: ArchivePolicy }>(zonePath(zoneId, '/analytics/archive-policy'), { signal }),
  setPolicy: (zoneId: string, patch: Partial<Pick<ArchivePolicy, 'enabled' | 'granularity' | 'retentionDays'>>) =>
    api<{ policy: ArchivePolicy }>(zonePath(zoneId, '/analytics/archive-policy'), { method: 'PUT', body: patch }),
  archiveNow: (zoneId: string) =>
    api<{ pulled: { http: number; dns: number; pruned: number }; policy: ArchivePolicy }>(
      zonePath(zoneId, '/analytics/archive-now'), { method: 'POST' },
    ),
};

// ---------------------------------------------------------------------------------------
// Power Tweaks, Blueprints & Bulk jobs
// ---------------------------------------------------------------------------------------

export type Availability = 'available' | 'api_only' | 'pro_required' | 'enterprise_required';
export type TweakValue = string | boolean;
export interface TweakAudit {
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
export interface TweaksResponse {
  zone: ZoneRef;
  tweaks: TweakAudit[];
  summary: { total: number; compliant: number; actionable: number };
}
export interface ApplyTweakResult {
  tweak: string;
  api: string;
  target: string;
  changed: boolean;
  before: unknown;
  after: unknown;
  snapshotId: string | null;
  purgeRecommended: boolean;
  request: unknown;
  purgeHint: string | null;
}

export type BlueprintValue = string | boolean | number | Record<string, unknown>;
export interface Blueprint {
  id: string;
  name: string;
  description: string;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  items: Array<{ target: string; value: BlueprintValue; title: string; api: string | null }>;
}
export interface BlueprintInput {
  name: string;
  description?: string;
  items: Array<{ target: string; value: BlueprintValue }>;
}
/** A Power Tweak a blueprint can target (raw zone settings come from `ZONE_SETTINGS` in @flarehub/shared). */
export interface BlueprintTweakTarget {
  id: string;
  title: string;
  description: string;
  category: string;
  api: string;
  values: Array<string | boolean> | 'any';
  recommended: string | boolean | null;
  plans: Record<PlanId, Availability>;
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
export interface BlueprintDryRun {
  dryRun: true;
  blueprint: { id: string; name: string };
  zones: Array<ZoneDryRun | { cfZoneId: string; error: string }>;
  summary: { zones: number; accounts: number; changes: number; errors: number };
}
export type BulkJobStatus = 'queued' | 'running' | 'completed' | 'completed_with_errors' | 'failed';
export interface BulkJob {
  job: {
    id: string;
    kind: string;
    blueprintId: string | null;
    status: BulkJobStatus;
    totalItems: number;
    okItems: number;
    failedItems: number;
    skippedItems: number;
    params: Record<string, unknown>;
    createdBy: string | null;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
  };
  items: Array<{
    id: string;
    cfZoneId: string;
    zoneName: string;
    target: string;
    status: BulkItemStatus;
    before: unknown;
    after: unknown;
    error: string | null;
    snapshotId: string | null;
    updatedAt: number;
  }>;
}

export const tweaksApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<TweaksResponse>(zonePath(zoneId, '/tweaks'), { signal }),
  apply: (zoneId: string, tweakId: string, input: { value?: TweakValue; force?: boolean } = {}) =>
    api<ApplyTweakResult>(endpoint(zonePath(zoneId, '/tweaks'), tweakId) + '/apply', { method: 'POST', body: input }),
};

export const blueprintsApi = {
  list: (signal?: AbortSignal) => api<{ blueprints: Blueprint[] }>('/blueprints', { signal }),
  get: (id: string, signal?: AbortSignal) => api<{ blueprint: Blueprint }>(endpoint('/blueprints', id), { signal }),
  targets: (signal?: AbortSignal) => api<{ tweaks: BlueprintTweakTarget[] }>('/blueprints/targets', { signal }),
  create: (input: BlueprintInput) => api<{ blueprint: Blueprint }>('/blueprints', { method: 'POST', body: input }),
  update: (id: string, input: BlueprintInput) =>
    api<{ blueprint: Blueprint }>(endpoint('/blueprints', id), { method: 'PUT', body: input }),
  remove: (id: string) => api<{ ok: true }>(endpoint('/blueprints', id), { method: 'DELETE' }),
  dryRun: (id: string, zoneIds: string[]) =>
    api<BlueprintDryRun>(endpoint('/blueprints', id) + '/dry-run', { method: 'POST', body: { zoneIds } }),
  apply: (id: string, zoneIds: string[]) =>
    api<{ jobId: string; status: 'queued' }>(endpoint('/blueprints', id) + '/apply', { method: 'POST', body: { zoneIds } }),
  job: (jobId: string, signal?: AbortSignal) => api<BulkJob>(endpoint('/bulk-jobs', jobId), { signal }),
};

// ---------------------------------------------------------------------------------------
// Snapshots — /api/zones/:zoneId/snapshots, /api/snapshots/:id
// ---------------------------------------------------------------------------------------

export interface Snapshot {
  id: string;
  cfZoneId: string;
  resourceType: string;
  resourceKey: string | null;
  summary: string;
  triggerAuditId: string | null;
  createdBy: string | null;
  createdAt: number;
  state?: unknown;
}
export interface DiffEntry {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before: unknown;
  after: unknown;
}
export interface SnapshotDiff {
  snapshot: Snapshot;
  against: { type: 'current' } | { type: 'snapshot'; id: string; createdAt: number };
  changes: DiffEntry[];
}
export interface RollbackResult {
  rolledBackTo: string;
  changed: boolean;
  newSnapshotId: string | null;
  details: unknown;
}

export const snapshotsApi = {
  list: (zoneId: string, limit = 100, signal?: AbortSignal) =>
    api<{ zone: { cfZoneId: string; name: string }; snapshots: Snapshot[] }>(zonePath(zoneId, '/snapshots') + qs({ limit }), { signal }),
  get: (id: string, signal?: AbortSignal) => api<{ snapshot: Snapshot }>(endpoint('/snapshots', id), { signal }),
  diff: (id: string, against = 'current', signal?: AbortSignal) =>
    api<SnapshotDiff>(endpoint('/snapshots', id) + '/diff' + qs({ against }), { signal }),
  rollback: (id: string) => api<RollbackResult>(endpoint('/snapshots', id) + '/rollback', { method: 'POST' }),
};

// ---------------------------------------------------------------------------------------
// OpenAPI engine — /api/openapi
// ---------------------------------------------------------------------------------------

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface OpenApiMeta {
  source: string;
  schemaCommitSha: string | null;
  syncedAt: number | null;
  operationCount: number;
  schemaUrl: string;
  tags: Array<{ tag: string; count: number }>;
  /** Product categories (PR #13): dns / ssl / cache / security / rules / developer / network / account. */
  categories?: Array<{ id: string; count: number }>;
}
export interface OperationSummary {
  operationId: string;
  method: string;
  path: string;
  tag: string;
  summary: string;
  riskLevel: RiskLevel;
}
export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  description?: string;
  schema?: unknown;
}
export interface OperationDetail extends OperationSummary {
  description: string;
  parameters: OpenApiParameter[];
  requestBody: unknown;
  permissions: string[];
  requiredCapability: Capability;
}
export interface OpenApiSearch {
  query: string | null;
  tag: string | null;
  method: string | null;
  total: number;
  results: OperationSummary[];
}
export interface OpenApiExecuteInput {
  operationId: string;
  params?: { path?: Record<string, string | number | boolean>; query?: Record<string, string | number | boolean> };
  zoneId?: string;
  accountId?: string;
  credentialId?: string;
  body?: unknown;
  reason?: string;
}
interface ExecuteBase {
  operation: { operationId: string; method: string; path: string; riskLevel: RiskLevel };
  request: { method: string; path: string; query: Record<string, string | number | boolean> | null };
  curl: string;
  status: number;
  snapshotId: string | null;
  snapshotError: string | null;
  durationMs: number;
}
export type OpenApiExecuteResult =
  | (ExecuteBase & { ok: true; result: unknown; resultInfo: unknown; messages: unknown })
  | (ExecuteBase & { ok: false; errors: Array<{ code: number; message: string }> });

export const openapiApi = {
  meta: (signal?: AbortSignal) => api<OpenApiMeta>('/openapi/meta', { signal }),
  search: (params: { q?: string; tag?: string; category?: string; method?: string; limit?: number; offset?: number }, signal?: AbortSignal) =>
    api<OpenApiSearch>('/openapi/search' + qs(params), { signal }),
  operation: (operationId: string, signal?: AbortSignal) =>
    api<{ operation: OperationDetail }>(endpoint('/openapi/operations', operationId), { signal }),
  sync: () => api<{ operationCount: number; schemaCommitSha: string | null; durationMs: number; meta: OpenApiMeta }>(
    '/openapi/sync', { method: 'POST' },
  ),
  execute: (input: OpenApiExecuteInput) => api<OpenApiExecuteResult>('/openapi/execute', { method: 'POST', body: input }),
};

// ---------------------------------------------------------------------------------------
// MCP tokens, approvals & notifications
// ---------------------------------------------------------------------------------------

export interface McpGrant {
  scopeType: ScopeType;
  scopeId: string | null;
  capabilities: Capability[];
}
export interface McpToken {
  id: string;
  name: string;
  userId: string;
  tokenPrefix: string;
  maxRiskLevel: RiskLevel;
  allowRawOpenapi: boolean;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
  grants: McpGrant[];
  autoApproveL1: boolean;
}
export interface CreateMcpTokenInput {
  name: string;
  maxRiskLevel?: RiskLevel;
  scopes?: Array<{ scopeType: 'global'; scopeId?: null } | { scopeType: 'account' | 'zone'; scopeId: string }>;
  capabilities?: Capability[];
  allowRawOpenapi?: boolean;
  autoApproveL1?: boolean;
  expiresAt?: string | null;
}
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'failed';
export interface Approval {
  id: string;
  mcpTokenId: string | null;
  requesterUserId: string | null;
  cfCredentialId: string | null;
  cfAccountId: string;
  cfZoneId: string | null;
  actionType: string;
  riskLevel: RiskLevel;
  reason: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedVia: string | null;
  decidedAt: number | null;
  expiresAt: number;
  createdAt: number;
  dryRunDiff: unknown;
  executionResult: unknown;
}
export const CHANNEL_TYPES = ['webhook', 'telegram', 'slack', 'discord', 'feishu'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];
export const IM_PLATFORMS = ['telegram', 'feishu'] as const;
export type ImPlatform = (typeof IM_PLATFORMS)[number];
export const APPROVAL_EVENT = 'approval.pending';
export interface NotificationChannel {
  id: string;
  name: string;
  type: ChannelType;
  enabled: boolean;
  events: string[];
  createdAt: number;
}
export interface ChannelInput {
  name: string;
  type: ChannelType;
  enabled?: boolean;
  events?: NotificationEvent[];
  config: Record<string, unknown>;
}
export interface ImBinding {
  id: string;
  userId: string;
  platform: ImPlatform;
  externalUserId: string;
  displayLabel: string | null;
  createdAt: number;
}
export interface InAppNotification {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  readAt: number | null;
  createdAt: number;
}

export const mcpApi = {
  tokens: (signal?: AbortSignal) => api<{ tokens: McpToken[] }>('/mcp/tokens', { signal }),
  createToken: (input: CreateMcpTokenInput) => api<McpToken & { token: string }>('/mcp/tokens', { method: 'POST', body: input }),
  revokeToken: (id: string) => api(endpoint('/mcp/tokens', id), { method: 'DELETE' }),
  approvals: (params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    api<{ approvals: Approval[] }>('/approvals' + qs(params), { signal }),
  approval: (id: string, signal?: AbortSignal) => api<Approval>(endpoint('/approvals', id), { signal }),
  approve: (id: string) => api<Approval>(endpoint('/approvals', id) + '/approve', { method: 'POST' }),
  reject: (id: string) => api<Approval>(endpoint('/approvals', id) + '/reject', { method: 'POST' }),
};

export const notificationsApi = {
  channels: (signal?: AbortSignal) => api<{ channels: NotificationChannel[] }>('/notifications/channels', { signal }),
  createChannel: (input: ChannelInput) =>
    api<NotificationChannel>('/notifications/channels', { method: 'POST', body: input }),
  updateChannel: (id: string, patch: Partial<Omit<ChannelInput, 'type'>>) =>
    api<NotificationChannel>(endpoint('/notifications/channels', id), { method: 'PATCH', body: patch }),
  removeChannel: (id: string) => api(endpoint('/notifications/channels', id), { method: 'DELETE' }),
  testChannel: (id: string) => api<{ ok: true }>(endpoint('/notifications/channels', id) + '/test', { method: 'POST' }),
  bindings: (signal?: AbortSignal) => api<{ bindings: ImBinding[] }>('/notifications/im-bindings', { signal }),
  createBinding: (input: { userId: string; platform: ImPlatform; externalUserId: string; displayLabel?: string | null }) =>
    api<ImBinding>('/notifications/im-bindings', { method: 'POST', body: input }),
  removeBinding: (id: string) => api(endpoint('/notifications/im-bindings', id), { method: 'DELETE' }),
  inbox: (params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    api<{ notifications: InAppNotification[] }>('/notifications/inbox' + qs(params), { signal }),
  markRead: (id: string) => api(endpoint('/notifications/inbox', id) + '/read', { method: 'POST' }),
};

export const approvalsQuery = queryOptions({
  queryKey: ['approvals', 'list'],
  queryFn: ({ signal }) => mcpApi.approvals({ limit: 100 }, signal),
  refetchInterval: 30_000,
});

export const inboxQuery = queryOptions({
  queryKey: ['notifications', 'inbox'],
  queryFn: ({ signal }) => notificationsApi.inbox({ limit: 100 }, signal),
  refetchInterval: 30_000,
});

/** Cloudflare zone id → cached zone row lookup (zone list is keyed by internal id). */
export function findZoneByCfId(zones: Zone[] | undefined, cfZoneId: string) {
  return zones?.find((zone) => zone.cfZoneId === cfZoneId);
}

// =======================================================================================
// V2 API (PR #8 Developer Platform & Network, PR #9 drift detection & Terraform export)
// =======================================================================================

export const DRIFT_EVENT = 'drift.detected';
export const NOTIFICATION_EVENTS = [APPROVAL_EVENT, DRIFT_EVENT] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

function accountPath(accountId: string, suffix = '') {
  return endpoint('/accounts', accountId) + suffix;
}

export interface PageInfo {
  page: number | null;
  perPage: number | null;
  totalPages: number | null;
  count: number | null;
  totalCount: number | null;
}

// ---------------------------------------------------------------------------------------
// Developer Platform — /api/accounts/:accountId/{workers,pages,kv,d1,r2}
// ---------------------------------------------------------------------------------------

export interface WorkerScript {
  id: string;
  etag: string | null;
  createdOn: string | null;
  modifiedOn: string | null;
  usageModel: string | null;
  handlers: string[];
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  logpush: boolean | null;
  placementMode: string | null;
  hasAssets: boolean | null;
}
export interface SafeBinding {
  name: string;
  type: string;
  redacted?: true;
  [key: string]: unknown;
}
export interface WorkerSettings {
  scriptName: string;
  bindings: SafeBinding[];
  vars: Array<{ name: string; type: string; value: unknown }>;
  secrets: Array<{ name: string; type: string }>;
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  usageModel: string | null;
  logpush: boolean | null;
  placement: unknown;
  tailConsumers: unknown;
  observability: unknown;
  limits: unknown;
}
export interface WorkerRoute {
  id: string;
  pattern: string;
  script: string | null;
}
export interface PagesDeployment {
  id: string;
  shortId: string | null;
  environment: string | null;
  url: string | null;
  createdOn: string | null;
  modifiedOn: string | null;
  aliases: string[];
  isSkipped: boolean | null;
  latestStage: { name: string | null; status: string | null; endedOn: string | null } | null;
  trigger: { type: string | null; branch: string | null; commitHash: string | null; commitMessage: string | null };
}
export interface PagesEnvVar {
  name: string;
  type: string;
  value?: string;
  redacted?: true;
}
export interface PagesProject {
  id: string;
  name: string;
  subdomain: string | null;
  domains: string[];
  productionBranch: string | null;
  createdOn: string | null;
  source: { type: string | null; owner: string | null; repoName: string | null; productionBranch: string | null } | null;
  latestDeployment: PagesDeployment | null;
  envVars: { production: PagesEnvVar[]; preview: PagesEnvVar[] };
}
export interface KvNamespace {
  id: string;
  title: string;
  supportsUrlEncoding: boolean | null;
}
export interface KvKey {
  name: string;
  expiration: number | null;
  metadata: unknown;
}
export interface KvValue {
  key: string;
  encoding: 'utf8' | 'base64';
  value: string;
  truncated: boolean;
  previewBytes: number;
  size: number | null;
  previewLimitBytes: number;
}
export interface KvPutInput {
  value: string;
  /** Seconds until expiry; Cloudflare requires at least 60. */
  expirationTtl?: number;
  metadata?: Record<string, unknown>;
}
export interface D1Database {
  uuid: string;
  name: string;
  version: string | null;
  createdAt: string | null;
  fileSize: number | null;
  numTables: number | null;
}
export interface D1Table {
  name: string;
  type: string;
  sql: string | null;
}
export type D1Param = string | number | boolean | null;
export interface D1QueryResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  meta: { duration: number | null; rowsRead: number | null; rowsWritten: number | null };
}
export interface R2Bucket {
  name: string;
  creationDate: string | null;
  location: string | null;
  storageClass: string | null;
  jurisdiction: string | null;
}
export interface R2CustomDomain {
  domain: string;
  enabled: boolean | null;
  ownershipStatus: string | null;
  sslStatus: string | null;
  minTls: string | null;
  zoneId: string | null;
  zoneName: string | null;
}

/** Statements the D1 explorer accepts (mirrors the server's read-only guard). */
export const D1_READ_ONLY_LEADS = ['SELECT', 'PRAGMA', 'EXPLAIN', 'WITH'] as const;

export const devPlatformApi = {
  workers: (accountId: string, signal?: AbortSignal) =>
    api<{ scripts: WorkerScript[] }>(accountPath(accountId, '/workers'), { signal }),
  workerSettings: (accountId: string, scriptName: string, signal?: AbortSignal) =>
    api<WorkerSettings>(endpoint(accountPath(accountId, '/workers'), scriptName) + '/settings', { signal }),
  zoneWorkerRoutes: (zoneId: string, signal?: AbortSignal) =>
    api<{ routes: WorkerRoute[] }>(zonePath(zoneId, '/workers/routes'), { signal }),

  pagesProjects: (accountId: string, params: { page?: number; perPage?: number } = {}, signal?: AbortSignal) =>
    api<{ projects: PagesProject[]; resultInfo: PageInfo | null }>(accountPath(accountId, '/pages') + qs(params), { signal }),
  pagesDeployments: (accountId: string, projectName: string, params: { page?: number; perPage?: number } = {}, signal?: AbortSignal) =>
    api<{ projectName: string; deployments: PagesDeployment[]; resultInfo: PageInfo | null }>(
      endpoint(accountPath(accountId, '/pages'), projectName) + '/deployments' + qs(params), { signal },
    ),

  kvNamespaces: (accountId: string, signal?: AbortSignal) =>
    api<{ namespaces: KvNamespace[] }>(accountPath(accountId, '/kv'), { signal }),
  kvKeys: (accountId: string, namespaceId: string, params: { prefix?: string; cursor?: string; limit?: number } = {}, signal?: AbortSignal) =>
    api<{ keys: KvKey[]; cursor: string | null }>(endpoint(accountPath(accountId, '/kv'), namespaceId) + '/keys' + qs(params), { signal }),
  kvValue: (accountId: string, namespaceId: string, key: string, signal?: AbortSignal) =>
    api<KvValue>(endpoint(endpoint(accountPath(accountId, '/kv'), namespaceId) + '/values', key), { signal }),
  kvPut: (accountId: string, namespaceId: string, key: string, input: KvPutInput) =>
    api<{ key: string; bytes: number }>(endpoint(endpoint(accountPath(accountId, '/kv'), namespaceId) + '/values', key), {
      method: 'PUT', body: input,
    }),
  kvDelete: (accountId: string, namespaceId: string, key: string) =>
    api<{ key: string; deleted: true }>(endpoint(endpoint(accountPath(accountId, '/kv'), namespaceId) + '/values', key), {
      method: 'DELETE',
    }),

  d1Databases: (accountId: string, signal?: AbortSignal) =>
    api<{ databases: D1Database[] }>(accountPath(accountId, '/d1'), { signal }),
  d1Tables: (accountId: string, databaseId: string, signal?: AbortSignal) =>
    api<{ tables: D1Table[] }>(endpoint(accountPath(accountId, '/d1'), databaseId) + '/tables', { signal }),
  d1Query: (accountId: string, databaseId: string, input: { sql: string; params?: D1Param[] }) =>
    api<D1QueryResult>(endpoint(accountPath(accountId, '/d1'), databaseId) + '/query', { method: 'POST', body: input }),

  r2Buckets: (accountId: string, params: { cursor?: string; nameContains?: string; perPage?: number } = {}, signal?: AbortSignal) =>
    api<{ buckets: R2Bucket[]; cursor: string | null }>(accountPath(accountId, '/r2') + qs(params), { signal }),
  r2Domains: (accountId: string, bucketName: string, signal?: AbortSignal) =>
    api<{ bucketName: string; domains: R2CustomDomain[] }>(endpoint(accountPath(accountId, '/r2'), bucketName) + '/domains', { signal }),
};

// ---------------------------------------------------------------------------------------
// Network — /api/accounts/:accountId/tunnels, /api/zones/:zoneId/email-routing
// ---------------------------------------------------------------------------------------

export interface TunnelConnection {
  id: string;
  coloName: string | null;
  clientId: string | null;
  clientVersion: string | null;
  originIp: string | null;
  openedAt: string | null;
  isPendingReconnect: boolean | null;
}
export interface Tunnel {
  id: string;
  name: string;
  status: string | null;
  tunType: string | null;
  remoteConfig: boolean | null;
  createdAt: string | null;
  deletedAt: string | null;
  connsActiveAt: string | null;
  connsInactiveAt: string | null;
  connections: TunnelConnection[];
}
export interface IngressRule {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: Record<string, unknown>;
  [key: string]: unknown;
}
export interface TunnelConfigBody {
  ingress: IngressRule[];
  originRequest?: Record<string, unknown>;
  'warp-routing'?: { enabled: boolean; [key: string]: unknown };
  [key: string]: unknown;
}
export interface TunnelConfig {
  tunnelId: string;
  version: number | null;
  source: string | null;
  createdAt: string | null;
  config: TunnelConfigBody;
}
export interface TunnelConfigUpdate {
  before: TunnelConfig;
  after: TunnelConfig;
  preWriteAuditId: string;
}
/** Marker the server puts in place of `user:password@` in tunnel service URLs. */
export const URL_CREDENTIALS_REDACTED = '[REDACTED]';

export type EmailMatcher = { type: 'all' } | { type: 'literal'; field: 'to'; value: string };
export type EmailAction =
  | { type: 'forward'; value: string[] }
  | { type: 'worker'; value: [string] }
  | { type: 'drop' };
export interface EmailRuleInput {
  name?: string;
  enabled?: boolean;
  priority?: number;
  matchers: EmailMatcher[];
  actions: EmailAction[];
}
export interface EmailRule {
  id: string;
  name: string | null;
  enabled: boolean | null;
  priority: number | null;
  matchers: Array<{ type: string | null; field: string | null; value: string | null }>;
  actions: Array<{ type: string | null; value: string[] }>;
}
export interface EmailRouting {
  settings: {
    id: string | null;
    name: string | null;
    enabled: boolean | null;
    status: string | null;
    skipWizard: boolean | null;
    created: string | null;
    modified: string | null;
  };
  rules: EmailRule[];
}
export interface EmailAddress {
  id: string;
  email: string;
  verified: string | null;
  created: string | null;
  modified: string | null;
}

export const networkApi = {
  tunnels: (accountId: string, signal?: AbortSignal) =>
    api<{ tunnels: Tunnel[] }>(accountPath(accountId, '/tunnels'), { signal }),
  tunnelConfig: (accountId: string, tunnelId: string, signal?: AbortSignal) =>
    api<TunnelConfig>(endpoint(accountPath(accountId, '/tunnels'), tunnelId) + '/config', { signal }),
  updateTunnelConfig: (accountId: string, tunnelId: string, config: TunnelConfigBody) =>
    api<TunnelConfigUpdate>(endpoint(accountPath(accountId, '/tunnels'), tunnelId) + '/config', { method: 'PUT', body: { config } }),
  emailAddresses: (accountId: string, signal?: AbortSignal) =>
    api<{ addresses: EmailAddress[] }>(accountPath(accountId, '/email-routing/addresses'), { signal }),
  emailRouting: (zoneId: string, signal?: AbortSignal) =>
    api<EmailRouting>(zonePath(zoneId, '/email-routing'), { signal }),
  createEmailRule: (zoneId: string, input: EmailRuleInput) =>
    api<{ rule: EmailRule }>(zonePath(zoneId, '/email-routing/rules'), { method: 'POST', body: input }),
  updateEmailRule: (zoneId: string, ruleId: string, input: EmailRuleInput) =>
    api<{ rule: EmailRule }>(endpoint(zonePath(zoneId, '/email-routing/rules'), ruleId), { method: 'PUT', body: input }),
  deleteEmailRule: (zoneId: string, ruleId: string) =>
    api<{ id: string; deleted: true }>(endpoint(zonePath(zoneId, '/email-routing/rules'), ruleId), { method: 'DELETE' }),
};

// ---------------------------------------------------------------------------------------
// Drift detection — /api/drift/monitors; Terraform export — /api/zones/:zoneId/terraform
// ---------------------------------------------------------------------------------------

export type DriftRunStatus = 'clean' | 'drifted' | 'error';
export type DriftStatus = DriftRunStatus | 'never';
export interface DriftMonitor {
  id: string;
  name: string;
  blueprintId: string;
  cfZoneId: string;
  intervalMinutes: number;
  enabled: boolean;
  alertOnDrift: boolean;
  lastCheckedAt: number | null;
  lastStatus: DriftStatus;
  lastDriftCount: number;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface DriftDiff {
  target: string;
  expected: unknown;
  actual: unknown;
}
export interface DriftRun {
  id: string;
  monitorId: string;
  cfZoneId: string;
  status: DriftRunStatus;
  driftCount: number;
  diff: DriftDiff[];
  errorMessage: string | null;
  notified: boolean;
  createdAt: number;
}
export interface DriftMonitorInput {
  name: string;
  blueprintId: string;
  cfZoneId: string;
  intervalMinutes?: number;
  enabled?: boolean;
  alertOnDrift?: boolean;
}
export type DriftMonitorPatch = Partial<Omit<DriftMonitorInput, 'cfZoneId'>>;
export interface DriftReconcileResult {
  applied: ApplyTweakResult[];
  errors: Array<{ target: string; error: string }>;
  run: DriftRun;
}

export const TERRAFORM_SECTIONS = ['dns', 'settings', 'bot_management', 'rulesets'] as const;
export type TerraformSection = (typeof TERRAFORM_SECTIONS)[number];
export interface TerraformExport {
  hcl: string;
  resourceCount: number;
  sections: TerraformSection[];
  generatedAt: number;
}

export const driftApi = {
  monitors: (signal?: AbortSignal) => api<{ monitors: DriftMonitor[] }>('/drift/monitors', { signal }),
  create: (input: DriftMonitorInput) => api<{ monitor: DriftMonitor }>('/drift/monitors', { method: 'POST', body: input }),
  update: (id: string, patch: DriftMonitorPatch) =>
    api<{ monitor: DriftMonitor }>(endpoint('/drift/monitors', id), { method: 'PATCH', body: patch }),
  remove: (id: string) => api(endpoint('/drift/monitors', id), { method: 'DELETE' }),
  check: (id: string) => api<{ run: DriftRun }>(endpoint('/drift/monitors', id) + '/check', { method: 'POST' }),
  reconcile: (id: string) => api<DriftReconcileResult>(endpoint('/drift/monitors', id) + '/reconcile', { method: 'POST' }),
  runs: (id: string, params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    api<{ runs: DriftRun[] }>(endpoint('/drift/monitors', id) + '/runs' + qs(params), { signal }),
};

export const terraformApi = {
  export: (zoneId: string, include: readonly TerraformSection[], signal?: AbortSignal) =>
    api<TerraformExport>(zonePath(zoneId, '/terraform') + qs({ include: include.join(',') }), { signal }),
};
