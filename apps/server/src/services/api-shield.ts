import { cfFetch } from '../cloudflare/client';
import { notEntitled, type ClientList } from './client-security';
import type { PlanId, ZoneContext } from './zone-context';
import { zonePath } from './zone-resources';

/**
 * API Shield (`/zones/{zone_id}/api_gateway`, `/zones/{zone_id}/schema_validation`): the API endpoints a zone has
 * saved (Endpoint Management), the ones Cloudflare discovered and wants reviewed, the uploaded OpenAPI schemas and
 * what happens to requests that do not match them, and the session identifiers that tell API clients apart.
 *
 * Endpoint Management and Schema Validation have per-plan limits on every plan; discovery and most of the rest
 * need the API Shield add-on, so each part says for itself whether the zone has it. Read-only here.
 */

export const LIST_LIMIT = 50;

/** Saved endpoints and enabled schemas each plan allows (developers.cloudflare.com/api-shield/plans). */
export const API_SHIELD_LIMITS: Record<PlanId, { endpoints: number; schemas: number }> = {
  free: { endpoints: 100, schemas: 5 },
  pro: { endpoints: 250, schemas: 5 },
  business: { endpoints: 500, schemas: 10 },
  enterprise: { endpoints: 3000, schemas: 10 },
};

export type HttpMethod = 'GET' | 'POST' | 'HEAD' | 'OPTIONS' | 'PUT' | 'DELETE' | 'CONNECT' | 'PATCH' | 'TRACE';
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
  state: 'review' | 'saved' | 'ignored' | string;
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

export interface ApiShieldView {
  limits: { endpoints: number; schemas: number };
  operations: ClientList<ApiOperation>;
  /** Discovered endpoints waiting for review. */
  discovery: ClientList<DiscoveredOperation>;
  schemas: ClientList<ApiSchema>;
  /** What happens to requests that fail schema validation; null where the zone cannot read it. */
  validation: { defaultAction: MitigationAction; override: 'none' | null } | null;
  /** Headers, cookies or JWT claims that identify an API client; null where the zone cannot read them. */
  sessionIdentifiers: Array<{ type: 'header' | 'cookie' | 'jwt' | string; name: string }> | null;
}

type Raw = Record<string, unknown>;
const record = (value: unknown): Raw => (value && typeof value === 'object' ? value as Raw : {});
const text = (value: unknown) => (typeof value === 'string' ? value : null);
const action = (value: unknown): MitigationAction | null => (value === 'none' || value === 'log' || value === 'block' ? value : null);

export function serializeOperation(value: unknown): ApiOperation | null {
  const raw = record(value);
  if (typeof raw.operation_id !== 'string' || typeof raw.endpoint !== 'string') return null;
  const info = record(record(raw.features).schema_info);
  const active = record(info.active_schema);
  const hasSchema = typeof active.id === 'string' || action(info.mitigation_action) !== null;
  return {
    id: raw.operation_id, method: text(raw.method) ?? '', host: text(raw.host) ?? '', endpoint: raw.endpoint, lastUpdated: text(raw.last_updated),
    schema: hasSchema ? { name: text(active.name), action: action(info.mitigation_action) } : null,
  };
}

export function serializeDiscovered(value: unknown): DiscoveredOperation | null {
  const raw = record(value);
  if (typeof raw.id !== 'string' || typeof raw.endpoint !== 'string') return null;
  const stats = record(record(raw.features).traffic_stats);
  return {
    id: raw.id, method: text(raw.method) ?? '', host: text(raw.host) ?? '', endpoint: raw.endpoint, lastUpdated: text(raw.last_updated),
    origin: Array.isArray(raw.origin) ? raw.origin.filter((item): item is string => typeof item === 'string') : [],
    state: text(raw.state) ?? 'review',
    traffic: typeof stats.requests === 'number' ? { requests: stats.requests, periodSeconds: typeof stats.period_seconds === 'number' ? stats.period_seconds : 0 } : null,
  };
}

export function serializeSchema(value: unknown): ApiSchema | null {
  const raw = record(value);
  if (typeof raw.schema_id !== 'string') return null;
  return {
    id: raw.schema_id, name: text(raw.name) ?? raw.schema_id, kind: text(raw.kind) ?? 'openapi_v3', validationEnabled: raw.validation_enabled === true,
    createdAt: text(raw.created_at),
  };
}

async function readList<T>(ctx: ZoneContext, path: string, query: Record<string, string | number | boolean>,
  serialize: (value: unknown) => T | null): Promise<ClientList<T>> {
  try {
    const res = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, path), { query, priority: ctx.priority });
    const items = (Array.isArray(res.result) ? res.result : []).map(serialize).filter((item): item is T => item !== null);
    const info = res.result_info;
    return { available: true, items, total: Math.max(items.length, info?.total_count ?? info?.count ?? items.length) };
  } catch (error) {
    if (notEntitled(error)) return { available: false, reason: 'not_entitled' };
    throw error;
  }
}

async function readOptional<T>(ctx: ZoneContext, path: string, read: (result: unknown) => T): Promise<T | null> {
  try {
    const { result } = await cfFetch<unknown>(ctx.auth, zonePath(ctx, path), { priority: ctx.priority });
    return read(result);
  } catch (error) {
    if (notEntitled(error)) return null;
    throw error;
  }
}

export async function readApiShield(ctx: ZoneContext): Promise<ApiShieldView> {
  const [operations, discovery, schemas, validation, sessionIdentifiers] = await Promise.all([
    readList(ctx, '/api_gateway/operations', { per_page: LIST_LIMIT, order: 'host', direction: 'asc', feature: 'schema_info' }, serializeOperation),
    readList(ctx, '/api_gateway/discovery/operations', { per_page: LIST_LIMIT, state: 'review', order: 'traffic_stats.requests', direction: 'desc' },
      serializeDiscovered),
    // Names only: a schema's source can run to megabytes.
    readList(ctx, '/schema_validation/schemas', { per_page: LIST_LIMIT, omit_source: true }, serializeSchema),
    readOptional(ctx, '/schema_validation/settings', (result) => {
      const raw = record(result);
      return { defaultAction: action(raw.validation_default_mitigation_action) ?? 'none', override: raw.validation_override_mitigation_action === 'none' ? 'none' as const : null };
    }),
    readOptional(ctx, '/api_gateway/configuration', (result) => {
      const list = record(result).auth_id_characteristics;
      return (Array.isArray(list) ? list : []).map(record)
        .filter((item) => typeof item.name === 'string' && typeof item.type === 'string')
        .map((item) => ({ type: item.type as string, name: item.name as string }));
    }),
  ]);
  return { limits: API_SHIELD_LIMITS[ctx.plan], operations, discovery, schemas, validation, sessionIdentifiers };
}
