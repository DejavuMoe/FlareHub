import { z } from 'zod';
import { keyed } from './validation';
import { findZoneSetting, zoneSettingValueError, type PlanTier } from './zone-settings';

/**
 * Rule packs: named, versioned bundles of Power Tweaks, zone settings and Rulesets Engine rules that can be shared as
 * JSON files. A pack is data only. Ruleset expressions are stored and sent to Cloudflare as they are, never evaluated
 * by FlareHub; every action and action parameter is checked against the list Cloudflare's schema allows for the phase,
 * and nothing that runs code (Workers, Snippets, managed ruleset deployments) can be expressed.
 *
 * Rules a pack creates carry the `ref` `fhpack_<pack id>_<item id>`, so applying a pack again updates its own rules
 * instead of adding copies, and the pack's rules can be removed from a zone without touching any other rule.
 */

export const RULE_PACK_SCHEMA_VERSION = 1;
/** Largest pack file accepted, in bytes of its JSON. */
export const RULE_PACK_MAX_BYTES = 256 * 1024;
export const RULE_PACK_MAX_ITEMS = 50;
/** Rules language expressions longer than this are refused (the server's own limit for any rule). */
export const RULE_PACK_MAX_EXPRESSION = 4096;
/** Room left in Cloudflare's 500-character rule description for the `[pack:<id>] ` prefix. */
export const RULE_PACK_MAX_RULE_DESCRIPTION = 450;
const MAX_PARAMETERS_BYTES = 16 * 1024;
const MAX_PARAMETERS_DEPTH = 8;

export const RULE_PACK_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const RULE_PACK_ITEM_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;

const PLAN_TIERS = ['free', 'pro', 'business', 'enterprise'] as const satisfies readonly PlanTier[];

/** `ref` of the rule an item creates: unique per pack and item, at most 64 characters. */
export function rulePackRef(packId: string, itemId: string): string {
  return `${rulePackRefPrefix(packId)}${itemId}`;
}

/** Every rule of a pack has a `ref` starting with this (pack ids never contain `_`, so no pack's prefix is another's). */
export function rulePackRefPrefix(packId: string): string {
  return `fhpack_${packId}_`;
}

/** Description prefix that tells people in the Cloudflare dashboard which pack a rule came from. */
export function rulePackRuleDescription(packId: string, description: string): string {
  return `[pack:${packId}] ${description}`.slice(0, 500);
}

/**
 * Power Tweaks a pack may set that are not plain zone settings, with the values each accepts (the server checks this
 * list against its tweak registry).
 */
export const RULE_PACK_TWEAKS: Readonly<Record<string, readonly (string | boolean)[]>> = {
  enable_js: [true, false],
  ech: ['on', 'off'],
  tiered_cache: ['on', 'off'],
  leaked_credential_check: [true, false],
};

const SET_CACHE_SETTINGS = [
  'additional_cacheable_ports', 'browser_ttl', 'cache', 'cache_key', 'cache_reserve', 'edge_ttl', 'origin_cache_control',
  'origin_error_page_passthru', 'origin_range_requests', 'read_timeout', 'respect_strong_etags', 'serve_stale',
  'shared_dictionary', 'strip_etags', 'strip_last_modified', 'strip_set_cookie', 'vary',
] as const;
const SET_CONFIG = [
  'automatic_https_rewrites', 'autominify', 'bic', 'content_converter', 'disable_apps', 'disable_google_tag_gateway',
  'disable_pay_per_crawl', 'disable_rum', 'disable_zaraz', 'email_obfuscation', 'fonts', 'hotlink_protection', 'mirage',
  'opportunistic_encryption', 'polish', 'redirects_for_ai_training', 'request_body_buffering', 'response_body_buffering',
  'rocket_loader', 'search_for_agents', 'security_level', 'server_side_excludes', 'ssl', 'sxg', 'webmcp_enabled', 'webmcp_packs',
] as const;

interface PackPhase {
  /** Action → action parameters it accepts (from the official Rulesets API schema); empty: none. */
  actions: Readonly<Record<string, readonly string[]>>;
  /** Actions whose parameters are required. */
  needsParameters: readonly string[];
}

const CHALLENGES = { challenge: [], js_challenge: [], managed_challenge: [] } as const;

/**
 * Phases a pack may add rules to. Custom error rules are left out (they serve assets each zone uploads itself), and so
 * are managed and DDoS phases, which deploy Cloudflare's rulesets rather than rules of one's own.
 */
export const RULE_PACK_PHASES: Readonly<Record<string, PackPhase>> = {
  http_request_firewall_custom: {
    actions: { block: ['response'], ...CHALLENGES, log: [], skip: ['phases', 'products', 'ruleset'] },
    needsParameters: ['skip'],
  },
  http_ratelimit: { actions: { block: ['response'], ...CHALLENGES, log: [] }, needsParameters: [] },
  http_request_cache_settings: { actions: { set_cache_settings: SET_CACHE_SETTINGS }, needsParameters: ['set_cache_settings'] },
  http_config_settings: { actions: { set_config: SET_CONFIG }, needsParameters: ['set_config'] },
  http_request_dynamic_redirect: { actions: { redirect: ['from_value'] }, needsParameters: ['redirect'] },
  http_request_transform: { actions: { rewrite: ['uri'] }, needsParameters: ['rewrite'] },
  http_request_late_transform: { actions: { rewrite: ['headers'] }, needsParameters: ['rewrite'] },
  http_response_headers_transform: { actions: { rewrite: ['headers'] }, needsParameters: ['rewrite'] },
  http_request_origin: { actions: { route: ['host_header', 'origin', 'sni'] }, needsParameters: ['route'] },
  http_response_compression: { actions: { compress_response: ['algorithms'] }, needsParameters: ['compress_response'] },
};

export const RULE_PACK_PHASE_IDS = Object.keys(RULE_PACK_PHASES) as [string, ...string[]];

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const text = (max: number, min = 1) => z.string().trim().min(min).max(max)
  .refine((value) => !CONTROL.test(value), { message: 'Control characters are not allowed', ...keyed('packText') });

const Plan = z.enum(PLAN_TIERS);
const Requires = z.object({ plan: Plan }).strict();

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Depth, size and key checks for free-form JSON (action parameters): data only, bounded. */
function jsonProblem(value: unknown): string | null {
  let bytes: number;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return 'Not JSON data';
  }
  if (bytes > MAX_PARAMETERS_BYTES) return `Larger than ${MAX_PARAMETERS_BYTES / 1024} KB`;
  const walk = (node: unknown, depth: number): string | null => {
    if (depth > MAX_PARAMETERS_DEPTH) return `Nested deeper than ${MAX_PARAMETERS_DEPTH} levels`;
    if (Array.isArray(node)) {
      for (const entry of node) {
        const problem = walk(entry, depth + 1);
        if (problem) return problem;
      }
    } else if (node && typeof node === 'object') {
      for (const [key, entry] of Object.entries(node)) {
        if (FORBIDDEN_KEYS.has(key)) return `Key '${key}' is not allowed`;
        const problem = walk(entry, depth + 1);
        if (problem) return problem;
      }
    }
    return null;
  };
  return walk(value, 0);
}

const JsonData: z.ZodType<unknown> = z.lazy(() => z.union([
  z.string().max(4096), z.number(), z.boolean(), z.null(), z.array(JsonData).max(100), z.record(z.string().max(128), JsonData),
]));

/** Action parameters: JSON data, checked as sent (before any parsing could drop a key such as `__proto__`). */
const Parameters = z.unknown().superRefine((value, ctx) => {
  const problem = jsonProblem(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem, ...keyed('packParameter') });
}).pipe(z.record(z.string().max(128), JsonData));

const Ratelimit = z.object({
  characteristics: z.array(z.string().trim().min(1).max(128)).min(1).max(10),
  period: z.number().int().min(1).max(86400),
  requests_per_period: z.number().int().min(1).max(1_000_000).optional(),
  mitigation_timeout: z.number().int().min(0).max(86400).optional(),
  counting_expression: z.string().max(RULE_PACK_MAX_EXPRESSION).optional(),
  requests_to_origin: z.boolean().optional(),
  score_per_period: z.number().int().min(1).optional(),
  score_response_header_name: z.string().trim().min(1).max(128).optional(),
}).strict();

const PackRule = z.object({
  /** Shown in the Cloudflare dashboard after the `[pack:<id>]` prefix; the item title when left out. */
  description: text(RULE_PACK_MAX_RULE_DESCRIPTION, 0).optional(),
  expression: z.string().trim().min(1).max(RULE_PACK_MAX_EXPRESSION),
  action: z.string().trim().min(1).max(64),
  action_parameters: Parameters.optional(),
  enabled: z.boolean().optional(),
  ratelimit: Ratelimit.optional(),
  logging: z.object({ enabled: z.boolean() }).strict().optional(),
}).strict();

const ItemBase = {
  id: z.string().regex(RULE_PACK_ITEM_ID_PATTERN, 'Use 1-24 lowercase letters, digits and hyphens'),
  /** Short name of what the item does. */
  title: text(120),
  /** Plain-language explanation: what changes, why, and what to watch out for. */
  explain: text(1000),
  /** Lowest plan the item needs beyond what FlareHub knows on its own (raised, never lowered, by the setting or phase). */
  requires: Requires.optional(),
  /** Left unselected unless the user picks it (riskier or situational changes). */
  optional: z.boolean().optional(),
};

const SettingItem = z.object({
  ...ItemBase,
  kind: z.literal('setting'),
  /** Zone setting id (`PATCH /zones/{zone_id}/settings/{setting_id}`). */
  setting: z.string().trim().min(1).max(64),
  value: z.union([z.string().max(4096), z.number(), z.boolean(), z.record(z.string().max(128), JsonData), z.array(JsonData).max(100)]),
}).strict().superRefine((item, ctx) => {
  const setting = findZoneSetting(item.setting);
  if (!setting) {
    ctx.addIssue({ code: 'custom', path: ['setting'], message: `Unknown zone setting '${item.setting}'`, ...keyed('packSetting') });
    return;
  }
  const problem = zoneSettingValueError(setting, item.value);
  if (problem) ctx.addIssue({ code: 'custom', path: ['value'], message: problem, ...keyed('packValue') });
});

const TweakItem = z.object({
  ...ItemBase,
  kind: z.literal('tweak'),
  tweak: z.string().trim().min(1).max(64),
  value: z.union([z.string().max(16), z.boolean()]),
}).strict().superRefine((item, ctx) => {
  const values = RULE_PACK_TWEAKS[item.tweak];
  if (!values) {
    ctx.addIssue({ code: 'custom', path: ['tweak'], message: `Unknown Power Tweak '${item.tweak}'`, ...keyed('packSetting') });
  } else if (!values.includes(item.value)) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: `Expected one of ${values.map((v) => JSON.stringify(v)).join(', ')}`, ...keyed('packValue') });
  }
});

const RuleItem = z.object({
  ...ItemBase,
  kind: z.literal('rule'),
  phase: z.enum(RULE_PACK_PHASE_IDS),
  rule: PackRule,
}).strict().superRefine((item, ctx) => {
  const phase = RULE_PACK_PHASES[item.phase]!;
  const { rule } = item;
  const allowed = phase.actions[rule.action];
  if (!allowed) {
    ctx.addIssue({
      code: 'custom', path: ['rule', 'action'], ...keyed('packAction'),
      message: `Action '${rule.action}' is not available in ${item.phase}; use ${Object.keys(phase.actions).join(', ')}`,
    });
    return;
  }
  const parameters = rule.action_parameters ?? {};
  for (const key of Object.keys(parameters)) {
    if (!allowed.includes(key)) {
      ctx.addIssue({ code: 'custom', path: ['rule', 'action_parameters', key], message: `'${key}' is not a parameter of the ${rule.action} action here`, ...keyed('packParameter') });
    }
  }
  if (phase.needsParameters.includes(rule.action) && !Object.keys(parameters).length) {
    ctx.addIssue({ code: 'custom', path: ['rule', 'action_parameters'], message: `The ${rule.action} action needs action_parameters`, ...keyed('required') });
  }
  if ((item.phase === 'http_ratelimit') !== Boolean(rule.ratelimit)) {
    ctx.addIssue({
      code: 'custom', path: ['rule', 'ratelimit'], ...keyed('packParameter'),
      message: item.phase === 'http_ratelimit' ? 'Rate limiting rules need a ratelimit configuration' : 'Only rate limiting rules take a ratelimit configuration',
    });
  }
  if (rule.logging && rule.action !== 'skip') {
    ctx.addIssue({ code: 'custom', path: ['rule', 'logging'], message: 'Only skip rules take a logging setting', ...keyed('packParameter') });
  }
});

export const RulePackItemSchema = z.discriminatedUnion('kind', [SettingItem, TweakItem, RuleItem]);
export type RulePackItem = z.output<typeof RulePackItemSchema>;
export type RulePackRuleItem = Extract<RulePackItem, { kind: 'rule' }>;

export const RulePackSchema = z.object({
  schemaVersion: z.literal(RULE_PACK_SCHEMA_VERSION),
  id: z.string().regex(RULE_PACK_ID_PATTERN, 'Use 1-32 lowercase letters, digits and hyphens'),
  name: text(80),
  description: text(1000),
  author: text(80),
  version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/, 'Use a version like 1.0.0'),
  /** Where the pack is published; shown as a link, never fetched by the server. */
  homepage: z.string().trim().max(300).refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  }, { message: 'Use an HTTPS URL', ...keyed('httpsUrl') }).optional(),
  /** Lowest plan for the whole pack: every item needs at least this. */
  requires: Requires.optional(),
  items: z.array(RulePackItemSchema).min(1).max(RULE_PACK_MAX_ITEMS),
}).strict().superRefine((pack, ctx) => {
  const ids = new Set<string>();
  const targets = new Set<string>();
  pack.items.forEach((item, index) => {
    if (ids.has(item.id)) ctx.addIssue({ code: 'custom', path: ['items', index, 'id'], message: `Item id '${item.id}' is used twice`, ...keyed('duplicate') });
    ids.add(item.id);
    const target = item.kind === 'setting' ? `setting:${item.setting}` : item.kind === 'tweak' ? `tweak:${item.tweak}` : null;
    if (target && targets.has(target)) {
      ctx.addIssue({ code: 'custom', path: ['items', index], message: `Two items change ${target}`, ...keyed('duplicate') });
    }
    if (target) targets.add(target);
  });
  if (new TextEncoder().encode(JSON.stringify(pack)).byteLength > RULE_PACK_MAX_BYTES) {
    ctx.addIssue({ code: 'custom', path: [], message: `The pack is larger than ${RULE_PACK_MAX_BYTES / 1024} KB`, ...keyed('tooBig') });
  }
});
export type RulePack = z.output<typeof RulePackSchema>;

/** Import: the parsed pack file; `replace` overwrites an imported pack with the same id. */
export const ImportRulePackSchema = z.object({ pack: RulePackSchema, replace: z.boolean().default(false) }).strict();
export type ImportRulePackInput = z.input<typeof ImportRulePackSchema>;

const ItemIds = z.array(z.string().regex(RULE_PACK_ITEM_ID_PATTERN)).min(1).max(RULE_PACK_MAX_ITEMS)
  .transform((ids) => [...new Set(ids)]);

/** Apply the chosen items of a pack to one zone. */
export const ApplyRulePackSchema = z.object({ items: ItemIds }).strict();
/** Remove the rules a pack created on one zone (all of them when `items` is left out). */
export const RemoveRulePackRulesSchema = z.object({ items: ItemIds.optional() }).strict();
/** Preview or roll out the chosen items of a pack on several zones (a bulk job). */
export const BulkRulePackSchema = z.object({
  zoneIds: z.array(z.string().trim().min(1).max(64)).min(1).max(500).transform((ids) => [...new Set(ids)]),
  items: ItemIds,
}).strict();

// ---------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------

export type RulePackSource = 'builtin' | 'imported';

export interface RulePackSummary {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  homepage: string | null;
  source: RulePackSource;
  /** Lowest plan on which every item can be applied. */
  minPlan: PlanTier;
  counts: { settings: number; rules: number };
  importedBy: string | null;
  importedAt: number | null;
  updatedAt: number | null;
}

export interface RulePackDetail extends RulePackSummary {
  pack: RulePack;
}

/** One item of a pack against one zone. */
export interface RulePackPreviewItem {
  id: string;
  kind: RulePackItem['kind'];
  title: string;
  explain: string;
  optional: boolean;
  /** `rule`: the phase it goes to; otherwise the setting or tweak. */
  target: string;
  /** Endpoint written, for display. */
  api: string;
  /** Lowest plan the item needs. */
  minPlan: PlanTier;
  /** Capability the write needs. */
  capability: string;
  /** `change`: applying writes; `unchanged`: already in place; `blocked`: cannot be applied here (see `reason`). */
  status: 'change' | 'unchanged' | 'blocked' | 'error';
  /** Why the item is blocked or could not be read. */
  reason: string | null;
  blockedBy: 'plan' | 'quota' | 'rules' | null;
  /** Rules: what applying does. */
  ruleAction: 'create' | 'update' | null;
  current: unknown;
  desired: unknown;
}

export interface RulePackPreview {
  pack: RulePackSummary;
  zone: { cfZoneId: string; name: string; plan: PlanTier };
  items: RulePackPreviewItem[];
  /** Rules of this pack already on the zone, including items the pack no longer has. */
  installedRules: Array<{ phase: string; ref: string; itemId: string; description: string }>;
  /** Rule quota of each phase the pack's rules go to (phases that could not be read are left out). */
  quota: Array<{ phase: string; used: number; limit: number }>;
}

export type RulePackItemOutcome = 'changed' | 'unchanged' | 'skipped' | 'failed';

export interface RulePackItemResult {
  id: string;
  status: RulePackItemOutcome;
  /** Resource written (`setting:<id>`, `tweak:<id>`, `ruleset:<phase>`), for undo by snapshot. */
  resource: string;
  snapshotId: string | null;
  error: string | null;
}

export interface RulePackApplyResult {
  pack: { id: string; name: string; version: string };
  items: RulePackItemResult[];
  summary: Record<RulePackItemOutcome, number>;
}

export interface RulePackRemoveResult {
  removed: Array<{ phase: string; ref: string; snapshotId: string | null }>;
  failed: Array<{ phase: string; ref: string; error: string }>;
}

/** One zone of a pack's dry run on several zones (`POST /api/rule-packs/:id/dry-run`). */
export interface RulePackZoneDryRun {
  cfZoneId: string;
  zoneName: string;
  plan: PlanTier;
  changes: number;
  unchanged: number;
  blocked: number;
  items: Array<Pick<RulePackPreviewItem, 'id' | 'title' | 'status' | 'reason' | 'blockedBy'>>;
}

export interface RulePackDryRun {
  dryRun: true;
  pack: { id: string; name: string; version: string };
  zones: Array<RulePackZoneDryRun | { cfZoneId: string; error: string }>;
}
