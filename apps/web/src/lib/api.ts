import { QueryClient, queryOptions } from '@tanstack/react-query';
import type { Capability, CfAuthType, ScopeType } from '@flarehub/shared';
import { createCacheOverlay } from './cache-overlay';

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
  /** Set in this tab only, after a deliberate sign-out. */
  signedOut?: boolean;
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
  lastError?: string | null;
  expiresAt?: number | null;
  accountCount?: number;
  zoneCount?: number;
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

/** Pending optimistic changes and deletes inside their undo window, drawn over the cached server data. */
export const cacheOverlay = createCacheOverlay(queryClient);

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

/**
 * Ends the session in this tab. `signedOut` tells a deliberate sign-out from a session that ran out: only the
 * latter leads back to the page after the next sign-in.
 */
export function clearSession(signedOut = false) {
  void queryClient.cancelQueries({ queryKey: authKey });
  queryClient.setQueryData<AuthStatus>(authKey, { authenticated: false, needsBootstrap: false, signedOut });
  clearPrivateData();
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Return the response body as text instead of parsing JSON. */
  text?: boolean;
}

/**
 * Request-wide switches. `keepalive` lets requests outlive the page; it is raised only while deferred
 * deletes are flushed on page close (see lib/undo).
 */
export const transport = { keepalive: false };

export async function api<T = void>(path: string, { method = 'GET', body, signal, text }: RequestOptions = {}): Promise<T> {
  const response = await fetch('/api' + path, {
    method,
    signal,
    keepalive: transport.keepalive || undefined,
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
    // A 401 with one of these codes means the session is gone; other 401s (a wrong password) leave it alone.
    const sessionError = ['unauthenticated', 'session_expired', 'user_disabled'].includes(error?.code);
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

/** Live zone details from Cloudflare (name servers, activation, plan). */
export interface ZoneDetails {
  cfZoneId: string;
  name: string;
  status: string;
  paused: boolean;
  type: string;
  nameServers: string[];
  originalNameServers: string[];
  originalRegistrar: string | null;
  originalDnsHost: string | null;
  activatedOn: string | null;
  createdOn: string | null;
  developmentMode: number;
  verificationKey: string | null;
  plan: { id: string | null; name: string | null };
  account: { id: string | null; name: string | null };
}

export const zoneAdminApi = {
  create: (accountId: string, input: { name: string; type: 'full' | 'partial' | 'secondary' }) =>
    api<{ zone: ZoneDetails }>(endpoint('/accounts', accountId) + '/zones', { method: 'POST', body: input }),
  details: (zoneId: string, signal?: AbortSignal) => api<{ zone: ZoneDetails }>(zonePath(zoneId, '/details'), { signal }),
  setPaused: (zoneId: string, paused: boolean) =>
    api<{ zone: ZoneDetails }>(zonePath(zoneId), { method: 'PATCH', body: { paused } }),
  activationCheck: (zoneId: string) => api<{ ok: true }>(zonePath(zoneId, '/activation-check'), { method: 'PUT' }),
  remove: (zoneId: string, name: string) =>
    api<{ ok: true }>(zonePath(zoneId) + '?' + new URLSearchParams({ confirm: name }), { method: 'DELETE' }),
};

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

/** How a scanned record fits the zone: new, already there, or refused if added (a CNAME clash). */
export type ScanFit = 'new' | 'exists' | 'conflict';
export interface ScannedRecord extends DnsRecord {
  fit: ScanFit;
  clash?: { id: string; type: string; name: string; content: string };
}
export interface DnsScanList {
  zone: { name: string; plan: string };
  records: ScannedRecord[];
}
export interface DnsScanReview {
  accepted: DnsRecord[];
  rejected: string[];
  snapshotId: string | null;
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
  /** How much of the caller's DNS the search covered: zones in the local index, syncing, failed. */
  coverage: DnsIndexCoverage;
  note: string;
}
export interface DnsIndexCoverage {
  zones: number;
  indexed: number;
  syncing: number;
  failed: Array<{ cfZoneId: string; zoneName: string; error: string }>;
  oldestSyncAt: number | null;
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
  scanList: (zoneId: string, signal?: AbortSignal) => api<DnsScanList>(zonePath(zoneId, '/dns/scan'), { signal }),
  scanStart: (zoneId: string) => api<{ triggered: boolean }>(zonePath(zoneId, '/dns/scan'), { method: 'POST' }),
  scanReview: (zoneId: string, input: { accept: string[]; reject: string[] }) =>
    api<DnsScanReview>(zonePath(zoneId, '/dns/scan/review'), { method: 'POST', body: input }),
  reverseSearch: (params: { q: string; mode?: MatchMode; types?: string[]; limit?: number; refresh?: boolean }, signal?: AbortSignal) =>
    api<ReverseSearchResult>('/dns/reverse-search' + qs({
      q: params.q, mode: params.mode, types: params.types?.join(','), limit: params.limit, refresh: params.refresh || undefined,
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
  /** Authenticated Origin Pulls with Cloudflare's certificate, zone-wide. */
  originPulls: OnOff | null;
  /** `null` when the zone has no Advanced Certificate Manager. */
  totalTls: { enabled: boolean; certificateAuthority: string } | null;
}
export interface SslPatch {
  originPulls?: OnOff;
  totalTls?: { enabled: boolean; certificateAuthority?: CertificateAuthority };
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

// Edge certificates — /api/zones/:zoneId/certificates
export type CertificateAuthority = 'google' | 'lets_encrypt' | 'ssl_com';
export type CertificateValidationMethod = 'txt' | 'http' | 'email';
export interface CertificateValidationRecord {
  txtName: string | null;
  txtValue: string | null;
  httpUrl: string | null;
  httpBody: string | null;
  emails: string[];
}
export interface CertificatePack {
  id: string;
  /** `universal`, `advanced`, or one of Cloudflare's legacy and custom pack types. */
  type: string;
  hosts: string[];
  status: string;
  certificateAuthority: string | null;
  validationMethod: string | null;
  validityDays: number | null;
  issuer: string | null;
  signature: string | null;
  expiresOn: string | null;
  createdOn: string | null;
  validationRecords: CertificateValidationRecord[];
  validationErrors: string[];
  deletable: boolean;
}
export interface CertificateOrder {
  hosts: string[];
  certificateAuthority: CertificateAuthority;
  validationMethod: CertificateValidationMethod;
  validityDays: 14 | 30 | 90 | 365;
}

export const certificatesApi = {
  list: (zoneId: string, signal?: AbortSignal) =>
    api<{ zone: { name: string; plan: PlanId }; packs: CertificatePack[]; quota: { allocated: number; used: number } | null }>(zonePath(zoneId, '/certificates'), { signal }),
  order: (zoneId: string, order: CertificateOrder) =>
    api<{ pack: CertificatePack }>(zonePath(zoneId, '/certificates/packs'), { method: 'POST', body: order }),
  revalidate: (zoneId: string, packId: string) =>
    api<{ pack: CertificatePack }>(zonePath(zoneId, `/certificates/packs/${encodeURIComponent(packId)}/revalidate`), { method: 'POST', body: {} }),
  /** The caller has already asked the user; the server refuses a delete that does not say so. */
  remove: (zoneId: string, packId: string) =>
    api<{ ok: true }>(zonePath(zoneId, `/certificates/packs/${encodeURIComponent(packId)}`) + '?confirm=true', { method: 'DELETE' }),
};

// Custom certificates and Keyless SSL — /api/zones/:zoneId/custom-certificates
export type BundleMethod = 'ubiquitous' | 'optimal' | 'force';
export type GeoRestriction = 'us' | 'eu' | 'highest_security';
export interface CustomCertificate {
  id: string;
  hosts: string[];
  issuer: string | null;
  signature: string | null;
  /** `active`, `pending`, `initializing`, `expired` or `deleted`. */
  status: string;
  bundleMethod: BundleMethod | null;
  geoRestriction: GeoRestriction | null;
  priority: number | null;
  expiresOn: string | null;
  uploadedOn: string | null;
  keylessServer: string | null;
}
export interface KeylessServer {
  id: string;
  name: string;
  host: string | null;
  port: number | null;
  status: string | null;
  enabled: boolean;
  tunnel: { privateIp: string; vnetId: string | null } | null;
}
export interface CustomCertificateList {
  zone: { name: string; plan: PlanId };
  /** Whether the zone's plan has custom certificates at all (Business and Enterprise). */
  available: boolean;
  /** How many the zone may hold; null when Cloudflare did not say. */
  quota: number | null;
  /** In the order Cloudflare uses them: priority 1 first. */
  certificates: CustomCertificate[];
  keyless: KeylessServer[];
}
export interface CustomCertificateUpload {
  certificate: string;
  privateKey: string;
  bundleMethod: BundleMethod;
  type: 'sni_custom' | 'legacy_custom';
  geoRestriction?: GeoRestriction;
}
/** A new pair, or only a new bundle method. */
export type CustomCertificateReplace = { certificate: string; privateKey: string; bundleMethod?: BundleMethod } | { bundleMethod: BundleMethod };

export const customCertificatesApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<CustomCertificateList>(zonePath(zoneId, '/custom-certificates'), { signal }),
  upload: (zoneId: string, input: CustomCertificateUpload) =>
    api<{ certificate: CustomCertificate }>(zonePath(zoneId, '/custom-certificates'), { method: 'POST', body: input }),
  replace: (zoneId: string, certificateId: string, input: CustomCertificateReplace) =>
    api<{ certificate: CustomCertificate }>(zonePath(zoneId, `/custom-certificates/${encodeURIComponent(certificateId)}`), { method: 'PATCH', body: input }),
  /** `order` lists every certificate id, the one to use first at the start. */
  prioritize: (zoneId: string, order: string[]) =>
    api<{ certificates: CustomCertificate[] }>(zonePath(zoneId, '/custom-certificates/priority'), { method: 'PUT', body: { order } }),
  /** The caller has already asked the user; the server refuses a delete that does not say so. */
  remove: (zoneId: string, certificateId: string) =>
    api<{ ok: true }>(zonePath(zoneId, `/custom-certificates/${encodeURIComponent(certificateId)}`) + '?confirm=true', { method: 'DELETE' }),
};

// Authenticated Origin Pulls with the zone's own certificates — /api/zones/:zoneId/origin-pulls
export interface ClientAuthCertificate {
  id: string;
  issuer: string | null;
  serialNumber: string | null;
  signature: string | null;
  /** `initializing`, `pending_deployment`, `active`, `pending_deletion`, or one of the `*_timed_out` states. */
  status: string;
  expiresOn: string | null;
  uploadedOn: string | null;
}
export interface OriginPullHostname {
  hostname: string;
  certificateId: string | null;
  enabled: boolean | null;
  status: string | null;
  updatedAt: string | null;
}
export interface OriginPullsState {
  zone: { name: string };
  /** Cloudflare's own certificate for every request (the `tls_client_auth` setting); null when unreadable. */
  global: OnOff | null;
  /** The zone's own certificate for every request; null when unreadable. */
  zoneLevel: { enabled: boolean | null };
  zoneCertificates: ClientAuthCertificate[];
  hostnameCertificates: ClientAuthCertificate[];
  associations: OriginPullHostname[];
}
export interface CertificatePair { certificate: string; privateKey: string }
/** `enabled: null` removes the hostname. */
export interface OriginPullHostnameChange { hostname: string; certificateId: string; enabled: boolean | null }

export const originPullsApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<OriginPullsState>(zonePath(zoneId, '/origin-pulls'), { signal }),
  /** Switching off has been confirmed by the caller. */
  setZoneLevel: (zoneId: string, enabled: boolean) =>
    api<{ zoneLevel: { enabled: boolean } }>(zonePath(zoneId, '/origin-pulls/zone-level') + (enabled ? '' : '?confirm=true'), { method: 'PUT', body: { enabled } }),
  uploadZoneCertificate: (zoneId: string, pair: CertificatePair) =>
    api<{ certificate: ClientAuthCertificate }>(zonePath(zoneId, '/origin-pulls/zone-certificates'), { method: 'POST', body: pair }),
  removeZoneCertificate: (zoneId: string, certificateId: string) =>
    api<{ ok: true }>(zonePath(zoneId, `/origin-pulls/zone-certificates/${encodeURIComponent(certificateId)}`) + '?confirm=true', { method: 'DELETE' }),
  uploadHostnameCertificate: (zoneId: string, pair: CertificatePair) =>
    api<{ certificate: ClientAuthCertificate }>(zonePath(zoneId, '/origin-pulls/hostname-certificates'), { method: 'POST', body: pair }),
  removeHostnameCertificate: (zoneId: string, certificateId: string) =>
    api<{ ok: true }>(zonePath(zoneId, `/origin-pulls/hostname-certificates/${encodeURIComponent(certificateId)}`) + '?confirm=true', { method: 'DELETE' }),
  /** Anything that stops a hostname presenting its certificate has been confirmed by the caller. */
  setHostnames: (zoneId: string, config: OriginPullHostnameChange[]) =>
    api<{ associations: OriginPullHostname[] }>(zonePath(zoneId, '/origin-pulls/hostnames') + (config.some((entry) => entry.enabled !== true) ? '?confirm=true' : ''), {
      method: 'PUT', body: { config },
    }),
};

// mTLS client certificates — /api/zones/:zoneId/client-certificates
export interface ClientCertificate {
  id: string;
  commonName: string | null;
  organization: string | null;
  certificateAuthority: string | null;
  /** `active`, `pending_revocation`, `pending_reactivation` or `revoked`. */
  status: string;
  issuedOn: string | null;
  expiresOn: string | null;
  validityDays: number | null;
  serialNumber: string | null;
  fingerprintSha256: string | null;
  pem: string | null;
}
export interface ClientCertificateList {
  zone: { name: string; plan: PlanId };
  certificates: ClientCertificate[];
  /** Hostnames on which Cloudflare asks for a client certificate; null when Cloudflare would not say. */
  hostnames: string[] | null;
}
export type ClientCertificateInput =
  | { commonName: string; keyType: 'rsa' | 'ecc'; validityDays: number }
  | { csr: string; validityDays: number };
/** `privateKey` is set only when FlareHub made the key; it is shown once and kept nowhere. */
export interface IssuedClientCertificate { certificate: ClientCertificate; privateKey: string | null }

export const clientCertificatesApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<ClientCertificateList>(zonePath(zoneId, '/client-certificates'), { signal }),
  create: (zoneId: string, input: ClientCertificateInput) =>
    api<IssuedClientCertificate>(zonePath(zoneId, '/client-certificates'), { method: 'POST', body: input }),
  /** The caller has already asked the user. */
  revoke: (zoneId: string, certificateId: string) =>
    api<{ certificate: ClientCertificate }>(zonePath(zoneId, `/client-certificates/${encodeURIComponent(certificateId)}`) + '?confirm=true', { method: 'DELETE' }),
  reactivate: (zoneId: string, certificateId: string) =>
    api<{ certificate: ClientCertificate }>(zonePath(zoneId, `/client-certificates/${encodeURIComponent(certificateId)}/reactivate`), { method: 'POST', body: {} }),
  /** Replaces the whole set; taking hostnames away has been confirmed by the caller. */
  setHostnames: (zoneId: string, hostnames: string[], confirmed: boolean) =>
    api<{ hostnames: string[] }>(zonePath(zoneId, '/client-certificates/hostnames') + (confirmed ? '?confirm=true' : ''), { method: 'PUT', body: { hostnames } }),
};

// Origin CA certificates — /api/zones/:zoneId/origin-certificates
export interface OriginCertificate {
  id: string;
  hostnames: string[];
  expiresOn: string | null;
  /** `rsa`, `ecc`, or Cloudflare's own name for anything else (keyless). */
  keyType: string | null;
  validityDays: number | null;
}
export interface OriginCertificateInput {
  hostnames: string[];
  keyType: 'rsa' | 'ecc';
  validityDays: number;
}
/** What issuing returns, once: the certificate and the private key made for it. Neither is stored by FlareHub. */
export interface IssuedOriginCertificate {
  certificate: OriginCertificate;
  pem: string;
  privateKey: string;
}

export const originCaApi = {
  list: (zoneId: string, signal?: AbortSignal) =>
    api<{ zone: { name: string }; certificates: OriginCertificate[] }>(zonePath(zoneId, '/origin-certificates'), { signal }),
  create: (zoneId: string, input: OriginCertificateInput) =>
    api<IssuedOriginCertificate>(zonePath(zoneId, '/origin-certificates'), { method: 'POST', body: input }),
  revoke: (zoneId: string, certificateId: string) =>
    api<{ ok: true }>(zonePath(zoneId, `/origin-certificates/${encodeURIComponent(certificateId)}`) + '?confirm=true', { method: 'DELETE' }),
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
  dnssec_multi_signer?: boolean;
  dnssec_presigned?: boolean;
  dnssec_use_nsec3?: boolean;
}

/** Accepts `{ dnssec }`, `{ result }` or the bare Cloudflare object. */
function unwrapDnssec(value: unknown): DnssecState {
  const record = (value ?? {}) as Record<string, unknown>;
  const inner = (record.dnssec ?? record.result ?? record) as DnssecState;
  return { ...inner, status: inner.status ?? 'disabled' };
}

export interface DnssecPatch {
  status?: 'active' | 'disabled';
  dnssec_multi_signer?: boolean;
  dnssec_presigned?: boolean;
  dnssec_use_nsec3?: boolean;
}

export const dnssecApi = {
  get: (zoneId: string, signal?: AbortSignal) =>
    api<unknown>(zonePath(zoneId, '/dnssec'), { signal }).then(unwrapDnssec),
  update: (zoneId: string, patch: DnssecPatch) =>
    api<unknown>(zonePath(zoneId, '/dnssec'), { method: 'PATCH', body: patch }).then(unwrapDnssec),
};

export type NameserverType = 'cloudflare.standard' | 'cloudflare.advanced' | 'custom.account' | 'custom.zone';

export interface SoaRecord {
  mname: string | null;
  rname: string | null;
  refresh: number | null;
  retry: number | null;
  expire: number | null;
  minTtl: number | null;
  ttl: number | null;
}

export interface DnsSettings {
  flattenAllCnames: boolean;
  multiProvider: boolean;
  nsTtl: number;
  secondaryOverrides: boolean;
  foundationDns: boolean;
  zoneMode: string;
  nameservers: { type: NameserverType | string; nsSet: number | null };
  soa: SoaRecord;
}

export interface CustomNameserver {
  name: string;
  set: number;
  status: string | null;
  /** A / AAAA addresses to register as glue records at the registrar. */
  addresses: string[];
}

export interface DnsSettingsView {
  zone: { name: string; plan: PlanId; type: string; accountId: string };
  /** DNS write access on the zone's account: custom nameservers belong to the account. */
  canManageNameservers: boolean;
  settings: DnsSettings;
  nameServers: string[];
  vanityNameServers: string[];
  /** Account custom nameservers; null when the token cannot read them. */
  customNameservers: CustomNameserver[] | null;
}

export interface TransferPeer {
  id: string;
  name: string | null;
  ip: string | null;
  port: number | null;
  ixfr: boolean;
  /** The TSIG key by name and algorithm; its secret is never sent. */
  tsig: { name: string | null; algorithm: string | null } | null;
}

/** Secondary DNS zone transfers; a direction that is not set up is null. */
export interface ZoneTransfers {
  incoming: {
    peers: TransferPeer[];
    autoRefreshSeconds: number | null;
    soaSerial: number | null;
    checkedAt: string | null;
    modifiedAt: string | null;
  } | null;
  outgoing: {
    peers: TransferPeer[];
    status: string | null;
    soaSerial: number | null;
    checkedAt: string | null;
    lastTransferredAt: string | null;
  } | null;
  /** Part of it could not be read with this API token. */
  denied: boolean;
}

export interface DnsSettingsPatch {
  flattenAllCnames?: boolean;
  multiProvider?: boolean;
  secondaryOverrides?: boolean;
  nsTtl?: number;
  soa?: Partial<SoaRecord>;
  nameservers?: { type: NameserverType; nsSet?: number };
}

export const dnsSettingsApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<DnsSettingsView>(zonePath(zoneId, '/dns-settings'), { signal }),
  update: (zoneId: string, patch: DnsSettingsPatch, confirmed = false) =>
    api<{ settings: DnsSettings; changed: boolean }>(zonePath(zoneId, '/dns-settings' + (confirmed ? '?confirm=true' : '')), { method: 'PATCH', body: patch }),
  transfers: (zoneId: string, signal?: AbortSignal) => api<ZoneTransfers>(zonePath(zoneId, '/dns-settings/transfers'), { signal }),
};

const customNsPath = (accountId: string) => endpoint('/accounts', accountId) + '/dns/custom-nameservers';

export const customNameserversApi = {
  create: (accountId: string, input: { name: string; set: number }) =>
    api<{ nameserver: CustomNameserver }>(customNsPath(accountId), { method: 'POST', body: input }),
  remove: (accountId: string, name: string) =>
    api<{ deleted: string }>(endpoint(customNsPath(accountId), name), { method: 'DELETE' }),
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
export type BulkJobStatus = 'queued' | 'running' | 'completed' | 'completed_with_errors' | 'failed' | 'interrupted';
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
// V2 API (notifications, drift detection & Terraform export)
// =======================================================================================

export const DRIFT_EVENT = 'drift.detected';
export const CREDENTIAL_EVENT = 'credential.attention';
export const NOTIFICATION_EVENTS = [APPROVAL_EVENT, DRIFT_EVENT, CREDENTIAL_EVENT] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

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
