import { z } from 'zod';
import type { ZoneRef } from './core-api';
import { FORMAT_HINTS, FORMATS, formatted } from './validation';
import type { PlanTier } from './zone-settings';

/**
 * A zone's Security tab: WAF managed rules, HTTP DDoS overrides, bot protection, security events, IP access rules,
 * User Agent Blocking and Zone Lockdown, Zone Hold and security.txt, leaked credentials detection, client-side
 * security (Page Shield) and API Shield. The server builds these answers; the web app reads them.
 */

/** Longest rule expression FlareHub sends to the Rulesets Engine. */
export const RULE_EXPRESSION_MAX_LENGTH = 4096;

/** `{ enabled }` switches that write a snapshotted zone resource answer with this. */
export interface SecurityStatusResult {
  enabled: boolean;
  snapshotId: string | null;
  changed: boolean;
}

// ---- WAF managed rules (`/api/zones/:zoneId/waf/managed`) -------------------------------------

export const OWASP_ID = '4814384a9e5d4991b9815dcfc25d2f1f';
/** "949110: Inbound Anomaly Score Exceeded", the OWASP rule that acts once the score reaches the threshold. */
export const OWASP_SCORE_RULE = '6179ae15870a4bb7b2d480d4843b323c';
/** Cloudflare's sensitivity names for the OWASP anomaly score threshold. */
export const OWASP_THRESHOLDS = { high: 25, medium: 40, low: 60 } as const;
/** Actions the dashboard offers for managed rule overrides. */
export const MANAGED_ACTIONS = ['block', 'managed_challenge', 'js_challenge', 'challenge', 'log'] as const;
export type ManagedAction = (typeof MANAGED_ACTIONS)[number];

export type ManagedKey = 'cloudflare' | 'owasp' | 'credentials' | 'free';

export interface ManagedCategoryOverride {
  category: string;
  action?: string;
  enabled?: boolean;
}

export interface ManagedRuleOverride {
  id: string;
  action?: string;
  enabled?: boolean;
  score_threshold?: number;
}

export interface ManagedOverrides {
  action?: string;
  enabled?: boolean;
  categories: ManagedCategoryOverride[];
  rules: ManagedRuleOverride[];
}

export interface OwaspSettings {
  /** 1 (fewest false positives) to 4 (strictest): levels above it are switched off. */
  paranoiaLevel: number;
  /** Anomaly score threshold; `null` keeps Cloudflare's default (40, medium). */
  scoreThreshold: number | null;
  /** Action once the threshold is reached; `null` keeps Cloudflare's default (block). */
  action: string | null;
}

export interface ManagedRulesetInfo {
  id: string;
  name: string;
  description: string;
  version: string | null;
  lastUpdated: string | null;
  key: ManagedKey | null;
  /** Plans that may deploy it, when known. */
  plans: PlanTier[] | null;
  /** Whether this zone's plan may deploy it (true when unknown: Cloudflare decides). */
  available: boolean;
  deprecated: boolean;
}

export interface ManagedDeployment {
  ruleId: string;
  rulesetId: string;
  name: string;
  enabled: boolean;
  /** Which requests it runs on; `true` is all of them. */
  expression: string;
  overrides: ManagedOverrides;
  owasp: OwaspSettings | null;
  /** 1-based position in the phase. */
  position: number;
}

export type WafSkipTarget =
  | { kind: 'all' }
  | { kind: 'rulesets'; rulesetIds: string[] }
  | { kind: 'rules'; rules: Record<string, string[]> };

export interface WafException {
  ruleId: string;
  description: string;
  expression: string;
  enabled: boolean;
  /** `null` for a skip FlareHub cannot describe: everything else about the exception can be edited, its skip is kept. */
  skip: WafSkipTarget | null;
  logging: boolean;
  position: number;
  /** No deployment it skips comes after it, so it has no effect. */
  ineffective: boolean;
}

export interface ManagedOverview {
  entrypointId: string | null;
  regexAllowed: boolean;
  rulesets: ManagedRulesetInfo[];
  deployments: ManagedDeployment[];
  exceptions: WafException[];
  /** Rules of the phase that are neither: left as they are. */
  otherRules: number;
}

/** `GET …/waf/managed`. */
export interface ManagedOverviewResponse extends ManagedOverview {
  zone: ZoneRef;
}

export interface ManagedRule {
  id: string;
  description: string;
  action: string;
  enabled: boolean;
  categories: string[];
}

/** A managed ruleset's rules and tags (tag → number of rules), to choose overrides and exceptions from. */
export interface ManagedRulesetDetail {
  ruleset: ManagedRulesetInfo;
  rules: ManagedRule[];
  categories: Array<{ name: string; count: number }>;
}

export interface WafWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: ManagedOverview;
}

const RuleId = formatted('cfId');
const RuleAction = z.string().regex(/^[a-z_]{2,32}$/, 'Expected a Rulesets Engine action name');
const RuleExpression = z.string().trim().min(1).max(RULE_EXPRESSION_MAX_LENGTH);

const ManagedOverridesSchema = z.object({
  action: RuleAction.optional(),
  enabled: z.boolean().optional(),
  categories: z.array(z.object({
    category: z.string().trim().min(1).max(100),
    action: RuleAction.optional(),
    enabled: z.boolean().optional(),
  }).strict()).max(500).default([]),
  rules: z.array(z.object({
    id: RuleId,
    action: RuleAction.optional(),
    enabled: z.boolean().optional(),
    score_threshold: z.number().int().min(1).max(1000).optional(),
  }).strict()).max(5000).default([]),
}).strict();

/** Deploy a managed ruleset, or replace a deployment's scope and overrides. */
export const WafDeploymentSchema = z.object({
  enabled: z.boolean().default(true),
  expression: RuleExpression.default('true'),
  overrides: ManagedOverridesSchema.default({ categories: [], rules: [] }),
  owasp: z.object({
    paranoiaLevel: z.number().int().min(1).max(4),
    scoreThreshold: z.number().int().min(1).max(1000).nullable(),
    action: RuleAction.nullable(),
  }).strict().optional(),
}).strict();
export type WafDeploymentInput = z.input<typeof WafDeploymentSchema>;

export const WafToggleSchema = z.object({ enabled: z.boolean() }).strict();

const WafSkipSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }).strict(),
  z.object({ kind: z.literal('rulesets'), rulesetIds: z.array(RuleId).min(1).max(20) }).strict(),
  z.object({ kind: z.literal('rules'), rules: z.record(RuleId, z.array(RuleId).min(1).max(1000)) }).strict()
    .refine((skip) => Object.keys(skip.rules).length > 0, 'Choose at least one rule to skip'),
]);

const WafExceptionFields = {
  description: z.string().trim().max(500),
  expression: RuleExpression,
  enabled: z.boolean(),
  logging: z.boolean(),
  skip: WafSkipSchema,
};

export const WafExceptionSchema = z.object({
  ...WafExceptionFields,
  description: WafExceptionFields.description.default(''),
  enabled: WafExceptionFields.enabled.default(true),
  logging: WafExceptionFields.logging.default(true),
}).strict();
export type WafExceptionInput = z.input<typeof WafExceptionSchema>;

/** `first: true` moves the exception to the top of the phase, so it applies to every deployment. */
export const WafExceptionPatchSchema = z.object({ ...WafExceptionFields, first: z.literal(true) }).partial().strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide fields to change');
export type WafExceptionPatchInput = z.input<typeof WafExceptionPatchSchema>;

// ---- HTTP DDoS Attack Protection overrides (`/api/zones/:zoneId/ddos/http`) ---------------------

/** High (Cloudflare's default), medium, low and "essentially off". */
export const DDOS_SENSITIVITIES = ['default', 'medium', 'low', 'eoff'] as const;
/** Log needs Enterprise with Advanced DDoS Protection. */
export const DDOS_ACTIONS = ['block', 'managed_challenge', 'challenge', 'log'] as const;
export type DdosSensitivity = (typeof DDOS_SENSITIVITIES)[number];
export type DdosAction = (typeof DDOS_ACTIONS)[number];

export interface DdosLevels {
  action?: DdosAction;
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
  /** Which requests it applies to; `true` is all of them. */
  expression: string;
  enabled: boolean;
  overrides: DdosOverrides;
  /** 1-based position in the phase: the first matching override applies. */
  position: number;
  /** An enabled override for all requests comes before it, so it never applies. */
  ineffective: boolean;
}

export interface DdosOverview {
  entrypointId: string | null;
  managed: { id: string; name: string; description: string; version: string | null; lastUpdated: string | null };
  /** Scoped overrides, more than one override and the `log` action (Enterprise with Advanced DDoS Protection). */
  advanced: boolean;
  maxOverrides: number;
  regexAllowed: boolean;
  overrides: DdosOverride[];
  /** Rules of the phase that are not overrides of the HTTP DDoS ruleset: left as they are. */
  otherRules: number;
}

/** `GET …/ddos/http`. */
export interface DdosOverviewResponse extends DdosOverview {
  zone: ZoneRef;
}

export interface DdosWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: DdosOverview;
}

const DdosLevelFields = {
  action: z.enum(DDOS_ACTIONS).optional(),
  sensitivity_level: z.enum(DDOS_SENSITIVITIES).optional(),
};

const DdosOverridesSchema = z.object({
  ...DdosLevelFields,
  categories: z.array(z.object({ category: z.string().trim().min(1).max(100), ...DdosLevelFields }).strict()).max(200).default([]),
  rules: z.array(z.object({ id: RuleId.transform((id) => id.toLowerCase()), ...DdosLevelFields }).strict()).max(1000).default([]),
}).strict();

const DdosOverrideFields = {
  description: z.string().trim().max(500),
  expression: RuleExpression,
  overrides: DdosOverridesSchema,
};

export const DdosOverrideSchema = z.object({
  description: DdosOverrideFields.description.default(''),
  expression: DdosOverrideFields.expression.default('true'),
  enabled: z.boolean().default(true),
  overrides: DdosOverrideFields.overrides,
}).strict();
export type DdosOverrideInput = z.input<typeof DdosOverrideSchema>;

/** `first: true` moves the override to the top of the phase, in front of an override for all requests. */
export const DdosOverridePatchSchema = z.object({ ...DdosOverrideFields, enabled: z.boolean(), first: z.literal(true) }).partial().strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide fields to change');
export type DdosOverridePatchInput = z.input<typeof DdosOverridePatchSchema>;

// ---- Bot protection (`/api/zones/:zoneId/bots`) -----------------------------------------------

/** Bot Fight Mode (Free), Super Bot Fight Mode (Pro; Business and up), or Bot Management (Enterprise subscription). */
export type BotVariant = 'fight_mode' | 'sbfm_pro' | 'sbfm_biz' | 'enterprise';

/**
 * Every bot setting FlareHub reads and edits, as Cloudflare names it. Cloudflare reports only the settings of the
 * zone's product; `PATCH …/bots` takes any subset (the server refuses the ones the product does not have).
 */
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
  variant: BotVariant;
  /** The settings Cloudflare reports for the zone, the only ones it may change. */
  settings: BotSettings;
  usingLatestModel: boolean | null;
  /** Settings of a product the zone no longer has that are still active (after a plan change). */
  stale: Record<string, unknown> | null;
}

/** `GET …/bots`. */
export interface BotOverviewResponse extends BotOverview {
  zone: ZoneRef;
}

export interface BotWriteResult {
  snapshotId: string | null;
  changed: boolean;
  overview: BotOverview;
}

// ---- Security events (`/api/zones/:zoneId/security-events`) ------------------------------------
// The query schema stays on the server: checking an IP address needs `node:net`.

export type SecurityEventRange = '1h' | '24h' | '7d' | '30d';
export type SecurityEventFilterKey = 'action' | 'source' | 'ruleId' | 'country' | 'ip' | 'asn' | 'host' | 'path' | 'method' | 'userAgent' | 'ray';
export type SecurityEventFilters = Partial<Record<SecurityEventFilterKey, string>>;
export type SecurityEventTopList = 'actions' | 'sources' | 'rules' | 'countries' | 'hosts' | 'paths' | 'ips' | 'asns' | 'userAgents';
export type SecurityEventBucket = 'minute' | 'hour' | 'day';

export interface SecurityEventTopEntry {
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

export interface SecurityEventSeriesPoint { ts: number; block: number; challenge: number; other: number }

export interface SecurityEventsOverview {
  available: boolean;
  /** `groups`: exact counts. `sample`: counts estimated from up to `sampleSize` single events. */
  basis: 'groups' | 'sample';
  range: SecurityEventRange;
  since: string;
  until: string;
  /** The zone cannot look this far back or this wide: `since` was moved forward. */
  clamped: boolean;
  /** The widest range this zone can query. */
  maxRangeMs: number;
  bucket: SecurityEventBucket;
  filters: SecurityEventFilters;
  total: number;
  series: SecurityEventSeriesPoint[];
  top: Partial<Record<SecurityEventTopList, SecurityEventTopEntry[]>>;
  events: SecurityEvent[];
  /** Start of the window the single events come from (narrower when that dataset reaches less far). */
  eventsSince: string;
  sampleSize?: number;
  /** The sample holds every event in the window, so the estimate is a count. */
  sampleComplete?: boolean;
}

/** `GET …/security-events`. */
export interface SecurityEventsOverviewResponse extends SecurityEventsOverview {
  zone: ZoneRef;
}

// ---- IP access rules (`/api/zones/:zoneId/firewall/access-rules`, `/api/accounts/:accountId/…`) ---------------
// The request schemas stay on the server: checking an address needs `node:net`.

/** Who a rule belongs to: this zone, every zone of the account, or every zone of the Cloudflare user. */
export type IpAccessRuleScope = 'zone' | 'account' | 'user';

export interface IpAccessRule {
  id: string;
  mode: string;
  target: string;
  value: string;
  notes: string;
  scope: IpAccessRuleScope;
  createdOn: string | null;
  modifiedOn: string | null;
}

/** The zone's rules and, when the caller can read the account, the account's rules (which apply to the zone too). */
export interface IpAccessRuleList {
  zone: { name: string; plan: PlanTier };
  /** `listed`: the account's own list was read too. `canWrite`: the caller may add and change account rules. */
  account: { id: string; name: string | null; listed: boolean; canWrite: boolean };
  rules: IpAccessRule[];
}

/** Create and update answers. */
export interface IpAccessRuleResult {
  rule: IpAccessRule;
}

// ---- User Agent Blocking and Zone Lockdown (`/api/zones/:zoneId/firewall/ua-rules`, `…/lockdowns`) ----------
// The lockdown schema stays on the server: it checks URLs against the zone and addresses with `node:net`.

/** The four actions the dashboard offers for a user agent rule. */
export const UA_RULE_MODES = ['block', 'managed_challenge', 'js_challenge', 'challenge'] as const;
export type UaRuleMode = (typeof UA_RULE_MODES)[number];

export const UaRuleInputSchema = z.object({
  mode: z.enum(UA_RULE_MODES),
  /** Matched exactly; wildcards are not supported. */
  userAgent: z.string().trim().min(1).max(1024).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'User agent contains control characters'),
  description: z.string().trim().max(1024).default(''),
  paused: z.boolean().default(false),
}).strict();
export type UaRuleInput = z.input<typeof UaRuleInputSchema>;

export interface UaRule {
  id: string;
  mode: string;
  userAgent: string;
  description: string;
  paused: boolean;
}

/** `limit`: rules the zone's plan allows. */
export interface UaRuleList {
  zone: { name: string; plan: PlanTier };
  limit: number;
  rules: UaRule[];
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
  zone: { name: string; plan: PlanTier };
  limit: number;
  rules: Lockdown[];
}

/** Create and update answers of both tools. */
export interface UaRuleResult { rule: UaRule }
export interface LockdownResult { rule: Lockdown }

// ---- Zone Hold and security.txt (`/api/zones/:zoneId/hold`, `…/security-txt`) ------------------------------

/** `released`: off until `releasedUntil`, when Cloudflare turns it back on. */
export type HoldState = 'on' | 'released' | 'off';

export interface ZoneHold {
  state: HoldState;
  includeSubdomains: boolean;
  /** While released: when Cloudflare turns the hold back on. */
  releasedUntil: string | null;
}

/** `available`: whether the plan offers holds (Enterprise). */
export interface ZoneHoldView {
  zone: { name: string; plan: PlanTier };
  available: boolean;
  hold: ZoneHold;
}

/** Answer of every hold write. */
export interface ZoneHoldResult {
  hold: ZoneHold;
}

export const HoldEnableSchema = z.object({ includeSubdomains: z.boolean().default(false) }).strict();
export const HoldUpdateSchema = z.object({ includeSubdomains: z.boolean() }).strict();

const SECURITY_TXT_MAX_ENTRIES = 20;

/** A URI with one of `schemes`; `https:` URLs must parse. */
function securityTxtUri(schemes: string[], label: string) {
  return z.string().trim().max(512).refine((value) => {
    if (!FORMATS.uri.test(value)) return false;
    const scheme = value.slice(0, value.indexOf(':')).toLowerCase();
    if (!schemes.includes(scheme)) return false;
    if (scheme !== 'https') return true;
    try {
      return Boolean(new URL(value).hostname);
    } catch {
      return false;
    }
  }, `${label} must be a ${schemes.map((scheme) => scheme + ':').join(', ')} URI`);
}

const securityTxtList = (schemes: string[], label: string) => z.array(securityTxtUri(schemes, label)).max(SECURITY_TXT_MAX_ENTRIES).default([]);

export const SecurityTxtSchema = z.object({
  enabled: z.boolean().default(true),
  /** How researchers reach you: `mailto:`, `tel:` or an `https:` page. */
  contact: z.array(securityTxtUri(['mailto', 'tel', 'https'], 'Contact')).min(1, 'Add at least one contact').max(SECURITY_TXT_MAX_ENTRIES),
  /** When the file goes stale. RFC 9116 asks for less than a year ahead. */
  expires: z.iso.datetime({ offset: true }),
  /** Where to find the key to encrypt reports with (never the key itself). */
  encryption: securityTxtList(['https', 'dns', 'openpgp4fpr'], 'Encryption'),
  acknowledgments: securityTxtList(['https'], 'Acknowledgments'),
  canonical: securityTxtList(['https'], 'Canonical'),
  policy: securityTxtList(['https'], 'Policy'),
  hiring: securityTxtList(['https'], 'Hiring'),
  preferredLanguages: z.string().trim().max(200).refine((value) => !value || FORMATS.languageTags.test(value), FORMAT_HINTS.languageTags).default(''),
}).strict().superRefine((file, ctx) => {
  // A stale file must not be served; one that is not served may keep its old date (turning off an expired file).
  if (file.enabled && Date.parse(file.expires) <= Date.now()) ctx.addIssue({ code: 'custom', path: ['expires'], message: 'Expires must be in the future while the file is served' });
});
export type SecurityTxtInput = z.input<typeof SecurityTxtSchema>;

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

/** Answer of `PUT …/security-txt`: the file as sent (Cloudflare's update returns none). */
export interface SecurityTxtSaveResult {
  securityTxt: SecurityTxt | null;
}

// ---- Leaked credentials detection (`/api/zones/:zoneId/leaked-credentials`) -------------------------------

const detectionExpression = (label: string) => z.string().trim().max(4096, `${label} expression is too long`)
  .refine((value) => !/[\r\n]/.test(value), `${label} expression must be on one line`);

/** One custom detection: where the username (required) and the password (optional) are in a request. */
export const CredentialDetectionSchema = z.object({
  username: detectionExpression('Username').pipe(z.string().min(1, 'Enter the expression that finds the username')),
  password: detectionExpression('Password').transform((value) => value || undefined).optional(),
}).strict();
export type CredentialDetectionInput = z.input<typeof CredentialDetectionSchema>;

/** A custom detection location: ruleset expressions that find the username (and optionally the password) in a request. */
export interface CredentialDetection {
  id: string;
  username: string;
  password: string | null;
}

/** Create and update answers. */
export interface CredentialDetectionResult {
  detection: CredentialDetection;
}

export interface LeakedCredentialsState {
  enabled: boolean;
  /** Custom detection locations can be added (Enterprise). */
  customAvailable: boolean;
  /** Custom detections; null where they are not available or could not be read. */
  detections: CredentialDetection[] | null;
  /** Request fields the detection sets, with the lowest plan that gets each. */
  fields: Array<{ field: string; minPlan: PlanTier }>;
}

/** `GET …/leaked-credentials`. */
export interface LeakedCredentialsView extends LeakedCredentialsState {
  zone: { name: string; plan: PlanTier };
}

// ---- Client-side security (`/api/zones/:zoneId/client-security`) and API Shield (`…/api-shield`) -----------

/** A list, or why the zone does not have it: below the plan that has it, or not part of what the zone pays for. */
export type ShieldList<T> =
  | { available: true; items: T[]; total: number }
  | { available: false; reason: 'plan'; minPlan: PlanTier }
  | { available: false; reason: 'not_entitled' };

export interface ClientScript {
  id: string;
  url: string;
  host: string;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  firstPageUrl: string | null;
  pageCount: number;
  /** Reported malicious by Cloudflare's threat intelligence (Advanced): the categories, or null when clean. */
  malicious: string[] | null;
  /** Lowest of the script's 1–99 scores (Advanced); lower is more likely malicious. */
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
  /** `allow`, `log`, `add_reporting_directives`, or another of Cloudflare's actions. */
  action: string;
  enabled: boolean;
  expression: string;
  value: string;
}

export interface ClientSecurityState {
  /** null when the zone cannot use client-side security at all (Cloudflare answers 403). */
  settings: { enabled: boolean; useCloudflareReportingEndpoint: boolean; useConnectionUrlPath: boolean; updatedAt: string | null } | null;
  scripts: ShieldList<ClientScript>;
  connections: ShieldList<ClientConnection>;
  cookies: ShieldList<ClientCookie>;
  policies: ShieldList<ClientPolicy>;
}

/** `GET …/client-security`. */
export interface ClientSecurityView extends ClientSecurityState {
  zone: { name: string; plan: PlanTier };
}

export type MitigationAction = 'none' | 'log' | 'block';

export interface ApiOperation {
  id: string;
  method: string;
  host: string;
  endpoint: string;
  lastUpdated: string | null;
  /** The schema that validates the endpoint, when one does. */
  schema: { name: string | null; action: MitigationAction | null } | null;
}

export interface DiscoveredOperation {
  id: string;
  method: string;
  host: string;
  endpoint: string;
  lastUpdated: string | null;
  /** Discovery engines that found it: `ML`, `SessionIdentifier`, `LabelDiscovery`. */
  origin: string[];
  /** `review`, `saved`, `ignored`, or another of Cloudflare's states. */
  state: string;
  /** Average requests per period, and the period in seconds. */
  traffic: { requests: number; periodSeconds: number } | null;
}

export interface ApiSchema {
  id: string;
  name: string;
  kind: string;
  validationEnabled: boolean;
  createdAt: string | null;
}

export interface ApiShieldState {
  limits: { endpoints: number; schemas: number };
  operations: ShieldList<ApiOperation>;
  /** Discovered endpoints waiting for review. */
  discovery: ShieldList<DiscoveredOperation>;
  schemas: ShieldList<ApiSchema>;
  /** What happens to requests that fail schema validation; null where the zone cannot read it. */
  validation: { defaultAction: MitigationAction; override: 'none' | null } | null;
  /** Headers, cookies or JWT claims that identify an API client (`header`, `cookie`, `jwt`); null where unreadable. */
  sessionIdentifiers: Array<{ type: string; name: string }> | null;
}

/** `GET …/api-shield`. */
export interface ApiShieldView extends ApiShieldState {
  zone: { name: string; plan: PlanTier };
}
