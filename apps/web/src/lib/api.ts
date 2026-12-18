import { pollUnlessLive } from './live-state';
import { QueryClient, queryOptions } from '@tanstack/react-query';
import type {
  AccountView, ApplyTweakInput, ApplyTweakResult, ApprovalStatus, ApprovalView, AuthStatusView, BindImUserInput, Blueprint,
  BlueprintApplyQueued, BlueprintDryRun, BlueprintInput, BlueprintTweakTarget, BlueprintValue, BulkJobDetail, BulkJobStatus,
  ChannelInput, ChannelPatch, ChannelType, CreatedMcpToken, CreateDriftMonitorInput, CreateMcpTokenInput, CredentialView,
  DriftMonitorView, DriftReconcileResult, DriftRunStatus, DriftRunView, DriftStatus, HttpMethod, ImBindingView, ImPlatform,
  InAppNotificationView, McpGrant, McpTokenView, NotificationChannelView, NotificationEvent, OnOff, OpenApiExecuteInput,
  OpenApiExecuteResult, OpenApiMeta, OpenApiParameter, OpenApiSearchResponse, OpenApiSyncResult, OperationDetail, OperationSummary,
  PlanTier as PlanId, PrincipalView, RiskLevel, RollbackResult, SnapshotDiff, SnapshotList, SnapshotWithRollback, TerraformExport,
  TerraformSection, TweakAudit, TweaksResponse, TweakValue, UpdateDriftMonitorInput, UserBindingView, ZoneRef, ZoneView,
} from '@flarehub/shared';
import { createCacheOverlay } from './cache-overlay';

/** A role granted at a scope, as the user list and the principal carry it. */
export type Binding = Pick<UserBindingView, 'roleId' | 'scopeType' | 'scopeId'>;

/**
 * The sign-in state. After a sign-out this tab keeps only what the sign-in page needs (see clearSession), and a
 * server that predates single sign-on sends no `sso`.
 */
export type AuthStatus = Omit<AuthStatusView, 'setupTokenRequired' | 'sso'> & Partial<Pick<AuthStatusView, 'setupTokenRequired' | 'sso'>> & {
  /** Set in this tab only, after a deliberate sign-out. */
  signedOut?: boolean;
};

export type {
  AccountView as Account, AssetSearchHit as AssetMatch, CredentialView as Credential, PasskeyView as Passkey, PrincipalView as Principal,
  RoleView as Role, UserView as User, ZoneView as Zone,
} from '@flarehub/shared';

export type { AuditActor, AuditEntry, AuditPage } from '@flarehub/shared';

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
  // The sign-in methods do not change with the session: the sign-in page shows them at once.
  const sso = queryClient.getQueryData<AuthStatus>(authKey)?.sso;
  queryClient.setQueryData<AuthStatus>(authKey, { authenticated: false, needsBootstrap: false, signedOut, sso });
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
    const status: AuthStatus = await api<AuthStatusView>('/auth/status', { signal });
    if (status.authenticated && !status.user) {
      status.user = (await api<{ user: PrincipalView }>('/auth/me', { signal })).user;
    }
    const previous = queryClient.getQueryData<AuthStatus>(authKey);
    if (previous?.authenticated && previous.user?.userId !== status.user?.userId) clearPrivateData();
    return status;
  },
});

export const accountsQuery = queryOptions({
  queryKey: ['assets', 'accounts'],
  queryFn: ({ signal }) => api<{ accounts: AccountView[] }>('/assets/accounts', { signal }),
});

export const zonesQuery = queryOptions({
  queryKey: ['assets', 'zones'],
  queryFn: ({ signal }) => api<{ zones: ZoneView[] }>('/assets/zones', { signal }),
});

export const credentialsQuery = queryOptions({
  queryKey: ['credentials', 'list'],
  queryFn: ({ signal }) => api<{ credentials: CredentialView[] }>('/credentials', { signal }),
});

export function endpoint(path: string, id: string) {
  return path + '/' + encodeURIComponent(id);
}

export function refreshAssets() {
  return queryClient.invalidateQueries({ queryKey: ['assets'] });
}

// =======================================================================================
// V1 workbench API (PR #3 MCP/approvals/notifications, PR #4 zone workbench & engines)
// =======================================================================================

export type { OnOff, PlanId, RiskLevel, ZoneRef };

function zonePath(zoneId: string, suffix = '') {
  return endpoint('/zones', zoneId) + suffix;
}

export const zoneAdminApi = {
  create: (accountId: string, input: CreateZoneInput) =>
    api<{ zone: ZoneDetails }>(endpoint('/accounts', accountId) + '/zones', { method: 'POST', body: input }),
  details: (zoneId: string, signal?: AbortSignal) => api<{ zone: ZoneDetails }>(zonePath(zoneId, '/details'), { signal }),
  setPaused: (zoneId: string, paused: boolean) =>
    api<{ zone: ZoneDetails }>(zonePath(zoneId), { method: 'PATCH', body: { paused } }),
  activationCheck: (zoneId: string) => api<{ ok: true }>(zonePath(zoneId, '/activation-check'), { method: 'PUT' }),
  remove: (zoneId: string, name: string) =>
    api<{ ok: true }>(zonePath(zoneId) + '?' + new URLSearchParams({ confirm: name }), { method: 'DELETE' }),
};

export function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? '?' + text : '';
}

import type {
  AnalyticsRange, ArchivePolicy, ArchivePolicyInput, ArchivePullResult, CacheSettings, CacheSettingsPatch, CertificateOrder, CertificatePack,
  CertificatePackList, CertificatePair, ClientAuthCertificate, ClientCertificate, ClientCertificateInput, ClientCertificateList,
  CreateZoneInput, CustomCertificate, CustomCertificateList, CustomCertificateReplace, CustomCertificateUpload, CustomNameserver,
  CustomNameserverInput, DnsBatchInput, DnsBatchResponse, DnsBulkReplaceExecuteInput, DnsBulkReplaceExecution, DnsBulkReplaceInput, DnsBulkReplacePreview,
  DnsDeleteResult, DnsImportInput, DnsImportPreview, DnsImportResult, DnsJsonExport, DnsListResponse, DnsMatchMode, DnsRecordInput,
  DnsReverseSearchResult, DnsScanList, DnsScanReview, DnsScanReviewInput, DnsSettingsPatch, DnsSettingsUpdateResult,
  DnsSettingsView, DnssecPatch, DnssecState, DnsWriteResult, IssuedClientCertificate, IssuedOriginCertificate, OriginCertificateInput,
  OriginCertificateList, OriginPullHostname, OriginPullHostnameChange, OriginPullsState, PurgeCacheInput, PurgeCacheResult, SslPatch,
  SslState, ZoneAnalytics, ZoneDetails, ZoneFieldResult, ZoneSettingApplyResult, ZoneSettingsList, ZoneTransfers,
} from '@flarehub/shared';

export type {
  AnalyticsRange, ArchivePolicy, BundleMethod, CacheSettingsPatch, CertificateAuthority, CertificateOrder, CertificatePack, CertificatePair,
  CertificateValidationMethod, ClientAuthCertificate, ClientCertificate, ClientCertificateInput, ClientCertificateList, CustomCertificate,
  CustomCertificateList, CustomCertificateUpload, CustomNameserver, DnsBatchInput, DnsImportInput, DnsImportPreview, DnsIndexCoverage,
  DnsRecordInput, DnsScanList, DnsSettings, DnsSettingsPatch, DnsSettingsView, DnssecPatch, GeoRestriction, Granularity, Hsts, IssuedClientCertificate,
  IssuedOriginCertificate, NameserverType, OriginCertificate, OriginCertificateInput, OriginPullHostname, OriginPullHostnameChange,
  OriginPullsState, SoaRecord, SslMode, SslPatch, TlsVersion, TransferPeer, ZoneDetails, ZoneSettingState,
} from '@flarehub/shared';
export type {
  BulkItemStatus, DnsBulkReplaceExecution as BulkReplaceExecution, DnsBulkReplacePreview as BulkReplacePreview, DnsListResponse as DnsList, DnsMatchMode as MatchMode, DnsRecordView as DnsRecord,
  DnsReverseSearchResult as ReverseSearchResult, DnsScanFit as ScanFit, DnsScannedRecord as ScannedRecord, PurgeCacheInput as PurgeInput,
  /** Per-field result of SSL / cache settings writes. */
  ZoneFieldResult as FieldResult,
} from '@flarehub/shared';
export type DnsFormat = DnsImportInput['format'];

// ---------------------------------------------------------------------------------------
// DNS — /api/zones/:zoneId/dns, /api/dns
// ---------------------------------------------------------------------------------------


export const dnsApi = {
  list: (zoneId: string, opts: { refresh?: boolean; type?: string; q?: string } = {}, signal?: AbortSignal) =>
    api<DnsListResponse>(zonePath(zoneId, '/dns') + qs({ refresh: opts.refresh ? 'true' : undefined, type: opts.type, q: opts.q }), { signal }),
  create: (zoneId: string, record: DnsRecordInput) =>
    api<DnsWriteResult>(zonePath(zoneId, '/dns'), { method: 'POST', body: record }),
  update: (zoneId: string, recordId: string, patch: Partial<DnsRecordInput>) =>
    api<DnsWriteResult>(endpoint(zonePath(zoneId, '/dns'), recordId), { method: 'PATCH', body: patch }),
  remove: (zoneId: string, recordId: string) =>
    api<DnsDeleteResult>(endpoint(zonePath(zoneId, '/dns'), recordId), { method: 'DELETE' }),
  batch: (zoneId: string, input: DnsBatchInput) =>
    api<DnsBatchResponse>(zonePath(zoneId, '/dns/batch'), { method: 'POST', body: input }),
  exportBind: (zoneId: string) => api<string>(zonePath(zoneId, '/dns/export') + qs({ format: 'bind' }), { text: true }),
  exportJson: (zoneId: string) =>
    api<DnsJsonExport>(zonePath(zoneId, '/dns/export') + qs({ format: 'json' })),
  importPreview: (zoneId: string, input: DnsImportInput) =>
    api<DnsImportPreview>(zonePath(zoneId, '/dns/import/preview'), { method: 'POST', body: input }),
  importApply: (zoneId: string, input: DnsImportInput) =>
    api<DnsImportResult>(zonePath(zoneId, '/dns/import/apply'), { method: 'POST', body: input }),
  scanList: (zoneId: string, signal?: AbortSignal) => api<DnsScanList>(zonePath(zoneId, '/dns/scan'), { signal }),
  scanStart: (zoneId: string) => api<{ triggered: boolean }>(zonePath(zoneId, '/dns/scan'), { method: 'POST' }),
  scanReview: (zoneId: string, input: DnsScanReviewInput) =>
    api<DnsScanReview>(zonePath(zoneId, '/dns/scan/review'), { method: 'POST', body: input }),
  reverseSearch: (params: { q: string; mode?: DnsMatchMode; types?: string[]; limit?: number; refresh?: boolean }, signal?: AbortSignal) =>
    api<DnsReverseSearchResult>('/dns/reverse-search' + qs({
      q: params.q, mode: params.mode, types: params.types?.join(','), limit: params.limit, refresh: params.refresh || undefined,
    }), { signal }),
  bulkReplacePreview: (input: DnsBulkReplaceInput) =>
    api<DnsBulkReplacePreview>('/dns/bulk-replace/preview', { method: 'POST', body: input }),
  bulkReplaceExecute: (input: DnsBulkReplaceExecuteInput) =>
    api<DnsBulkReplaceExecution>('/dns/bulk-replace/execute', { method: 'POST', body: input }),
};

// ---------------------------------------------------------------------------------------
// SSL/TLS & Cache — /api/zones/:zoneId/ssl, /api/zones/:zoneId/cache
// ---------------------------------------------------------------------------------------

export const sslApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<SslState>(zonePath(zoneId, '/ssl'), { signal }),
  update: (zoneId: string, patch: SslPatch) =>
    api<{ results: ZoneFieldResult[] }>(zonePath(zoneId, '/ssl'), { method: 'PATCH', body: patch }),
};

// Edge certificates — /api/zones/:zoneId/certificates
export const certificatesApi = {
  list: (zoneId: string, signal?: AbortSignal) =>
    api<CertificatePackList>(zonePath(zoneId, '/certificates'), { signal }),
  order: (zoneId: string, order: CertificateOrder) =>
    api<{ pack: CertificatePack }>(zonePath(zoneId, '/certificates/packs'), { method: 'POST', body: order }),
  revalidate: (zoneId: string, packId: string) =>
    api<{ pack: CertificatePack }>(zonePath(zoneId, `/certificates/packs/${encodeURIComponent(packId)}/revalidate`), { method: 'POST', body: {} }),
  /** The caller has already asked the user; the server refuses a delete that does not say so. */
  remove: (zoneId: string, packId: string) =>
    api<{ ok: true }>(zonePath(zoneId, `/certificates/packs/${encodeURIComponent(packId)}`) + '?confirm=true', { method: 'DELETE' }),
};

// Custom certificates and Keyless SSL — /api/zones/:zoneId/custom-certificates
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
export const originCaApi = {
  list: (zoneId: string, signal?: AbortSignal) =>
    api<OriginCertificateList>(zonePath(zoneId, '/origin-certificates'), { signal }),
  create: (zoneId: string, input: OriginCertificateInput) =>
    api<IssuedOriginCertificate>(zonePath(zoneId, '/origin-certificates'), { method: 'POST', body: input }),
  revoke: (zoneId: string, certificateId: string) =>
    api<{ ok: true }>(zonePath(zoneId, `/origin-certificates/${encodeURIComponent(certificateId)}`) + '?confirm=true', { method: 'DELETE' }),
};

export const zoneSettingsApi = {
  list: (zoneId: string, signal?: AbortSignal) =>
    api<ZoneSettingsList>(zonePath(zoneId, '/settings'), { signal }),
  update: (zoneId: string, settingId: string, value: unknown) =>
    api<ZoneSettingApplyResult>(zonePath(zoneId, '/settings/' + encodeURIComponent(settingId)), { method: 'PATCH', body: { value } }),
};

export const cacheApi = {
  purge: (zoneId: string, input: PurgeCacheInput) =>
    api<PurgeCacheResult>(zonePath(zoneId, '/cache/purge'), { method: 'POST', body: input }),
  settings: (zoneId: string, signal?: AbortSignal) => api<CacheSettings>(zonePath(zoneId, '/cache/settings'), { signal }),
  updateSettings: (zoneId: string, patch: CacheSettingsPatch) =>
    api<{ results: ZoneFieldResult[] }>(zonePath(zoneId, '/cache/settings'), { method: 'PATCH', body: patch }),
};

// ---------------------------------------------------------------------------------------
// DNSSEC & IP Access Rules (PR #13)
// ---------------------------------------------------------------------------------------

/** Accepts `{ dnssec }`, `{ result }` or the bare Cloudflare object. */
function unwrapDnssec(value: unknown): DnssecState {
  const record = (value ?? {}) as Record<string, unknown>;
  const inner = (record.dnssec ?? record.result ?? record) as DnssecState;
  return { ...inner, status: inner.status ?? 'disabled' };
}

export const dnssecApi = {
  get: (zoneId: string, signal?: AbortSignal) =>
    api<unknown>(zonePath(zoneId, '/dnssec'), { signal }).then(unwrapDnssec),
  update: (zoneId: string, patch: DnssecPatch) =>
    api<unknown>(zonePath(zoneId, '/dnssec'), { method: 'PATCH', body: patch }).then(unwrapDnssec),
};

export const dnsSettingsApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<DnsSettingsView>(zonePath(zoneId, '/dns-settings'), { signal }),
  update: (zoneId: string, patch: DnsSettingsPatch, confirmed = false) =>
    api<DnsSettingsUpdateResult>(zonePath(zoneId, '/dns-settings' + (confirmed ? '?confirm=true' : '')), { method: 'PATCH', body: patch }),
  transfers: (zoneId: string, signal?: AbortSignal) => api<ZoneTransfers>(zonePath(zoneId, '/dns-settings/transfers'), { signal }),
};

const customNsPath = (accountId: string) => endpoint('/accounts', accountId) + '/dns/custom-nameservers';

export const customNameserversApi = {
  create: (accountId: string, input: CustomNameserverInput) =>
    api<{ nameserver: CustomNameserver }>(customNsPath(accountId), { method: 'POST', body: input }),
  remove: (accountId: string, name: string) =>
    api<{ deleted: string }>(endpoint(customNsPath(accountId), name), { method: 'DELETE' }),
};

// ---------------------------------------------------------------------------------------
// Analytics — /api/zones/:zoneId/analytics
// ---------------------------------------------------------------------------------------

export const analyticsApi = {
  get: (zoneId: string, range: AnalyticsRange, signal?: AbortSignal) =>
    api<ZoneAnalytics>(zonePath(zoneId, '/analytics') + qs({ range }), { signal }),
  policy: (zoneId: string, signal?: AbortSignal) =>
    api<{ policy: ArchivePolicy }>(zonePath(zoneId, '/analytics/archive-policy'), { signal }),
  setPolicy: (zoneId: string, patch: ArchivePolicyInput) =>
    api<{ policy: ArchivePolicy }>(zonePath(zoneId, '/analytics/archive-policy'), { method: 'PUT', body: patch }),
  archiveNow: (zoneId: string) =>
    api<ArchivePullResult>(zonePath(zoneId, '/analytics/archive-now'), { method: 'POST' }),
};

// ---------------------------------------------------------------------------------------
// Power Tweaks, Blueprints & Bulk jobs
// ---------------------------------------------------------------------------------------

export type {
  ApplyTweakResult, Blueprint, BlueprintInput, BlueprintTweakTarget, BlueprintDryRun, BlueprintValue, BulkJobStatus, TweakAudit,
  TweaksResponse, TweakValue,
};
export type { BlueprintDryRunItem as DryRunItem, BlueprintZoneDryRun as ZoneDryRun, BulkJobDetail as BulkJob, TweakAvailability as Availability } from '@flarehub/shared';

export const tweaksApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<TweaksResponse>(zonePath(zoneId, '/tweaks'), { signal }),
  apply: (zoneId: string, tweakId: string, input: ApplyTweakInput = {}) =>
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
    api<BlueprintApplyQueued>(endpoint('/blueprints', id) + '/apply', { method: 'POST', body: { zoneIds } }),
  job: (jobId: string, signal?: AbortSignal) => api<BulkJobDetail>(endpoint('/bulk-jobs', jobId), { signal }),
};

// ---------------------------------------------------------------------------------------
// Snapshots — /api/zones/:zoneId/snapshots, /api/snapshots/:id
// ---------------------------------------------------------------------------------------

export type { RollbackResult, SnapshotDiff };
export type { SnapshotDiffEntry as DiffEntry, SnapshotWithRollback as Snapshot } from '@flarehub/shared';

export const snapshotsApi = {
  list: (zoneId: string, limit = 100, signal?: AbortSignal) =>
    api<SnapshotList>(zonePath(zoneId, '/snapshots') + qs({ limit }), { signal }),
  get: (id: string, signal?: AbortSignal) => api<{ snapshot: SnapshotWithRollback }>(endpoint('/snapshots', id), { signal }),
  diff: (id: string, against = 'current', signal?: AbortSignal) =>
    api<SnapshotDiff>(endpoint('/snapshots', id) + '/diff' + qs({ against }), { signal }),
  rollback: (id: string) => api<RollbackResult>(endpoint('/snapshots', id) + '/rollback', { method: 'POST' }),
};

// ---------------------------------------------------------------------------------------
// OpenAPI engine — /api/openapi
// ---------------------------------------------------------------------------------------

export type { HttpMethod, OpenApiExecuteInput, OpenApiExecuteResult, OpenApiMeta, OpenApiParameter, OperationDetail, OperationSummary };
export type { OpenApiSearchResponse as OpenApiSearch } from '@flarehub/shared';

export const openapiApi = {
  meta: (signal?: AbortSignal) => api<OpenApiMeta>('/openapi/meta', { signal }),
  search: (params: { q?: string; tag?: string; category?: string; method?: string; limit?: number; offset?: number }, signal?: AbortSignal) =>
    api<OpenApiSearchResponse>('/openapi/search' + qs(params), { signal }),
  operation: (operationId: string, signal?: AbortSignal) =>
    api<{ operation: OperationDetail }>(endpoint('/openapi/operations', operationId), { signal }),
  sync: () => api<OpenApiSyncResult>('/openapi/sync', { method: 'POST' }),
  execute: (input: OpenApiExecuteInput) => api<OpenApiExecuteResult>('/openapi/execute', { method: 'POST', body: input }),
};

// ---------------------------------------------------------------------------------------
// MCP tokens, approvals & notifications
// ---------------------------------------------------------------------------------------

export { APPROVAL_EVENT, CHANNEL_TYPES, CREDENTIAL_EVENT, DRIFT_EVENT, IM_PLATFORMS, NOTIFICATION_EVENTS, REGISTRAR_EVENT } from '@flarehub/shared';
export type { ApprovalStatus, ChannelInput, ChannelType, CreateMcpTokenInput, ImPlatform, McpGrant, NotificationEvent };
export type {
  ApprovalView as Approval, ImBindingView as ImBinding, InAppNotificationView as InAppNotification, McpTokenView as McpToken,
  NotificationChannelView as NotificationChannel,
} from '@flarehub/shared';

/** The signed-in user's MCP tokens (the MCP page lists them, a password change revokes them). */
export const mcpTokensKey = ['mcp', 'tokens'] as const;

export const mcpApi = {
  tokens: (signal?: AbortSignal) => api<{ tokens: McpTokenView[] }>('/mcp/tokens', { signal }),
  createToken: (input: CreateMcpTokenInput) => api<CreatedMcpToken>('/mcp/tokens', { method: 'POST', body: input }),
  revokeToken: (id: string) => api(endpoint('/mcp/tokens', id), { method: 'DELETE' }),
  approvals: (params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    api<{ approvals: ApprovalView[] }>('/approvals' + qs(params), { signal }),
  approval: (id: string, signal?: AbortSignal) => api<ApprovalView>(endpoint('/approvals', id), { signal }),
  approve: (id: string) => api<ApprovalView>(endpoint('/approvals', id) + '/approve', { method: 'POST' }),
  reject: (id: string) => api<ApprovalView>(endpoint('/approvals', id) + '/reject', { method: 'POST' }),
};

export const notificationsApi = {
  channels: (signal?: AbortSignal) => api<{ channels: NotificationChannelView[] }>('/notifications/channels', { signal }),
  createChannel: (input: ChannelInput) =>
    api<NotificationChannelView>('/notifications/channels', { method: 'POST', body: input }),
  updateChannel: (id: string, patch: ChannelPatch) =>
    api<NotificationChannelView>(endpoint('/notifications/channels', id), { method: 'PATCH', body: patch }),
  removeChannel: (id: string) => api(endpoint('/notifications/channels', id), { method: 'DELETE' }),
  testChannel: (id: string) => api<{ ok: true }>(endpoint('/notifications/channels', id) + '/test', { method: 'POST' }),
  bindings: (signal?: AbortSignal) => api<{ bindings: ImBindingView[] }>('/notifications/im-bindings', { signal }),
  createBinding: (input: BindImUserInput) =>
    api<ImBindingView>('/notifications/im-bindings', { method: 'POST', body: input }),
  removeBinding: (id: string) => api(endpoint('/notifications/im-bindings', id), { method: 'DELETE' }),
  inbox: (params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    api<{ notifications: InAppNotificationView[] }>('/notifications/inbox' + qs(params), { signal }),
  markRead: (id: string) => api(endpoint('/notifications/inbox', id) + '/read', { method: 'POST' }),
};

export const approvalsQuery = queryOptions({
  queryKey: ['approvals', 'list'],
  queryFn: ({ signal }) => mcpApi.approvals({ limit: 100 }, signal),
  refetchInterval: pollUnlessLive(30_000),
});

export const inboxQuery = queryOptions({
  queryKey: ['notifications', 'inbox'],
  queryFn: ({ signal }) => notificationsApi.inbox({ limit: 100 }, signal),
  refetchInterval: pollUnlessLive(30_000),
});

/** Cloudflare zone id → cached zone row lookup (zone list is keyed by internal id). */
export function findZoneByCfId(zones: ZoneView[] | undefined, cfZoneId: string) {
  return zones?.find((zone) => zone.cfZoneId === cfZoneId);
}

// ---------------------------------------------------------------------------------------
// Drift detection — /api/drift/monitors; Terraform export — /api/zones/:zoneId/terraform
// ---------------------------------------------------------------------------------------

export { TERRAFORM_SECTIONS } from '@flarehub/shared';
export type { DriftReconcileResult, DriftRunStatus, DriftStatus, TerraformExport, TerraformSection };
export type {
  CreateDriftMonitorInput as DriftMonitorInput, DriftDiffEntry as DriftDiff, DriftMonitorView as DriftMonitor, DriftRunView as DriftRun,
  UpdateDriftMonitorInput as DriftMonitorPatch,
} from '@flarehub/shared';

export const driftApi = {
  monitors: (signal?: AbortSignal) => api<{ monitors: DriftMonitorView[] }>('/drift/monitors', { signal }),
  create: (input: CreateDriftMonitorInput) => api<{ monitor: DriftMonitorView }>('/drift/monitors', { method: 'POST', body: input }),
  update: (id: string, patch: UpdateDriftMonitorInput) =>
    api<{ monitor: DriftMonitorView }>(endpoint('/drift/monitors', id), { method: 'PATCH', body: patch }),
  remove: (id: string) => api(endpoint('/drift/monitors', id), { method: 'DELETE' }),
  check: (id: string) => api<{ run: DriftRunView }>(endpoint('/drift/monitors', id) + '/check', { method: 'POST' }),
  reconcile: (id: string) => api<DriftReconcileResult>(endpoint('/drift/monitors', id) + '/reconcile', { method: 'POST' }),
  runs: (id: string, params: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    api<{ runs: DriftRunView[] }>(endpoint('/drift/monitors', id) + '/runs' + qs(params), { signal }),
};

export const terraformApi = {
  export: (zoneId: string, include: readonly TerraformSection[], signal?: AbortSignal) =>
    api<TerraformExport>(zonePath(zoneId, '/terraform') + qs({ include: include.join(',') }), { signal }),
};
