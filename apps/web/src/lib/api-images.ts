/**
 * Cloudflare Images API client (/api/accounts/:accountId/images). Signing key values never come back in a list: a
 * key's value arrives once when it is created and otherwise from an audited reveal. Files go up as multipart forms
 * over XHR, which (unlike fetch) reports upload progress.
 */
import type {
  CfImage, CreateImageVariantInput, ImageSigningKey, ImagesOverview, ImagesPage, ImageVariant, UpdateImageVariantInput, UploadImageFromUrlInput,
} from '@flarehub/shared';
import { api, ApiError, endpoint } from './api';

export type { CfImage, ImageSigningKey, ImagesOverview, ImagesPage, ImageVariant };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/images';
const imageBase = (accountId: string, id: string) => endpoint(base(accountId) + '/images', id);

export const imagesKeys = {
  overview: (accountId: string) => ['account', accountId, 'images'] as const,
  list: (accountId: string) => ['account', accountId, 'images', 'list'] as const,
  image: (accountId: string, id: string) => ['account', accountId, 'images', 'image', id] as const,
  variants: (accountId: string) => ['account', accountId, 'images', 'variants'] as const,
  keys: (accountId: string) => ['account', accountId, 'images', 'keys'] as const,
};

export interface UploadProgress {
  loaded: number;
  total: number;
}

function errorFrom(status: number, text: string): ApiError {
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  const { error, ...details } = body;
  return new ApiError(status, typeof body.code === 'string' ? body.code : undefined, typeof error === 'string' ? error : undefined, details);
}

/**
 * POSTs a form over XHR with upload progress. `credentials` sends FlareHub's session cookie (same-origin uploads);
 * a one-time Cloudflare upload URL gets none.
 */
export function postForm<T>(url: string, form: FormData, opts: { signal: AbortSignal; onProgress: (progress: UploadProgress) => void; credentials: boolean }): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const done = () => opts.signal.removeEventListener('abort', abort);
    xhr.open('POST', url);
    xhr.withCredentials = opts.credentials;
    if (opts.credentials) xhr.setRequestHeader('Accept', 'application/json');
    xhr.upload.onprogress = (event) => opts.onProgress({ loaded: event.loaded, total: event.lengthComputable ? event.total : 0 });
    xhr.onload = () => {
      done();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve((xhr.responseText ? JSON.parse(xhr.responseText) : null) as T);
        } catch {
          resolve(null as T);
        }
      } else reject(errorFrom(xhr.status, xhr.responseText));
    };
    xhr.onerror = () => {
      done();
      reject(new ApiError(0, 'network'));
    };
    xhr.onabort = () => {
      done();
      reject(new DOMException('Upload cancelled', 'AbortError'));
    };
    if (opts.signal.aborted) {
      reject(new DOMException('Upload cancelled', 'AbortError'));
      return;
    }
    opts.signal.addEventListener('abort', abort, { once: true });
    xhr.send(form);
  });
}

export const imagesApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<ImagesOverview>(base(accountId), { signal }),
  list: (accountId: string, cursor: string | undefined, signal?: AbortSignal) =>
    api<ImagesPage>(base(accountId) + '/images' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''), { signal }),
  get: (accountId: string, id: string, signal?: AbortSignal) => api<{ image: CfImage }>(imageBase(accountId, id), { signal }),
  /** The stored image, streamed through FlareHub (works for images that require signed URLs too). */
  previewUrl: (accountId: string, id: string) => '/api' + imageBase(accountId, id) + '/preview',
  uploadFile: (accountId: string, file: File, requireSignedURLs: boolean, signal: AbortSignal, onProgress: (progress: UploadProgress) => void) => {
    const form = new FormData();
    form.append('file', file, file.name);
    form.append('requireSignedURLs', String(requireSignedURLs));
    return postForm<{ image: CfImage }>('/api' + base(accountId) + '/images', form, { signal, onProgress, credentials: true });
  },
  uploadUrl: (accountId: string, input: UploadImageFromUrlInput) =>
    api<{ image: CfImage }>(base(accountId) + '/images/url', { method: 'POST', body: input }),
  setSigned: (accountId: string, id: string, requireSignedURLs: boolean) =>
    api<{ image: CfImage }>(imageBase(accountId, id), { method: 'PATCH', body: { requireSignedURLs } }),
  remove: (accountId: string, id: string) => api<void>(imageBase(accountId, id), { method: 'DELETE' }),

  variants: (accountId: string, signal?: AbortSignal) => api<{ variants: ImageVariant[] }>(base(accountId) + '/variants', { signal }),
  createVariant: (accountId: string, input: CreateImageVariantInput) =>
    api<{ variant: ImageVariant }>(base(accountId) + '/variants', { method: 'POST', body: input }),
  updateVariant: (accountId: string, id: string, input: UpdateImageVariantInput) =>
    api<{ variant: ImageVariant }>(endpoint(base(accountId) + '/variants', id), { method: 'PATCH', body: input }),
  removeVariant: (accountId: string, id: string) => api<void>(endpoint(base(accountId) + '/variants', id), { method: 'DELETE' }),

  keys: (accountId: string, signal?: AbortSignal) => api<{ keys: ImageSigningKey[] }>(base(accountId) + '/keys', { signal }),
  createKey: (accountId: string, name: string) =>
    api<{ key: ImageSigningKey; value: string }>(base(accountId) + '/keys', { method: 'POST', body: { name } }),
  revealKey: (accountId: string, name: string) =>
    api<{ value: string }>(endpoint(base(accountId) + '/keys', name) + '/reveal', { method: 'POST' }),
  removeKey: (accountId: string, name: string) => api<void>(endpoint(base(accountId) + '/keys', name), { method: 'DELETE' }),
};
