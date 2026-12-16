/**
 * Rules API client (zone Rules tab): phase entry point rulesets, rule-level operations, user-managed
 * rule templates, natural-language explain, dry-run and live probe. Supersedes `rulesetsApi` and
 * `rulesToolsApi` in lib/api.ts.
 */
import { api, endpoint, type PlanId, type ZoneRef } from './api';

// ---- Phases ------------------------------------------------------------------------------------

/** Phases FlareHub manages, in display order (mirrors `RULESET_PHASES` on the server). */
export const RULE_PHASES = [
  'http_request_firewall_custom',
  'http_ratelimit',
  'http_request_dynamic_redirect',
  'http_request_transform',
  'http_request_late_transform',
  'http_response_headers_transform',
  'http_request_origin',
  'http_request_cache_settings',
  'http_config_settings',
  'http_response_compression',
  'http_custom_errors',
] as const;
export type RulePhase = (typeof RULE_PHASES)[number];

/** A Rulesets Engine rule as Cloudflare returns it (read-only fields included). */
export interface RulesetRule {
  id?: string;
  ref?: string;
  version?: string;
  last_updated?: string;
  description?: string;
  expression?: string;
  action?: string;
  action_parameters?: Record<string, unknown>;
  enabled?: boolean;
  ratelimit?: Record<string, unknown>;
  logging?: { enabled: boolean };
  [key: string]: unknown;
}

/** Writable rule body for create / update. */
export interface RuleInput {
  description?: string;
  expression: string;
  action: string;
  action_parameters?: Record<string, unknown>;
  enabled?: boolean;
  ratelimit?: Record<string, unknown>;
  logging?: { enabled: boolean };
  ref?: string;
  exposed_credential_check?: Record<string, unknown>;
}

export interface PhaseState {
  phase: string;
  label: string;
  rulesetId?: string | null;
  description?: string;
  used: number | null;
  limit: number;
  remaining: number | null;
  rules: RulesetRule[];
  error?: string;
}

export interface RulesAudit {
  plan: PlanId;
  quota: Array<{ phase: string; used: number; limit: number | null; remaining: number | null; overQuota: boolean }>;
  disabledRules: Array<{ phase: string; ruleId: string }>;
  duplicateExpressions: Array<{ phase: string; expression: string; ruleIds: string[] }>;
}

export interface RulesOverview {
  zone: ZoneRef;
  regexAllowed: boolean;
  phases: PhaseState[];
  audit?: RulesAudit;
}

export interface RulesetSnapshotState {
  id?: string | null;
  description?: string;
  rules: RulesetRule[];
}

export interface RuleOperationResult {
  phase: string;
  snapshotId: string | null;
  changed: boolean;
  rule: RulesetRule | null;
  ruleset: RulesetSnapshotState;
  quota: { used: number; limit: number; remaining: number };
}

export interface PhasePutResult {
  phase: string;
  snapshotId: string | null;
  changed: boolean;
  ruleset: RulesetSnapshotState;
  quota: { used: number; limit: number; remaining: number };
}

export type RulePosition = { index: number } | { before: string } | { after: string };

/** Server-side plan / shape problem (422 `issues`). */
export interface RulesetIssue {
  code: string;
  message: string;
  ruleIndex?: number;
}

// ---- Templates ---------------------------------------------------------------------------------

export interface TemplateRule {
  description: string;
  expression: string;
  action: string;
  action_parameters?: Record<string, unknown>;
  enabled: boolean;
  ratelimit?: Record<string, unknown>;
  logging?: { enabled: boolean };
}

export interface RuleTemplate {
  id: string;
  name: string;
  description: string;
  phase: string;
  category: string;
  tags: string[];
  rule: TemplateRule;
  createdBy: string | null;
  createdByName: string | null;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RuleTemplateInput {
  name: string;
  description?: string;
  phase: string;
  category?: string;
  tags?: string[];
  rule: TemplateRule;
}

export interface TemplateExport {
  format: 'flarehub.rule-templates';
  version: number;
  exportedAt: string;
  templates: RuleTemplateInput[];
}

export type ImportConflict = 'skip' | 'overwrite' | 'rename';

export interface TemplateImportResult {
  created: number;
  updated: number;
  skipped: number;
  invalid: number;
  results: Array<{ index: number; name: string; phase: string | null; status: 'created' | 'updated' | 'skipped' | 'invalid'; id?: string; error?: string }>;
}

// ---- Tools -------------------------------------------------------------------------------------

export interface RuleExplanation {
  zh: string;
  en: string;
  clauses: string[];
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

// ---- Client ------------------------------------------------------------------------------------

function zonePath(zoneId: string, suffix = '') {
  return endpoint('/zones', zoneId) + suffix;
}

function phasePath(zoneId: string, phase: string) {
  return endpoint(zonePath(zoneId, '/rulesets'), phase);
}

function rulePath(zoneId: string, phase: string, ruleId: string) {
  return endpoint(phasePath(zoneId, phase) + '/rules', ruleId);
}

export const rulesKey = (zoneId: string) => ['zone', zoneId, 'rulesets'] as const;
export const templatesKey = ['rules', 'templates'] as const;

export const rulesApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<RulesOverview>(zonePath(zoneId, '/rulesets'), { signal }),
  putPhase: (zoneId: string, phase: string, input: { description?: string; rules: RulesetRule[] }) =>
    api<PhasePutResult>(phasePath(zoneId, phase), { method: 'PUT', body: input }),
  createRule: (zoneId: string, phase: string, input: { rule: RuleInput; position?: RulePosition }) =>
    api<RuleOperationResult>(phasePath(zoneId, phase) + '/rules', { method: 'POST', body: input }),
  updateRule: (zoneId: string, phase: string, ruleId: string, input: { rule?: Partial<RuleInput>; position?: RulePosition }) =>
    api<RuleOperationResult>(rulePath(zoneId, phase, ruleId), { method: 'PATCH', body: { rule: input.rule ?? {}, ...(input.position ? { position: input.position } : {}) } }),
  duplicateRule: (zoneId: string, phase: string, ruleId: string, input: { description?: string; enabled?: boolean } = {}) =>
    api<RuleOperationResult>(rulePath(zoneId, phase, ruleId) + '/duplicate', { method: 'POST', body: input }),
  deleteRule: (zoneId: string, phase: string, ruleId: string) =>
    api<RuleOperationResult>(rulePath(zoneId, phase, ruleId), { method: 'DELETE' }),
  explain: (expression: string, signal?: AbortSignal) =>
    api<RuleExplanation>('/rules/explain', { method: 'POST', body: { expression }, signal }),
  dryRun: (zoneId: string, input: { phase?: string; rules?: RulesetRule[]; request: DryRunRequest }) =>
    api<DryRunResult>(zonePath(zoneId, '/rulesets/dry-run'), { method: 'POST', body: input }),
  probe: (zoneId: string, input: { url: string; method?: string }) =>
    api<ProbeResult>(zonePath(zoneId, '/rulesets/probe'), { method: 'POST', body: input }),
};

export const ruleTemplatesApi = {
  list: (signal?: AbortSignal) => api<{ templates: RuleTemplate[] }>('/rules/templates', { signal }).then((data) => data.templates),
  create: (input: RuleTemplateInput) =>
    api<{ template: RuleTemplate }>('/rules/templates', { method: 'POST', body: input }).then((data) => data.template),
  update: (id: string, input: RuleTemplateInput) =>
    api<{ template: RuleTemplate }>(endpoint('/rules/templates', id), { method: 'PUT', body: input }).then((data) => data.template),
  remove: (id: string) => api<{ deleted: true; id: string }>(endpoint('/rules/templates', id), { method: 'DELETE' }),
  exportAll: (ids?: string[]) =>
    api<TemplateExport>('/rules/templates/export' + (ids?.length ? '?ids=' + encodeURIComponent(ids.join(',')) : '')),
  import: (templates: unknown[], onConflict: ImportConflict) =>
    api<TemplateImportResult>('/rules/templates/import', { method: 'POST', body: { templates, onConflict } }),
};

/** Writable fields of a rule (what create / update / templates accept). */
export function writableRule(rule: RulesetRule): RuleInput {
  const { id: _id, version: _version, last_updated: _updated, categories: _categories, position: _position, ...rest } = rule;
  return rest as unknown as RuleInput;
}
