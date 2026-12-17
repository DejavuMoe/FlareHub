/**
 * Security API client (zone Security tab). WAF managed rules: the managed rulesets a zone may deploy, the deployed
 * ones with their overrides, and the exceptions that skip them. HTTP DDoS: the overrides that tune Cloudflare's
 * always-on HTTP DDoS protection. Bots: the zone's bot product and its settings. Events: what all of these did to
 * requests (counts, top lists, single events). The answers' types live in @flarehub/shared (security.ts).
 */
import type {
  ApiShieldView, BotOverviewResponse, BotSettings, BotWriteResult, ClientSecurityView, CredentialDetectionInput, CredentialDetectionResult,
  DdosOverrideInput, DdosOverridePatchInput, DdosOverviewResponse, DdosWriteResult, IpAccessRuleList, IpAccessRuleResult,
  LeakedCredentialsView, Lockdown, LockdownList, LockdownResult, ManagedOverviewResponse, ManagedRulesetDetail, SecurityEventFilters,
  SecurityEventRange, SecurityEventsOverviewResponse, SecurityStatusResult, SecurityTxtInput, SecurityTxtSaveResult, SecurityTxtView, UaRule,
  UaRuleInput, UaRuleList, UaRuleMode, UaRuleResult, WafDeploymentInput, WafExceptionInput, WafExceptionPatchInput, WafWriteResult,
  ZoneHoldResult, ZoneHoldView,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export {
  DDOS_ACTIONS, DDOS_SENSITIVITIES, MANAGED_ACTIONS, OWASP_ID, OWASP_SCORE_RULE, OWASP_THRESHOLDS, UA_RULE_MODES,
} from '@flarehub/shared';
export type {
  ApiOperation, ApiSchema, ApiShieldView, BotOverviewResponse as BotOverview, BotSettings, BotVariant, BotWriteResult, ClientConnection,
  ClientCookie, ClientPolicy, ClientScript, ClientSecurityView, CredentialDetection, CredentialDetectionInput, DdosAction, DdosCategoryOverride, DdosLevels,
  DdosOverride, DdosOverrideInput, DdosOverrides, DdosOverviewResponse as DdosOverview, DdosRuleOverride, DdosSensitivity, DdosWriteResult,
  DiscoveredOperation, HoldState, IpAccessRule as AccessRule, IpAccessRuleList as AccessRuleList, IpAccessRuleScope as AccessRuleScope,
  LeakedCredentialsView, Lockdown, LockdownList, ManagedAction, ManagedCategoryOverride as CategoryOverride, ManagedDeployment, ManagedKey,
  ManagedOverrides, ManagedOverviewResponse as ManagedOverview, ManagedRule, ManagedRuleOverride as RuleOverride, ManagedRulesetDetail,
  ManagedRulesetInfo, MitigationAction, OwaspSettings, SecurityEvent, SecurityEventFilterKey as EventFilterKey,
  SecurityEventFilters as EventFilters, SecurityEventRange as EventRange, SecurityEventsOverviewResponse as SecurityEventsOverview,
  SecurityEventTopEntry as TopEntry, SecurityEventTopList as TopList, SecurityTxt, SecurityTxtView, ShieldList, UaRule, UaRuleInput,
  UaRuleList, UaRuleMode, WafDeploymentInput as DeploymentInput, WafException, WafExceptionInput as ExceptionInput, WafSkipTarget as SkipTarget,
  WafWriteResult, ZoneHold, ZoneHoldView,
} from '@flarehub/shared';

export const OWASP_DEFAULT_THRESHOLD = 40;

export const wafKey = (zoneId: string) => ['zone', zoneId, 'waf-managed'] as const;
export const managedRulesetKey = (zoneId: string, rulesetId: string) => ['zone', zoneId, 'waf-managed', 'ruleset', rulesetId] as const;

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/waf/managed';

export const wafApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<ManagedOverviewResponse>(base(zoneId), { signal }),
  ruleset: (zoneId: string, rulesetId: string, signal?: AbortSignal) =>
    api<ManagedRulesetDetail>(endpoint(base(zoneId) + '/rulesets', rulesetId), { signal }),
  deploy: (zoneId: string, rulesetId: string, input: WafDeploymentInput) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/deployments', rulesetId), { method: 'PUT', body: input }),
  setEnabled: (zoneId: string, rulesetId: string, enabled: boolean) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/deployments', rulesetId), { method: 'PATCH', body: { enabled } }),
  remove: (zoneId: string, rulesetId: string) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/deployments', rulesetId), { method: 'DELETE' }),
  createException: (zoneId: string, input: WafExceptionInput) =>
    api<WafWriteResult>(base(zoneId) + '/exceptions', { method: 'POST', body: input }),
  updateException: (zoneId: string, ruleId: string, patch: WafExceptionPatchInput) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/exceptions', ruleId), { method: 'PATCH', body: patch }),
  deleteException: (zoneId: string, ruleId: string) =>
    api<WafWriteResult>(endpoint(base(zoneId) + '/exceptions', ruleId), { method: 'DELETE' }),
};

// ---- HTTP DDoS Attack Protection overrides ----------------------------------------------------

export const ddosKey = (zoneId: string) => ['zone', zoneId, 'ddos-http'] as const;
export const ddosRulesKey = (zoneId: string) => ['zone', zoneId, 'ddos-http-rules'] as const;

const ddosBase = (zoneId: string) => endpoint('/zones', zoneId) + '/ddos/http';

export const ddosApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<DdosOverviewResponse>(ddosBase(zoneId), { signal }),
  rules: (zoneId: string, signal?: AbortSignal) => api<ManagedRulesetDetail>(ddosBase(zoneId) + '/rules', { signal }),
  create: (zoneId: string, input: DdosOverrideInput) =>
    api<DdosWriteResult>(ddosBase(zoneId) + '/overrides', { method: 'POST', body: input }),
  update: (zoneId: string, ruleId: string, patch: DdosOverridePatchInput) =>
    api<DdosWriteResult>(endpoint(ddosBase(zoneId) + '/overrides', ruleId), { method: 'PATCH', body: patch }),
  remove: (zoneId: string, ruleId: string) =>
    api<DdosWriteResult>(endpoint(ddosBase(zoneId) + '/overrides', ruleId), { method: 'DELETE' }),
};

// ---- Bot protection ---------------------------------------------------------------------------

export const botsKey = (zoneId: string) => ['zone', zoneId, 'bots'] as const;

export const botsApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<BotOverviewResponse>(endpoint('/zones', zoneId) + '/bots', { signal }),
  update: (zoneId: string, patch: BotSettings) =>
    api<BotWriteResult>(endpoint('/zones', zoneId) + '/bots', { method: 'PATCH', body: patch }),
};

// ---- Security events ----------------------------------------------------------------------------------------

export const securityEventsKey = (zoneId: string, range?: SecurityEventRange, filters?: SecurityEventFilters) =>
  ['zone', zoneId, 'security-events', ...(range ? [range, filters ?? {}] : [])] as const;

export const securityEventsApi = {
  overview: (zoneId: string, range: SecurityEventRange, filters: SecurityEventFilters, signal?: AbortSignal) => {
    const query = new URLSearchParams({ range });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return api<SecurityEventsOverviewResponse>(`${endpoint('/zones', zoneId)}/security-events?${query}`, { signal });
  },
};

// ---- IP access rules ---------------------------------------------------------------------------------------------

export const ACCESS_RULE_MODES = ['block', 'managed_challenge', 'js_challenge', 'challenge', 'whitelist'] as const;
export type AccessRuleMode = (typeof ACCESS_RULE_MODES)[number];
export const ACCESS_RULE_TARGETS = ['ip', 'ip_range', 'ip6', 'asn', 'country'] as const;
export type AccessRuleTarget = (typeof ACCESS_RULE_TARGETS)[number];

/** The request schemas stay on the server (they check addresses with `node:net`): these are what the dialogs send. */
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
  list: (zoneId: string, signal?: AbortSignal) => api<IpAccessRuleList>(zoneAccessPath(zoneId), { signal }),
  create: (owner: AccessRuleOwner, input: AccessRuleInput) =>
    api<IpAccessRuleResult>(ownerPath(owner), { method: 'POST', body: input }),
  update: (owner: AccessRuleOwner, ruleId: string, patch: AccessRulePatch) =>
    api<IpAccessRuleResult>(endpoint(ownerPath(owner), ruleId), { method: 'PATCH', body: patch }),
  remove: (owner: AccessRuleOwner, ruleId: string) =>
    api<{ deleted: true; id: string }>(endpoint(ownerPath(owner), ruleId), { method: 'DELETE' }),
};

// ---- User Agent Blocking and Zone Lockdown ------------------------------------------------------------------------

/** The lockdown schema stays on the server (it checks URLs against the zone and addresses with `node:net`). */
export type LockdownInput = Pick<Lockdown, 'description' | 'urls' | 'addresses' | 'priority' | 'paused'>;

export const uaRulesKey = (zoneId: string) => ['zone', zoneId, 'ua-rules'] as const;
export const lockdownsKey = (zoneId: string) => ['zone', zoneId, 'lockdowns'] as const;

const uaPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/firewall/ua-rules`;
const lockdownPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/firewall/lockdowns`;

export const uaRulesApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<UaRuleList>(uaPath(zoneId), { signal }),
  create: (zoneId: string, input: UaRuleInput) => api<UaRuleResult>(uaPath(zoneId), { method: 'POST', body: input }),
  /** Cloudflare replaces the whole rule: pausing sends the rule with `paused` changed. */
  update: (zoneId: string, ruleId: string, input: UaRuleInput) =>
    api<UaRuleResult>(endpoint(uaPath(zoneId), ruleId), { method: 'PUT', body: input }),
  remove: (zoneId: string, ruleId: string) => api<{ deleted: true; id: string }>(endpoint(uaPath(zoneId), ruleId), { method: 'DELETE' }),
};

export const lockdownsApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<LockdownList>(lockdownPath(zoneId), { signal }),
  create: (zoneId: string, input: LockdownInput) => api<LockdownResult>(lockdownPath(zoneId), { method: 'POST', body: input }),
  update: (zoneId: string, ruleId: string, input: LockdownInput) =>
    api<LockdownResult>(endpoint(lockdownPath(zoneId), ruleId), { method: 'PUT', body: input }),
  remove: (zoneId: string, ruleId: string) => api<{ deleted: true; id: string }>(endpoint(lockdownPath(zoneId), ruleId), { method: 'DELETE' }),
};

/** What a UA rule or lockdown sends back to Cloudflare: the fields the PUT replaces. */
export const uaRuleInput = (rule: UaRule): UaRuleInput => ({ mode: rule.mode as UaRuleMode, userAgent: rule.userAgent, description: rule.description, paused: rule.paused });
export const lockdownInput = (rule: Lockdown): LockdownInput => ({
  description: rule.description, urls: rule.urls, addresses: rule.addresses, priority: rule.priority, paused: rule.paused,
});

// ---- Zone Hold and security.txt -------------------------------------------------------------------------------

export const zoneHoldKey = (zoneId: string) => ['zone', zoneId, 'hold'] as const;
export const securityTxtKey = (zoneId: string) => ['zone', zoneId, 'security-txt'] as const;

const holdPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/hold`;
const securityTxtPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/security-txt`;

export const zoneHoldApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<ZoneHoldView>(holdPath(zoneId), { signal }),
  /** Turns the hold on, or back on after a release. */
  enable: (zoneId: string, includeSubdomains: boolean) => api<ZoneHoldResult>(holdPath(zoneId), { method: 'POST', body: { includeSubdomains } }),
  setSubdomains: (zoneId: string, includeSubdomains: boolean) => api<ZoneHoldResult>(holdPath(zoneId), { method: 'PATCH', body: { includeSubdomains } }),
  release: (zoneId: string, until: string) => api<ZoneHoldResult>(`${holdPath(zoneId)}?until=${encodeURIComponent(until)}`, { method: 'DELETE' }),
  remove: (zoneId: string) => api<ZoneHoldResult>(holdPath(zoneId), { method: 'DELETE' }),
};

export const securityTxtApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<SecurityTxtView>(securityTxtPath(zoneId), { signal }),
  save: (zoneId: string, file: SecurityTxtInput) => api<SecurityTxtSaveResult>(securityTxtPath(zoneId), { method: 'PUT', body: file }),
  remove: (zoneId: string) => api<{ deleted: true }>(securityTxtPath(zoneId), { method: 'DELETE' }),
};

// ---- Leaked credentials detection ----------------------------------------------------------------

export const leakedCredentialsKey = (zoneId: string) => ['zone', zoneId, 'leaked-credentials'] as const;

const leakedPath = (zoneId: string) => `${endpoint('/zones', zoneId)}/leaked-credentials`;

export const leakedCredentialsApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<LeakedCredentialsView>(leakedPath(zoneId), { signal }),
  setEnabled: (zoneId: string, enabled: boolean) =>
    api<SecurityStatusResult>(`${leakedPath(zoneId)}/status`, { method: 'PUT', body: { enabled } }),
  create: (zoneId: string, input: CredentialDetectionInput) =>
    api<CredentialDetectionResult>(`${leakedPath(zoneId)}/detections`, { method: 'POST', body: input }),
  update: (zoneId: string, id: string, input: CredentialDetectionInput) =>
    api<CredentialDetectionResult>(`${leakedPath(zoneId)}/detections/${encodeURIComponent(id)}`, { method: 'PUT', body: input }),
  remove: (zoneId: string, id: string) => api<{ deleted: string }>(`${leakedPath(zoneId)}/detections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

// ---- Client-side security (Page Shield) and API Shield -------------------------------------------------------

export const clientSecurityKey = (zoneId: string) => ['zone', zoneId, 'client-security'] as const;
export const apiShieldKey = (zoneId: string) => ['zone', zoneId, 'api-shield'] as const;

export const clientSecurityApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<ClientSecurityView>(`${endpoint('/zones', zoneId)}/client-security`, { signal }),
  setEnabled: (zoneId: string, enabled: boolean) => api<SecurityStatusResult>(
    `${endpoint('/zones', zoneId)}/client-security/status`, { method: 'PUT', body: { enabled } }),
};

export const apiShieldApi = {
  get: (zoneId: string, signal?: AbortSignal) => api<ApiShieldView>(`${endpoint('/zones', zoneId)}/api-shield`, { signal }),
};
