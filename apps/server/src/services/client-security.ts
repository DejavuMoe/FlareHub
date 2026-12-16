import { planAllows } from '@flarehub/shared';
import { z } from 'zod';
import { CloudflareApiError, cfFetch, type CfResultInfo } from '../cloudflare/client';
import type { PlanId, ZoneContext } from './zone-context';
import { pageShieldState, zonePath } from './zone-resources';

/**
 * Client-side security, formerly Page Shield (`/zones/{zone_id}/page_shield`): what loads in visitors' browsers.
 * Cloudflare watches the scripts a site's pages run (every plan), the connections those scripts open and the cookies
 * the site sets (Business and up), and enforces content security policies (the paid Advanced add-on, which also
 * flags malicious scripts).
 *
 * FlareHub shows what Cloudflare has seen, newest first, and the on/off switch. The switch is a snapshotted zone
 * resource (`page_shield`); everything else is read-only here.
 */

export const PAGE_SHIELD_PATH = '/page_shield';
/** How many of the newest items a list shows. Cloudflare's page size limit. */
export const LIST_LIMIT = 100;

/** Lowest plan each monitor runs on (developers.cloudflare.com/page-shield). Policies come with the Advanced add-on. */
export const CLIENT_LIST_PLANS = { scripts: 'free', connections: 'business', cookies: 'business' } as const satisfies Record<string, PlanId>;

export const ClientSecurityStatusSchema = z.object({ enabled: z.boolean() }).strict();

/** A list, or why it is not there: below the plan that has it, or not part of what the zone pays for. */
export type ClientList<T> =
  | { available: true; items: T[]; total: number }
  | { available: false; reason: 'plan'; minPlan: PlanId }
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
  action: 'allow' | 'log' | 'add_reporting_directives' | string;
  enabled: boolean;
  expression: string;
  value: string;
}

export interface ClientSecurityView {
  /** null when the zone cannot use client-side security at all (Cloudflare answers 403). */
  settings: { enabled: boolean; useCloudflareReportingEndpoint: boolean; useConnectionUrlPath: boolean; updatedAt: string | null } | null;
  scripts: ClientList<ClientScript>;
  connections: ClientList<ClientConnection>;
  cookies: ClientList<ClientCookie>;
  policies: ClientList<ClientPolicy>;
}

type Raw = Record<string, unknown>;
const record = (value: unknown): Raw => (value && typeof value === 'object' ? value as Raw : {});
const text = (value: unknown) => (typeof value === 'string' ? value : null);
const flag = (value: unknown) => (typeof value === 'boolean' ? value : null);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** Categories when Cloudflare reports the URL or its domain malicious, null otherwise. */
function maliciousOf(raw: Raw): string[] | null {
  const categories = [...new Set([...strings(raw.malicious_url_categories), ...strings(raw.malicious_domain_categories)])];
  return raw.url_reported_malicious === true || raw.domain_reported_malicious === true || categories.length ? categories : null;
}

const SCORES = ['js_integrity_score', 'magecart_score', 'malware_score', 'cryptomining_score'] as const;

export function serializeScript(value: unknown): ClientScript | null {
  const raw = record(value);
  if (typeof raw.id !== 'string' || typeof raw.url !== 'string') return null;
  const scores = SCORES.map((key) => raw[key]).filter((score): score is number => typeof score === 'number');
  return {
    id: raw.id, url: raw.url, host: text(raw.host) ?? '', firstSeenAt: text(raw.first_seen_at), lastSeenAt: text(raw.last_seen_at),
    firstPageUrl: text(raw.first_page_url), pageCount: strings(raw.page_urls).length, malicious: maliciousOf(raw),
    score: scores.length ? Math.min(...scores) : null,
  };
}

export function serializeConnection(value: unknown): ClientConnection | null {
  const raw = record(value);
  if (typeof raw.id !== 'string' || typeof raw.url !== 'string') return null;
  return {
    id: raw.id, url: raw.url, host: text(raw.host) ?? '', firstSeenAt: text(raw.first_seen_at), lastSeenAt: text(raw.last_seen_at),
    firstPageUrl: text(raw.first_page_url), pageCount: strings(raw.page_urls).length, malicious: maliciousOf(raw),
  };
}

export function serializeCookie(value: unknown): ClientCookie | null {
  const raw = record(value);
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') return null;
  const sameSite = raw.same_site_attribute;
  return {
    id: raw.id, name: raw.name, host: text(raw.host) ?? '', type: raw.type === 'first_party' ? 'first_party' : 'unknown',
    firstSeenAt: text(raw.first_seen_at), lastSeenAt: text(raw.last_seen_at),
    secure: flag(raw.secure_attribute), httpOnly: flag(raw.http_only_attribute),
    sameSite: sameSite === 'lax' || sameSite === 'strict' || sameSite === 'none' ? sameSite : null,
    path: text(raw.path_attribute), domain: text(raw.domain_attribute),
    maxAge: typeof raw.max_age_attribute === 'number' ? raw.max_age_attribute : null, expires: text(raw.expires_attribute),
    pageCount: strings(raw.page_urls).length,
  };
}

export function serializePolicy(value: unknown): ClientPolicy | null {
  const raw = record(value);
  if (typeof raw.id !== 'string') return null;
  return {
    id: raw.id, description: text(raw.description) ?? '', action: text(raw.action) ?? 'allow', enabled: raw.enabled === true,
    expression: text(raw.expression) ?? '', value: text(raw.value) ?? '',
  };
}

/** A Cloudflare answer that means "not for this zone" rather than a failure. */
export const notEntitled = (error: unknown) => error instanceof CloudflareApiError && (error.status === 403 || error.status === 404);

const total = (info: CfResultInfo | undefined, count: number) =>
  Math.max(count, typeof info?.total_count === 'number' ? info.total_count : typeof info?.count === 'number' ? info.count : count);

async function readList<T>(ctx: ZoneContext, path: string, query: Record<string, string | number | boolean>,
  serialize: (value: unknown) => T | null, minPlan?: PlanId): Promise<ClientList<T>> {
  if (minPlan && !planAllows(ctx.plan, minPlan)) return { available: false, reason: 'plan', minPlan };
  try {
    const res = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, path), { query, priority: ctx.priority });
    const items = (Array.isArray(res.result) ? res.result : []).map(serialize).filter((item): item is T => item !== null);
    return { available: true, items, total: total(res.result_info, items.length) };
  } catch (error) {
    if (notEntitled(error)) return { available: false, reason: 'not_entitled' };
    throw error;
  }
}

/** Newest first, malicious first; what Cloudflare still sees (`active`) and what it saw now and then (`infrequent`). */
const MONITOR_QUERY = { per_page: LIST_LIMIT, order_by: 'last_seen_at', direction: 'desc', prioritize_malicious: true, status: 'active,infrequent' };

export async function readClientSecurity(ctx: ZoneContext): Promise<ClientSecurityView> {
  let settings: ClientSecurityView['settings'] = null;
  try {
    const { result } = await cfFetch<Raw>(ctx.auth, zonePath(ctx, PAGE_SHIELD_PATH), { priority: ctx.priority });
    const state = pageShieldState(result);
    settings = {
      enabled: state.enabled, useCloudflareReportingEndpoint: state.use_cloudflare_reporting_endpoint,
      useConnectionUrlPath: state.use_connection_url_path, updatedAt: text(record(result).updated_at),
    };
  } catch (error) {
    if (!notEntitled(error)) throw error;
  }
  if (!settings) {
    const off = { available: false, reason: 'not_entitled' } as const;
    return { settings, scripts: off, connections: off, cookies: off, policies: off };
  }
  const [scripts, connections, cookies, policies] = await Promise.all([
    readList(ctx, PAGE_SHIELD_PATH + '/scripts', MONITOR_QUERY, serializeScript, CLIENT_LIST_PLANS.scripts),
    readList(ctx, PAGE_SHIELD_PATH + '/connections', MONITOR_QUERY, serializeConnection, CLIENT_LIST_PLANS.connections),
    readList(ctx, PAGE_SHIELD_PATH + '/cookies', { per_page: LIST_LIMIT, order_by: 'last_seen_at', direction: 'desc' }, serializeCookie,
      CLIENT_LIST_PLANS.cookies),
    // Policies come with the Advanced add-on, which the plan does not say: Cloudflare's answer does.
    readList(ctx, PAGE_SHIELD_PATH + '/policies', {}, serializePolicy),
  ]);
  return { settings, scripts, connections, cookies, policies };
}

