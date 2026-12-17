import type { Capability } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import type { ZoneContext } from './zone-context';

/**
 * A single, independently readable & writable Cloudflare zone resource. Every write Flarehub
 * performs on zone configuration goes through one of these, so the pre-write state can be
 * snapshotted and later re-applied (rollback) through the very same exact endpoint.
 *
 * Endpoints (verified, SPEC §2):
 * - zone_setting      GET/PATCH /zones/{zone_id}/settings/{setting_id}   (never the deprecated batch PATCH)
 * - bot_management    GET/PUT   /zones/{zone_id}/bot_management
 * - ssl_universal     GET/PATCH /zones/{zone_id}/ssl/universal/settings
 * - total_tls         GET/POST  /zones/{zone_id}/acm/total_tls
 * - tiered_cache      GET/PATCH /zones/{zone_id}/argo/tiered_caching
 * - tiered_cache_smart GET/PATCH /zones/{zone_id}/cache/tiered_cache_smart_topology_enable
 * - leaked_credential_checks GET/POST /zones/{zone_id}/leaked-credential-checks
 * - page_shield       GET/PUT   /zones/{zone_id}/page_shield   (client-side security settings)
 * - ruleset           GET/PUT   /zones/{zone_id}/rulesets/phases/{phase}/entrypoint
 * - cache_reserve     GET/PATCH /zones/{zone_id}/cache/cache_reserve
 * - regional_tiered_cache GET/PATCH /zones/{zone_id}/cache/regional_tiered_cache
 * - argo_smart_routing GET/PATCH /zones/{zone_id}/argo/smart_routing
 * - cache_variants    GET/PATCH/DELETE /zones/{zone_id}/cache/variants   (null = no variants)
 */
export type SimpleResourceType =
  | 'zone_setting'
  | 'bot_management'
  | 'ssl_universal'
  | 'total_tls'
  | 'tiered_cache'
  | 'tiered_cache_smart'
  | 'leaked_credential_checks'
  | 'page_shield'
  | 'ruleset'
  | 'cache_reserve'
  | 'regional_tiered_cache'
  | 'argo_smart_routing'
  | 'cache_variants';

/** `dns_records` snapshots are handled by the DNS service (multi-record state map). */
export type ResourceType = SimpleResourceType | 'dns_records';

export interface ResourceRef {
  type: SimpleResourceType;
  /** zone setting id, or ruleset phase. */
  key?: string;
}

export const SIMPLE_RESOURCE_TYPES: readonly SimpleResourceType[] = [
  'zone_setting',
  'bot_management',
  'ssl_universal',
  'total_tls',
  'tiered_cache',
  'tiered_cache_smart',
  'leaked_credential_checks',
  'page_shield',
  'ruleset',
  'cache_reserve',
  'regional_tiered_cache',
  'argo_smart_routing',
  'cache_variants',
];

export function refId(ref: ResourceRef): string {
  return ref.key ? `${ref.type}:${ref.key}` : ref.type;
}

const SSL_SETTINGS = new Set([
  'ssl',
  'always_use_https',
  'min_tls_version',
  'tls_1_3',
  'automatic_https_rewrites',
  'security_header',
  'ech',
  'opportunistic_encryption',
  'tls_client_auth',
]);
const CACHE_SETTINGS = new Set(['development_mode', 'browser_cache_ttl', 'cache_level', 'always_online']);

/** Capability required to change (or roll back) a resource. */
export function capabilityForResource(type: ResourceType, key?: string | null): Capability {
  switch (type) {
    case 'dns_records':
      return 'dns:write';
    case 'ruleset':
      return 'rulesets:write';
    case 'ssl_universal':
    case 'total_tls':
      return 'ssl:write';
    case 'tiered_cache':
    case 'tiered_cache_smart':
    case 'cache_reserve':
    case 'regional_tiered_cache':
    case 'argo_smart_routing':
    case 'cache_variants':
      return 'cache:purge';
    case 'zone_setting':
      if (key && SSL_SETTINGS.has(key)) return 'ssl:write';
      if (key && CACHE_SETTINGS.has(key)) return 'cache:purge';
      return 'tweaks:write';
    default:
      return 'tweaks:write';
  }
}

/** Client-side security (Page Shield) settings: the switch and how reports and connections are collected. */
export interface PageShieldState {
  enabled?: boolean;
  use_cloudflare_reporting_endpoint?: boolean;
  use_connection_url_path?: boolean;
}

/** The writable settings, without `updated_at`, so a snapshot re-applies exactly what was there. */
export function pageShieldState(state: unknown): Required<PageShieldState> {
  const value = (state ?? {}) as PageShieldState;
  return {
    enabled: Boolean(value.enabled),
    use_cloudflare_reporting_endpoint: value.use_cloudflare_reporting_endpoint !== false,
    use_connection_url_path: Boolean(value.use_connection_url_path),
  };
}

/** Total TLS: a certificate for every proxied hostname, issued by the chosen authority. */
export interface TotalTlsState {
  enabled?: boolean;
  certificate_authority?: string;
}

function totalTlsState(state: unknown): Required<TotalTlsState> {
  const value = (state ?? {}) as TotalTlsState;
  return { enabled: Boolean(value.enabled), certificate_authority: value.certificate_authority || 'google' };
}

const BOT_MANAGEMENT_WRITABLE = [
  'fight_mode',
  'enable_js',
  'ai_bots_protection',
  'crawler_protection',
  'sbfm_definitely_automated',
  'sbfm_likely_automated',
  'sbfm_verified_bots',
  'sbfm_static_resource_protection',
  'optimize_wordpress',
  'suppress_session_score',
  'auto_update_model',
  'bm_cookie_enabled',
  'jsd_api_results_enabled',
  'content_bots_protection',
  'ai_agents',
  'is_robots_txt_managed',
  'ai_search',
  'ai_training',
  'ai_user',
  'bot_preference_sync_enabled',
  'cf_robots_variant',
] as const;

/** Bot Management config reduced to fields the PUT endpoint accepts. */
export function writableBotManagement(state: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!state || typeof state !== 'object') return out;
  for (const k of BOT_MANAGEMENT_WRITABLE) {
    const v = (state as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const RULE_READONLY_FIELDS = new Set(['id', 'version', 'last_updated', 'categories']);

/** Ruleset rule reduced to the fields accepted by PUT .../entrypoint. */
/** Cache variants: extension → content types, with empty lists dropped; `null` when there are none. */
export function variantsState(state: unknown): Record<string, string[]> | null {
  if (!state || typeof state !== 'object') return null;
  const out: Record<string, string[]> = {};
  for (const [ext, types] of Object.entries(state as Record<string, unknown>)) {
    if (Array.isArray(types) && types.length) out[ext] = types.map(String);
  }
  return Object.keys(out).length ? out : null;
}

const ON_OFF_PATHS = {
  cache_reserve: '/cache/cache_reserve',
  regional_tiered_cache: '/cache/regional_tiered_cache',
  argo_smart_routing: '/argo/smart_routing',
} as const;

export function writableRule(rule: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!rule || typeof rule !== 'object') return out;
  for (const [k, v] of Object.entries(rule as Record<string, unknown>)) {
    if (!RULE_READONLY_FIELDS.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export interface RulesetState {
  id?: string | null;
  description?: string;
  rules: Array<Record<string, unknown>>;
}

export function zonePath(ctx: ZoneContext, suffix: string): string {
  return `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}${suffix}`;
}

function rulesetPath(ctx: ZoneContext, phase: string): string {
  return zonePath(ctx, `/rulesets/phases/${encodeURIComponent(phase)}/entrypoint`);
}

function requireKey(ref: ResourceRef): string {
  if (!ref.key) throw new Error(`Resource ${ref.type} requires a key`);
  return ref.key;
}

/** Reads the current state of a resource from Cloudflare. */
export async function readResource(ctx: ZoneContext, ref: ResourceRef): Promise<unknown> {
  const opts = { priority: ctx.priority };
  switch (ref.type) {
    case 'zone_setting': {
      const res = await cfFetch<{ id: string; value: unknown }>(
        ctx.auth,
        zonePath(ctx, `/settings/${encodeURIComponent(requireKey(ref))}`),
        opts
      );
      return res.result?.value ?? null;
    }
    case 'bot_management': {
      const res = await cfFetch<Record<string, unknown>>(ctx.auth, zonePath(ctx, '/bot_management'), opts);
      return res.result ?? {};
    }
    case 'ssl_universal': {
      const res = await cfFetch<{ enabled: boolean }>(ctx.auth, zonePath(ctx, '/ssl/universal/settings'), opts);
      return { enabled: Boolean(res.result?.enabled) };
    }
    case 'total_tls': {
      const res = await cfFetch<TotalTlsState>(ctx.auth, zonePath(ctx, '/acm/total_tls'), opts);
      return totalTlsState(res.result);
    }
    case 'tiered_cache': {
      const res = await cfFetch<{ value: string }>(ctx.auth, zonePath(ctx, '/argo/tiered_caching'), opts);
      return res.result?.value ?? 'off';
    }
    case 'tiered_cache_smart': {
      const res = await cfFetch<{ value: string }>(
        ctx.auth,
        zonePath(ctx, '/cache/tiered_cache_smart_topology_enable'),
        opts
      );
      return res.result?.value ?? 'off';
    }
    case 'leaked_credential_checks': {
      const res = await cfFetch<{ enabled: boolean }>(ctx.auth, zonePath(ctx, '/leaked-credential-checks'), opts);
      return { enabled: Boolean(res.result?.enabled) };
    }
    case 'page_shield': {
      const res = await cfFetch<PageShieldState>(ctx.auth, zonePath(ctx, '/page_shield'), opts);
      return pageShieldState(res.result);
    }
    case 'cache_reserve':
    case 'regional_tiered_cache':
    case 'argo_smart_routing': {
      const res = await cfFetch<{ value: string }>(ctx.auth, zonePath(ctx, ON_OFF_PATHS[ref.type]), opts);
      return res.result?.value ?? 'off';
    }
    case 'cache_variants': {
      try {
        const res = await cfFetch<{ value?: unknown }>(ctx.auth, zonePath(ctx, '/cache/variants'), opts);
        return variantsState(res.result?.value);
      } catch (err) {
        // A zone that never had variants answers 404.
        if (err instanceof CloudflareApiError && err.status === 404) return null;
        throw err;
      }
    }
    case 'ruleset': {
      try {
        const res = await cfFetch<{ id?: string; description?: string; rules?: Array<Record<string, unknown>> }>(
          ctx.auth,
          rulesetPath(ctx, requireKey(ref)),
          opts
        );
        return {
          id: res.result?.id ?? null,
          description: res.result?.description ?? '',
          rules: Array.isArray(res.result?.rules) ? res.result!.rules : [],
        } satisfies RulesetState;
      } catch (err) {
        // A phase without an entry point ruleset yet has no rules.
        if (err instanceof CloudflareApiError && err.status === 404) return { id: null, rules: [] } satisfies RulesetState;
        throw err;
      }
    }
  }
}

/**
 * Writes `state` to a resource through its exact endpoint and returns the state Cloudflare
 * reports afterwards.
 */
export async function writeResource(ctx: ZoneContext, ref: ResourceRef, state: unknown): Promise<unknown> {
  const base = { priority: ctx.priority };
  switch (ref.type) {
    case 'zone_setting': {
      const res = await cfFetch<{ value: unknown }>(
        ctx.auth,
        zonePath(ctx, `/settings/${encodeURIComponent(requireKey(ref))}`),
        { ...base, method: 'PATCH', body: { value: state } }
      );
      return res.result?.value ?? state;
    }
    case 'bot_management': {
      const res = await cfFetch<Record<string, unknown>>(ctx.auth, zonePath(ctx, '/bot_management'), {
        ...base,
        method: 'PUT',
        body: writableBotManagement(state),
      });
      return res.result ?? state;
    }
    case 'ssl_universal': {
      const enabled = Boolean((state as { enabled?: boolean })?.enabled);
      const res = await cfFetch<{ enabled: boolean }>(ctx.auth, zonePath(ctx, '/ssl/universal/settings'), {
        ...base,
        method: 'PATCH',
        body: { enabled },
      });
      return { enabled: Boolean(res.result?.enabled ?? enabled) };
    }
    case 'total_tls': {
      const next = totalTlsState(state);
      const res = await cfFetch<TotalTlsState>(ctx.auth, zonePath(ctx, '/acm/total_tls'), { ...base, method: 'POST', body: next });
      return totalTlsState(res.result ?? next);
    }
    case 'tiered_cache':
    case 'tiered_cache_smart': {
      const path = ref.type === 'tiered_cache' ? '/argo/tiered_caching' : '/cache/tiered_cache_smart_topology_enable';
      const res = await cfFetch<{ value: string }>(ctx.auth, zonePath(ctx, path), {
        ...base,
        method: 'PATCH',
        body: { value: state },
      });
      return res.result?.value ?? state;
    }
    case 'leaked_credential_checks': {
      const enabled = Boolean((state as { enabled?: boolean })?.enabled);
      const res = await cfFetch<{ enabled: boolean }>(ctx.auth, zonePath(ctx, '/leaked-credential-checks'), {
        ...base,
        method: 'POST',
        body: { enabled },
      });
      return { enabled: Boolean(res.result?.enabled ?? enabled) };
    }
    case 'page_shield': {
      const next = pageShieldState(state);
      const res = await cfFetch<PageShieldState>(ctx.auth, zonePath(ctx, '/page_shield'), { ...base, method: 'PUT', body: next });
      return pageShieldState(res.result ?? next);
    }
    case 'cache_reserve':
    case 'regional_tiered_cache':
    case 'argo_smart_routing': {
      const res = await cfFetch<{ value: string }>(ctx.auth, zonePath(ctx, ON_OFF_PATHS[ref.type]), {
        ...base,
        method: 'PATCH',
        body: { value: state },
      });
      return res.result?.value ?? state;
    }
    case 'cache_variants': {
      const next = variantsState(state);
      if (!next) {
        await cfFetch(ctx.auth, zonePath(ctx, '/cache/variants'), { ...base, method: 'DELETE' });
        return null;
      }
      const res = await cfFetch<{ value?: unknown }>(ctx.auth, zonePath(ctx, '/cache/variants'), {
        ...base,
        method: 'PATCH',
        body: { value: next },
      });
      return variantsState(res.result?.value ?? next);
    }
    case 'ruleset': {
      const s = (state ?? { rules: [] }) as RulesetState;
      const body: Record<string, unknown> = { rules: (s.rules ?? []).map(writableRule) };
      if (s.description) body.description = s.description;
      const res = await cfFetch<{ id?: string; description?: string; rules?: Array<Record<string, unknown>> }>(
        ctx.auth,
        rulesetPath(ctx, requireKey(ref)),
        { ...base, method: 'PUT', body }
      );
      return {
        id: res.result?.id ?? null,
        description: res.result?.description ?? s.description ?? '',
        rules: Array.isArray(res.result?.rules) ? res.result!.rules : [],
      } satisfies RulesetState;
    }
  }
}

/**
 * All zone settings in one call (`GET /zones/{zone_id}/settings` is still supported for
 * reads; only the batch PATCH is deprecated). Returns id → value.
 */
export async function readAllZoneSettings(ctx: ZoneContext): Promise<Map<string, unknown>> {
  const res = await cfFetch<Array<{ id: string; value: unknown }>>(ctx.auth, zonePath(ctx, '/settings'), {
    priority: ctx.priority,
  });
  const map = new Map<string, unknown>();
  for (const s of Array.isArray(res.result) ? res.result : []) if (s?.id) map.set(s.id, s.value);
  return map;
}

/**
 * Reads several resources, fetching zone settings with a single list call and falling back
 * to the per-setting endpoint for settings the list omits. Errors are returned per resource.
 */
export async function readResources(
  ctx: ZoneContext,
  refs: ResourceRef[]
): Promise<Map<string, { ok: true; state: unknown } | { ok: false; error: unknown }>> {
  const out = new Map<string, { ok: true; state: unknown } | { ok: false; error: unknown }>();
  let settings: Map<string, unknown> | null = null;
  if (refs.some((r) => r.type === 'zone_setting')) {
    try {
      settings = await readAllZoneSettings(ctx);
    } catch {
      settings = null;
    }
  }
  for (const ref of refs) {
    const id = refId(ref);
    if (out.has(id)) continue;
    try {
      if (ref.type === 'zone_setting' && settings?.has(ref.key!)) {
        out.set(id, { ok: true, state: settings.get(ref.key!) });
      } else {
        out.set(id, { ok: true, state: await readResource(ctx, ref) });
      }
    } catch (error) {
      out.set(id, { ok: false, error });
    }
  }
  return out;
}

/** Structural equality for JSON-like values (key order insensitive). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}
