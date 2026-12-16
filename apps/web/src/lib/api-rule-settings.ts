/**
 * Rules settings API client: Managed Transforms (/api/zones/:zoneId/managed-transforms) and URL normalization
 * (/api/zones/:zoneId/url-normalization).
 */
import type { ManagedTransformDirection, UpdateManagedTransformsInput, UrlNormalizationInput, UrlNormalizationScope, UrlNormalizationType } from '@flarehub/shared';
import { api, endpoint, type PlanId } from './api';

export interface ManagedTransform {
  id: string;
  direction: ManagedTransformDirection;
  enabled: boolean;
  /** A transform it conflicts with is on: it cannot be turned on until that one is off. */
  has_conflict: boolean;
  conflicts_with: string[];
}

export interface ManagedTransforms {
  plan: PlanId;
  /** Only the transforms the zone's plan and products allow; request ones first. */
  transforms: ManagedTransform[];
}

export interface UrlNormalization {
  type: UrlNormalizationType;
  scope: UrlNormalizationScope;
}

const zone = (zoneId: string) => endpoint('/zones', zoneId);

export const ruleSettingKeys = {
  transforms: (zoneId: string) => ['zone', zoneId, 'managed-transforms'] as const,
  normalization: (zoneId: string) => ['zone', zoneId, 'url-normalization'] as const,
};

export const ruleSettingsApi = {
  transforms: (zoneId: string, signal?: AbortSignal) => api<ManagedTransforms>(zone(zoneId) + '/managed-transforms', { signal }),
  updateTransforms: (zoneId: string, input: UpdateManagedTransformsInput) =>
    api<ManagedTransforms & { changed: boolean }>(zone(zoneId) + '/managed-transforms', { method: 'PATCH', body: input }),
  normalization: (zoneId: string, signal?: AbortSignal) => api<UrlNormalization>(zone(zoneId) + '/url-normalization', { signal }),
  updateNormalization: (zoneId: string, input: UrlNormalizationInput) =>
    api<UrlNormalization & { changed: boolean }>(zone(zoneId) + '/url-normalization', { method: 'PUT', body: input }),
};
