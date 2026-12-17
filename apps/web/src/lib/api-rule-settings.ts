/**
 * Rules settings API client: Managed Transforms (/api/zones/:zoneId/managed-transforms) and URL normalization
 * (/api/zones/:zoneId/url-normalization).
 */
import type { ManagedTransform, ManagedTransforms, UpdateManagedTransformsInput, UrlNormalization, UrlNormalizationInput } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { ManagedTransform, ManagedTransforms, UrlNormalization };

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
