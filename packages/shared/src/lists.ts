import { z } from 'zod';
import { checked, formatted, isIpOrCidr, keyed, pattern } from './validation';
import type { PlanTier } from './zone-settings';

/**
 * Custom lists (`/accounts/{account_id}/rules/lists`): named sets of IPs, hostnames, ASNs or URL redirects that rule
 * expressions reference as `$name`. Redirect lists feed Bulk Redirects. Item writes are asynchronous on Cloudflare's
 * side: they return an operation that finishes later, and an account runs one at a time.
 */

export const LIST_KINDS = ['ip', 'hostname', 'asn', 'redirect'] as const;
export type ListKind = (typeof LIST_KINDS)[number];

/** The field each list kind is matched against in a rule expression (`ip.src in $office`); redirect lists only feed Bulk Redirects. */
export const LIST_EXPRESSION_FIELD = { ip: 'ip.src', hostname: 'http.host', asn: 'ip.src.asnum' } as const;
export type ExpressionListKind = keyof typeof LIST_EXPRESSION_FIELD;

/** The list kind a field can be matched against with `in $name`, if any. */
export function listKindForField(field: string): ExpressionListKind | undefined {
  return (Object.keys(LIST_EXPRESSION_FIELD) as ExpressionListKind[]).find((kind) => LIST_EXPRESSION_FIELD[kind] === field);
}

/**
 * Cloudflare's managed IP lists, referenced as `$cf.<name>`. All need Enterprise; every one but `cf.open_proxies` also
 * needs the Advanced application security add-on.
 */
export const MANAGED_IP_LISTS = ['cf.open_proxies', 'cf.anonymizer', 'cf.vpn', 'cf.malware', 'cf.botnetcc'] as const;
export type ManagedIpList = (typeof MANAGED_IP_LISTS)[number];

export const REDIRECT_STATUS_CODES = [301, 302, 307, 308] as const;
export type RedirectStatusCode = (typeof REDIRECT_STATUS_CODES)[number];

/** Items one request may add or replace. */
export const LIST_ITEMS_PER_REQUEST = 10_000;
/** Item ids one delete request may name. */
export const LIST_DELETE_PER_REQUEST = 1_000;
const URL_MAX = 32_768;

export interface ListQuota {
  /** Lists of this family the account may hold. */
  lists: number;
  /** Items across all lists of the family. */
  items: number;
}

/**
 * Limits by the account's best plan: IP, hostname and ASN lists share one quota; redirect lists (Bulk Redirects)
 * have their own. Hostname and ASN lists need Enterprise.
 */
export const LIST_QUOTAS: Record<PlanTier, { custom: ListQuota; redirect: ListQuota; kinds: readonly ListKind[] }> = {
  free: { custom: { lists: 1, items: 10_000 }, redirect: { lists: 5, items: 10_000 }, kinds: ['ip', 'redirect'] },
  pro: { custom: { lists: 10, items: 10_000 }, redirect: { lists: 5, items: 25_000 }, kinds: ['ip', 'redirect'] },
  business: { custom: { lists: 10, items: 10_000 }, redirect: { lists: 5, items: 50_000 }, kinds: ['ip', 'redirect'] },
  enterprise: { custom: { lists: 1_000, items: 500_000 }, redirect: { lists: 25, items: 1_000_000 }, kinds: LIST_KINDS },
};

export const CreateListSchema = z.object({
  name: z.string().trim().min(1).max(50).regex(...pattern('listName')),
  kind: z.enum(LIST_KINDS),
  description: z.string().trim().max(500).default(''),
}).strict();
export type CreateListInput = z.input<typeof CreateListSchema>;

export const UpdateListSchema = z.object({ description: z.string().trim().max(500) }).strict();

/** A redirect source: a URL whose scheme is optional (without one it matches http and https). */
export function isRedirectSource(value: string): boolean {
  const text = value.trim();
  if (!text || /\s/.test(text) || text.startsWith('/')) return false;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'http://' + text;
  try {
    const url = new URL(withScheme);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.includes('.');
  } catch {
    return false;
  }
}

/** A redirect target: an absolute http(s) URL. */
export function isRedirectTarget(value: string): boolean {
  const text = value.trim();
  if (!text || /\s/.test(text)) return false;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Empty comments are left out rather than sent as `""`. */
const comment = z.string().trim().max(500).transform((value) => value || undefined).optional();

export const IpItemSchema = z.object({
  ip: z.string().trim().max(64).pipe(checked('ipOrCidr', isIpOrCidr)),
  comment,
}).strict();

export const HostnameItemSchema = z.object({
  hostname: z.object({
    url_hostname: z.string().trim().toLowerCase().max(253).regex(...pattern('listHostname')),
    /** Wildcards only: `true` matches subdomains alone, `false` the domain itself as well. */
    exclude_exact_hostname: z.boolean().optional(),
  }).strict(),
  comment,
}).strict();

export const AsnItemSchema = z.object({
  asn: z.number().int().min(0).max(4_294_967_295),
  comment,
}).strict();

export const RedirectSchema = z.object({
  source_url: z.string().trim().max(URL_MAX).pipe(checked('redirectSource', isRedirectSource)),
  target_url: z.string().trim().max(URL_MAX).pipe(checked('redirectTarget', isRedirectTarget)),
  status_code: z.union(REDIRECT_STATUS_CODES.map((code) => z.literal(code)) as [z.ZodLiteral<301>, z.ZodLiteral<302>, z.ZodLiteral<307>, z.ZodLiteral<308>]).optional(),
  include_subdomains: z.boolean().optional(),
  subpath_matching: z.boolean().optional(),
  preserve_query_string: z.boolean().optional(),
  preserve_path_suffix: z.boolean().optional(),
}).strict();

export const RedirectItemSchema = z.object({ redirect: RedirectSchema, comment }).strict();

export const LIST_ITEM_SCHEMAS = {
  ip: IpItemSchema,
  hostname: HostnameItemSchema,
  asn: AsnItemSchema,
  redirect: RedirectItemSchema,
} as const;

export type IpItemInput = z.input<typeof IpItemSchema>;
export type HostnameItemInput = z.input<typeof HostnameItemSchema>;
export type AsnItemInput = z.input<typeof AsnItemSchema>;
export type RedirectItemInput = z.input<typeof RedirectItemSchema>;
export type ListItemInput = IpItemInput | HostnameItemInput | AsnItemInput | RedirectItemInput;

/** One item of a `kind` list, typed alike for every kind (a form whose kind is chosen at run time). */
export function listItemSchema(kind: ListKind): z.ZodType<ListItemInput, unknown> {
  return LIST_ITEM_SCHEMAS[kind] as unknown as z.ZodType<ListItemInput, unknown>;
}

/** Items to add or to replace a list with; each is checked against the list's kind. */
export function listItemsSchema(kind: ListKind) {
  return z.object({ items: z.array(listItemSchema(kind)).max(LIST_ITEMS_PER_REQUEST) }).strict();
}

export const ListItemsBodySchema = z.object({ items: z.array(z.unknown()).max(LIST_ITEMS_PER_REQUEST) }).strict();
export const DeleteListItemsSchema = z.object({
  ids: z.array(z.string().regex(/^[0-9a-f]{32}$/i)).min(1).max(LIST_DELETE_PER_REQUEST),
}).strict();

/** The value that identifies an item within its list: adding an item with the same key replaces it. */
export function listItemKey(item: Partial<{ ip: string; hostname: { url_hostname: string }; asn: number; redirect: { source_url: string } }>): string {
  if (item.ip !== undefined) return item.ip;
  if (item.hostname) return item.hostname.url_hostname;
  if (item.asn !== undefined) return String(item.asn);
  if (item.redirect) return item.redirect.source_url;
  return '';
}

// ---------------------------------------------------------------------------------------
// Bulk Redirects: rules in the account's `http_request_redirect` entry point ruleset, each sending requests that
// match a redirect list's source URLs to their targets. The first enabled rule whose list matches wins.
// ---------------------------------------------------------------------------------------

export const BULK_REDIRECT_PHASE = 'http_request_redirect';
/** The request field a bulk redirect rule looks up in its list. */
export const BULK_REDIRECT_KEY = 'http.request.full_uri';

/** Bulk Redirect rules per account, by its best plan. */
export const BULK_REDIRECT_RULE_LIMITS: Record<PlanTier, number> = { free: 15, pro: 15, business: 15, enterprise: 50 };

/** The expression Cloudflare's dashboard writes for a rule that uses `list`. */
export function bulkRedirectExpression(list: string): string {
  return `${BULK_REDIRECT_KEY} in $${list}`;
}

const ruleList = z.string().trim().min(1).max(50).regex(...pattern('listName'));
const ruleDescription = z.string().trim().max(500);

export const CreateBulkRedirectSchema = z.object({
  description: ruleDescription.default(''),
  list: ruleList,
  enabled: z.boolean().default(true),
}).strict();
export type CreateBulkRedirectInput = z.input<typeof CreateBulkRedirectSchema>;

export const UpdateBulkRedirectSchema = z.object({
  description: ruleDescription.optional(),
  list: ruleList.optional(),
  enabled: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update', ...keyed('nothingToUpdate') });

/** Every rule of the entry point, in the order they should run. */
export const ReorderBulkRedirectsSchema = z.object({ ids: z.array(formatted('cfId')).min(1).max(50) }).strict();

// ---- Answers of `/api/accounts/:accountId/rules/{lists,redirects}` -------------------------------

/** A custom list as Cloudflare returns it. */
export interface RuleList {
  id: string;
  name: string;
  description: string;
  kind: ListKind;
  num_items: number;
  num_referencing_filters: number;
  created_on: string;
  modified_on: string;
}

export interface ListRedirect {
  source_url: string;
  target_url: string;
  status_code?: RedirectStatusCode;
  include_subdomains?: boolean;
  subpath_matching?: boolean;
  preserve_query_string?: boolean;
  preserve_path_suffix?: boolean;
}

/** A list item as Cloudflare returns it: one of `ip`, `hostname`, `asn` or `redirect` is set. */
export interface RuleListItem {
  id: string;
  created_on?: string;
  modified_on?: string;
  comment?: string;
  ip?: string;
  hostname?: { url_hostname: string; exclude_exact_hostname?: boolean };
  asn?: number;
  redirect?: ListRedirect;
}

/** Cloudflare's asynchronous bulk operation behind every item write. */
export interface ListOperation {
  id: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  error?: string;
}

export interface ListsOverview {
  lists: RuleList[];
  plan: PlanTier;
  quota: { custom: ListQuota; redirect: ListQuota; kinds: readonly ListKind[] };
}

export interface BulkRedirectRule {
  id: string;
  description: string;
  enabled: boolean;
  /** The redirect list the rule looks up, if it names one. */
  list: string | null;
  expression: string;
  /** The expression is not the plain `http.request.full_uri in $list` (written elsewhere, kept as it is). */
  customExpression: boolean;
  last_updated: string | null;
}

export interface BulkRedirectsOverview {
  rulesetId: string | null;
  plan: PlanTier;
  limit: number;
  rules: BulkRedirectRule[];
}
