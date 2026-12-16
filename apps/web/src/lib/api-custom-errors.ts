/** Custom error assets API client: /api/zones/:zoneId/error-assets. The rules are the `http_custom_errors` phase. */
import type { CreateErrorAssetInput, UpdateErrorAssetInput } from '@flarehub/shared';
import { api, endpoint, type PlanId } from './api';

export interface ErrorAsset {
  name: string;
  description: string;
  url: string;
  last_updated: string | null;
  size_bytes: number | null;
}

/** A custom error rule that serves an asset. */
export interface AssetUse {
  asset: string;
  ruleId: string | null;
  description: string;
  enabled: boolean;
}

export interface ErrorAssetsOverview {
  plan: PlanId;
  /** Assets the zone may hold; 0 on Free. */
  limit: number;
  assets: ErrorAsset[];
  uses: AssetUse[];
}

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/error-assets';

export const errorAssetKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'error-assets'] as const,
};

export const errorAssetsApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<ErrorAssetsOverview>(base(zoneId), { signal }),
  create: (zoneId: string, input: CreateErrorAssetInput) => api<{ asset: ErrorAsset }>(base(zoneId), { method: 'POST', body: input }),
  update: (zoneId: string, name: string, input: UpdateErrorAssetInput) =>
    api<{ asset: ErrorAsset }>(endpoint(base(zoneId), name), { method: 'PUT', body: input }),
  remove: (zoneId: string, name: string) => api<{ deleted: true; name: string }>(endpoint(base(zoneId), name), { method: 'DELETE' }),
};
