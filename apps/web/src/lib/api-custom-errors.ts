/**
 * Custom errors API client: assets (/api/zones/:zoneId/error-assets) and Error Pages (/api/zones/:zoneId/error-pages).
 * The rules are the `http_custom_errors` phase of the rules API.
 */
import type { CreateErrorAssetInput, ErrorPageId, UpdateErrorAssetInput, UpdateErrorPageInput } from '@flarehub/shared';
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

/** One of Cloudflare's own error, challenge or block pages. */
export interface ErrorPage {
  id: ErrorPageId;
  description: string;
  state: 'default' | 'customized';
  /** The custom page's URL; may stay set after a return to the default page. */
  url: string;
  required_tokens: string[];
  modified_on: string | null;
}

export interface ErrorPagesOverview {
  plan: PlanId;
  /** Pro and up may replace the pages. */
  available: boolean;
  pages: ErrorPage[];
}

const pagesBase = (zoneId: string) => endpoint('/zones', zoneId) + '/error-pages';

export const errorPageKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'error-pages'] as const,
};

export const errorPagesApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<ErrorPagesOverview>(pagesBase(zoneId), { signal }),
  update: (zoneId: string, id: ErrorPageId, input: UpdateErrorPageInput) =>
    api<{ page: ErrorPage; changed: boolean }>(endpoint(pagesBase(zoneId), id), { method: 'PUT', body: input }),
};
