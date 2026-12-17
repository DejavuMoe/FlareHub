/**
 * Custom hostnames API client (/api/zones/:zoneId/custom-hostnames): Cloudflare for SaaS hostnames of a zone and the
 * fallback origin their traffic goes to.
 */
import type {
  CreateCustomHostnameInput, CustomHostname, CustomHostnameList, FallbackOrigin, UpdateCustomHostnameInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { CustomHostname, CustomHostnameList, FallbackOrigin };

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/custom-hostnames';
const one = (zoneId: string, id: string) => endpoint(base(zoneId), id);

export const customHostnameKeys = {
  all: (zoneId: string) => ['zone', zoneId, 'custom-hostnames'] as const,
  list: (zoneId: string, q: string, page: number) => ['zone', zoneId, 'custom-hostnames', 'list', q, page] as const,
  detail: (zoneId: string, id: string) => ['zone', zoneId, 'custom-hostnames', 'detail', id] as const,
  fallback: (zoneId: string) => ['zone', zoneId, 'custom-hostnames', 'fallback'] as const,
};

export const customHostnamesApi = {
  list: (zoneId: string, opts: { q?: string; page?: number }, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (opts.q) query.set('q', opts.q);
    if (opts.page && opts.page > 1) query.set('page', String(opts.page));
    const search = query.toString();
    return api<CustomHostnameList>(base(zoneId) + (search ? `?${search}` : ''), { signal });
  },
  get: (zoneId: string, id: string, signal?: AbortSignal) => api<{ hostname: CustomHostname }>(one(zoneId, id), { signal }),
  create: (zoneId: string, input: CreateCustomHostnameInput) => api<{ hostname: CustomHostname }>(base(zoneId), { method: 'POST', body: input }),
  update: (zoneId: string, id: string, input: UpdateCustomHostnameInput) => api<{ hostname: CustomHostname }>(one(zoneId, id), { method: 'PATCH', body: input }),
  revalidate: (zoneId: string, id: string) => api<{ hostname: CustomHostname }>(one(zoneId, id) + '/revalidate', { method: 'POST' }),
  remove: (zoneId: string, id: string) => api<void>(one(zoneId, id), { method: 'DELETE' }),
  fallback: (zoneId: string, signal?: AbortSignal) => api<{ fallbackOrigin: FallbackOrigin | null }>(base(zoneId) + '/fallback-origin', { signal }),
  setFallback: (zoneId: string, origin: string) =>
    api<{ fallbackOrigin: FallbackOrigin }>(base(zoneId) + '/fallback-origin', { method: 'PUT', body: { origin } }),
  removeFallback: (zoneId: string) => api<void>(base(zoneId) + '/fallback-origin', { method: 'DELETE' }),
};
