import { z } from 'zod';
import { FORMATS, isEmail, isIpOrCidr, keyed } from './validation';

/**
 * Cloudflare Zero Trust Gateway of an account (`/accounts/{account_id}/gateway/…`): the DNS, network (L4) and HTTP
 * policies that filter the organisation's traffic, the lists those policies match against, the DNS locations
 * offices resolve through, and the account-wide Gateway settings.
 *
 * Custom issues carry `params.key` = `gw…`; the web words them as `fv_gw…` (see the gateway i18n files).
 */

const gwKey = (key: 'gwAction' | 'gwCondition' | 'gwOverride' | 'gwL4Override' | 'gwRedirect' | 'gwListValue' | 'gwDuplicateIds' | 'gwNetwork') =>
  ({ params: { key } });

// =======================================================================================
// Rules
// =======================================================================================

/** The policy kinds FlareHub edits. Cloudflare also has `egress` and `dns_resolver` rules; those are shown and kept, not edited. */
export const GATEWAY_FILTERS = ['dns', 'l4', 'http'] as const;
export type GatewayFilter = (typeof GATEWAY_FILTERS)[number];

/** Every action Cloudflare knows (`on` = inspect, `off` = do not inspect, `noscan` = do not scan …). */
export const GATEWAY_RULE_ACTIONS = [
  'on', 'off', 'allow', 'block', 'scan', 'noscan', 'safesearch', 'ytrestricted', 'isolate', 'noisolate', 'override', 'l4_override',
  'egress', 'resolve', 'quarantine', 'redirect', 'forward',
] as const;
export type GatewayRuleAction = (typeof GATEWAY_RULE_ACTIONS)[number];

/** Actions offered per filter, most common first. */
export const GATEWAY_FILTER_ACTIONS: Record<GatewayFilter, readonly GatewayRuleAction[]> = {
  dns: ['block', 'allow', 'override', 'safesearch', 'ytrestricted'],
  l4: ['block', 'allow', 'l4_override'],
  http: ['block', 'allow', 'off', 'on', 'isolate', 'noisolate', 'noscan', 'scan', 'redirect'],
};

export function actionFitsFilter(filter: GatewayFilter, action: string): boolean {
  return (GATEWAY_FILTER_ACTIONS[filter] as readonly string[]).includes(action);
}

/** Rule settings FlareHub edits; every other setting a rule has is kept as it is. */
export interface GatewayRuleSettings {
  /** DNS block: show the account's block page. */
  blockPageEnabled?: boolean;
  /** DNS / HTTP block: the reason the block page shows. */
  blockReason?: string;
  /** DNS override: answer with these addresses … */
  overrideIps?: string[];
  /** … or with this host's addresses. */
  overrideHost?: string;
  /** Network override: send the traffic here instead. */
  l4override?: { ip: string; port: number };
  /** HTTP redirect. */
  redirect?: { targetUri: string; preservePathAndQuery: boolean; includeContext: boolean };
  /** HTTP block: a custom block page URL for this rule. */
  blockPage?: { targetUri: string; includeContext: boolean };
}

/** The rule settings each action may carry in FlareHub's editor. */
export const GATEWAY_ACTION_SETTINGS: Partial<Record<`${GatewayFilter}:${GatewayRuleAction}`, ReadonlyArray<keyof GatewayRuleSettings>>> = {
  'dns:block': ['blockPageEnabled', 'blockReason'],
  'dns:override': ['overrideIps', 'overrideHost'],
  'l4:l4_override': ['l4override'],
  'http:block': ['blockReason', 'blockPage'],
  'http:redirect': ['redirect'],
};

/** The `rule_settings` keys of Cloudflare that the editor owns, by setting. */
export const GATEWAY_SETTING_KEYS: Record<keyof GatewayRuleSettings, string> = {
  blockPageEnabled: 'block_page_enabled',
  blockReason: 'block_reason',
  overrideIps: 'override_ips',
  overrideHost: 'override_host',
  l4override: 'l4override',
  redirect: 'redirect',
  blockPage: 'block_page',
};

const IP = z.union([z.ipv4(), z.ipv6()]);
const HttpUrl = z.url({ protocol: /^https?$/ }).max(2048);

const RuleSettingsSchema = z.object({
  blockPageEnabled: z.boolean().optional(),
  blockReason: z.string().trim().max(1024).optional(),
  overrideIps: z.array(z.string().trim().pipe(IP)).max(16).optional(),
  overrideHost: z.string().trim().toLowerCase().max(253)
    .refine((value) => value === '' || FORMATS.hostname.test(value), { message: 'Enter a hostname such as app.example.com', ...keyed('hostname') })
    .transform((value) => value || undefined).optional(),
  l4override: z.object({ ip: z.string().trim().pipe(IP), port: z.number().int().min(1).max(65535) }).strict().optional(),
  redirect: z.object({ targetUri: HttpUrl, preservePathAndQuery: z.boolean().default(false), includeContext: z.boolean().default(false) }).strict().optional(),
  blockPage: z.object({ targetUri: HttpUrl, includeContext: z.boolean().default(false) }).strict().optional(),
}).strict();

const Expression = z.string().trim().max(10_000);

/**
 * One rule as the editor sends it. `identity` and `devicePosture` are optional: left out, the rule keeps the ones
 * it has. Settings for another action are dropped by the server.
 */
export const GatewayRuleSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(200),
  description: z.string().trim().max(500).default(''),
  filter: z.enum(GATEWAY_FILTERS),
  action: z.enum(GATEWAY_RULE_ACTIONS),
  enabled: z.boolean().default(true),
  traffic: Expression.default(''),
  identity: Expression.optional(),
  devicePosture: Expression.optional(),
  settings: RuleSettingsSchema.default({}),
}).strict().superRefine((rule, ctx) => {
  if (!actionFitsFilter(rule.filter, rule.action)) {
    ctx.addIssue({ code: 'custom', path: ['action'], message: `${rule.action} is not an action of ${rule.filter} rules`, ...gwKey('gwAction') });
  }
  if (!rule.traffic && !rule.identity && !rule.devicePosture) {
    ctx.addIssue({ code: 'custom', path: ['traffic'], message: 'Add at least one condition', ...gwKey('gwCondition') });
  }
  const s = rule.settings;
  if (rule.filter === 'dns' && rule.action === 'override' && !s.overrideIps?.length && !s.overrideHost) {
    ctx.addIssue({ code: 'custom', path: ['settings', 'overrideIps'], message: 'Enter the addresses or the host to answer with', ...gwKey('gwOverride') });
  }
  if (rule.filter === 'l4' && rule.action === 'l4_override' && !s.l4override) {
    ctx.addIssue({ code: 'custom', path: ['settings', 'l4override', 'ip'], message: 'Enter the address and port to send the traffic to', ...gwKey('gwL4Override') });
  }
  if (rule.filter === 'http' && rule.action === 'redirect' && !s.redirect) {
    ctx.addIssue({ code: 'custom', path: ['settings', 'redirect', 'targetUri'], message: 'Enter the URL to redirect to', ...gwKey('gwRedirect') });
  }
});
export type GatewayRuleInput = z.input<typeof GatewayRuleSchema>;
export type GatewayRuleValues = z.output<typeof GatewayRuleSchema>;

export const ToggleGatewayRuleSchema = z.object({ enabled: z.boolean() }).strict();

/** The new order of one filter's rules, first to last; every rule of the filter, once. */
export const ReorderGatewayRulesSchema = z.object({
  filter: z.enum(GATEWAY_FILTERS),
  ids: z.array(z.string().trim().min(1).max(64)).min(1).max(1000)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'Each rule may appear once', ...gwKey('gwDuplicateIds') }),
}).strict();

export interface GatewayRule {
  id: string;
  name: string;
  description: string;
  action: string;
  enabled: boolean;
  /** `dns`, `l4`, `http`, or a kind FlareHub only shows (`egress`, `dns_resolver`). */
  filter: string;
  precedence: number;
  traffic: string;
  identity: string;
  devicePosture: string;
  settings: GatewayRuleSettings;
  /** Other `rule_settings` keys the rule has, kept untouched by edits. */
  otherSettings: string[];
  /** The rule only runs on a schedule (DNS). */
  scheduled: boolean;
  /** Shared from a parent organisation: Cloudflare refuses changes. */
  readOnly: boolean;
  warning: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** Lists a Gateway expression matches against: `$<list id>`, the id with or without dashes (normalised: lower case, no dashes). */
export function gatewayListReferences(expression: string): string[] {
  const found = new Set<string>();
  for (const match of expression.matchAll(/\$([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})(?![0-9a-z_-])/gi)) {
    found.add(normalizeGatewayId(match[1]!));
  }
  return [...found];
}

export const normalizeGatewayId = (id: string) => id.replace(/-/g, '').toLowerCase();

// =======================================================================================
// Categories and applications
// =======================================================================================

export interface GatewayCategory {
  id: number;
  name: string;
  description: string;
  /** `premium` needs a paid plan; `blocked` is blocked for everyone; `noBlock` cannot be blocked. */
  class: string | null;
  beta: boolean;
  subcategories: GatewayCategory[];
}

export interface GatewayApplication {
  id: number;
  name: string;
  /** The application type it belongs to (`null` for a type itself). */
  typeId: number | null;
}

export interface GatewayCatalog {
  categories: GatewayCategory[];
  applications: GatewayApplication[];
  applicationTypes: GatewayApplication[];
}

// =======================================================================================
// Lists
// =======================================================================================

export const GATEWAY_LIST_TYPES = ['SERIAL', 'URL', 'DOMAIN', 'EMAIL', 'IP', 'CATEGORY', 'LOCATION', 'DEVICE', 'AAGUID'] as const;
export type GatewayListType = (typeof GATEWAY_LIST_TYPES)[number];
/** List types FlareHub creates and edits; the others are shown read-only. */
export const GATEWAY_EDITABLE_LIST_TYPES = ['DOMAIN', 'URL', 'IP', 'EMAIL', 'SERIAL'] as const;
export type GatewayEditableListType = (typeof GATEWAY_EDITABLE_LIST_TYPES)[number];
/** Cloudflare's limit per request; larger lists are filled in several changes. */
export const GATEWAY_LIST_MAX_ITEMS = 1000;

/** A URL list entry: a host with an optional path, with or without the scheme. */
function isGatewayUrl(value: string): boolean {
  if (/\s/.test(value)) return false;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    return /^https?:$/.test(url.protocol) && (FORMATS.hostname.test(url.hostname) || IP.safeParse(url.hostname.replace(/^\[|\]$/g, '')).success);
  } catch {
    return false;
  }
}

/** Whether a value fits a list of the given type (the shapes Cloudflare accepts). */
export function isGatewayListValue(type: GatewayListType, value: string): boolean {
  switch (type) {
    case 'DOMAIN': return FORMATS.listHostname.test(value);
    case 'URL': return value.length <= 2048 && isGatewayUrl(value);
    case 'IP': return isIpOrCidr(value);
    case 'EMAIL': return isEmail(value);
    case 'SERIAL': return /^[A-Za-z0-9:_.-]{1,128}$/.test(value);
    default: return value.length > 0 && value.length <= 1024;
  }
}

/** How a pasted value is stored: domains and emails in lower case, whitespace trimmed. */
export function normalizeGatewayListValue(type: GatewayListType, value: string): string {
  const trimmed = value.trim();
  return type === 'DOMAIN' || type === 'EMAIL' ? trimmed.toLowerCase() : trimmed;
}

/** Splits pasted text into values: one per line, or separated by commas; `#` starts a comment. */
export function splitGatewayListText(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.replace(/#.*$/, '')).flatMap((line) => line.split(',')).map((value) => value.trim()).filter(Boolean);
}

const ItemValue = z.string().trim().min(1).max(2048);
const ListItem = z.object({ value: ItemValue, description: z.string().trim().max(500).optional() }).strict();

/** Issues for values that do not fit the list type, at `<path>.<index>.value` (or `<path>.<index>` for plain values). */
export function gatewayListValueIssues(type: GatewayListType, values: readonly string[], path: string, ctx: z.RefinementCtx, nested = true) {
  values.forEach((value, index) => {
    if (!isGatewayListValue(type, normalizeGatewayListValue(type, value))) {
      ctx.addIssue({ code: 'custom', path: nested ? [path, index, 'value'] : [path, index], message: `Not a valid ${type.toLowerCase()} entry`, params: { key: 'gwListValue', type } });
    }
  });
}

export const CreateGatewayListSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(200),
  description: z.string().trim().max(500).default(''),
  type: z.enum(GATEWAY_EDITABLE_LIST_TYPES),
  items: z.array(ListItem).max(GATEWAY_LIST_MAX_ITEMS).default([]),
}).strict().superRefine((list, ctx) => gatewayListValueIssues(list.type, list.items.map((item) => item.value), 'items', ctx));
export type CreateGatewayListInput = z.input<typeof CreateGatewayListSchema>;

export const UpdateGatewayListSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(200),
  description: z.string().trim().max(500).default(''),
}).strict();
export type UpdateGatewayListInput = z.input<typeof UpdateGatewayListSchema>;

/** Items to add and values to take out; the server checks the values against the list's type. */
export const PatchGatewayListItemsSchema = z.object({
  append: z.array(ListItem).max(GATEWAY_LIST_MAX_ITEMS).default([]),
  remove: z.array(ItemValue).max(GATEWAY_LIST_MAX_ITEMS).default([]),
}).strict().refine((patch) => patch.append.length + patch.remove.length > 0, { message: 'Nothing to change', ...keyed('nothingToUpdate') });
export type PatchGatewayListItemsInput = z.input<typeof PatchGatewayListItemsSchema>;

export interface GatewayList {
  id: string;
  name: string;
  description: string;
  type: GatewayListType;
  count: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface GatewayListItem {
  value: string;
  description: string;
  createdAt: string | null;
}

// =======================================================================================
// Locations
// =======================================================================================

/** A location's source network: an IPv4 address or a CIDR of at most /24. */
function isLocationNetwork(value: string): boolean {
  if (z.ipv4().safeParse(value).success) return true;
  if (!z.cidrv4().safeParse(value).success) return false;
  return Number(value.split('/')[1]) >= 24;
}

export const GatewayLocationSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(200),
  networks: z.array(z.string().trim().refine(isLocationNetwork, { message: 'Enter an IPv4 address or a network of /24 or smaller', ...gwKey('gwNetwork') }))
    .max(50).default([]).transform((networks) => [...new Set(networks)]),
  clientDefault: z.boolean().default(false),
  ecsSupport: z.boolean().default(false),
}).strict();
export type GatewayLocationInput = z.input<typeof GatewayLocationSchema>;

export interface GatewayLocation {
  id: string;
  name: string;
  clientDefault: boolean;
  ecsSupport: boolean;
  networks: string[];
  /** DNS over HTTPS subdomain; the DoH URL and DoT host are made from it. */
  dohSubdomain: string | null;
  dohUrl: string | null;
  dotHost: string | null;
  ipv4Destination: string | null;
  ipv4DestinationBackup: string | null;
  ipv6Destination: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

// =======================================================================================
// Account settings
// =======================================================================================

export const GATEWAY_BLOCK_PAGE_MODES = ['', 'customized_block_page', 'redirect_uri'] as const;

export const GatewaySettingsPatchSchema = z.object({
  tlsDecrypt: z.boolean().optional(),
  activityLog: z.boolean().optional(),
  protocolDetection: z.boolean().optional(),
  browserIsolation: z.object({ urlBrowserIsolationEnabled: z.boolean().optional(), nonIdentityEnabled: z.boolean().optional() }).strict().optional(),
  blockPage: z.object({
    enabled: z.boolean().optional(),
    name: z.string().trim().max(200).optional(),
    headerText: z.string().trim().max(500).optional(),
    footerText: z.string().trim().max(500).optional(),
    mailtoAddress: z.union([z.literal(''), z.email()]).optional(),
    backgroundColor: z.union([z.literal(''), z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use the #rrggbb format')]).optional(),
  }).strict().optional(),
}).strict().refine((patch) => Object.values(patch).some((value) => value !== undefined), { message: 'Nothing to change', ...keyed('nothingToUpdate') });
export type GatewaySettingsPatch = z.input<typeof GatewaySettingsPatchSchema>;

export interface GatewayBlockPage {
  enabled: boolean;
  mode: string;
  name: string;
  headerText: string;
  footerText: string;
  mailtoAddress: string;
  backgroundColor: string;
  targetUri: string;
  /** Shared from a parent organisation. */
  readOnly: boolean;
}

export interface GatewaySettings {
  tlsDecrypt: boolean;
  activityLog: boolean;
  protocolDetection: boolean;
  /** `null` when the account has no browser isolation settings. */
  browserIsolation: { urlBrowserIsolationEnabled: boolean; nonIdentityEnabled: boolean } | null;
  blockPage: GatewayBlockPage;
  /** Every other setting, read-only here and kept as it is. */
  other: Array<{ key: string; value: unknown }>;
  updatedAt: string | null;
}

// =======================================================================================
// Availability
// =======================================================================================

/** The account has no Zero Trust (or the credential cannot read it): a state of the account, not an error. */
export type GatewayUnavailable = { available: false; reason: 'permission' | 'unavailable'; message: string };
export type GatewayStatus = { available: true; gatewayTag: string | null; providerName: string | null } | GatewayUnavailable;
