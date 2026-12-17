import { z } from 'zod';
import type { PlanTier } from './zone-settings';

/**
 * Page Rules (`/zones/{zone_id}/pagerules`), the legacy per-URL settings, and their conversion to modern rules,
 * following Cloudflare's migration guide: a redirect for Forwarding URL and Always Use HTTPS, a cache rule for the
 * cache settings, a configuration rule for the zone settings, an origin rule for the Host header and DNS overrides,
 * and Managed Transforms for the location and True-Client-IP headers.
 */

/** Page Rules a zone may hold. */
export const PAGE_RULE_LIMITS: Record<PlanTier, number> = { free: 3, pro: 20, business: 50, enterprise: 125 };

/** Turns a Page Rule on or off. */
export const UpdatePageRuleSchema = z.object({ status: z.enum(['active', 'disabled']) }).strict();
export type UpdatePageRuleInput = z.input<typeof UpdatePageRuleSchema>;

export interface PageRuleAction {
  id: string;
  value?: unknown;
}

export interface PageRuleLike {
  /** The URL pattern, `*` standing for any text. */
  pattern: string;
  actions: PageRuleAction[];
}

export type ConvertedPhase = 'http_request_dynamic_redirect' | 'http_request_cache_settings' | 'http_config_settings' | 'http_request_origin';

export interface ConvertedRule {
  phase: ConvertedPhase;
  rule: { description: string; expression: string; action: string; action_parameters: Record<string, unknown>; enabled: boolean };
  /** The Page Rule settings this rule takes over. */
  from: string[];
}

/**
 * Why a setting is not converted: `deprecated` (Cloudflare retired it; nothing replaces it), `manual` (it needs a
 * choice the converter cannot make) or `unknown` (a setting this converter does not know).
 */
export type UnconvertedReason = 'deprecated' | 'manual' | 'unknown';

/** Things to know about a conversion, shown with it. */
export type ConversionNote =
  /** A cache rule marked eligible for cache caches everything (also HTML), unlike Page Rules' standard caching. */
  | 'cache_eligible'
  /** The redirect matches the full URL; a pattern not ending in `*` does not match a URL with a query string. */
  | 'redirect_query'
  /** Disable Security turned off the WAF too; WAF exceptions replace that part. */
  | 'disable_security_waf';

export interface PageRuleConversion {
  /** The rule expression matching the pattern. */
  expression: string;
  rules: ConvertedRule[];
  /** Managed Transforms to turn on instead of a setting. */
  transforms: Array<{ id: 'add_visitor_location_headers' | 'add_true_client_ip_headers'; from: string }>;
  unconverted: Array<{ id: string; reason: UnconvertedReason }>;
  notes: ConversionNote[];
}

const DEPRECATED = new Set(['waf', 'response_buffering', 'disable_railgun', 'minify', 'server_side_exclude', 'smart_errors']);

/** A string literal of the rules language. */
const quote = (text: string) => '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

interface Pattern {
  /** The pattern without its scheme. */
  rest: string;
  scheme: 'http' | 'https' | null;
  /** Written as `*://…`: any scheme, its `*` a capture of its own. */
  anyScheme: boolean;
}

function readPattern(pattern: string): Pattern {
  const text = pattern.trim();
  const scheme = /^(https?):\/\//i.exec(text);
  if (scheme) return { rest: text.slice(scheme[0].length), scheme: scheme[1]!.toLowerCase() as 'http' | 'https', anyScheme: false };
  if (text.startsWith('*://')) return { rest: text.slice(4), scheme: null, anyScheme: true };
  return { rest: text, scheme: null, anyScheme: false };
}

/** The conditions a pattern stands for, to be joined with `and`. */
function conditions(pattern: string): string[] {
  const { rest, scheme, anyScheme } = readPattern(pattern);
  const parts: string[] = [];
  if (rest.includes('?') || rest.includes('|')) {
    // A query string (or an alternation) in the pattern: match the whole URL, as Cloudflare's guide does.
    const full = scheme ? `${scheme}://${rest}` : `http*://${rest}`;
    return [`http.request.full_uri wildcard ${quote(full)}`];
  }
  const slash = rest.indexOf('/');
  const host = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
  // Page Rules read a pattern without a path as the root page, unless it ends in `*`, which also takes any path
  // (`http://*` is every plain HTTP URL).
  const path = slash !== -1 ? rest.slice(slash) : rest.endsWith('*') ? '/*' : '/';
  if (host && host !== '*') parts.push(`http.host wildcard ${quote(host)}`);
  if (path !== '/*') parts.push(`http.request.uri.path wildcard ${quote(path)}`);
  if (scheme === 'https' && !anyScheme) parts.push('ssl');
  if (scheme === 'http' && !anyScheme) parts.push('not ssl');
  return parts;
}

const join = (parts: string[]) => parts.length ? `(${parts.join(' and ')})` : 'true';

/** The rule expression a Page Rule URL pattern stands for (host and path wildcards, the scheme as `ssl`). */
export function pageRuleExpression(pattern: string): string {
  return join(conditions(pattern));
}

const on = (value: unknown) => value === 'on' || value === true;
const isOnOff = (value: unknown) => value === 'on' || value === 'off' || typeof value === 'boolean';
const seconds = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null;

/** Page Rules' `cache_ttl_by_status` (`{ "200-299": 86400, "404": "no-cache" }`) as a cache rule's `status_code_ttl`. */
function statusTtls(value: unknown): Array<Record<string, unknown>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Array<Record<string, unknown>> = [];
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const ttl = raw === 'no-store' ? -1 : raw === 'no-cache' ? 0 : seconds(raw);
    if (ttl === null) return null;
    const range = /^(\d{3})-(\d{3})$/.exec(key.trim());
    if (range) out.push({ status_code_range: { from: Number(range[1]), to: Number(range[2]) }, value: ttl });
    else if (/^\d{3}$/.test(key.trim())) out.push({ status_code: Number(key), value: ttl });
    else return null;
  }
  // Integer-like keys come first in a JS object whatever the order written: sort by status instead.
  const first = (entry: Record<string, unknown>) => (entry.status_code as number | undefined) ?? (entry.status_code_range as { from: number }).from;
  return out.length ? out.sort((a, b) => first(a) - first(b)) : null;
}

const CONFIG_SWITCHES: Record<string, string> = {
  automatic_https_rewrites: 'automatic_https_rewrites',
  browser_check: 'bic',
  email_obfuscation: 'email_obfuscation',
  opportunistic_encryption: 'opportunistic_encryption',
  rocket_loader: 'rocket_loader',
  mirage: 'mirage',
};
const CONFIG_CHOICES: Record<string, readonly string[]> = {
  polish: ['off', 'lossless', 'lossy'],
  security_level: ['off', 'essentially_off', 'low', 'medium', 'high', 'under_attack'],
  ssl: ['off', 'flexible', 'full', 'strict', 'origin_pull'],
};

/**
 * Converts one Page Rule into drafts of modern rules (one per rule type it needs), the Managed Transforms to turn on
 * and the settings left out, with why. `description` names the drafts.
 */
export function convertPageRule(rule: PageRuleLike, description: string): PageRuleConversion {
  const base = conditions(rule.pattern);
  const expression = join(base);
  const out: PageRuleConversion = { expression, rules: [], transforms: [], unconverted: [], notes: [] };
  const draft = (phase: ConvertedPhase, action: string, action_parameters: Record<string, unknown>, from: string[], parts = base) =>
    out.rules.push({ phase, rule: { description, expression: join(parts), action, action_parameters, enabled: true }, from });
  const skip = (id: string, reason: UnconvertedReason) => out.unconverted.push({ id, reason });
  const note = (value: ConversionNote) => { if (!out.notes.includes(value)) out.notes.push(value); };

  const cache: Record<string, unknown> = {};
  const cacheKey: Record<string, unknown> = {};
  const cacheFrom: string[] = [];
  let edge: Record<string, unknown> | null = null;
  let level: string | null = null;
  const config: Record<string, unknown> = {};
  const configFrom: string[] = [];
  const origin: Record<string, unknown> = {};
  const originFrom: string[] = [];

  for (const { id, value } of rule.actions) {
    if (DEPRECATED.has(id)) { skip(id, 'deprecated'); continue; }
    switch (id) {
      case 'forwarding_url': {
        const target = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        const url = typeof target.url === 'string' ? target.url.trim() : '';
        const status = target.status_code === 302 ? 302 : 301;
        if (!url) { skip(id, 'manual'); break; }
        const { rest, scheme, anyScheme } = readPattern(rule.pattern);
        // Cloudflare's guide: match both schemes with `http*://`, which takes `${1}`; Page Rules' `$1` moves to `${2}`.
        const full = scheme ? `${scheme}://${rest}` : anyScheme ? `*://${rest}` : `http*://${rest}`;
        const shift = scheme || anyScheme ? 0 : 1;
        const targetUrl = /\$\d/.test(url)
          ? { expression: `wildcard_replace(http.request.full_uri, ${quote(full)}, ${quote(url.replace(/\$(\d)/g, (_, n: string) => '${' + (Number(n) + shift) + '}'))})` }
          : { value: url };
        draft('http_request_dynamic_redirect', 'redirect', { from_value: { target_url: targetUrl, status_code: status, preserve_query_string: true } }, [id],
          [`http.request.full_uri wildcard ${quote(full)}`]);
        if (!rest.endsWith('*')) note('redirect_query');
        break;
      }
      case 'always_use_https':
        draft('http_request_dynamic_redirect', 'redirect', {
          from_value: { target_url: { expression: 'concat("https://", http.host, http.request.uri.path)' }, status_code: 301, preserve_query_string: true },
        }, [id], [...base.filter((part) => part !== 'not ssl' && part !== 'ssl'), 'not ssl']);
        break;
      case 'cache_level':
        level = typeof value === 'string' ? value : null;
        if (level === 'cache_everything') { cache.cache = true; cacheFrom.push(id); }
        else if (level === 'bypass') { cache.cache = false; cacheFrom.push(id); }
        // Standard caching is what a zone does without a rule.
        else if (level !== 'aggressive') skip(id, 'manual');
        break;
      case 'edge_cache_ttl': {
        const ttl = seconds(value);
        if (ttl === null) { skip(id, 'manual'); break; }
        edge = { ...(edge ?? {}), mode: 'override_origin', default: ttl };
        cacheFrom.push(id);
        break;
      }
      case 'cache_ttl_by_status': {
        const ttls = statusTtls(value);
        if (!ttls) { skip(id, 'manual'); break; }
        edge = { mode: 'respect_origin', ...(edge ?? {}), status_code_ttl: ttls };
        cacheFrom.push(id);
        break;
      }
      case 'browser_cache_ttl': {
        const ttl = seconds(value);
        if (ttl === null) { skip(id, 'manual'); break; }
        cache.browser_ttl = ttl === 0 ? { mode: 'respect_origin' } : { mode: 'override_origin', default: ttl };
        cacheFrom.push(id);
        break;
      }
      case 'cache_by_device_type':
      case 'cache_deception_armor':
      case 'sort_query_string_for_cache':
        if (!isOnOff(value)) { skip(id, 'manual'); break; }
        if (on(value)) cacheKey[id === 'sort_query_string_for_cache' ? 'ignore_query_strings_order' : id] = true;
        cacheFrom.push(id);
        break;
      case 'explicit_cache_control':
      case 'origin_error_page_pass_thru':
      case 'respect_strong_etag':
        if (!isOnOff(value)) { skip(id, 'manual'); break; }
        cache[{ explicit_cache_control: 'origin_cache_control', origin_error_page_pass_thru: 'origin_error_page_passthru', respect_strong_etag: 'respect_strong_etags' }[id]] = on(value);
        cacheFrom.push(id);
        break;
      case 'bypass_cache_on_cookie':
      case 'cache_on_cookie':
        if (typeof value !== 'string' || !value.trim()) { skip(id, 'manual'); break; }
        draft('http_request_cache_settings', 'set_cache_settings', { cache: id === 'cache_on_cookie' }, [id],
          [...base, `http.cookie matches ${quote(value.trim())}`]);
        if (id === 'cache_on_cookie') note('cache_eligible');
        break;
      case 'host_header_override':
        if (typeof value !== 'string' || !value.trim()) { skip(id, 'manual'); break; }
        origin.host_header = value.trim();
        originFrom.push(id);
        break;
      case 'resolve_override':
        if (typeof value !== 'string' || !value.trim()) { skip(id, 'manual'); break; }
        origin.origin = { host: value.trim() };
        originFrom.push(id);
        break;
      case 'ip_geolocation':
      case 'true_client_ip_header':
        if (on(value)) out.transforms.push({ id: id === 'ip_geolocation' ? 'add_visitor_location_headers' : 'add_true_client_ip_headers', from: id });
        break;
      case 'disable_apps':
      case 'disable_zaraz':
        config[id] = true;
        configFrom.push(id);
        break;
      case 'disable_performance':
        config.polish ??= 'off';
        config.rocket_loader ??= false;
        config.mirage ??= false;
        configFrom.push(id);
        break;
      case 'disable_security':
        config.email_obfuscation ??= false;
        config.hotlink_protection ??= false;
        configFrom.push(id);
        note('disable_security_waf');
        break;
      case 'cache_key_fields':
        skip(id, 'manual');
        break;
      default:
        if (id in CONFIG_SWITCHES && isOnOff(value)) {
          config[CONFIG_SWITCHES[id]!] = on(value);
          configFrom.push(id);
        } else if (id in CONFIG_CHOICES && typeof value === 'string' && CONFIG_CHOICES[id]!.includes(value)) {
          config[id] = value;
          configFrom.push(id);
        } else {
          skip(id, id in CONFIG_SWITCHES || id in CONFIG_CHOICES ? 'manual' : 'unknown');
        }
    }
  }

  if (edge) cache.edge_ttl = edge;
  if (Object.keys(cacheKey).length) cache.cache_key = cacheKey;
  if (cacheFrom.length) {
    // Cloudflare's guide marks every migrated cache rule eligible for cache unless the Page Rule bypassed the cache.
    if (cache.cache === undefined) {
      cache.cache = true;
      note('cache_eligible');
    }
    draft('http_request_cache_settings', 'set_cache_settings', { cache: cache.cache, ...cache }, cacheFrom);
  }
  if (configFrom.length) draft('http_config_settings', 'set_config', config, configFrom);
  if (originFrom.length) draft('http_request_origin', 'route', origin, originFrom);
  return out;
}

// ---- Answers of `/api/zones/:zoneId/page-rules` -----------------------------------------------------

export interface PageRule {
  id: string;
  /** The URL pattern (the `matches` constraint of its URL target). */
  pattern: string;
  actions: PageRuleAction[];
  /** Higher runs first; only the first matching Page Rule applies. */
  priority: number;
  status: 'active' | 'disabled';
  created_on: string | null;
  modified_on: string | null;
}

export interface PageRulesOverview {
  plan: PlanTier;
  limit: number;
  /** In the order Cloudflare evaluates them. */
  rules: PageRule[];
}
