/**
 * Custom errors API client: assets (/api/zones/:zoneId/error-assets) and Error Pages (/api/zones/:zoneId/error-pages).
 * The rules are the `http_custom_errors` phase of the rules API.
 */
import type {
  AssetUse, CreateErrorAssetInput, ErrorAsset, ErrorAssetsOverview, ErrorPage, ErrorPageId, ErrorPagesOverview, UpdateErrorAssetInput,
  UpdateErrorPageInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { AssetUse, ErrorAsset, ErrorAssetsOverview, ErrorPage, ErrorPagesOverview };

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

const pagesBase = (zoneId: string) => endpoint('/zones', zoneId) + '/error-pages';

export const errorPageKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'error-pages'] as const,
};

export const errorPagesApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<ErrorPagesOverview>(pagesBase(zoneId), { signal }),
  update: (zoneId: string, id: ErrorPageId, input: UpdateErrorPageInput) =>
    api<{ page: ErrorPage; changed: boolean }>(endpoint(pagesBase(zoneId), id), { method: 'PUT', body: input }),
};
