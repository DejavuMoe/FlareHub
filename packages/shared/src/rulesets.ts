import { z } from 'zod';
import type { ZoneRef } from './core-api';
import { CUSTOM_ERROR_LIMITS } from './custom-errors';
import { RULE_EXPRESSION_MAX_LENGTH } from './security';
import { formatted } from './validation';
import type { PlanTier } from './zone-settings';

// ---------------------------------------------------------------------------------------
// Rulesets Engine phases of a zone (`/api/zones/:zoneId/rulesets`), user-managed rule templates (`/api/rules/templates`)
// and the rule tools (explain, dry run, live probe).
// ---------------------------------------------------------------------------------------

/** Phases FlareHub manages, in display order (the server's `RULESET_PHASES` holds exactly these). */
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

const isRulePhase = (phase: string) => (RULE_PHASES as readonly string[]).includes(phase);

const STANDARD_RULE_LIMITS: Record<PlanTier, number> = { free: 10, pro: 25, business: 50, enterprise: 300 };

/**
 * How many rules a zone's entry point ruleset may hold in each phase, by plan. Cloudflare refuses a write that would
 * go beyond with HTTP 400, code 50001: `exceeded the maximum number of rules in the phase <phase>: <n> out of <limit>`.
 * The workbench, rule packs and the demo's fake Cloudflare all read this one table.
 */
export const RULE_PHASE_LIMITS: Record<RulePhase, Record<PlanTier, number>> = {
  http_request_firewall_custom: { free: 5, pro: 20, business: 100, enterprise: 1000 },
  http_ratelimit: { free: 1, pro: 2, business: 5, enterprise: 100 },
  http_request_dynamic_redirect: STANDARD_RULE_LIMITS,
  http_request_transform: STANDARD_RULE_LIMITS,
  http_request_late_transform: STANDARD_RULE_LIMITS,
  http_response_headers_transform: STANDARD_RULE_LIMITS,
  http_request_origin: STANDARD_RULE_LIMITS,
  http_request_cache_settings: STANDARD_RULE_LIMITS,
  http_config_settings: STANDARD_RULE_LIMITS,
  http_response_compression: STANDARD_RULE_LIMITS,
  http_custom_errors: CUSTOM_ERROR_LIMITS,
};

// ---- Requests -----------------------------------------------------------------------------------

/** Replace a whole phase (JSON editor). */
export const RulesetPutSchema = z.object({
  description: z.string().max(500).optional(),
  rules: z.array(z.record(z.string(), z.unknown())).max(1000),
});
export type RulesetPutInput = z.input<typeof RulesetPutSchema>;

const RuleId = formatted('cfId');

/** Where a rule goes: a 1-based slot, or before / after another rule. */
export const RulePositionSchema = z.union([
  z.object({ index: z.number().int().min(1).max(1000) }).strict(),
  z.object({ before: RuleId }).strict(),
  z.object({ after: RuleId }).strict(),
]);
export type RulePosition = z.input<typeof RulePositionSchema>;

const RuleFields = {
  description: z.string().max(500),
  expression: z.string().trim().min(1).max(RULE_EXPRESSION_MAX_LENGTH),
  action: z.string().trim().min(1).max(64).regex(/^[a-z_]+$/, 'Action must be a Rulesets Engine action name'),
  action_parameters: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  ratelimit: z.record(z.string(), z.unknown()),
  logging: z.object({ enabled: z.boolean() }).strict(),
  exposed_credential_check: z.record(z.string(), z.unknown()),
  ref: z.string().trim().min(1).max(64),
};

export const RuleCreateSchema = z.object({
  rule: z.object({
    ...RuleFields,
    description: RuleFields.description.optional(),
    action_parameters: RuleFields.action_parameters.optional(),
    enabled: RuleFields.enabled.optional(),
    ratelimit: RuleFields.ratelimit.optional(),
    logging: RuleFields.logging.optional(),
    exposed_credential_check: RuleFields.exposed_credential_check.optional(),
    ref: RuleFields.ref.optional(),
  }),
  position: RulePositionSchema.optional(),
});
export type RuleCreateInput = z.input<typeof RuleCreateSchema>;
/** Writable rule fields (everything else is read-only on Cloudflare's side). */
export type RuleInput = RuleCreateInput['rule'];

export const RulePatchSchema = z.object({
  rule: z.object(RuleFields).partial().default({}),
  position: RulePositionSchema.optional(),
}).refine((body) => Object.keys(body.rule).length > 0 || body.position, 'Provide rule fields to change or a position');
export type RulePatchInput = z.input<typeof RulePatchSchema>;

/** Copy a rule right below itself (disabled by default). */
export const RuleDuplicateSchema = z.object({
  description: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
}).default({});
export type RuleDuplicateInput = z.input<typeof RuleDuplicateSchema>;

export const RuleExplainSchema = z.object({ expression: z.string().min(1).max(RULE_EXPRESSION_MAX_LENGTH) });

/** A made-up request to run a phase's rules (or a draft of them) against. */
export const RuleDryRunSchema = z.object({
  phase: z.string().refine(isRulePhase, 'Unsupported ruleset phase').optional(),
  rules: z.array(z.record(z.string(), z.unknown())).max(1000).optional(),
  request: z.object({
    url: z.string().max(8192),
    method: z.string().regex(/^[a-z]+$/i).max(32).optional(),
    ip: z.union([z.ipv4(), z.ipv6()]).optional(),
    country: z.string().regex(/^(?:[a-z]{2}|t1)$/i).optional(),
    userAgent: z.string().max(8192).optional(),
    headers: z.record(z.string(), z.union([z.string().max(8192), z.array(z.string().max(8192)).max(100)])).optional(),
    cookie: z.string().max(8192).optional(),
    threatScore: z.number().int().min(0).max(100).optional(),
    botScore: z.number().int().min(0).max(99).optional(),
    verifiedBot: z.boolean().optional(),
    verifiedBotCategory: z.string().max(100).optional(),
  }),
});
export type RuleDryRunInput = z.input<typeof RuleDryRunSchema>;
export type RuleDryRunRequest = RuleDryRunInput['request'];

export const RuleProbeSchema = z.object({ url: z.string().max(8192), method: z.enum(['HEAD', 'GET']).default('HEAD') });
export type RuleProbeInput = z.input<typeof RuleProbeSchema>;

// ---- Templates ----------------------------------------------------------------------------------

/** The reusable rule a template inserts (writable Rulesets Engine fields only). */
export const RuleTemplateRuleSchema = z.object({
  description: z.string().max(500).default(''),
  expression: z.string().trim().min(1).max(RULE_EXPRESSION_MAX_LENGTH),
  action: z.string().trim().min(1).max(64).regex(/^[a-z_]+$/, 'Action must be a Rulesets Engine action name'),
  action_parameters: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().default(true),
  ratelimit: z.record(z.string(), z.unknown()).optional(),
  logging: z.object({ enabled: z.boolean() }).optional(),
});
export type RuleTemplateRule = z.output<typeof RuleTemplateRuleSchema>;

export const RuleTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).default(''),
  phase: z.string().refine(isRulePhase, 'Unsupported ruleset phase'),
  category: z.string().trim().max(40).default(''),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  rule: RuleTemplateRuleSchema,
}).superRefine((value, ctx) => {
  if (value.phase === 'http_ratelimit' && !value.rule.ratelimit) {
    ctx.addIssue({ code: 'custom', path: ['rule', 'ratelimit'], message: 'Rate limiting templates need a ratelimit configuration' });
  }
});
export type RuleTemplateInput = z.input<typeof RuleTemplateInputSchema>;

export const RULE_TEMPLATE_IMPORT_MAX = 500;

export const RULE_TEMPLATE_IMPORT_CONFLICTS = ['skip', 'overwrite', 'rename'] as const;
export type RuleTemplateImportConflict = (typeof RULE_TEMPLATE_IMPORT_CONFLICTS)[number];

export const RuleTemplateImportSchema = z.object({
  templates: z.array(z.unknown()).min(1).max(RULE_TEMPLATE_IMPORT_MAX),
  onConflict: z.enum(RULE_TEMPLATE_IMPORT_CONFLICTS).default('skip'),
});

// ---- Answers ------------------------------------------------------------------------------------

/** A Rulesets Engine rule as Cloudflare returns it (read-only fields included; the rest pass through). */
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

/** A phase entry point as FlareHub reads and snapshots it. */
export interface RulesetSnapshotState {
  id?: string | null;
  description?: string;
  rules: RulesetRule[];
}

/** A plan or shape problem found before Cloudflare is called (422 `issues`). */
export interface RulesetIssue {
  code: 'unknown_phase' | 'quota_exceeded' | 'regex_not_allowed' | 'invalid_rule' | 'ratelimit_free_restriction';
  message: string;
  ruleIndex?: number;
}

/** One phase of `GET /api/zones/:zoneId/rulesets`; `used`/`remaining` are null and `error` is set when it could not be read. */
export interface RulesPhaseState {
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
  plan: PlanTier;
  quota: Array<{ phase: string; used: number; limit: number | null; remaining: number | null; overQuota: boolean }>;
  disabledRules: Array<{ phase: string; ruleId: string }>;
  duplicateExpressions: Array<{ phase: string; expression: string; ruleIds: string[] }>;
}

export interface RulesOverview {
  zone: ZoneRef;
  regexAllowed: boolean;
  phases: RulesPhaseState[];
  audit: RulesAudit;
}

export interface RulesQuota {
  used: number;
  limit: number;
  remaining: number;
}

/** What a rule create / update / duplicate / delete answers. */
export interface RuleOperationResult {
  phase: string;
  snapshotId: string | null;
  changed: boolean;
  rule: RulesetRule | null;
  ruleset: RulesetSnapshotState;
  quota: RulesQuota;
}

/** What replacing a whole phase answers. */
export interface RulesPhasePutResult {
  phase: string;
  snapshotId: string | null;
  changed: boolean;
  ruleset: RulesetSnapshotState;
  quota: RulesQuota;
}

export interface RuleTemplate {
  id: string;
  name: string;
  description: string;
  phase: string;
  category: string;
  tags: string[];
  rule: RuleTemplateRule;
  createdBy: string | null;
  createdByName: string | null;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

/** The export document an import takes back. */
export interface RuleTemplateExport {
  format: 'flarehub.rule-templates';
  version: number;
  exportedAt: string;
  templates: Array<Pick<RuleTemplate, 'name' | 'description' | 'phase' | 'category' | 'tags' | 'rule'>>;
}

export interface RuleTemplateImportOutcome {
  index: number;
  name: string;
  phase: string | null;
  status: 'created' | 'updated' | 'skipped' | 'invalid';
  id?: string;
  error?: string;
}

export interface RuleTemplateImportResult {
  results: RuleTemplateImportOutcome[];
  created: number;
  updated: number;
  skipped: number;
  invalid: number;
}

export interface RuleExplanation {
  zh: string;
  en: string;
  clauses: string[];
}

/** One rule as the dry run evaluated it. */
export interface RuleDryRunEvaluation {
  ruleId: string;
  description: string;
  enabled: boolean;
  matched: boolean;
  action: string;
  explanationZh: string;
  explanationEn: string;
  error?: string;
}

export interface RuleDryRunResult {
  matchedRules: RuleDryRunEvaluation[];
  evaluations: RuleDryRunEvaluation[];
  finalAction: string | null;
  stoppedAtRuleId: string | null;
}

/** A live request to the zone (redirects are not followed). */
export interface RuleProbeResult {
  status: number;
  statusText: string;
  latencyMs: number;
  cfCacheStatus: string | null;
  cfRay: string | null;
  server: string | null;
  location: string | null;
  headers: Record<string, string>;
}
