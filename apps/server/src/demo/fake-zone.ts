import { LIST_ITEM_SCHEMAS, ZONE_SETTINGS, findZoneSetting, planAllows, zoneSettingValueError, type ZoneSettingDef } from '@flarehub/shared';
import { accountById, allZones, zoneById, zoneByName, type DemoAccount, type DemoPlan, type DemoZone } from './data';
import { registerAnalyticsRoutes } from './fake-analytics';
import { registerCertificateRoutes } from './fake-certificates';
import { onZoneDeleted, registerCoreRoutes } from './fake-core';
import { registerDnsRoutes } from './fake-dns';
import { registerRulesetRoutes } from './fake-rulesets';
import { registerSnippetRoutes } from './fake-snippets';
import { registerCustomErrorRoutes } from './fake-custom-errors';
import { registerRuleSettingRoutes } from './fake-rule-settings';
import { registerPageRuleRoutes } from './fake-page-rules';
import { WAF_PHASE, registerAccountRulesetRoutes, wafEntrypoint } from './fake-account-rulesets';
import { fail, notFound, ok, page, route, upstreamFailure } from './router';
import { clone, daysAgo, hex, hoursAgo, minutesAgo, newId, nowIso, randInt } from './util';

/**
 * Zone-scoped configuration of the fake Cloudflare API: zone settings (one value for every
 * entry of the shared catalogue, plan-aware and writable), the standalone toggles FlareHub
 * manages (Bot Management, Universal SSL, Tiered Cache, leaked-credential checks), IP access
 * rules, account rule lists and cache purge. DNS, rulesets and analytics live in their own
 * modules and are registered from here.
 */

// ---------------------------------------------------------------------------------------
// Zone settings
// ---------------------------------------------------------------------------------------

interface SettingState {
  value: unknown;
  modified_on: string | null;
  /** development_mode only: epoch ms at which it turns itself off again. */
  expiresAt?: number;
}

const DEVELOPMENT_MODE_MS = 3 * 60 * 60 * 1000;

const hsts = (enabled: boolean, maxAge = 15552000, includeSubdomains = true, preload = false) => ({
  strict_transport_security: { enabled, max_age: enabled ? maxAge : 0, include_subdomains: enabled && includeSubdomains, preload: enabled && preload, nosniff: enabled },
});

/** Cloudflare's defaults for a freshly added zone, where they differ from "first option / off". */
const DEFAULTS: Record<string, unknown> = {
  ssl: 'full',
  ssl_automatic_mode: 'auto',
  always_use_https: 'on',
  automatic_https_rewrites: 'on',
  min_tls_version: '1.2',
  tls_1_3: 'on',
  opportunistic_encryption: 'on',
  security_header: hsts(false),
  ciphers: [],
  security_level: 'medium',
  challenge_ttl: 1800,
  browser_check: 'on',
  privacy_pass: 'on',
  brotli: 'on',
  speed_brain: 'on',
  polish: 'off',
  h2_prioritization: 'off',
  image_resizing: 'off',
  transformations: 'off',
  transformations_allowed_origins: '',
  automatic_platform_optimization: { enabled: false, cf: false, wordpress: false, wp_plugin: false, hostnames: [], cache_by_device_type: false },
  cache_level: 'aggressive',
  browser_cache_ttl: 14400,
  edge_cache_ttl: 7200,
  http2: 'on',
  http3: 'on',
  ipv6: 'on',
  websockets: 'on',
  ip_geolocation: 'on',
  pseudo_ipv4: 'off',
  opportunistic_onion: 'on',
  cname_flattening: 'flatten_at_root',
  nel: { enabled: false },
  max_upload: 100,
  origin_max_http_version: '2',
  origin_h2_max_streams: 100,
  proxy_read_timeout: 100,
  aegis: { enabled: false, pool_id: '' },
  email_obfuscation: 'on',
  server_side_exclude: 'on',
  replace_insecure_js: 'on',
  webmcp_mcp_url: '',
  webmcp_packs: '',
};

const PLAN_DEFAULTS: Record<DemoPlan, Record<string, unknown>> = {
  free: {},
  pro: { waf: 'on', webp: 'on' },
  business: { waf: 'on', webp: 'on', max_upload: 200, polish: 'lossless' },
  enterprise: { waf: 'on', webp: 'on', max_upload: 500, polish: 'lossless', true_client_ip_header: 'on', prefetch_preload: 'on' },
};

/** Per-zone deviations so every zone looks configured by a different team. */
const ZONE_OVERRIDES: Record<string, Record<string, unknown>> = {
  'northwind.example': {
    ssl: 'strict',
    ssl_automatic_mode: 'custom',
    security_header: hsts(true, 31536000, true, true),
    tls_client_auth: 'on',
    ciphers: ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-RSA-CHACHA20-POLY1305', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384'],
    security_level: 'high',
    early_hints: 'on',
    '0rtt': 'on',
    image_resizing: 'on',
    transformations: 'on',
    transformations_allowed_origins: 'https://assets.northwind-cdn.example',
    nel: { enabled: true },
    edge_cache_ttl: 14400,
    proxy_read_timeout: 300,
    sort_query_string_for_cache: 'on',
    origin_error_page_pass_thru: 'on',
    always_online: 'on',
  },
  'northwind-shop.example': {
    ssl: 'strict',
    ssl_automatic_mode: 'custom',
    security_header: hsts(true),
    security_level: 'high',
    challenge_ttl: 900,
    polish: 'lossy',
    mirage: 'on',
    early_hints: 'on',
    always_online: 'on',
    hotlink_protection: 'on',
    ciphers: ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256'],
  },
  'northwind-cdn.example': {
    ssl: 'full',
    browser_cache_ttl: 31536000,
    polish: 'lossless',
    avif: 'on',
    hotlink_protection: 'on',
    early_hints: 'on',
    '0rtt': 'on',
    email_obfuscation: 'off',
    rocket_loader: 'off',
  },
  'northwind-docs.example': { ssl: 'strict', rocket_loader: 'on', early_hints: 'on', fonts: 'on', browser_cache_ttl: 86400, content_converter: 'on', search_for_agents: 'on' },
  // The labs zone is deliberately sloppy: blueprints have something to fix here.
  'northwind-labs.example': {
    ssl: 'flexible',
    always_use_https: 'off',
    automatic_https_rewrites: 'off',
    min_tls_version: '1.0',
    tls_1_3: 'off',
    security_level: 'low',
    browser_check: 'off',
    brotli: 'off',
    http3: 'off',
    development_mode: 'on',
    cache_level: 'basic',
    browser_cache_ttl: 0,
    email_obfuscation: 'off',
  },
  'northwind-status.example': { ssl: 'full', always_online: 'on', browser_cache_ttl: 300 },
  'northwind-launch.example': {},
  'aurora-studio.example': { ssl: 'strict', security_header: hsts(true, 15552000, false), polish: 'lossy', mirage: 'on', rocket_loader: 'on', early_hints: 'on', redirects_for_ai_training: 'on' },
  'aurora-press.example': { ssl: 'full', rocket_loader: 'on', browser_cache_ttl: 7200, security_level: 'low', min_tls_version: '1.1' },
  'kitelabs.example': { ssl: 'strict', security_header: hsts(true, 31536000), websockets: 'on', '0rtt': 'on', security_level: 'high', pseudo_ipv4: 'add_header' },
  'kite-sandbox.example': { ssl: 'flexible', always_use_https: 'off', min_tls_version: '1.0', development_mode: 'off', security_level: 'essentially_off' },
};

function defaultFor(def: ZoneSettingDef): unknown {
  if (def.id in DEFAULTS) return clone(DEFAULTS[def.id]);
  switch (def.value.kind) {
    case 'toggle':
      return 'off';
    case 'enum':
      return def.value.options.includes('off') ? 'off' : def.value.options[0];
    case 'integer':
      return def.value.min;
    case 'string':
      return '';
    case 'json':
      return clone(def.value.example);
  }
}

/** Settings Cloudflare exposes that are not part of the shared catalogue but are read by FlareHub. */
const EXTRA_SETTINGS: Record<string, { minPlan: DemoPlan; initial: (zone: DemoZone) => unknown }> = {
  ech: { minPlan: 'free', initial: (zone) => (zone.plan === 'free' ? 'on' : 'off') },
};

const settingsStore = new Map<string, Map<string, SettingState>>();

function settingsOf(zone: DemoZone): Map<string, SettingState> {
  let settings = settingsStore.get(zone.id);
  if (!settings) {
    settings = new Map();
    const overrides = { ...PLAN_DEFAULTS[zone.plan], ...(ZONE_OVERRIDES[zone.name] ?? {}) };
    for (const def of ZONE_SETTINGS) {
      const overridden = def.id in overrides && planAllows(zone.plan, def.minPlan);
      settings.set(def.id, {
        value: overridden ? clone(overrides[def.id]) : defaultFor(def),
        modified_on: overridden ? daysAgo(randInt(`setting-mod:${zone.id}:${def.id}`, 1, 400)) : null,
      });
    }
    for (const [id, extra] of Object.entries(EXTRA_SETTINGS)) {
      settings.set(id, { value: extra.initial(zone), modified_on: null });
    }
    const dev = settings.get('development_mode');
    if (dev?.value === 'on') dev.expiresAt = Date.now() + DEVELOPMENT_MODE_MS - 47 * 60 * 1000;
    settingsStore.set(zone.id, settings);
  }
  return settings;
}

function minPlanOf(id: string): DemoPlan {
  return findZoneSetting(id)?.minPlan ?? EXTRA_SETTINGS[id]?.minPlan ?? 'free';
}

function settingObject(zone: DemoZone, id: string, state: SettingState): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id,
    value: clone(state.value),
    editable: planAllows(zone.plan, minPlanOf(id)),
    modified_on: state.modified_on,
  };
  if (id === 'development_mode') {
    // Development mode switches itself off after three hours.
    if (state.value === 'on' && state.expiresAt !== undefined && state.expiresAt <= Date.now()) {
      state.value = 'off';
      out.value = 'off';
    }
    out.time_remaining = state.value === 'on' && state.expiresAt ? Math.max(0, Math.round((state.expiresAt - Date.now()) / 1000)) : 0;
  }
  return out;
}

function writeSetting(zone: DemoZone, id: string, value: unknown): SettingState {
  const state = settingsOf(zone).get(id);
  if (!state) fail(404, 1001, `Unknown zone setting '${id}'`);
  state.value = clone(value);
  state.modified_on = nowIso();
  if (id === 'development_mode') state.expiresAt = value === 'on' ? Date.now() + DEVELOPMENT_MODE_MS : undefined;
  return state;
}

/**
 * Changes a zone setting directly in the fake (as if someone edited it in the Cloudflare
 * dashboard), bypassing FlareHub. Used by the seed to produce configuration drift.
 */
export function setZoneSettingDirect(zoneId: string, settingId: string, value: unknown): void {
  const zone = zoneById(zoneId);
  if (!zone) throw new Error(`Unknown demo zone ${zoneId}`);
  writeSetting(zone, settingId, value);
}

/** Current value of a zone setting inside the fake (undefined for unknown ids). */
export function getZoneSettingDirect(zoneId: string, settingId: string): unknown {
  const zone = zoneById(zoneId);
  return zone ? clone(settingsOf(zone).get(settingId)?.value) : undefined;
}

function registerSettingRoutes(): void {
  route('GET', '/zones/:zoneId/settings', (req) => {
    if (req.zone.flaky) upstreamFailure();
    return [...settingsOf(req.zone)].map(([id, state]) => settingObject(req.zone, id, state));
  });

  route('GET', '/zones/:zoneId/settings/:settingId', (req) => {
    if (req.zone.flaky) upstreamFailure();
    const id = req.params.settingId ?? '';
    const state = settingsOf(req.zone).get(id);
    if (!state) fail(404, 1001, `Unknown zone setting '${id}'`);
    return settingObject(req.zone, id, state);
  });

  route('PATCH', '/zones/:zoneId/settings/:settingId', (req) => {
    const zone = req.zone;
    const id = req.params.settingId ?? '';
    if (!settingsOf(zone).has(id)) fail(404, 1001, `Unknown zone setting '${id}'`);
    if (!req.body || typeof req.body !== 'object' || !('value' in req.body)) fail(400, 1004, "Request body must contain a 'value'");
    if (!planAllows(zone.plan, minPlanOf(id))) {
      fail(403, 1015, `Not allowed to edit setting '${id}' on the ${zone.plan} plan; upgrade the zone to change it`);
    }
    const def = findZoneSetting(id);
    const problem = def ? zoneSettingValueError(def, req.body.value) : null;
    if (problem) fail(400, 1007, `Invalid value for zone setting ${id}: ${problem}`);
    if (!def && !['on', 'off'].includes(req.body.value)) fail(400, 1007, `Invalid value for zone setting ${id}`);
    return settingObject(zone, id, writeSetting(zone, id, req.body.value));
  });

  // The batch edit is retired upstream (FlareHub never calls it); answer like Cloudflare does.
  route('PATCH', '/zones/:zoneId/settings', () => fail(410, 1000, 'This endpoint is retired; edit each setting through /settings/{setting_id}'));
}

// ---------------------------------------------------------------------------------------
// Standalone toggles: Bot Management, Universal SSL, Tiered Cache, leaked credentials
// ---------------------------------------------------------------------------------------

interface ZoneExtras {
  bot: Record<string, unknown>;
  universalSsl: { enabled: boolean; certificate_authority: string };
  totalTls: { enabled: boolean; certificate_authority: string; validity_period: number };
  tieredCache: { value: 'on' | 'off'; modified_on: string | null };
  smartTieredCache: { value: 'on' | 'off'; modified_on: string | null };
  /** Argo Smart Routing; `purchased: false` reads as off and refuses changes, as Cloudflare does without the add-on. */
  argo: { value: 'on' | 'off'; modified_on: string | null; purchased: boolean };
  /** null: the zone has no Cache Reserve subscription. */
  cacheReserve: { value: 'on' | 'off'; modified_on: string | null } | null;
  reserveClear: { state: 'In-progress' | 'Completed'; start_ts: string; end_ts?: string } | null;
  regionalTieredCache: { value: 'on' | 'off'; modified_on: string | null };
  variants: Record<string, string[]> | null;
  leakedCredentialChecks: { enabled: boolean };
  accessRules: Array<Record<string, unknown>>;
}

const extrasStore = new Map<string, ZoneExtras>();

/**
 * Cloudflare's bot products and their settings: Bot Fight Mode (Free), Super Bot Fight Mode (Pro: definitely
 * automated; Business and Enterprise: also likely automated) and Bot Management (Enterprise subscription; in the demo
 * only northwind.example). The AI crawler and robots.txt settings exist everywhere.
 */
type BotProduct = 'fight_mode' | 'sbfm_pro' | 'sbfm_biz' | 'enterprise';
const BOT_COMMON = ['enable_js', 'jsd_api_results_enabled', 'ai_bots_protection', 'crawler_protection', 'content_bots_protection', 'ai_agents',
  'is_robots_txt_managed', 'ai_search', 'ai_training', 'ai_user', 'bot_preference_sync_enabled', 'cf_robots_variant'];
const SBFM = ['sbfm_definitely_automated', 'sbfm_verified_bots', 'sbfm_static_resource_protection', 'optimize_wordpress'];
const BOT_PRODUCT_FIELDS: Record<BotProduct, Set<string>> = {
  fight_mode: new Set([...BOT_COMMON, 'fight_mode']),
  sbfm_pro: new Set([...BOT_COMMON, ...SBFM]),
  sbfm_biz: new Set([...BOT_COMMON, ...SBFM, 'sbfm_likely_automated']),
  enterprise: new Set([...BOT_COMMON, 'auto_update_model', 'bm_cookie_enabled', 'suppress_session_score']),
};
const botProduct = (zone: DemoZone): BotProduct => zone.name === 'northwind.example' ? 'enterprise'
  : zone.plan === 'free' ? 'fight_mode' : zone.plan === 'pro' ? 'sbfm_pro' : 'sbfm_biz';

function botSettings(zone: DemoZone): Record<string, unknown> {
  const product = botProduct(zone);
  const sloppy = zone.name === 'northwind-labs.example' || zone.name === 'kite-sandbox.example';
  const publisher = zone.name.startsWith('northwind-docs') || zone.name.startsWith('aurora-press');
  const shop = zone.name === 'northwind-shop.example';
  return {
    enable_js: !sloppy,
    ai_bots_protection: sloppy ? 'disabled' : publisher ? 'only_on_ad_pages' : 'block',
    crawler_protection: product === 'fight_mode' ? 'disabled' : 'enabled',
    content_bots_protection: shop ? 'block' : 'disabled',
    is_robots_txt_managed: publisher,
    ai_search: 'disabled',
    ai_training: publisher ? 'disallow' : 'disabled',
    ai_user: 'disabled',
    bot_preference_sync_enabled: publisher,
    cf_robots_variant: 'off',
    using_latest_model: true,
    ...(product === 'fight_mode' ? {
      fight_mode: !sloppy,
      // northwind-labs.example came down from Pro: its Super Bot Fight Mode setting is still active.
      ...(zone.name === 'northwind-labs.example' ? { stale_zone_configuration: { sbfm_definitely_automated: 'managed_challenge' } } : {}),
    } : {}),
    ...(product === 'sbfm_pro' || product === 'sbfm_biz' ? {
      sbfm_definitely_automated: shop ? 'block' : 'managed_challenge',
      sbfm_verified_bots: 'allow',
      sbfm_static_resource_protection: false,
      optimize_wordpress: zone.name.startsWith('aurora-press'),
      ...(product === 'sbfm_biz' ? { sbfm_likely_automated: shop ? 'managed_challenge' : 'allow' } : {}),
    } : {}),
    ...(product === 'enterprise' ? {
      auto_update_model: true, bm_cookie_enabled: true, suppress_session_score: false, jsd_api_results_enabled: false,
      ai_agents: { anthropic_agent: 'disabled', google_agent: 'disabled', openai_agent: 'only_on_ad_pages' },
    } : {}),
  };
}

type RuleOwner = { id: string; name: string; type: 'zone' | 'organization' };

function accessRule(owner: RuleOwner, seed: string, mode: string, target: string, value: string, notes: string, ageDays: number): Record<string, unknown> {
  return {
    id: hex(`access-rule:${owner.id}:${seed}`),
    paused: false,
    mode,
    allowed_modes: ['whitelist', 'block', 'challenge', 'js_challenge', 'managed_challenge'],
    notes,
    configuration: { target, value },
    // Account rules carry the account as an `organization` scope, as on Cloudflare's older answers.
    scope: { id: owner.id, name: owner.name, type: owner.type },
    created_on: daysAgo(ageDays),
    modified_on: daysAgo(Math.max(ageDays - 3, 0)),
  };
}

const zoneOwner = (zone: DemoZone): RuleOwner => ({ id: zone.id, name: zone.name, type: 'zone' });
const accountOwner = (account: DemoAccount): RuleOwner => ({ id: account.id, name: account.name, type: 'organization' });

const ACCESS_RULE_SEEDS: Record<string, Array<[mode: string, target: string, value: string, notes: string, ageDays: number]>> = {
  'northwind.example': [
    ['whitelist', 'ip', '203.0.113.7', 'FlareHub server egress address', 210],
    ['whitelist', 'ip_range', '198.51.100.0/24', 'Office network (Rotterdam)', 400],
    ['block', 'ip', '192.0.2.66', 'Credential stuffing source, ticket SEC-1042', 12],
    ['block', 'ip6', '2001:db8:bad::1', 'Scraper', 31],
    ['managed_challenge', 'asn', 'AS64496', 'Hosting provider with repeated abuse', 75],
    ['challenge', 'country', 'T1', 'Challenge Tor exit nodes', 320],
    ['js_challenge', 'ip_range', '192.0.2.0/24', 'Noisy monitoring vendor: challenge instead of blocking so that their dashboards keep working while we negotiate a lower probe frequency', 5],
  ],
  'northwind-shop.example': [
    ['whitelist', 'ip', '203.0.113.7', 'FlareHub server egress address', 190],
    ['block', 'asn', 'AS64511', 'Carding bots', 44],
    ['managed_challenge', 'country', 'XX', 'Unknown country code traffic', 90],
  ],
  'aurora-studio.example': [
    ['whitelist', 'ip', '198.51.100.90', 'Studio office', 300],
    ['block', 'ip', '192.0.2.99', 'Image scraper', 20],
  ],
  'kitelabs.example': [['whitelist', 'ip_range', '203.0.113.0/24', 'Field gateways', 150]],
};

/** Rules on every zone of an account (Kite Labs has none). */
const ACCOUNT_ACCESS_RULE_SEEDS: Record<string, Array<[mode: string, target: string, value: string, notes: string, ageDays: number]>> = {
  northwind: [
    ['whitelist', 'ip', '203.0.113.10', 'Uptime monitor for every Northwind site', 540],
    ['block', 'asn', 'AS64500', 'Bulletproof hosting, blocked on all zones (SEC-0981)', 120],
    ['js_challenge', 'ip_range', '198.18.0.0/16', 'Load-test range: challenge unless the test is announced', 16],
  ],
  aurora: [['block', 'ip', '192.0.2.200', 'Scraper that walks every Aurora site', 9]],
};

const accountRulesStore = new Map<string, Array<Record<string, unknown>>>();

function accountRulesOf(account: DemoAccount): Array<Record<string, unknown>> {
  let rules = accountRulesStore.get(account.id);
  if (!rules) {
    rules = (ACCOUNT_ACCESS_RULE_SEEDS[account.key] ?? []).map(([mode, target, value, notes, age], i) =>
      accessRule(accountOwner(account), String(i), mode, target, value, notes, age));
    accountRulesStore.set(account.id, rules);
  }
  return rules;
}

function extrasOf(zone: DemoZone): ZoneExtras {
  let extras = extrasStore.get(zone.id);
  if (!extras) {
    const paid = zone.plan !== 'free';
    const sloppy = zone.name === 'northwind-labs.example' || zone.name === 'kite-sandbox.example';
    extras = {
      bot: botSettings(zone),
      universalSsl: { enabled: true, certificate_authority: 'lets_encrypt' },
      totalTls: { enabled: zone.name === 'northwind.example', certificate_authority: 'google', validity_period: 90 },
      tieredCache: { value: paid && !sloppy ? 'on' : 'off', modified_on: paid ? daysAgo(randInt(`tiered:${zone.id}`, 20, 300)) : null },
      smartTieredCache: { value: zone.plan === 'enterprise' || zone.plan === 'business' ? 'on' : 'off', modified_on: null },
      argo: {
        value: ['northwind.example', 'northwind-shop.example', 'aurora-studio.example'].includes(zone.name) ? 'on' : 'off',
        modified_on: null,
        purchased: ['northwind.example', 'northwind-shop.example', 'northwind-cdn.example', 'aurora-studio.example'].includes(zone.name),
      },
      cacheReserve: ['northwind.example', 'northwind-cdn.example'].includes(zone.name)
        ? { value: 'on', modified_on: daysAgo(randInt(`reserve:${zone.id}`, 30, 200)) }
        : zone.name === 'northwind-shop.example' ? { value: 'off', modified_on: daysAgo(12) } : null,
      reserveClear: zone.name === 'northwind-shop.example' ? { state: 'Completed', start_ts: daysAgo(12), end_ts: daysAgo(12) } : null,
      regionalTieredCache: { value: zone.plan === 'enterprise' ? 'on' : 'off', modified_on: null },
      variants: zone.plan === 'enterprise' ? { jpeg: ['image/webp', 'image/avif'], png: ['image/webp'] } : null,
      leakedCredentialChecks: { enabled: ['northwind.example', 'northwind-shop.example', 'flaky.example'].includes(zone.name) },
      accessRules: (ACCESS_RULE_SEEDS[zone.name] ?? []).map(([mode, target, value, notes, age], i) => accessRule(zoneOwner(zone), String(i), mode, target, value, notes, age)),
    };
    extrasStore.set(zone.id, extras);
  }
  return extras;
}

/** A clear that started more than this long ago has finished. */
const RESERVE_CLEAR_MS = 15_000;

function reserveOf(zone: DemoZone) {
  const reserve = extrasOf(zone).cacheReserve;
  if (!reserve) fail(403, 1142, 'Cache Reserve is not enabled for this zone. Subscribe to Cache Reserve first.');
  return reserve!;
}

function reserveClearOf(zone: DemoZone) {
  const clear = extrasOf(zone).reserveClear;
  if (clear?.state === 'In-progress' && Date.now() - Date.parse(clear.start_ts) > RESERVE_CLEAR_MS) {
    clear.state = 'Completed';
    clear.end_ts = nowIso();
  }
  return clear;
}

function requireEnterpriseZone(zone: DemoZone, feature: string): void {
  if (zone.plan !== 'enterprise') fail(403, 1225, `${feature} is only available on Enterprise plans`);
}

function registerCachePerformanceRoutes(): void {
  const onOff = (value: unknown, id: string) => {
    if (value !== 'on' && value !== 'off') fail(400, 1007, `Invalid value for ${id}`);
    return value as 'on' | 'off';
  };

  route('GET', '/zones/:zoneId/argo/smart_routing', (req) => {
    const argo = extrasOf(req.zone).argo;
    return { id: 'smart_routing', value: argo.purchased ? argo.value : 'off', editable: argo.purchased, modified_on: argo.modified_on };
  });
  route('PATCH', '/zones/:zoneId/argo/smart_routing', (req) => {
    const argo = extrasOf(req.zone).argo;
    if (!argo.purchased) fail(403, 1209, 'Argo Smart Routing is not enabled for this zone. Purchase Argo before turning it on.');
    argo.value = onOff(req.body?.value, 'smart_routing');
    argo.modified_on = nowIso();
    return { id: 'smart_routing', value: argo.value, editable: true, modified_on: argo.modified_on };
  });

  route('GET', '/zones/:zoneId/cache/cache_reserve', (req) => ({ id: 'cache_reserve', editable: true, ...reserveOf(req.zone) }));
  route('PATCH', '/zones/:zoneId/cache/cache_reserve', (req) => {
    const reserve = reserveOf(req.zone);
    const value = onOff(req.body?.value, 'cache_reserve');
    if (value === 'on' && reserveClearOf(req.zone)?.state === 'In-progress') {
      fail(400, 1153, 'Cache Reserve cannot be turned on while a clear is in progress');
    }
    reserve.value = value;
    reserve.modified_on = nowIso();
    return { id: 'cache_reserve', editable: true, ...reserve };
  });
  route('GET', '/zones/:zoneId/cache/cache_reserve_clear', (req) => {
    reserveOf(req.zone);
    const clear = reserveClearOf(req.zone);
    if (!clear) notFound('Cache Reserve clear');
    return { id: 'cache_reserve_clear', ...clear!, modified_on: clear!.end_ts ?? clear!.start_ts };
  });
  route('POST', '/zones/:zoneId/cache/cache_reserve_clear', (req) => {
    const reserve = reserveOf(req.zone);
    if (reserve.value === 'on') fail(400, 1152, 'Cache Reserve must be turned off before it can be cleared');
    if (reserveClearOf(req.zone)?.state === 'In-progress') fail(400, 1154, 'A Cache Reserve clear is already in progress');
    const clear = { state: 'In-progress' as const, start_ts: nowIso() };
    extrasOf(req.zone).reserveClear = clear;
    return { id: 'cache_reserve_clear', ...clear, modified_on: clear.start_ts };
  });

  route('GET', '/zones/:zoneId/cache/regional_tiered_cache', (req) => {
    requireEnterpriseZone(req.zone, 'Regional Tiered Cache');
    return { id: 'tc_regional', editable: true, ...extrasOf(req.zone).regionalTieredCache };
  });
  route('PATCH', '/zones/:zoneId/cache/regional_tiered_cache', (req) => {
    requireEnterpriseZone(req.zone, 'Regional Tiered Cache');
    const state = extrasOf(req.zone).regionalTieredCache;
    state.value = onOff(req.body?.value, 'tc_regional');
    state.modified_on = nowIso();
    return { id: 'tc_regional', editable: true, ...state };
  });

  route('GET', '/zones/:zoneId/cache/variants', (req) => {
    requireEnterpriseZone(req.zone, 'Cache variants');
    const variants = extrasOf(req.zone).variants;
    if (!variants) notFound('Cache variants');
    return { id: 'variants', value: clone(variants), modified_on: null, editable: true };
  });
  route('PATCH', '/zones/:zoneId/cache/variants', (req) => {
    requireEnterpriseZone(req.zone, 'Cache variants');
    const value = req.body?.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 1007, 'variants value must be an object');
    for (const [ext, types] of Object.entries(value as Record<string, unknown>)) {
      if (!Array.isArray(types) || types.some((t) => typeof t !== 'string' || !t.startsWith('image/'))) {
        fail(400, 1007, `Invalid content types for ${ext}`);
      }
    }
    extrasOf(req.zone).variants = clone(value);
    return { id: 'variants', value: clone(value), modified_on: nowIso(), editable: true };
  });
  route('DELETE', '/zones/:zoneId/cache/variants', (req) => {
    requireEnterpriseZone(req.zone, 'Cache variants');
    extrasOf(req.zone).variants = null;
    return { id: 'variants', value: {}, modified_on: nowIso(), editable: true };
  });
}

function registerToggleRoutes(): void {
  route('GET', '/zones/:zoneId/bot_management', (req) => clone(extrasOf(req.zone).bot));
  route('PUT', '/zones/:zoneId/bot_management', (req) => {
    const bot = extrasOf(req.zone).bot;
    const allowed = BOT_PRODUCT_FIELDS[botProduct(req.zone)];
    const body = (req.body ?? {}) as Record<string, unknown>;
    // The body must match the zone's product: a setting of another product is refused as a whole.
    const foreign = Object.keys(body).filter((key) => !allowed.has(key));
    if (foreign.length) fail(400, 1004, `invalid bot management configuration for this zone: ${foreign.join(', ')}`);
    Object.assign(bot, body);
    return clone(bot);
  });

  route('GET', '/zones/:zoneId/ssl/universal/settings', (req) => clone(extrasOf(req.zone).universalSsl));
  route('PATCH', '/zones/:zoneId/ssl/universal/settings', (req) => {
    const state = extrasOf(req.zone).universalSsl;
    if (typeof req.body?.enabled === 'boolean') state.enabled = req.body.enabled;
    return clone(state);
  });

  // Total TLS comes with Advanced Certificate Manager, which the demo's free zones do not have.
  const requireAcm = (zone: DemoZone) => {
    if (zone.plan === 'free') fail(403, 1450, 'Advanced Certificate Manager is not active for this zone');
  };
  route('GET', '/zones/:zoneId/acm/total_tls', (req) => {
    requireAcm(req.zone);
    return clone(extrasOf(req.zone).totalTls);
  });
  route('POST', '/zones/:zoneId/acm/total_tls', (req) => {
    requireAcm(req.zone);
    const state = extrasOf(req.zone).totalTls;
    if (typeof req.body?.enabled === 'boolean') state.enabled = req.body.enabled;
    if (typeof req.body?.certificate_authority === 'string') state.certificate_authority = req.body.certificate_authority;
    return clone(state);
  });

  /** `deletable`: Cloudflare offers DELETE (turn off) on this path too. */
  const cacheToggle = (path: string, id: string, pick: (extras: ZoneExtras) => { value: 'on' | 'off'; modified_on: string | null }, deletable = false) => {
    route('GET', path, (req) => ({ id, editable: true, ...pick(extrasOf(req.zone)) }));
    route('PATCH', path, (req) => {
      const state = pick(extrasOf(req.zone));
      if (req.body?.value !== 'on' && req.body?.value !== 'off') fail(400, 1007, `Invalid value for ${id}`);
      state.value = req.body.value;
      state.modified_on = nowIso();
      return { id, editable: true, ...state };
    });
    if (deletable) route('DELETE', path, (req) => {
      const state = pick(extrasOf(req.zone));
      state.value = 'off';
      state.modified_on = nowIso();
      return { id, editable: true, ...state };
    });
  };
  cacheToggle('/zones/:zoneId/argo/tiered_caching', 'tiered_caching', (e) => e.tieredCache);
  cacheToggle('/zones/:zoneId/cache/tiered_cache_smart_topology_enable', 'tiered_cache_smart_topology_enable', (e) => e.smartTieredCache, true);

  registerCachePerformanceRoutes();

  route('GET', '/zones/:zoneId/leaked-credential-checks', (req) => clone(extrasOf(req.zone).leakedCredentialChecks));
  route('POST', '/zones/:zoneId/leaked-credential-checks', (req) => {
    const state = extrasOf(req.zone).leakedCredentialChecks;
    if (typeof req.body?.enabled === 'boolean') state.enabled = req.body.enabled;
    return clone(state);
  });

  route('POST', '/zones/:zoneId/purge_cache', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const modes = ['purge_everything', 'files', 'tags', 'hosts', 'prefixes'].filter((k) => body[k] !== undefined);
    if (modes.length !== 1) fail(400, 1012, 'Request must contain one of "purge_everything", "files", "tags", "hosts" or "prefixes"');
    return { id: req.zone.id };
  });
}

// ---------------------------------------------------------------------------------------
// IP access rules and account-level rule lists
// ---------------------------------------------------------------------------------------

function registerFirewallRoutes(): void {
  type Rule = Record<string, unknown>;
  const configOf = (rule: Rule) => rule.configuration as { target: string; value: string };
  const MODES = ['block', 'challenge', 'whitelist', 'js_challenge', 'managed_challenge'];
  // "Country block is only available on Enterprise plans."
  const countryBlock = (mode: unknown, target: string, plan?: DemoPlan) => mode === 'block' && target === 'country' && plan !== undefined && plan !== 'enterprise';
  const refuseCountryBlock = () => fail(400, 10009, 'firewallaccessrules.api.country_block_not_entitled: country block is only available on Enterprise plans');

  function create(rules: Rule[], owner: RuleOwner, body: Record<string, any> | undefined, plan?: DemoPlan) {
    const target = String(body?.configuration?.target ?? '');
    const value = String(body?.configuration?.value ?? '');
    const mode = String(body?.mode ?? '');
    if (!target || !value || !MODES.includes(mode)) fail(400, 10009, 'firewallaccessrules.api.validation_error: mode and configuration are required');
    if (rules.some((r) => configOf(r).target === target && configOf(r).value === value)) fail(400, 10009, 'firewallaccessrules.api.duplicate_of_existing');
    if (countryBlock(mode, target, plan)) refuseCountryBlock();
    const rule = {
      ...accessRule(owner, newId('access-rule'), mode, target, value, typeof body?.notes === 'string' ? body.notes : '', 0),
      created_on: nowIso(),
      modified_on: nowIso(),
    };
    rules.unshift(rule);
    return clone(rule);
  }

  function update(rules: Rule[], id: string | undefined, body: Record<string, any> | undefined, plan?: DemoPlan) {
    const rule = rules.find((r) => r.id === id);
    if (!rule) notFound('Access rule');
    if (body?.mode !== undefined && !MODES.includes(body.mode)) fail(400, 10009, 'firewallaccessrules.api.validation_error: invalid mode');
    if (countryBlock(body?.mode, configOf(rule).target, plan)) refuseCountryBlock();
    if (typeof body?.mode === 'string') rule.mode = body.mode;
    if (typeof body?.notes === 'string') rule.notes = body.notes;
    rule.modified_on = nowIso();
    return clone(rule);
  }

  function remove(rules: Rule[], id: string | undefined) {
    const index = rules.findIndex((r) => r.id === id);
    if (index < 0) notFound('Access rule');
    rules.splice(index, 1);
    return { id };
  }

  // A zone's list also reports the account's rules, which apply to it as well.
  const zoneBase = '/zones/:zoneId/firewall/access_rules/rules';
  route('GET', zoneBase, (req) => {
    if (req.zone.flaky) upstreamFailure();
    const account = accountById(req.zone.accountId);
    return page(clone([...extrasOf(req.zone).accessRules, ...(account ? accountRulesOf(account) : [])]), req.query);
  });
  route('POST', zoneBase, (req) => create(extrasOf(req.zone).accessRules, zoneOwner(req.zone), req.body, req.zone.plan));
  route('PATCH', `${zoneBase}/:ruleId`, (req) => update(extrasOf(req.zone).accessRules, req.params.ruleId, req.body, req.zone.plan));
  route('DELETE', `${zoneBase}/:ruleId`, (req) => remove(extrasOf(req.zone).accessRules, req.params.ruleId));

  const accountBase = '/accounts/:accountId/firewall/access_rules/rules';
  route('GET', accountBase, (req) => page(clone(accountRulesOf(req.account)), req.query));
  route('POST', accountBase, (req) => create(accountRulesOf(req.account), accountOwner(req.account), req.body));
  route('GET', `${accountBase}/:ruleId`, (req) => {
    const rule = accountRulesOf(req.account).find((r) => r.id === req.params.ruleId);
    if (!rule) notFound('Access rule');
    return clone(rule);
  });
  route('PATCH', `${accountBase}/:ruleId`, (req) => update(accountRulesOf(req.account), req.params.ruleId, req.body));
  route('DELETE', `${accountBase}/:ruleId`, (req) => remove(accountRulesOf(req.account), req.params.ruleId));

  registerListRoutes();
  registerBulkRedirectRoutes();
  registerSnippetRoutes();
  registerCustomErrorRoutes();
  registerRuleSettingRoutes();
  registerPageRuleRoutes();
  registerAccountRulesetRoutes();
}

// ---------------------------------------------------------------------------------------
// Custom lists. Item writes answer with an operation id; the operation is `pending` until it is first read, so a
// client that waits for it takes the same path as with Cloudflare.
// ---------------------------------------------------------------------------------------

const listOperations = new Map<string, { id: string; status: 'pending' | 'completed' | 'failed'; error?: string }>();
const PLAN_ORDER: DemoPlan[] = ['free', 'pro', 'business', 'enterprise'];

function bestPlan(account: DemoAccount): DemoPlan {
  return account.zones.reduce<DemoPlan>((best, zone) => (PLAN_ORDER.indexOf(zone.plan) > PLAN_ORDER.indexOf(best) ? zone.plan : best), 'free');
}

function listById(account: DemoAccount, listId: string): RuleList {
  const list = listsOf(account).find((l) => l.id === listId);
  if (!list) notFound('List');
  return list;
}

/** A list as the API shows it: no items, and a redirect list's references counted from the bulk redirect rules. */
const withoutItems = (account: DemoAccount, { items: _items, ...list }: RuleList) => ({ ...clone(list), num_referencing_filters: references(account, list) });

function itemKey(item: Record<string, any>): string {
  return String(item.ip ?? item.hostname?.url_hostname ?? item.asn ?? item.redirect?.source_url ?? '');
}

/** Checks items the way Cloudflare does for the list's kind; the first bad one fails the request. */
function checkedItems(list: RuleList, body: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(body)) fail(400, 10026, 'filters.api.invalid_json');
  return body.map((raw, index) => {
    const parsed = LIST_ITEM_SCHEMAS[list.kind].safeParse(raw);
    if (!parsed.success) fail(400, 10021, `item ${index}: not a valid ${list.kind} list item`);
    return parsed.data as Record<string, unknown>;
  });
}

function startOperation(): { operation_id: string } {
  const id = newId('list-operation');
  listOperations.set(id, { id, status: 'pending' });
  return { operation_id: id };
}

function touch(list: RuleList): void {
  list.num_items = list.items.length;
  list.modified_on = nowIso();
}

function upsertItems(list: RuleList, items: Array<Record<string, unknown>>): void {
  const now = nowIso();
  for (const item of items) {
    const existing = list.items.findIndex((current) => itemKey(current) === itemKey(item));
    const fresh = { id: newId('list-item'), created_on: now, modified_on: now, ...item };
    if (existing >= 0) list.items[existing] = { ...fresh, id: list.items[existing]!.id, created_on: list.items[existing]!.created_on };
    else list.items.push(fresh);
  }
  list.items.sort((a, b) => itemKey(a).localeCompare(itemKey(b), 'en', { numeric: true }));
  touch(list);
}

function registerListRoutes(): void {
  const base = '/accounts/:accountId/rules/lists';
  route('GET', base, (req) => listsOf(req.account).map((list) => withoutItems(req.account, list)));
  route('POST', base, (req) => {
    const { name, kind, description = '' } = req.body ?? {};
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_]{1,50}$/.test(name)) fail(400, 10003, 'filters.api.invalid_list_name');
    if (!['ip', 'hostname', 'asn', 'redirect'].includes(kind)) fail(400, 10004, 'filters.api.invalid_list_kind');
    const lists = listsOf(req.account);
    if (lists.some((list) => list.name === name)) fail(400, 10021, 'filters.api.duplicate_name');
    const plan = bestPlan(req.account);
    if ((kind === 'hostname' || kind === 'asn') && plan !== 'enterprise') fail(403, 10019, 'filters.api.not_entitled');
    const family = (k: string) => (k === 'redirect' ? 'redirect' : 'custom');
    const limit = family(kind) === 'redirect' ? (plan === 'enterprise' ? 25 : 5) : plan === 'enterprise' ? 1000 : plan === 'free' ? 1 : 10;
    if (lists.filter((list) => family(list.kind) === family(kind)).length >= limit) fail(400, 10022, 'filters.api.quota_exceeded');
    const list = ruleList(req.account, name, kind, String(description), [], 0, 0);
    list.id = newId('list');
    lists.push(list);
    return withoutItems(req.account, list);
  });
  route('GET', `${base}/bulk_operations/:operationId`, (req) => {
    const operation = listOperations.get(req.params.operationId!);
    if (!operation) notFound('Operation');
    const view = clone(operation);
    if (operation.status === 'pending') operation.status = 'completed';
    return view.status === 'pending' ? { ...view, status: 'running' } : view;
  });
  route('GET', `${base}/:listId`, (req) => withoutItems(req.account, listById(req.account, req.params.listId!)));
  route('PUT', `${base}/:listId`, (req) => {
    const list = listById(req.account, req.params.listId!);
    const { description } = req.body ?? {};
    if (typeof description !== 'string' || description.length > 500) fail(400, 10005, 'filters.api.invalid_description');
    list.description = description;
    list.modified_on = nowIso();
    return withoutItems(req.account, list);
  });
  route('DELETE', `${base}/:listId`, (req) => {
    const list = listById(req.account, req.params.listId!);
    if (references(req.account, list) > 0) fail(400, 10017, 'filters.api.referenced_by_filters');
    const lists = listsOf(req.account);
    lists.splice(lists.indexOf(list), 1);
    return { id: list.id };
  });
  route('GET', `${base}/:listId/items`, (req) => {
    const list = listById(req.account, req.params.listId!);
    const search = (req.query.get('search') ?? '').toLowerCase();
    const matches = !search ? list.items : list.items.filter((item) => {
      const key = itemKey(item).toLowerCase();
      return list.kind === 'ip' ? key.startsWith(search) : list.kind === 'asn' ? key === search : key.includes(search);
    });
    const perPage = Math.min(500, Math.max(1, Number(req.query.get('per_page')) || 25));
    const start = Number(req.query.get('cursor') || 0) || 0;
    const slice = matches.slice(start, start + perPage);
    const after = start + perPage < matches.length ? String(start + perPage) : undefined;
    return ok(clone(slice), { result_info: { cursors: after ? { after } : {} } });
  });
  route('POST', `${base}/:listId/items`, (req) => {
    const list = listById(req.account, req.params.listId!);
    upsertItems(list, checkedItems(list, req.body));
    return startOperation();
  });
  route('PUT', `${base}/:listId/items`, (req) => {
    const list = listById(req.account, req.params.listId!);
    const items = checkedItems(list, req.body);
    list.items = [];
    upsertItems(list, items);
    return startOperation();
  });
  route('DELETE', `${base}/:listId/items`, (req) => {
    const list = listById(req.account, req.params.listId!);
    const ids = new Set((Array.isArray(req.body?.items) ? req.body.items : []).map((item: { id?: string }) => item?.id));
    if (!ids.size) fail(400, 10026, 'filters.api.invalid_json');
    list.items = list.items.filter((item) => !ids.has(item.id));
    touch(list);
    return startOperation();
  });
}

// ---------------------------------------------------------------------------------------
// Bulk Redirects: the account entry point of phase http_request_redirect. Written whole with PUT; a rule sent with
// the `ref` of an existing one keeps its id. Redirect lists count the rules that use them.
// ---------------------------------------------------------------------------------------

const REDIRECT_PHASE = 'http_request_redirect';

interface RedirectEntrypoint {
  id: string;
  name: string;
  description: string;
  kind: 'root';
  phase: string;
  version: string;
  last_updated: string;
  rules: Array<Record<string, any>>;
}

const redirectEntrypoints = new Map<string, RedirectEntrypoint | null>();

function bulkRedirectRule(account: DemoAccount, key: string, description: string, list: string, ageDays: number, expression?: string): Record<string, any> {
  const id = hex(`bulk-redirect:${account.key}:${key}`);
  return {
    id, ref: id, version: '1', description, enabled: true, expression: expression ?? `http.request.full_uri in $${list}`, action: 'redirect',
    action_parameters: { from_list: { name: list, key: 'http.request.full_uri' } }, last_updated: daysAgo(ageDays),
  };
}

function redirectEntrypoint(account: DemoAccount): RedirectEntrypoint | null {
  if (!redirectEntrypoints.has(account.id)) {
    const rules = account.key === 'northwind'
      ? [
        bulkRedirectRule(account, 'legacy', 'Old catalogue URLs to the storefront', 'legacy_product_redirects', 370),
        bulkRedirectRule(account, 'vanity', 'Short links printed on packaging', 'campaign_vanity_urls', 40),
      ]
      // Written outside FlareHub with an extra condition, as Terraform or the API allow.
      : account.key === 'aurora' ? [bulkRedirectRule(account, 'portfolio', '', 'old_portfolio_urls', 200,
        'http.request.full_uri in $old_portfolio_urls and not http.host eq "staging.aurora-studio.example"')] : [];
    redirectEntrypoints.set(account.id, rules.length ? {
      id: hex(`redirect-entrypoint:${account.key}`), name: 'default', description: '', kind: 'root', phase: REDIRECT_PHASE,
      version: String(rules.length), last_updated: rules.at(-1)!.last_updated, rules,
    } : null);
  }
  return redirectEntrypoints.get(account.id) ?? null;
}

function references(account: DemoAccount, list: Pick<RuleList, 'kind' | 'name' | 'num_referencing_filters'>): number {
  if (list.kind !== 'redirect') return list.num_referencing_filters;
  return (redirectEntrypoint(account)?.rules ?? []).filter((rule) => rule.action_parameters?.from_list?.name === list.name).length;
}

function registerBulkRedirectRoutes(): void {
  const path = '/accounts/:accountId/rulesets/phases/:phase/entrypoint';
  route('GET', path, (req) => {
    const phase = req.params.phase;
    const entrypoint = phase === REDIRECT_PHASE ? redirectEntrypoint(req.account) : phase === WAF_PHASE ? wafEntrypoint(req.account) : null;
    if (!entrypoint) notFound('Ruleset');
    return clone(entrypoint);
  });
  route('PUT', path, (req) => {
    if (req.params.phase !== REDIRECT_PHASE) fail(400, 20021, `the demo has no account rulesets for phase ${req.params.phase}`);
    const inputs = req.body?.rules;
    if (!Array.isArray(inputs)) fail(400, 20021, "'rules' must be an array");
    const limit = bestPlan(req.account) === 'enterprise' ? 50 : 15;
    if (inputs.length > limit) fail(400, 20217, `exceeded maximum number of rules in the phase ${REDIRECT_PHASE}: ${limit}`);
    const lists = listsOf(req.account);
    const previous = redirectEntrypoint(req.account)?.rules ?? [];
    const now = nowIso();
    const rules = inputs.map((input: Record<string, any>, index: number) => {
      const name = input?.action_parameters?.from_list?.name;
      if (input?.action !== 'redirect') fail(400, 20021, `rules[${index}]: the action must be 'redirect'`);
      if (!lists.some((list) => list.name === name && list.kind === 'redirect')) fail(400, 20021, `rules[${index}]: could not find list '${name}'`);
      if (typeof input.expression !== 'string' || !input.expression.trim()) fail(400, 20021, `rules[${index}]: the expression is required`);
      const kept = previous.find((rule) => input.ref !== undefined && rule.ref === input.ref);
      const rule = {
        description: typeof input.description === 'string' ? input.description : '',
        enabled: input.enabled !== false,
        expression: input.expression,
        action: 'redirect',
        action_parameters: clone(input.action_parameters),
      };
      const same = kept && JSON.stringify(rule) === JSON.stringify({
        description: kept.description, enabled: kept.enabled, expression: kept.expression, action: kept.action, action_parameters: kept.action_parameters,
      });
      const id = kept?.id ?? newId('bulk-redirect');
      return {
        id, ref: input.ref ?? id, version: same ? kept.version : String(Number(kept?.version ?? 0) + 1), ...rule,
        last_updated: same ? kept.last_updated : now,
      };
    });
    const entrypoint = redirectEntrypoint(req.account) ?? {
      id: newId('ruleset'), name: 'default', description: '', kind: 'root' as const, phase: REDIRECT_PHASE, version: '0', last_updated: now, rules: [],
    };
    entrypoint.rules = rules;
    entrypoint.version = String(Number(entrypoint.version) + 1);
    entrypoint.last_updated = now;
    redirectEntrypoints.set(req.account.id, entrypoint);
    return clone(entrypoint);
  });
}

interface RuleList {
  id: string;
  name: string;
  description: string;
  kind: 'ip' | 'redirect' | 'hostname' | 'asn';
  num_items: number;
  num_referencing_filters: number;
  created_on: string;
  modified_on: string;
  items: Array<Record<string, unknown>>;
}

const listsStore = new Map<string, RuleList[]>();

function ruleList(account: DemoAccount, name: string, kind: RuleList['kind'], description: string, items: Array<Record<string, unknown>>, references: number, ageDays: number): RuleList {
  const id = hex(`list:${account.key}:${name}`);
  return {
    id,
    name,
    description,
    kind,
    num_items: items.length,
    num_referencing_filters: references,
    created_on: daysAgo(ageDays),
    modified_on: daysAgo(Math.min(ageDays, 6)),
    items: items.map((item, i) => ({ id: hex(`list-item:${id}:${i}`), created_on: daysAgo(ageDays), modified_on: daysAgo(Math.min(ageDays, 6)), ...item })),
  };
}

function listsOf(account: DemoAccount): RuleList[] {
  let lists = listsStore.get(account.id);
  if (!lists) {
    const redirect = (source: string, target: string, status = 301) => ({
      redirect: { source_url: source, target_url: target, status_code: status, preserve_query_string: true, include_subdomains: false, subpath_matching: true, preserve_path_suffix: true },
    });
    if (account.key === 'northwind') {
      lists = [
        ruleList(account, 'legacy_product_redirects', 'redirect', 'Bulk redirects from the 2019 catalogue URLs to the new storefront', [
          redirect('northwind.example/catalog/2019', 'https://northwind-shop.example/collections/archive'),
          redirect('northwind.example/products/teas', 'https://northwind-shop.example/collections/tea'),
          redirect('northwind.example/products/spices', 'https://northwind-shop.example/collections/spices'),
          redirect('northwind.example/wholesale', 'https://northwind-shop.example/b2b', 302),
          redirect('northwind-docs.example/v1', 'https://docs.northwind.example/legacy'),
        ], 1, 380),
        ruleList(account, 'campaign_vanity_urls', 'redirect', 'Short links printed on packaging', [
          redirect('northwind.example/go/spring', 'https://northwind-shop.example/campaigns/spring-harvest?utm_source=packaging', 302),
          redirect('northwind.example/go/recipes', 'https://docs.northwind.example/recipes', 302),
        ], 1, 41),
        ruleList(account, 'office_networks', 'ip', 'Offices and VPN egress ranges allowed to reach admin paths', [
          { ip: '198.51.100.0/24', comment: 'Rotterdam office' },
          { ip: '203.0.113.64/27', comment: 'Singapore office' },
          { ip: '2001:db8:100::/48', comment: 'Corporate IPv6' },
          { ip: '192.0.2.80', comment: 'VPN concentrator' },
        ], 3, 500),
        ruleList(account, 'blocked_scrapers', 'ip', 'Addresses collected by the abuse rotation', [
          { ip: '192.0.2.66' },
          { ip: '192.0.2.99' },
          { ip: '203.0.113.201', comment: 'Price scraper' },
        ], 2, 60),
        ruleList(account, 'partner_asns', 'asn', 'Logistics partners allowed to call the tracking API', [{ asn: 64496, comment: 'Parcel carrier' }, { asn: 64511, comment: 'Freight forwarder' }], 1, 120),
      ];
    } else if (account.key === 'aurora') {
      lists = [
        ruleList(account, 'old_portfolio_urls', 'redirect', 'Redirects from the previous site structure', [
          redirect('aurora-studio.example/projects', 'https://aurora-studio.example/work'),
          redirect('aurora-studio.example/about-us', 'https://aurora-studio.example/studio'),
        ], 1, 200),
        ruleList(account, 'studio_ips', 'ip', 'Studio and render farm addresses', [{ ip: '198.51.100.90' }, { ip: '192.0.2.160/31' }], 1, 300),
      ];
    } else {
      lists = [];
    }
    listsStore.set(account.id, lists);
  }
  return lists;
}

// ---------------------------------------------------------------------------------------
// Edge certificate packs: the Universal one follows the Universal SSL switch, the rest are ordered
// ---------------------------------------------------------------------------------------

type CertificatePack = Record<string, any>;
const orderedPacks = new Map<string, CertificatePack[]>();
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const ISSUERS: Record<string, string> = { google: 'Demo Trust Services WE1', lets_encrypt: 'Demo Issuing CA E5', ssl_com: 'Demo SSL RSA CA' };

function activatePack(pack: CertificatePack): void {
  const certificate = {
    id: hex(`cert:${pack.id}`),
    hosts: pack.hosts,
    issuer: ISSUERS[pack.certificate_authority] ?? 'Demo Issuing CA',
    signature: 'ECDSAWithSHA256',
    status: 'active',
    bundle_method: 'ubiquitous',
    uploaded_on: nowIso(),
    modified_on: nowIso(),
    expires_on: inDays(pack.validity_days),
    priority: null,
  };
  pack.status = 'active';
  pack.primary_certificate = certificate.id;
  pack.certificates = [certificate];
  delete pack.validation_records;
  delete pack.validation_errors;
}

function advancedPack(zone: DemoZone, id: string, hosts: string[], authority: string, method: string, validityDays: number, status: string, ageDays: number): CertificatePack {
  const pack: CertificatePack = {
    id, type: 'advanced', hosts, status, validation_method: method, validity_days: validityDays, certificate_authority: authority,
    cloudflare_branding: false, certificates: [], created_on: daysAgo(ageDays),
  };
  if (status === 'active') {
    activatePack(pack);
    pack.certificates[0].uploaded_on = daysAgo(ageDays);
    pack.certificates[0].expires_on = inDays(validityDays - ageDays);
  } else {
    pack.validation_records = hosts.map((host) => method === 'http'
      ? { http_url: `http://${host.replace(/^\*\./, '')}/.well-known/pki-validation/${hex(`http:${id}:${host}`).slice(0, 16)}.txt`, http_body: hex(`body:${id}:${host}`) }
      : method === 'email'
        ? { emails: [`admin@${zone.name}`, `hostmaster@${zone.name}`] }
        : { txt_name: `_acme-challenge.${host.replace(/^\*\./, '')}`, txt_value: hex(`txt:${id}:${host}`) });
  }
  return pack;
}

function orderedPacksOf(zone: DemoZone): CertificatePack[] {
  let packs = orderedPacks.get(zone.id);
  if (!packs) {
    packs = [];
    if (zone.name === 'northwind-shop.example') {
      packs.push(advancedPack(zone, hex(`adv-pack:${zone.id}:1`), [zone.name, `*.${zone.name}`, `*.checkout.${zone.name}`], 'google', 'txt', 90, 'active', 61));
      packs.push(advancedPack(zone, hex(`adv-pack:${zone.id}:2`), [zone.name, `*.staging.${zone.name}`], 'lets_encrypt', 'txt', 90, 'pending_validation', 2));
    } else if (zone.name === 'northwind.example') {
      // About to run out: the list has to make this one stand out.
      packs.push(advancedPack(zone, hex(`adv-pack:${zone.id}:1`), [zone.name, `*.api.${zone.name}`], 'ssl_com', 'http', 90, 'active', 83));
    }
    orderedPacks.set(zone.id, packs);
  }
  return packs;
}

function certificatePacks(zone: DemoZone): CertificatePack[] {
  const status = zone.status === 'active' ? 'active' : 'pending_validation';
  const universal: CertificatePack[] = extrasOf(zone).universalSsl.enabled
    ? [{
        id: hex(`cert-pack:${zone.id}`),
        type: 'universal',
        hosts: [zone.name, `*.${zone.name}`],
        status,
        validation_method: 'txt',
        validity_days: 90,
        certificate_authority: 'lets_encrypt',
        primary_certificate: hex(`cert:${zone.id}`),
        certificates: [{
          id: hex(`cert:${zone.id}`),
          hosts: [zone.name, `*.${zone.name}`],
          issuer: 'Demo Issuing CA E5',
          signature: 'ECDSAWithSHA384',
          status,
          bundle_method: 'ubiquitous',
          zone_id: zone.id,
          uploaded_on: daysAgo(34),
          modified_on: daysAgo(34),
          expires_on: inDays(56),
          priority: null,
        }],
        created_on: daysAgo(34),
      }]
    : [];
  return clone([...universal, ...orderedPacksOf(zone)]);
}

// ---------------------------------------------------------------------------------------
// Origin CA certificates (account-wide collection, listed per zone)
// ---------------------------------------------------------------------------------------

type OriginCertificate = { id: string; zoneId: string; hostnames: string[]; request_type: string; requested_validity: number; expires_on: string; certificate: string };
let originCertificates: OriginCertificate[] | null = null;
/** Origin CA prints times the way Go does. */
const goTime = (days: number) => `${inDays(days).slice(0, 19).replace('T', ' ')} +0000 UTC`;
const fakePem = (seed: string) => {
  const body = Buffer.from(Array.from({ length: 12 }, (_, i) => hex(`${seed}:${i}`)).join('')).toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
};

function originCertificateList(): OriginCertificate[] {
  if (!originCertificates) {
    const seeded = (name: string, n: number, hostnames: string[], type: string, validity: number, left: number): OriginCertificate => {
      const zone = zoneByName(name);
      const id = hex(`origin-ca:${zone.id}:${n}`, 48);
      return { id, zoneId: zone.id, hostnames, request_type: type, requested_validity: validity, expires_on: goTime(left), certificate: fakePem(id) };
    };
    originCertificates = [
      seeded('northwind-shop.example', 1, ['northwind-shop.example', '*.northwind-shop.example'], 'origin-rsa', 5475, 4563),
      seeded('northwind-shop.example', 2, ['pay.northwind-shop.example'], 'origin-ecc', 365, 21),
      seeded('northwind.example', 1, ['northwind.example', '*.northwind.example'], 'origin-ecc', 5475, 5110),
    ];
  }
  return originCertificates;
}

function registerOriginCaRoutes(): void {
  const view = ({ zoneId: _zone, ...cert }: OriginCertificate) => clone(cert);
  const owned = (req: { account: DemoAccount }, id: string | undefined) =>
    originCertificateList().find((cert) => cert.id === id && zoneById(cert.zoneId)?.accountId === req.account.id)
    ?? fail(404, 1101, 'Certificate not found');
  route('GET', '/certificates', (req) => {
    const zone = zoneById(req.query.get('zone_id') ?? '');
    if (!zone || zone.accountId !== req.account.id) fail(400, 1010, 'A valid zone_id is required');
    return page(originCertificateList().filter((cert) => cert.zoneId === zone.id).map(view), req.query);
  });
  route('GET', '/certificates/:certificateId', (req) => view(owned(req, req.params.certificateId)));
  route('POST', '/certificates', (req) => {
    const hostnames: string[] = Array.isArray(req.body?.hostnames) ? req.body.hostnames : [];
    if (typeof req.body?.csr !== 'string' || !req.body.csr.includes('BEGIN CERTIFICATE REQUEST')) fail(400, 1002, 'The CSR could not be parsed');
    const apex = hostnames[0]?.replace(/^\*\./, '') ?? '';
    const zone = allZones().filter((item) => item.accountId === req.account.id).find((item) => apex === item.name || apex.endsWith(`.${item.name}`))
      ?? fail(403, 1009, `You do not control ${apex}`);
    const id = newId('origin-ca', 48);
    const validity = Number(req.body?.requested_validity ?? 5475);
    const cert: OriginCertificate = {
      id, zoneId: zone.id, hostnames, request_type: String(req.body?.request_type ?? 'origin-rsa'),
      requested_validity: validity, expires_on: goTime(validity), certificate: fakePem(id),
    };
    originCertificateList().push(cert);
    return { ...view(cert), csr: req.body.csr };
  });
  route('DELETE', '/certificates/:certificateId', (req) => {
    const cert = owned(req, req.params.certificateId);
    originCertificates = originCertificateList().filter((item) => item !== cert);
    return { id: cert.id, revoked_at: nowIso() };
  });
}

// ---------------------------------------------------------------------------------------
// Read-only extras for the OpenAPI explorer / MCP raw calls
// ---------------------------------------------------------------------------------------

function registerExplorerRoutes(): void {
  route('GET', '/zones/:zoneId/ssl/certificate_packs', (req) => page(certificatePacks(req.zone), req.query));
  route('GET', '/zones/:zoneId/ssl/certificate_packs/quota', (req) => ({
    advanced: { allocated: { free: 0, pro: 10, business: 10, enterprise: 100 }[req.zone.plan], used: orderedPacksOf(req.zone).length },
  }));
  route('GET', '/zones/:zoneId/ssl/certificate_packs/:packId', (req) =>
    certificatePacks(req.zone).find((pack) => pack.id === req.params.packId) ?? fail(404, 1401, 'Certificate pack not found'));
  route('POST', '/zones/:zoneId/ssl/certificate_packs/order', (req) => {
    const zone = req.zone;
    // Advanced certificates are a paid add-on; the demo treats it as bought on every paid zone.
    if (zone.plan === 'free') fail(403, 1450, 'Advanced Certificate Manager is not active for this zone; subscribe to order advanced certificates');
    const hosts: string[] = Array.isArray(req.body?.hosts) ? req.body.hosts : [];
    if (!hosts.includes(zone.name)) fail(400, 1420, `The certificate must include the zone apex ${zone.name}`);
    const pack = advancedPack(zone, newId('certificate-pack'), hosts, String(req.body?.certificate_authority ?? 'google'),
      String(req.body?.validation_method ?? 'txt'), Number(req.body?.validity_days ?? 90), 'pending_validation', 0);
    orderedPacksOf(zone).push(pack);
    return clone(pack);
  });
  route('PATCH', '/zones/:zoneId/ssl/certificate_packs/:packId', (req) => {
    const pack = orderedPacksOf(req.zone).find((item) => item.id === req.params.packId)
      ?? fail(404, 1401, 'Certificate pack not found');
    // Restarting validation is what gets a stuck order through in the demo.
    if (pack.status !== 'active') activatePack(pack);
    return clone(pack);
  });
  route('DELETE', '/zones/:zoneId/ssl/certificate_packs/:packId', (req) => {
    const packs = orderedPacksOf(req.zone);
    const index = packs.findIndex((item) => item.id === req.params.packId);
    if (index < 0) fail(404, 1401, 'Certificate pack not found');
    packs.splice(index, 1);
    return { id: req.params.packId };
  });
  route('GET', '/zones/:zoneId/ssl/verification', (req) => [
    { hostname: req.zone.name, certificate_status: req.zone.status === 'active' ? 'active' : 'pending_validation', validation_method: 'txt', signature: 'ECDSAWithSHA256', brand_check: false },
  ]);
  // Products the demo zones do not use: valid, empty collections.
  for (const path of ['custom_hostnames', 'firewall/rules', 'filters', 'healthchecks', 'load_balancers', 'waiting_rooms', 'rate_limits', 'logpush/jobs', 'snippets']) {
    route('GET', `/zones/:zoneId/${path}`, (req) => page([], req.query));
  }
  route('GET', '/zones/:zoneId/subscription', (req) => ({
    id: hex(`subscription:${req.zone.id}`),
    state: 'Paid',
    price: { free: 0, pro: 25, business: 250, enterprise: 0 }[req.zone.plan],
    currency: 'USD',
    frequency: 'monthly',
    rate_plan: { id: req.zone.plan, public_name: `${req.zone.plan[0]?.toUpperCase()}${req.zone.plan.slice(1)} Plan`, currency: 'USD', scope: 'zone', externally_managed: req.zone.plan === 'enterprise' },
    current_period_start: daysAgo(12),
    current_period_end: new Date(Date.now() + 18 * 86_400_000).toISOString(),
  }));
  route('GET', '/zones/:zoneId/available_plans', (req) =>
    (['free', 'pro', 'business', 'enterprise'] as const).map((plan) => ({
      id: hex(`plan:${plan}`),
      name: `${plan[0]?.toUpperCase()}${plan.slice(1)} Website`,
      legacy_id: plan,
      price: { free: 0, pro: 25, business: 250, enterprise: 0 }[plan],
      currency: 'USD',
      frequency: 'monthly',
      is_subscribed: plan === req.zone.plan,
      can_subscribe: plan !== 'enterprise',
    }))
  );
  route('GET', '/accounts/:accountId/members', (req) => {
    const account = accountById(req.account.id);
    const domain = account?.zones[0]?.name ?? 'demo.example';
    const members = ['riley', 'morgan', 'sam'].map((name, i) => ({
      id: hex(`member:${req.account.key}:${name}`),
      status: 'accepted',
      user: { id: hex(`member-user:${req.account.key}:${name}`), email: `${name}@${domain}`, first_name: null, last_name: null, two_factor_authentication_enabled: i !== 2 },
      roles: [{ id: hex(`role:${i === 0 ? 'super' : 'admin'}`), name: i === 0 ? 'Super Administrator - All Privileges' : 'Administrator', description: '' }],
    }));
    return page(members, req.query);
  });
  route('GET', '/accounts/:accountId/audit_logs', (req) =>
    page(
      [
        { id: hex(`cf-audit:${req.account.key}:1`), when: hoursAgo(5), action: { type: 'token_roll', result: true }, actor: { email: `riley@${req.account.zones[0]?.name ?? 'demo.example'}`, ip: '198.51.100.77', type: 'user' }, resource: { type: 'api_token' } },
        { id: hex(`cf-audit:${req.account.key}:2`), when: minutesAgo(42), action: { type: 'login', result: true }, actor: { email: `riley@${req.account.zones[0]?.name ?? 'demo.example'}`, ip: '198.51.100.77', type: 'user' }, resource: { type: 'account' } },
      ],
      req.query
    )
  );
}

export function registerZoneRoutes(): void {
  registerCoreRoutes();
  registerDnsRoutes();
  registerSettingRoutes();
  registerToggleRoutes();
  registerFirewallRoutes();
  registerRulesetRoutes();
  registerAnalyticsRoutes();
  registerExplorerRoutes();
  registerOriginCaRoutes();
  registerCertificateRoutes();
  onZoneDeleted((zone) => {
    settingsStore.delete(zone.id);
    extrasStore.delete(zone.id);
    orderedPacks.delete(zone.id);
  });
}
