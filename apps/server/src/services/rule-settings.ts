import {
  MANAGED_REQUEST_TRANSFORMS, MANAGED_RESPONSE_TRANSFORMS, URL_NORMALIZATION_SCOPES, URL_NORMALIZATION_TYPES,
  type ManagedTransformDirection, type UpdateManagedTransformsInput, type UrlNormalizationInput,
  type UrlNormalizationScope, type UrlNormalizationType,
} from '@flarehub/shared';
import { cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import type { ZoneContext } from './zone-context';
import { zonePath } from './zone-resources';

// ---------------------------------------------------------------------------------------
// Managed Transforms (`/zones/{zone_id}/managed_headers`) and URL normalization (`/zones/{zone_id}/url_normalization`).
// ---------------------------------------------------------------------------------------

export interface ManagedTransform {
  id: string;
  direction: ManagedTransformDirection;
  enabled: boolean;
  /** On while a transform it conflicts with is on: it cannot be turned on until that one is off. */
  has_conflict: boolean;
  conflicts_with: string[];
}

export interface ManagedTransforms {
  plan: ZoneContext['plan'];
  /** Only the transforms the zone's plan and products allow, request ones first, each in display order. */
  transforms: ManagedTransform[];
}

export interface UrlNormalization {
  type: UrlNormalizationType;
  scope: UrlNormalizationScope;
}

const HEADERS = '/managed_headers';
const NORMALIZATION = '/url_normalization';

const ORDER: Record<ManagedTransformDirection, readonly string[]> = { request: MANAGED_REQUEST_TRANSFORMS, response: MANAGED_RESPONSE_TRANSFORMS };
const FIELD = { request: 'managed_request_headers', response: 'managed_response_headers' } as const;

/** Known transforms in display order; ones Cloudflare adds later follow, by id. */
function rank(direction: ManagedTransformDirection, id: string): number {
  const index = ORDER[direction].indexOf(id);
  return index === -1 ? ORDER[direction].length : index;
}

function toTransforms(raw: unknown): ManagedTransform[] {
  const result = (raw ?? {}) as Record<string, unknown>;
  return (['request', 'response'] as const).flatMap((direction) => {
    const items = Array.isArray(result[FIELD[direction]]) ? result[FIELD[direction]] as Array<Record<string, unknown>> : [];
    return items
      .filter((item) => typeof item?.id === 'string' && item.id)
      .map((item): ManagedTransform => ({
        id: item.id as string,
        direction,
        enabled: item.enabled === true,
        has_conflict: item.has_conflict === true,
        conflicts_with: Array.isArray(item.conflicts_with) ? item.conflicts_with.filter((id): id is string => typeof id === 'string') : [],
      }))
      .sort((a, b) => rank(direction, a.id) - rank(direction, b.id) || a.id.localeCompare(b.id));
  });
}

export async function managedTransforms(ctx: ZoneContext): Promise<ManagedTransforms> {
  const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, HEADERS), { priority: ctx.priority });
  return { plan: ctx.plan, transforms: toTransforms(res.result) };
}

/** A requested change: one transform turned on or off. */
export interface TransformChange {
  transform: ManagedTransform;
  enabled: boolean;
}

/**
 * Checks the toggles against the zone's transforms: each must be one the zone has (`404` otherwise) and the result
 * must not turn on two transforms that conflict (`422`). Returns only the toggles that change something.
 */
export function planTransformChanges(current: ManagedTransform[], input: UpdateManagedTransformsInput): TransformChange[] {
  const wanted = new Map<string, TransformChange>();
  for (const direction of ['request', 'response'] as const) {
    for (const toggle of input[FIELD[direction]] ?? []) {
      const transform = current.find((item) => item.direction === direction && item.id === toggle.id.trim());
      if (!transform) {
        throw new ApiError(404, `This zone has no managed ${direction} transform '${toggle.id}'`, { code: 'unknown_transform', id: toggle.id });
      }
      wanted.set(direction + ':' + transform.id, { transform, enabled: toggle.enabled });
    }
  }
  const enabledAfter = (item: ManagedTransform) => wanted.get(item.direction + ':' + item.id)?.enabled ?? item.enabled;
  const on = new Set(current.filter(enabledAfter).map((item) => item.id));
  for (const { transform, enabled } of wanted.values()) {
    if (!enabled) continue;
    const clash = transform.conflicts_with.find((id) => on.has(id))
      ?? current.find((item) => item.id !== transform.id && on.has(item.id) && item.conflicts_with.includes(transform.id))?.id;
    if (clash) {
      throw new ApiError(422, `'${transform.id}' cannot be on together with '${clash}': turn that one off first`, {
        code: 'transform_conflict', id: transform.id, conflictsWith: clash,
      });
    }
  }
  return [...wanted.values()].filter(({ transform, enabled }) => transform.enabled !== enabled);
}

/** Sends only the changed toggles; Cloudflare keeps the rest as they are. */
export async function updateManagedTransforms(ctx: ZoneContext, changes: TransformChange[]): Promise<ManagedTransform[]> {
  const body: Record<string, Array<{ id: string; enabled: boolean }>> = {};
  for (const { transform, enabled } of changes) (body[FIELD[transform.direction]] ??= []).push({ id: transform.id, enabled });
  const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, HEADERS), { method: 'PATCH', body, priority: ctx.priority });
  return toTransforms(res.result);
}

function toNormalization(raw: unknown): UrlNormalization {
  const result = (raw ?? {}) as Record<string, unknown>;
  const type = URL_NORMALIZATION_TYPES.find((value) => value === result.type);
  const scope = URL_NORMALIZATION_SCOPES.find((value) => value === result.scope);
  if (!type || !scope) throw new ApiError(502, 'Cloudflare answered with URL normalization settings FlareHub does not know', { code: 'unexpected_upstream' });
  return { type, scope };
}

export async function urlNormalization(ctx: ZoneContext): Promise<UrlNormalization> {
  const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, NORMALIZATION), { priority: ctx.priority });
  return toNormalization(res.result);
}

export async function updateUrlNormalization(ctx: ZoneContext, input: UrlNormalizationInput): Promise<UrlNormalization> {
  const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, NORMALIZATION), {
    method: 'PUT', body: { type: input.type, scope: input.scope }, priority: ctx.priority,
  });
  return toNormalization(res.result);
}

/** How a scope reads in an audit summary. */
export function describeScope(scope: UrlNormalizationScope): string {
  return scope === 'none' ? 'off' : scope === 'incoming' ? 'incoming URLs only' : 'incoming URLs and requests to the origin';
}
