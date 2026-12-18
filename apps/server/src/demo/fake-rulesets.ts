import { RULE_PHASE_LIMITS } from '@flarehub/shared';
import type { DemoZone } from './data';
import { hasErrorAsset } from './fake-custom-errors';
import { onZoneDeleted } from './fake-core';
import { fail, ok, route, upstreamFailure } from './router';
import {
  CLOUDFLARE_MANAGED, DDOS_PHASE, FREE_MANAGED, HTTP_DDOS, MANAGED_PHASE, MANAGED_RULESETS, OWASP, OWASP_SCORE_RULE, managedRuleId, managedRuleset,
} from './fake-managed';
import { clone, daysAgo, hex, newId, nowIso, randInt } from './util';

/**
 * Rulesets Engine of the fake Cloudflare API: one zone-level entry point ruleset per phase,
 * seeded for a handful of zones and fully stateful (`PUT .../phases/{phase}/entrypoint`, the
 * single-rule `POST` / `PATCH` / `DELETE .../rulesets/{id}/rules` endpoints, listing and
 * reading by id). Phases without rules have no entry point yet and answer 404, like upstream.
 */

interface Rule {
  id: string;
  version: string;
  action: string;
  expression: string;
  description: string;
  enabled: boolean;
  ref: string;
  last_updated: string;
  action_parameters?: Record<string, unknown>;
  ratelimit?: Record<string, unknown>;
  logging?: Record<string, unknown>;
  [key: string]: unknown;
}

interface Ruleset {
  id: string;
  name: string;
  description: string;
  kind: 'zone';
  phase: string;
  version: number;
  last_updated: string;
  rules: Rule[];
}

type RuleSeed = {
  description: string;
  expression: string;
  action: string;
  enabled?: boolean;
  action_parameters?: Record<string, unknown>;
  ratelimit?: Record<string, unknown>;
  logging?: Record<string, unknown>;
};

const WAF = 'http_request_firewall_custom';
const RATE = 'http_ratelimit';
const REDIRECT = 'http_request_dynamic_redirect';
const REWRITE = 'http_request_transform';
const REQUEST_HEADERS = 'http_request_late_transform';
const RESPONSE_HEADERS = 'http_response_headers_transform';
const CACHE = 'http_request_cache_settings';
const CONFIG = 'http_config_settings';
const ORIGIN = 'http_request_origin';
const COMPRESSION = 'http_response_compression';
const CUSTOM_ERRORS = 'http_custom_errors';
const MANAGED = MANAGED_PHASE;
const DDOS = DDOS_PHASE;

const redirect = (target: Record<string, unknown>, status = 301, preserveQuery = true) => ({
  from_value: { status_code: status, target_url: target, preserve_query_string: preserveQuery },
});

const SECURITY_HEADERS = {
  headers: {
    'X-Content-Type-Options': { operation: 'set', value: 'nosniff' },
    'X-Frame-Options': { operation: 'set', value: 'SAMEORIGIN' },
    'Referrer-Policy': { operation: 'set', value: 'strict-origin-when-cross-origin' },
    'Permissions-Policy': { operation: 'set', value: 'camera=(), microphone=(), geolocation=(self)' },
    'X-Powered-By': { operation: 'remove' },
  },
};

const LONG_EXPRESSION =
  '(http.request.uri.path in {"/wp-login.php" "/xmlrpc.php" "/wp-admin/install.php" "/.env" "/.git/config" "/phpmyadmin/index.php" "/admin/config.php" "/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php"} ' +
  'or http.request.uri.path contains "/cgi-bin/" or http.request.uri.path contains "/.aws/credentials" or ends_with(http.request.uri.path, ".bak") or ends_with(http.request.uri.path, ".sql")) ' +
  'and not ip.src in {198.51.100.0/24 203.0.113.64/27 2001:db8:100::/48} and not cf.client.bot and http.request.method in {"GET" "POST" "HEAD"} ' +
  'and (cf.threat_score gt 5 or not http.user_agent contains "Mozilla" or http.request.version in {"HTTP/1.0"})';

const SEEDS: Record<string, Record<string, RuleSeed[]>> = {
  'northwind.example': {
    [WAF]: [
      { description: 'Allow office networks and uptime probes', expression: '(ip.src in {198.51.100.0/24 203.0.113.64/27}) or (http.user_agent contains "NorthwindUptime/2")', action: 'skip', action_parameters: { ruleset: 'current' }, logging: { enabled: true } },
      { description: 'Block scanners probing for secrets and legacy admin panels (keep in sync with the abuse rotation runbook)', expression: LONG_EXPRESSION, action: 'block' },
      { description: 'Challenge logins from outside our markets', expression: '(http.request.uri.path eq "/account/login" and not ip.geoip.country in {"NL" "DE" "BE" "FR" "GB" "US" "SG"})', action: 'managed_challenge' },
      { description: 'Block requests with a high threat score', expression: '(cf.threat_score ge 40)', action: 'block' },
      { description: 'Protect the admin area', expression: '(starts_with(http.request.uri.path, "/admin") and not ip.src in $office_networks)', action: 'block' },
      { description: 'Challenge suspicious API clients (regex)', expression: '(http.request.uri.path matches "^/api/v[0-9]+/(orders|customers)/[0-9]+$" and cf.bot_management.score lt 30)', action: 'js_challenge' },
      { description: 'Log requests from the retired mobile app (temporarily disabled)', expression: '(http.user_agent contains "NorthwindApp/1.")', action: 'log', enabled: false },
    ],
    [RATE]: [
      { description: 'Login brute-force protection', expression: '(http.request.uri.path eq "/account/login" and http.request.method eq "POST")', action: 'block', ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 60, requests_per_period: 10, mitigation_timeout: 600 } },
      { description: 'API burst limit per API key', expression: '(starts_with(http.request.uri.path, "/api/"))', action: 'managed_challenge', ratelimit: { characteristics: ['cf.colo.id', 'http.request.headers["x-api-key"]'], period: 10, requests_per_period: 200, mitigation_timeout: 0 } },
      { description: 'Search endpoint throttle', expression: '(http.request.uri.path eq "/search")', action: 'block', enabled: false, ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 60, requests_per_period: 60, mitigation_timeout: 60 } },
    ],
    [REDIRECT]: [
      { description: 'Old catalogue to the storefront', expression: '(starts_with(http.request.uri.path, "/catalog/"))', action: 'redirect', action_parameters: redirect({ expression: 'concat("https://northwind-shop.example/collections", substring(http.request.uri.path, 8))' }) },
      { description: 'Careers page moved', expression: '(http.request.uri.path eq "/jobs")', action: 'redirect', action_parameters: redirect({ value: 'https://northwind.example/careers' }, 308) },
      { description: 'Spring campaign vanity URL', expression: '(http.request.uri.path eq "/spring")', action: 'redirect', enabled: false, action_parameters: redirect({ value: 'https://northwind-shop.example/campaigns/spring-harvest?utm_source=vanity' }, 302, false) },
    ],
    [REWRITE]: [
      { description: 'Serve the API under a versioned prefix', expression: '(starts_with(http.request.uri.path, "/api/") and not starts_with(http.request.uri.path, "/api/v"))', action: 'rewrite', action_parameters: { uri: { path: { expression: 'concat("/api/v2", substring(http.request.uri.path, 4))' } } } },
      { description: 'Strip tracking parameters before the origin', expression: '(http.request.uri.query contains "utm_")', action: 'rewrite', action_parameters: { uri: { query: { value: '' } } } },
    ],
    [REQUEST_HEADERS]: [
      { description: 'Forward visitor location to the origin', expression: 'true', action: 'rewrite', action_parameters: { headers: { 'X-Visitor-Country': { operation: 'set', expression: 'ip.geoip.country' }, 'X-Edge-Colo': { operation: 'set', expression: 'cf.colo.name' } } } },
    ],
    [RESPONSE_HEADERS]: [
      { description: 'Security headers', expression: 'true', action: 'rewrite', action_parameters: SECURITY_HEADERS },
      { description: 'CORS for the storefront', expression: '(starts_with(http.request.uri.path, "/api/"))', action: 'rewrite', action_parameters: { headers: { 'Access-Control-Allow-Origin': { operation: 'set', value: 'https://northwind-shop.example' }, Vary: { operation: 'add', value: 'Origin' } } } },
    ],
    [CACHE]: [
      { description: 'Bypass cache for the account area and API', expression: '(starts_with(http.request.uri.path, "/account") or starts_with(http.request.uri.path, "/api/"))', action: 'set_cache_settings', action_parameters: { cache: false } },
      { description: 'Cache static assets for a year', expression: '(http.request.uri.path.extension in {"css" "js" "woff2" "svg" "png" "jpg" "webp" "avif"})', action: 'set_cache_settings', action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 31536000 }, browser_ttl: { mode: 'override_origin', default: 2592000 } } },
      { description: 'Cache HTML for anonymous visitors', expression: '(not http.cookie contains "session=" and http.request.method eq "GET")', action: 'set_cache_settings', action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 300 }, serve_stale: { disable_stale_while_updating: false }, cache_key: { ignore_query_strings_order: true, custom_key: { query_string: { exclude: { list: ['utm_source', 'utm_medium', 'utm_campaign', 'fbclid', 'gclid'] } } } } } },
      { description: 'Cache product images by device type (experiment, off)', expression: '(starts_with(http.request.uri.path, "/media/products/"))', action: 'set_cache_settings', enabled: false, action_parameters: { cache: true, cache_key: { cache_by_device_type: true } } },
    ],
    [CONFIG]: [
      { description: 'Relax security features for the partner API', expression: '(http.host eq "api.northwind.example")', action: 'set_config', action_parameters: { bic: false, email_obfuscation: false, rocket_loader: false, security_level: 'essentially_off' } },
    ],
    [ORIGIN]: [
      { description: 'Send /media to the object storage origin', expression: '(starts_with(http.request.uri.path, "/media/"))', action: 'route', action_parameters: { host_header: 'assets.northwind-cdn.example', origin: { host: 'assets.northwind-cdn.example', port: 443 }, sni: { value: 'assets.northwind-cdn.example' } } },
    ],
    [CUSTOM_ERRORS]: [
      { description: 'Branded page for origin errors', expression: '(http.response.code in {500 502 503 504})', action: 'serve_error', action_parameters: { asset_name: 'branded_5xx', content_type: 'text/html' } },
      { description: 'JSON errors for the API', expression: '(starts_with(http.request.uri.path, "/api/") and http.response.code ge 400)', action: 'serve_error', action_parameters: { content: '{"error": "request_failed", "ray_id": "::RAY_ID::"}', content_type: 'application/json' } },
      { description: 'Plain message for blocked visitors (draft)', expression: '(cf.response.error_type eq "waf")', action: 'serve_error', enabled: false, action_parameters: { content: 'Access denied. Quote ::RAY_ID:: when you contact support.', content_type: 'text/plain', status_code: 403 } },
    ],
    [COMPRESSION]: [
      { description: 'Prefer Zstandard for text responses', expression: '(http.response.content_type.media_type in {"text/html" "text/css" "application/javascript" "application/json"})', action: 'compress_response', action_parameters: { algorithms: [{ name: 'zstd' }, { name: 'brotli' }, { name: 'gzip' }] } },
    ],
    [MANAGED]: [
      { description: 'Trust the security team\'s scanners', expression: '(ip.src in {198.51.100.0/24})', action: 'skip', action_parameters: { ruleset: 'current' }, logging: { enabled: true } },
      { description: 'Large uploads to the media API', expression: '(http.host eq "api.northwind.example" and starts_with(http.request.uri.path, "/v2/media"))', action: 'skip',
        action_parameters: { rules: { [OWASP]: [managedRuleId(OWASP, 0), managedRuleId(OWASP, 16)] } }, logging: { enabled: false } },
      { description: 'Cloudflare Managed Ruleset', expression: 'true', action: 'execute', action_parameters: { id: CLOUDFLARE_MANAGED, overrides: {
        categories: [{ category: 'wordpress', enabled: false }],
        rules: [{ id: managedRuleId(CLOUDFLARE_MANAGED, 16), action: 'block' }, { id: managedRuleId(CLOUDFLARE_MANAGED, 22), action: 'managed_challenge' }],
      } } },
      { description: 'Cloudflare OWASP Core Ruleset', expression: 'true', action: 'execute', action_parameters: { id: OWASP, overrides: {
        categories: [{ category: 'paranoia-level-3', enabled: false }, { category: 'paranoia-level-4', enabled: false }],
        rules: [{ id: OWASP_SCORE_RULE, score_threshold: 60, action: 'managed_challenge' }],
      } } },
    ],
    // Enterprise with Advanced DDoS Protection: a scoped override first, then one for all other requests.
    [DDOS]: [
      { description: 'Partner API: log only during the load test', expression: '(http.host eq "api.northwind.example")', action: 'execute',
        action_parameters: { id: HTTP_DDOS, overrides: { action: 'log', sensitivity_level: 'low' } } },
      { description: 'Storefront', expression: 'true', action: 'execute', action_parameters: { id: HTTP_DDOS, overrides: {
        sensitivity_level: 'medium',
        categories: [{ category: 'adaptive-ddos', action: 'managed_challenge' }],
        rules: [{ id: managedRuleId(HTTP_DDOS, 0), sensitivity_level: 'low' }],
      } } },
      // Added below the one for all requests, so it never applies: the Security tab offers to move it up.
      { description: 'Status page: calmer during incidents', expression: '(http.host eq "status.northwind.example")', action: 'execute',
        action_parameters: { id: HTTP_DDOS, overrides: { sensitivity_level: 'eoff' } } },
    ],
  },
  'northwind-shop.example': {
    [WAF]: [
      { description: 'Block carding bots on checkout', expression: '(http.request.uri.path contains "/checkout" and cf.bot_management.score lt 20 and not cf.bot_management.verified_bot)', action: 'block' },
      { description: 'Challenge new sessions adding more than a cart can hold', expression: '(http.request.uri.path eq "/cart/add" and not http.cookie contains "shop_session")', action: 'managed_challenge' },
      { description: 'Allow payment provider webhooks', expression: '(http.request.uri.path eq "/webhooks/payments" and ip.src in {203.0.113.128/26})', action: 'skip', action_parameters: { phases: ['http_ratelimit', 'http_request_firewall_managed'] }, logging: { enabled: true } },
      { description: 'Block coupon enumeration (regex)', expression: '(http.request.uri.path eq "/coupons/validate" and http.request.uri.query matches "code=[A-Z0-9]{4,}" and cf.threat_score gt 10)', action: 'block', enabled: false },
    ],
    [RATE]: [
      { description: 'Checkout attempts per visitor', expression: '(http.request.uri.path eq "/checkout/submit")', action: 'block', ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 60, requests_per_period: 6, mitigation_timeout: 3600 } },
      { description: 'Coupon validation attempts', expression: '(http.request.uri.path eq "/coupons/validate")', action: 'js_challenge', ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 60, requests_per_period: 15, mitigation_timeout: 0 } },
    ],
    [REDIRECT]: [
      { description: 'Root to the localized storefront', expression: '(http.request.uri.path eq "/" and ip.geoip.country eq "DE")', action: 'redirect', action_parameters: redirect({ value: 'https://northwind-shop.example/de/' }, 302) },
      { description: 'Legacy product URLs', expression: '(starts_with(http.request.uri.path, "/product.php"))', action: 'redirect', action_parameters: redirect({ expression: 'concat("https://northwind-shop.example/products/", http.request.uri.args["id"][0])' }, 301, false) },
    ],
    [CACHE]: [
      { description: 'Never cache cart and checkout', expression: '(starts_with(http.request.uri.path, "/cart") or starts_with(http.request.uri.path, "/checkout"))', action: 'set_cache_settings', action_parameters: { cache: false } },
      { description: 'Cache collection pages for five minutes', expression: '(starts_with(http.request.uri.path, "/collections/"))', action: 'set_cache_settings', action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 300 } } },
    ],
    [RESPONSE_HEADERS]: [{ description: 'Security headers', expression: 'true', action: 'rewrite', action_parameters: SECURITY_HEADERS }],
  },
  'northwind-cdn.example': {
    [WAF]: [{ description: 'Block hotlinking of original images', expression: '(starts_with(http.request.uri.path, "/originals/") and not http.referer contains "northwind")', action: 'block' }],
    [CACHE]: [
      { description: 'Immutable build artefacts', expression: '(starts_with(http.request.uri.path, "/build/"))', action: 'set_cache_settings', action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 31536000 }, browser_ttl: { mode: 'override_origin', default: 31536000 } } },
      { description: 'Short TTL for the font manifest', expression: '(http.request.uri.path eq "/fonts/manifest.json")', action: 'set_cache_settings', action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 60 } } },
      { description: 'Ignore query strings on images', expression: '(http.request.uri.path.extension in {"png" "jpg" "webp" "avif"})', action: 'set_cache_settings', action_parameters: { cache: true, cache_key: { custom_key: { query_string: { exclude: { all: true } } } } } },
    ],
    [RESPONSE_HEADERS]: [{ description: 'Allow fonts cross-origin', expression: '(http.request.uri.path.extension in {"woff" "woff2"})', action: 'rewrite', action_parameters: { headers: { 'Access-Control-Allow-Origin': { operation: 'set', value: '*' }, 'Timing-Allow-Origin': { operation: 'set', value: '*' } } } }],
  },
  'northwind-docs.example': {
    [REDIRECT]: [
      { description: 'Version 1 docs to the legacy host', expression: '(starts_with(http.request.uri.path, "/v1/"))', action: 'redirect', action_parameters: redirect({ expression: 'concat("https://v1.northwind-docs.example", substring(http.request.uri.path, 3))' }) },
      { description: 'Latest alias', expression: '(http.request.uri.path eq "/latest")', action: 'redirect', action_parameters: redirect({ value: 'https://northwind-docs.example/v2/' }, 302) },
    ],
    [REWRITE]: [{ description: 'Pretty URLs for API reference pages', expression: '(starts_with(http.request.uri.path, "/reference/") and not ends_with(http.request.uri.path, ".html"))', action: 'rewrite', action_parameters: { uri: { path: { expression: 'concat(http.request.uri.path, ".html")' } } } }],
  },
  'northwind-labs.example': {
    [WAF]: [{ description: 'Team only (disabled while the demo is public)', expression: '(not ip.src in {198.51.100.0/24})', action: 'block', enabled: false }],
    [MANAGED]: [{ description: 'Cloudflare Free Managed Ruleset', expression: 'true', action: 'execute', action_parameters: { id: FREE_MANAGED } }],
  },
  'aurora-studio.example': {
    [WAF]: [
      { description: 'Protect the client review portal', expression: '(http.host eq "clients.aurora-studio.example" and not http.cookie contains "review_token")', action: 'managed_challenge' },
      { description: 'Block image scrapers', expression: '(http.user_agent contains "ImageHarvester" or http.user_agent contains "python-requests")', action: 'block' },
      { description: 'Challenge contact form spam', expression: '(http.request.uri.path eq "/contact" and http.request.method eq "POST" and cf.threat_score gt 10)', action: 'js_challenge' },
    ],
    [REDIRECT]: [{ description: 'Old portfolio section', expression: '(starts_with(http.request.uri.path, "/projects"))', action: 'redirect', action_parameters: redirect({ expression: 'concat("https://aurora-studio.example/work", substring(http.request.uri.path, 9))' }) }],
    [CACHE]: [{ description: 'Cache portfolio media aggressively', expression: '(starts_with(http.request.uri.path, "/media/"))', action: 'set_cache_settings', action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 604800 } } }],
    // Testing the ruleset in log mode; the exception sits after it, so it skips nothing.
    [MANAGED]: [
      { description: 'Cloudflare Managed Ruleset', expression: 'true', action: 'execute', action_parameters: { id: CLOUDFLARE_MANAGED, overrides: { action: 'log' } } },
      { description: 'Client review uploads', expression: '(http.host eq "clients.aurora-studio.example" and http.request.method eq "POST")', action: 'skip', action_parameters: { rulesets: [CLOUDFLARE_MANAGED] } },
    ],
    // Large portfolio uploads looked like a flood: the one override this plan allows, for all requests.
    [DDOS]: [{ description: '', expression: 'true', action: 'execute', action_parameters: { id: HTTP_DDOS, overrides: { sensitivity_level: 'low', action: 'managed_challenge' } } }],
  },
  'aurora-press.example': {
    [WAF]: [{ description: 'Block the CMS admin from outside the studio', expression: '(starts_with(http.request.uri.path, "/cms/admin") and not ip.src in {198.51.100.90})', action: 'block' }],
    [CACHE]: [{ description: 'Bypass cache for previews', expression: '(http.host eq "preview.aurora-press.example")', action: 'set_cache_settings', action_parameters: { cache: false } }],
  },
  'kitelabs.example': {
    [WAF]: [
      { description: 'Only field gateways may reach the ingest API', expression: '(http.host eq "api.kitelabs.example" and starts_with(http.request.uri.path, "/ingest") and not ip.src in {203.0.113.0/24})', action: 'block' },
      { description: 'Challenge dashboard access without a session', expression: '(http.host eq "app.kitelabs.example" and not http.cookie contains "kite_session")', action: 'managed_challenge' },
    ],
    [RATE]: [{ description: 'Ingest burst limit', expression: '(starts_with(http.request.uri.path, "/ingest"))', action: 'block', ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 500, mitigation_timeout: 60 } }],
  },
};

const store = new Map<string, Map<string, Ruleset>>();

function buildRule(seedKey: string, seed: RuleSeed, ageDays: number): Rule {
  const id = hex(`rule:${seedKey}`);
  return {
    id,
    version: String(randInt(`rule-version:${id}`, 1, 9)),
    action: seed.action,
    expression: seed.expression,
    description: seed.description,
    enabled: seed.enabled ?? true,
    ref: id,
    last_updated: daysAgo(ageDays),
    ...(seed.action_parameters ? { action_parameters: clone(seed.action_parameters) } : {}),
    ...(seed.ratelimit ? { ratelimit: clone(seed.ratelimit) } : {}),
    ...(seed.logging ? { logging: clone(seed.logging) } : {}),
  };
}

function rulesetsOf(zone: DemoZone): Map<string, Ruleset> {
  let rulesets = store.get(zone.id);
  if (!rulesets) {
    rulesets = new Map();
    for (const [phase, seeds] of Object.entries(SEEDS[zone.name] ?? {})) {
      const rules = seeds.map((seed, i) => buildRule(`${zone.name}:${phase}:${i}`, seed, randInt(`rule-age:${zone.name}:${phase}:${i}`, 1, 240)));
      const newest = rules.reduce((latest, r) => (r.last_updated > latest ? r.last_updated : latest), daysAgo(400));
      rulesets.set(phase, {
        id: hex(`ruleset:${zone.name}:${phase}`),
        name: 'default',
        description: '',
        kind: 'zone',
        phase,
        version: rules.length + randInt(`ruleset-version:${zone.name}:${phase}`, 1, 20),
        last_updated: newest,
        rules,
      });
    }
    store.set(zone.id, rulesets);
  }
  return rulesets;
}

function apiRuleset(ruleset: Ruleset): Record<string, unknown> {
  return { ...clone(ruleset), version: String(ruleset.version) };
}

function summary(ruleset: Ruleset): Record<string, unknown> {
  const { rules: _rules, ...rest } = ruleset;
  return { ...rest, version: String(ruleset.version) };
}

function touch(ruleset: Ruleset): void {
  ruleset.version++;
  ruleset.last_updated = nowIso();
}

const READ_ONLY = new Set(['id', 'version', 'last_updated', 'categories', 'position']);

/** Builds a stored rule from a client payload; `previous` keeps the identity of an edited rule. */
function ruleFromInput(input: unknown, previous?: Rule): Rule {
  if (!input || typeof input !== 'object') fail(400, 20120, 'rule must be an object');
  const body = input as Record<string, unknown>;
  if (typeof body.expression !== 'string' || !body.expression.trim()) fail(400, 20127, "rule is missing a non-empty 'expression'");
  if (typeof body.action !== 'string' || !body.action) fail(400, 20121, "rule is missing an 'action'");
  const id = previous?.id ?? newId('rule');
  const rule: Rule = {
    id,
    version: String(Number(previous?.version ?? 0) + 1),
    action: body.action,
    expression: body.expression,
    description: typeof body.description === 'string' ? body.description : '',
    enabled: body.enabled !== false,
    ref: typeof body.ref === 'string' && body.ref ? body.ref : (previous?.ref ?? id),
    last_updated: nowIso(),
  };
  for (const [key, value] of Object.entries(body)) {
    if (READ_ONLY.has(key) || key in rule || value === undefined || value === null) continue;
    rule[key] = clone(value);
  }
  return rule;
}

function sameContent(a: Rule, b: Rule): boolean {
  const strip = ({ id: _i, version: _v, last_updated: _l, ...rest }: Rule) => JSON.stringify(Object.entries(rest).sort(([x], [y]) => x.localeCompare(y)));
  return strip(a) === strip(b);
}

/** Inserts `rule` according to a Rulesets API `position` object (`index` is 1-based). */
function place(rules: Rule[], rule: Rule, position: unknown): void {
  const pos = (position && typeof position === 'object' ? position : {}) as { index?: unknown; before?: unknown; after?: unknown };
  let at = rules.length;
  if (typeof pos.index === 'number') at = Math.min(Math.max(pos.index - 1, 0), rules.length);
  else if (typeof pos.before === 'string') {
    const i = pos.before ? rules.findIndex((r) => r.id === pos.before) : 0;
    if (i < 0) fail(400, 20138, `position.before references unknown rule ${pos.before}`);
    at = i;
  } else if (typeof pos.after === 'string') {
    const i = pos.after ? rules.findIndex((r) => r.id === pos.after) : rules.length - 1;
    if (i < 0 && pos.after) fail(400, 20138, `position.after references unknown rule ${pos.after}`);
    at = i + 1;
  }
  rules.splice(at, 0, rule);
}

/** A managed ruleset as Cloudflare lists it (without the plans the fake keeps for entitlement checks). */
function managedApi({ plans: _plans, ...ruleset }: (typeof MANAGED_RULESETS)[number], withRules: boolean): Record<string, unknown> {
  if (withRules) return clone(ruleset);
  const { rules: _rules, ...summary } = ruleset;
  return clone(summary);
}

const usesLog = (overrides: unknown): boolean => {
  const o = (overrides && typeof overrides === 'object' ? overrides : {}) as { action?: unknown; categories?: unknown; rules?: unknown };
  const entries = [o, ...(Array.isArray(o.categories) ? o.categories : []), ...(Array.isArray(o.rules) ? o.rules : [])] as Array<{ action?: unknown }>;
  return entries.some((entry) => entry?.action === 'log');
};

/** Like upstream: HTTP DDoS overrides only adjust the DDoS ruleset; scopes and Log need Advanced DDoS Protection. */
function checkDdos(zone: DemoZone, rule: Record<string, unknown>): void {
  const params = (rule.action_parameters ?? {}) as { id?: unknown; overrides?: unknown };
  if (rule.action !== 'execute' || params.id !== HTTP_DDOS) fail(400, 20120, 'rules in the ddos_l7 phase must execute the HTTP DDoS managed ruleset');
  if (zone.plan === 'enterprise') return;
  if (typeof rule.expression === 'string' && rule.expression.trim() !== 'true') fail(403, 20206, 'custom expressions in the ddos_l7 phase need Advanced DDoS Protection');
  if (usesLog(params.overrides)) fail(403, 20206, 'the log action needs Advanced DDoS Protection');
}

/** Custom error rules need Pro or higher and may only serve assets the zone holds. */
function checkCustomError(zone: DemoZone, rule: Record<string, unknown>): void {
  if (zone.plan === 'free') fail(403, 20206, 'custom error rules are not available on the Free plan');
  if (rule.action !== 'serve_error') fail(400, 20120, 'rules in the http_custom_errors phase must use the serve_error action');
  const params = (rule.action_parameters ?? {}) as { asset_name?: unknown; content?: unknown };
  if (typeof params.asset_name === 'string' && !hasErrorAsset(zone, params.asset_name)) fail(400, 20120, `custom error asset '${params.asset_name}' does not exist`);
  if (typeof params.content === 'string' && new TextEncoder().encode(params.content).byteLength > 10 * 1024) fail(400, 20120, 'the response content is larger than 10 KB');
}

/** Like upstream, deploying a managed ruleset needs a plan that includes it. */
function checkEntitlement(zone: DemoZone, phase: string, input: unknown): void {
  const rule = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (phase === DDOS_PHASE) return checkDdos(zone, rule);
  if (phase === CUSTOM_ERRORS) return checkCustomError(zone, rule);
  if (phase !== MANAGED_PHASE) return;
  if (rule.action !== 'execute') return;
  const id = (rule.action_parameters as { id?: unknown } | undefined)?.id;
  const managed = typeof id === 'string' ? managedRuleset(id) : undefined;
  if (!managed || managed.phase !== MANAGED_PHASE) fail(400, 20120, `execute action references unknown ruleset ${String(id)}`);
  if (!managed.plans.includes(zone.plan)) fail(403, 20206, `not entitled to execute managed ruleset ${managed.id} on this plan`);
}

/**
 * Like upstream, a write that leaves a phase with more rules than the zone's plan allows is refused, edits of an
 * already over-full phase (after a downgrade) included. Code and wording as Cloudflare answers them.
 */
function checkRuleCount(zone: DemoZone, phase: string, count: number): void {
  const limit = (RULE_PHASE_LIMITS as Partial<Record<string, Record<DemoZone['plan'], number>>>)[phase]?.[zone.plan];
  if (limit !== undefined && count > limit) fail(400, 50001, `exceeded the maximum number of rules in the phase ${phase}: ${count} out of ${limit}`);
}

function findRuleset(zone: DemoZone, id: string): Ruleset {
  for (const ruleset of rulesetsOf(zone).values()) if (ruleset.id === id) return ruleset;
  fail(404, 10007, `could not find ruleset ${id}`);
}

function replaceRules(ruleset: Ruleset, inputs: unknown[]): void {
  const byRef = new Map(ruleset.rules.map((r) => [r.ref, r]));
  const byId = new Map(ruleset.rules.map((r) => [r.id, r]));
  const used = new Set<string>();
  ruleset.rules = inputs.map((input) => {
    const body = (input ?? {}) as Record<string, unknown>;
    // A rule keeps its id when the payload names it by `id` or by its `ref`.
    let previous = (typeof body.id === 'string' && byId.get(body.id)) || (typeof body.ref === 'string' && byRef.get(body.ref)) || undefined;
    if (previous && used.has(previous.id)) previous = undefined;
    const next = ruleFromInput(input, previous);
    if (previous) {
      used.add(previous.id);
      if (sameContent(previous, next)) return previous;
    }
    return next;
  });
}

/** Back to the seeded rulesets of a zone (tests that wrote rules restore the shared fake with it). */
export function resetZoneRulesets(zoneId: string): void {
  store.delete(zoneId);
}

export function registerRulesetRoutes(): void {
  onZoneDeleted((zone) => store.delete(zone.id));

  route('GET', '/zones/:zoneId/rulesets', (req) => {
    if (req.zone.flaky) upstreamFailure();
    const list = [...[...rulesetsOf(req.zone).values()].map(summary), ...MANAGED_RULESETS.map((ruleset) => managedApi(ruleset, false))];
    return ok(list, { result_info: { cursors: {}, count: list.length, per_page: 50 } });
  });

  route('GET', '/zones/:zoneId/rulesets/phases/:phase/entrypoint', (req) => {
    if (req.zone.flaky) upstreamFailure();
    const ruleset = rulesetsOf(req.zone).get(req.params.phase ?? '');
    if (!ruleset) fail(404, 10003, `could not find entrypoint ruleset in the ${req.params.phase} phase`);
    return apiRuleset(ruleset);
  });

  route('PUT', '/zones/:zoneId/rulesets/phases/:phase/entrypoint', (req) => {
    const zone = req.zone;
    const phase = req.params.phase ?? '';
    if (!/^http_[a-z_]+$/.test(phase) && phase !== DDOS_PHASE) fail(400, 20001, `unknown phase ${phase}`);
    const inputs = Array.isArray(req.body?.rules) ? (req.body.rules as unknown[]) : [];
    if (phase === DDOS_PHASE && zone.plan !== 'enterprise' && inputs.length > 1) fail(403, 20206, 'more than one ddos_l7 rule needs Advanced DDoS Protection');
    for (const input of inputs) checkEntitlement(zone, phase, input);
    checkRuleCount(zone, phase, inputs.length);
    const rulesets = rulesetsOf(zone);
    let ruleset = rulesets.get(phase);
    if (!ruleset) {
      ruleset = { id: newId('ruleset'), name: 'default', description: '', kind: 'zone', phase, version: 0, last_updated: nowIso(), rules: [] };
      rulesets.set(phase, ruleset);
    }
    replaceRules(ruleset, inputs);
    if (typeof req.body?.description === 'string') ruleset.description = req.body.description;
    touch(ruleset);
    return apiRuleset(ruleset);
  });

  route('GET', '/zones/:zoneId/rulesets/:rulesetId', (req) => {
    if (req.zone.flaky) upstreamFailure();
    const managed = managedRuleset(req.params.rulesetId ?? '');
    if (managed) return managedApi(managed, true);
    return apiRuleset(findRuleset(req.zone, req.params.rulesetId ?? ''));
  });

  route('PUT', '/zones/:zoneId/rulesets/:rulesetId', (req) => {
    const ruleset = findRuleset(req.zone, req.params.rulesetId ?? '');
    const inputs = Array.isArray(req.body?.rules) ? (req.body.rules as unknown[]) : [];
    checkRuleCount(req.zone, ruleset.phase, inputs.length);
    replaceRules(ruleset, inputs);
    if (typeof req.body?.description === 'string') ruleset.description = req.body.description;
    touch(ruleset);
    return apiRuleset(ruleset);
  });

  route('DELETE', '/zones/:zoneId/rulesets/:rulesetId', (req) => {
    const ruleset = findRuleset(req.zone, req.params.rulesetId ?? '');
    rulesetsOf(req.zone).delete(ruleset.phase);
    return null;
  });

  route('POST', '/zones/:zoneId/rulesets/:rulesetId/rules', (req) => {
    const ruleset = findRuleset(req.zone, req.params.rulesetId ?? '');
    checkEntitlement(req.zone, ruleset.phase, req.body);
    if (ruleset.phase === DDOS_PHASE && req.zone.plan !== 'enterprise' && ruleset.rules.length) fail(403, 20206, 'more than one ddos_l7 rule needs Advanced DDoS Protection');
    checkRuleCount(req.zone, ruleset.phase, ruleset.rules.length + 1);
    place(ruleset.rules, ruleFromInput(req.body), req.body?.position);
    touch(ruleset);
    return apiRuleset(ruleset);
  });

  route('PATCH', '/zones/:zoneId/rulesets/:rulesetId/rules/:ruleId', (req) => {
    const ruleset = findRuleset(req.zone, req.params.rulesetId ?? '');
    const index = ruleset.rules.findIndex((r) => r.id === req.params.ruleId);
    if (index < 0) fail(404, 10007, `could not find rule ${req.params.ruleId}`);
    const previous = ruleset.rules[index] as Rule;
    checkEntitlement(req.zone, ruleset.phase, req.body);
    checkRuleCount(req.zone, ruleset.phase, ruleset.rules.length);
    const next = ruleFromInput(req.body, previous);
    const updated = sameContent(previous, next) ? previous : next;
    ruleset.rules.splice(index, 1);
    if (req.body?.position) place(ruleset.rules, updated, req.body.position);
    else ruleset.rules.splice(index, 0, updated);
    touch(ruleset);
    return apiRuleset(ruleset);
  });

  route('DELETE', '/zones/:zoneId/rulesets/:rulesetId/rules/:ruleId', (req) => {
    const ruleset = findRuleset(req.zone, req.params.rulesetId ?? '');
    const index = ruleset.rules.findIndex((r) => r.id === req.params.ruleId);
    if (index < 0) fail(404, 10007, `could not find rule ${req.params.ruleId}`);
    ruleset.rules.splice(index, 1);
    touch(ruleset);
    return apiRuleset(ruleset);
  });
}
