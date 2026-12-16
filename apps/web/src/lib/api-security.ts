/**
 * Security API client (zone Security tab). WAF managed rules: the managed rulesets a zone may deploy, the deployed
 * ones with their overrides, and the exceptions that skip them.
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
