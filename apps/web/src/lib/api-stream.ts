/**
 * Cloudflare Stream API client (/api/accounts/:accountId/stream). Secrets come back only where they are created or
 * revealed: a live input's keys from an audited reveal, a signing key's private key and the webhook secret once.
 * A browser upload goes straight to the one-time URL the server asked Cloudflare for, never through FlareHub.
 */
import type {
  CreatedStreamSigningKey, CreateLiveInputInput, CreateWatermarkInput, StreamCopyInput, StreamDirectUpload, StreamDirectUploadInput, StreamLiveInput,
  StreamLiveInputKeys, StreamLiveInputSummary, StreamOverview, StreamSigningKey, StreamVideo, StreamVideosPage, StreamWatermark, StreamWebhook,
  UpdateLiveInputInput, UpdateStreamVideoInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';
import { postForm, type UploadProgress } from './api-images';

export type {
  CreatedStreamSigningKey, StreamLiveInput, StreamLiveInputKeys, StreamLiveInputSummary, StreamOverview, StreamSigningKey, StreamVideo, StreamVideosPage,
  StreamWatermark, StreamWebhook,
};

const base = (accountId: string) => endpoint('/accounts', accountId) + '/stream';
const videoBase = (accountId: string, uid: string) => endpoint(base(accountId) + '/videos', uid);
const liveBase = (accountId: string, uid: string) => endpoint(base(accountId) + '/live-inputs', uid);

export const streamKeys = {
  overview: (accountId: string) => ['account', accountId, 'stream'] as const,
  videos: (accountId: string, q: string) => ['account', accountId, 'stream', 'videos', q] as const,
  allVideos: (accountId: string) => ['account', accountId, 'stream', 'videos'] as const,
  liveInputs: (accountId: string) => ['account', accountId, 'stream', 'live-inputs'] as const,
  liveInput: (accountId: string, uid: string) => ['account', accountId, 'stream', 'live-inputs', uid] as const,
  keys: (accountId: string) => ['account', accountId, 'stream', 'keys'] as const,
  watermarks: (accountId: string) => ['account', accountId, 'stream', 'watermarks'] as const,
  webhook: (accountId: string) => ['account', accountId, 'stream', 'webhook'] as const,
};

export const streamApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<StreamOverview>(base(accountId), { signal }),
  videos: (accountId: string, q: string, before: string | undefined, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (q) query.set('q', q);
    if (before) query.set('before', before);
    const text = query.toString();
    return api<StreamVideosPage>(base(accountId) + '/videos' + (text ? `?${text}` : ''), { signal });
  },
  video: (accountId: string, uid: string, signal?: AbortSignal) => api<{ video: StreamVideo }>(videoBase(accountId, uid), { signal }),
  updateVideo: (accountId: string, uid: string, input: UpdateStreamVideoInput) =>
    api<{ video: StreamVideo }>(videoBase(accountId, uid), { method: 'PATCH', body: input }),
  removeVideo: (accountId: string, uid: string) => api<void>(videoBase(accountId, uid), { method: 'DELETE' }),
  copy: (accountId: string, input: StreamCopyInput) => api<{ video: StreamVideo }>(base(accountId) + '/videos/copy', { method: 'POST', body: input }),
  directUpload: (accountId: string, input: StreamDirectUploadInput) =>
    api<StreamDirectUpload>(base(accountId) + '/videos/direct-upload', { method: 'POST', body: input }),
  /** Sends the file to Cloudflare's one-time upload URL. */
  sendFile: (uploadUrl: string, file: File, signal: AbortSignal, onProgress: (progress: UploadProgress) => void) => {
    const form = new FormData();
    form.append('file', file, file.name);
    return postForm<unknown>(uploadUrl, form, { signal, onProgress, credentials: false });
  },

  liveInputs: (accountId: string, signal?: AbortSignal) => api<{ liveInputs: StreamLiveInputSummary[] }>(base(accountId) + '/live-inputs', { signal }),
  liveInput: (accountId: string, uid: string, signal?: AbortSignal) => api<{ liveInput: StreamLiveInput }>(liveBase(accountId, uid), { signal }),
  createLiveInput: (accountId: string, input: CreateLiveInputInput) =>
    api<{ liveInput: StreamLiveInput }>(base(accountId) + '/live-inputs', { method: 'POST', body: input }),
  updateLiveInput: (accountId: string, uid: string, input: UpdateLiveInputInput) =>
    api<{ liveInput: StreamLiveInput }>(liveBase(accountId, uid), { method: 'PUT', body: input }),
  removeLiveInput: (accountId: string, uid: string) => api<void>(liveBase(accountId, uid), { method: 'DELETE' }),
  revealLiveKeys: (accountId: string, uid: string) => api<StreamLiveInputKeys>(liveBase(accountId, uid) + '/keys', { method: 'POST' }),

  keys: (accountId: string, signal?: AbortSignal) => api<{ keys: StreamSigningKey[] }>(base(accountId) + '/keys', { signal }),
  createKey: (accountId: string) => api<CreatedStreamSigningKey>(base(accountId) + '/keys', { method: 'POST' }),
  removeKey: (accountId: string, id: string) => api<void>(endpoint(base(accountId) + '/keys', id), { method: 'DELETE' }),

  watermarks: (accountId: string, signal?: AbortSignal) => api<{ watermarks: StreamWatermark[] }>(base(accountId) + '/watermarks', { signal }),
  createWatermark: (accountId: string, input: CreateWatermarkInput) =>
    api<{ watermark: StreamWatermark }>(base(accountId) + '/watermarks', { method: 'POST', body: input }),
  uploadWatermark: (accountId: string, file: File, input: Omit<CreateWatermarkInput, 'url'>, signal: AbortSignal, onProgress: (progress: UploadProgress) => void) => {
    const form = new FormData();
    form.append('file', file, file.name);
    for (const [key, value] of Object.entries(input)) if (value !== undefined) form.append(key, String(value));
    return postForm<{ watermark: StreamWatermark }>('/api' + base(accountId) + '/watermarks', form, { signal, onProgress, credentials: true });
  },
  removeWatermark: (accountId: string, uid: string) => api<void>(endpoint(base(accountId) + '/watermarks', uid), { method: 'DELETE' }),

  webhook: (accountId: string, signal?: AbortSignal) => api<{ webhook: StreamWebhook | null }>(base(accountId) + '/webhook', { signal }),
  setWebhook: (accountId: string, notificationUrl: string) =>
    api<{ webhook: StreamWebhook; secret: string | null }>(base(accountId) + '/webhook', { method: 'PUT', body: { notificationUrl } }),
  removeWebhook: (accountId: string) => api<void>(base(accountId) + '/webhook', { method: 'DELETE' }),
};
