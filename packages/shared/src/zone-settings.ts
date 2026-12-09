/**
 * Catalogue of Cloudflare zone settings that FlareHub can read and write through
 * `PATCH /zones/{zone_id}/settings/{setting_id}` with a `{ value }` body.
 *
 * Derived from the Cloudflare OpenAPI schema (`zones_setting` variants plus the standalone
 * `/settings/fonts`, `/settings/speed_brain` and `/settings/ssl_automatic_mode` endpoints).
 * The server validates blueprint values against it; the web app renders typed controls from it.
 * Display names and descriptions live in the web i18n files (`zs_<id>` / `zsd_<id>`).
 */

export type ZoneSettingCategory = 'ssl' | 'security' | 'speed' | 'caching' | 'network' | 'scrape' | 'ai';

export const ZONE_SETTING_CATEGORIES: readonly ZoneSettingCategory[] = [
  'ssl', 'security', 'speed', 'caching', 'network', 'scrape', 'ai',
];

/** Lowest plan on which the setting can be changed. */
export type PlanTier = 'free' | 'pro' | 'business' | 'enterprise';

export type ZoneSettingValueSpec =
  /** `'on' | 'off'` */
  | { kind: 'toggle' }
  | { kind: 'enum'; options: readonly (string | number)[] }
  | { kind: 'integer'; min: number; max: number; presets?: readonly number[]; unit?: 'seconds' | 'megabytes' }
  | { kind: 'string'; placeholder?: string }
  /** Structured value edited as JSON; `example` is the starting value shown to the user. */
  | { kind: 'json'; example: unknown };

export interface ZoneSettingDef {
  id: string;
  category: ZoneSettingCategory;
  value: ZoneSettingValueSpec;
  minPlan: PlanTier;
}

const toggle = { kind: 'toggle' } as const;
const def = (id: string, category: ZoneSettingCategory, value: ZoneSettingValueSpec, minPlan: PlanTier = 'free'): ZoneSettingDef => ({
  id, category, value, minPlan,
});

const CACHE_TTLS = [
  0, 30, 60, 120, 300, 1200, 1800, 3600, 7200, 10800, 14400, 18000, 28800, 43200, 57600, 72000, 86400, 172800, 259200,
  345600, 432000, 691200, 1382400, 2073600, 2678400, 5356800, 16070400, 31536000,
] as const;

export const ZONE_SETTINGS: readonly ZoneSettingDef[] = [
  // SSL/TLS
  def('ssl', 'ssl', { kind: 'enum', options: ['off', 'flexible', 'full', 'strict'] }),
  def('ssl_automatic_mode', 'ssl', { kind: 'enum', options: ['auto', 'custom'] }),
  def('always_use_https', 'ssl', toggle),
  def('automatic_https_rewrites', 'ssl', toggle),
  def('min_tls_version', 'ssl', { kind: 'enum', options: ['1.0', '1.1', '1.2', '1.3'] }),
  def('tls_1_3', 'ssl', { kind: 'enum', options: ['on', 'off', 'zrt'] }),
  def('opportunistic_encryption', 'ssl', toggle),
  def('tls_client_auth', 'ssl', toggle),
  def('security_header', 'ssl', {
    kind: 'json',
    example: { strict_transport_security: { enabled: true, max_age: 15552000, include_subdomains: true, preload: false, nosniff: true } },
  }),
  def('ciphers', 'ssl', { kind: 'json', example: ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256'] }, 'business'),
  def('sha1_support', 'ssl', toggle, 'enterprise'),
  def('tls_1_2_only', 'ssl', toggle, 'enterprise'),

  // Security
  def('security_level', 'security', { kind: 'enum', options: ['off', 'essentially_off', 'low', 'medium', 'high', 'under_attack'] }),
  def('challenge_ttl', 'security', {
    kind: 'enum', options: [300, 900, 1800, 2700, 3600, 7200, 10800, 14400, 28800, 57600, 86400, 604800, 2592000, 31536000],
  }),
  def('browser_check', 'security', toggle),
  def('privacy_pass', 'security', toggle),
  def('waf', 'security', toggle, 'pro'),

  // Speed
  def('brotli', 'speed', toggle),
  def('early_hints', 'speed', toggle),
  def('fonts', 'speed', toggle),
  def('speed_brain', 'speed', toggle),
  def('rocket_loader', 'speed', toggle),
  def('mirage', 'speed', toggle, 'pro'),
  def('polish', 'speed', { kind: 'enum', options: ['off', 'lossless', 'lossy'] }, 'pro'),
  def('webp', 'speed', toggle, 'pro'),
  def('avif', 'speed', toggle, 'pro'),
  def('h2_prioritization', 'speed', { kind: 'enum', options: ['on', 'off', 'custom'] }, 'pro'),
  def('image_resizing', 'speed', { kind: 'enum', options: ['on', 'off', 'open'] }, 'pro'),
  def('transformations', 'speed', { kind: 'enum', options: ['on', 'off', 'open'] }),
  def('transformations_allowed_origins', 'speed', { kind: 'string', placeholder: 'https://images.example.com' }),
  def('prefetch_preload', 'speed', toggle, 'enterprise'),
  def('pre_render', 'speed', toggle),
  def('automatic_platform_optimization', 'speed', {
    kind: 'json',
    example: { enabled: true, cf: true, wordpress: true, wp_plugin: true, hostnames: [], cache_by_device_type: false },
  }),

  // Caching
  def('cache_level', 'caching', { kind: 'enum', options: ['basic', 'simplified', 'aggressive'] }),
  def('browser_cache_ttl', 'caching', { kind: 'integer', min: 0, max: 31536000, presets: CACHE_TTLS, unit: 'seconds' }),
  def('edge_cache_ttl', 'caching', {
    kind: 'enum',
    options: [30, 60, 300, 1200, 1800, 3600, 7200, 10800, 14400, 18000, 28800, 43200, 57600, 72000, 86400, 172800, 259200, 345600, 432000, 518400, 604800],
  }, 'enterprise'),
  def('always_online', 'caching', toggle),
  def('development_mode', 'caching', toggle),
  def('sort_query_string_for_cache', 'caching', toggle, 'enterprise'),

  // Network
  def('http2', 'network', toggle),
  def('http3', 'network', toggle),
  def('0rtt', 'network', toggle),
  def('ipv6', 'network', toggle),
  def('websockets', 'network', toggle),
  def('ip_geolocation', 'network', toggle),
  def('pseudo_ipv4', 'network', { kind: 'enum', options: ['off', 'add_header', 'overwrite_header'] }),
  def('opportunistic_onion', 'network', toggle),
  def('cname_flattening', 'network', { kind: 'enum', options: ['flatten_at_root', 'flatten_all'] }),
  def('nel', 'network', { kind: 'json', example: { enabled: true } }),
  def('max_upload', 'network', {
    kind: 'enum',
    options: [100, 125, 150, 175, 200, 225, 250, 275, 300, 325, 350, 375, 400, 425, 450, 475, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000],
  }),
  def('origin_max_http_version', 'network', { kind: 'enum', options: ['2', '1'] }, 'enterprise'),
  def('origin_h2_max_streams', 'network', { kind: 'integer', min: 1, max: 1000 }, 'enterprise'),
  def('proxy_read_timeout', 'network', { kind: 'integer', min: 1, max: 6000, unit: 'seconds' }, 'enterprise'),
  def('response_buffering', 'network', toggle, 'enterprise'),
  def('true_client_ip_header', 'network', toggle, 'enterprise'),
  def('origin_error_page_pass_thru', 'network', toggle, 'enterprise'),
  def('orange_to_orange', 'network', toggle, 'enterprise'),
  def('china_network_enabled', 'network', toggle, 'enterprise'),
  def('aegis', 'network', { kind: 'json', example: { enabled: true, pool_id: '' } }, 'enterprise'),

  // Scrape Shield
  def('email_obfuscation', 'scrape', toggle),
  def('server_side_exclude', 'scrape', toggle),
  def('hotlink_protection', 'scrape', toggle),
  def('replace_insecure_js', 'scrape', toggle),

  // AI crawlers & agents
  def('redirects_for_ai_training', 'ai', toggle),
  def('content_converter', 'ai', toggle),
  def('search_for_agents', 'ai', toggle),
  def('webmcp_enabled', 'ai', toggle),
  def('webmcp_mcp_url', 'ai', { kind: 'string', placeholder: 'https://example.com/mcp' }),
  def('webmcp_packs', 'ai', { kind: 'string' }),
];

const BY_ID = new Map(ZONE_SETTINGS.map((setting) => [setting.id, setting]));

export function findZoneSetting(id: string): ZoneSettingDef | undefined {
  return BY_ID.get(id);
}

const PLAN_RANK: Record<PlanTier, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };

/** Whether a zone on `plan` can change a setting that needs `minPlan`. */
export function planAllows(plan: PlanTier, minPlan: PlanTier): boolean {
  return PLAN_RANK[plan] >= PLAN_RANK[minPlan];
}

/** Returns an error message when `value` is not acceptable for the setting, otherwise `null`. */
export function zoneSettingValueError(setting: ZoneSettingDef, value: unknown): string | null {
  const spec = setting.value;
  switch (spec.kind) {
    case 'toggle':
      return value === 'on' || value === 'off' ? null : `${setting.id} must be "on" or "off"`;
    case 'enum':
      return spec.options.some((option) => option === value)
        ? null
        : `${setting.id} must be one of ${spec.options.map((option) => JSON.stringify(option)).join(', ')}`;
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max
        ? null
        : `${setting.id} must be a whole number between ${spec.min} and ${spec.max}`;
    case 'string':
      return typeof value === 'string' && value.length <= 4096 ? null : `${setting.id} must be text`;
    case 'json':
      return value !== null && typeof value === 'object' ? null : `${setting.id} must be a JSON object or array`;
  }
}
