/**
 * Rules API client (zone Rules tab): phase entry point rulesets, rule-level operations, user-managed
 * rule templates, natural-language explain, dry-run and live probe. Supersedes `rulesetsApi` and
 * `rulesToolsApi` in lib/api.ts.
 */
import {
  RULE_PHASES, type RuleCreateInput, type RuleDryRunEvaluation, type RuleDryRunInput, type RuleDryRunRequest, type RuleDryRunResult,
  type RuleDuplicateInput, type RuleExplanation, type RuleInput, type RuleOperationResult, type RulePhase, type RulePosition,
  type RuleProbeInput, type RuleProbeResult, type RulesAudit, type RulesetIssue, type RulesetPutInput, type RulesetRule,
  type RulesetSnapshotState, type RulesOverview, type RulesPhasePutResult, type RulesPhaseState, type RuleTemplate,
  type RuleTemplateExport, type RuleTemplateImportConflict, type RuleTemplateImportResult, type RuleTemplateInput,
  type RuleTemplateRule,
} from '@flarehub/shared';
import { api, endpoint } from './api';

/** Phases FlareHub manages, in display order. */
export { RULE_PHASES };
export type {
  RuleExplanation, RuleInput, RuleOperationResult, RulePhase, RulePosition, RulesAudit, RulesetIssue, RulesetRule, RulesetSnapshotState,
  RulesOverview, RuleTemplate, RuleTemplateInput,
};
export type {
  RuleDryRunEvaluation as DryRunEvaluation, RuleDryRunRequest as DryRunRequest, RuleDryRunResult as DryRunResult,
  RuleProbeResult as ProbeResult, RulesPhasePutResult as PhasePutResult, RulesPhaseState as PhaseState,
  RuleTemplateExport as TemplateExport, RuleTemplateImportConflict as ImportConflict, RuleTemplateImportResult as TemplateImportResult,
  RuleTemplateRule as TemplateRule,
};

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
  putPhase: (zoneId: string, phase: string, input: RulesetPutInput) =>
    api<RulesPhasePutResult>(phasePath(zoneId, phase), { method: 'PUT', body: input }),
  createRule: (zoneId: string, phase: string, input: RuleCreateInput) =>
    api<RuleOperationResult>(phasePath(zoneId, phase) + '/rules', { method: 'POST', body: input }),
  updateRule: (zoneId: string, phase: string, ruleId: string, input: { rule?: Partial<RuleInput>; position?: RulePosition }) =>
    api<RuleOperationResult>(rulePath(zoneId, phase, ruleId), { method: 'PATCH', body: { rule: input.rule ?? {}, ...(input.position ? { position: input.position } : {}) } }),
  duplicateRule: (zoneId: string, phase: string, ruleId: string, input: RuleDuplicateInput = {}) =>
    api<RuleOperationResult>(rulePath(zoneId, phase, ruleId) + '/duplicate', { method: 'POST', body: input }),
  deleteRule: (zoneId: string, phase: string, ruleId: string) =>
    api<RuleOperationResult>(rulePath(zoneId, phase, ruleId), { method: 'DELETE' }),
  explain: (expression: string, signal?: AbortSignal) =>
    api<RuleExplanation>('/rules/explain', { method: 'POST', body: { expression }, signal }),
  dryRun: (zoneId: string, input: RuleDryRunInput) =>
    api<RuleDryRunResult>(zonePath(zoneId, '/rulesets/dry-run'), { method: 'POST', body: input }),
  probe: (zoneId: string, input: RuleProbeInput) =>
    api<RuleProbeResult>(zonePath(zoneId, '/rulesets/probe'), { method: 'POST', body: input }),
};

export const ruleTemplatesApi = {
  list: (signal?: AbortSignal) => api<{ templates: RuleTemplate[] }>('/rules/templates', { signal }).then((data) => data.templates),
  create: (input: RuleTemplateInput) =>
    api<{ template: RuleTemplate }>('/rules/templates', { method: 'POST', body: input }).then((data) => data.template),
  update: (id: string, input: RuleTemplateInput) =>
    api<{ template: RuleTemplate }>(endpoint('/rules/templates', id), { method: 'PUT', body: input }).then((data) => data.template),
  remove: (id: string) => api<{ deleted: true; id: string }>(endpoint('/rules/templates', id), { method: 'DELETE' }),
  exportAll: (ids?: string[]) =>
    api<RuleTemplateExport>('/rules/templates/export' + (ids?.length ? '?ids=' + encodeURIComponent(ids.join(',')) : '')),
  import: (templates: unknown[], onConflict: RuleTemplateImportConflict) =>
    api<RuleTemplateImportResult>('/rules/templates/import', { method: 'POST', body: { templates, onConflict } }),
};

/** Writable fields of a rule (what create / update / templates accept). */
export function writableRule(rule: RulesetRule): RuleInput {
  const { id: _id, version: _version, last_updated: _updated, categories: _categories, position: _position, ...rest } = rule;
  return rest as unknown as RuleInput;
}
