/**
 * R2 usage, Sippy and multipart uploads (/api/accounts/:accountId/r2-ops). Large files go up in parts through the
 * FlareHub server, which streams each part to R2's S3 API with credentials that never reach the browser.
 */
import {
  planR2Multipart,
  type CompleteR2MultipartInput, type CreateR2MultipartInput, type R2StorageClass, type EnableR2SippyInput, type R2CompletedUpload, type R2IncompleteUpload, type R2MultipartSupport,
  type R2MultipartUpload, type R2SippyStatus, type R2UploadedPart, type R2UploadToken, type R2Usage,
} from '@flarehub/shared';
import { ApiError, api, endpoint, qs } from './api';
import type { BucketRef } from './api-storage';

export type { R2IncompleteUpload, R2SippyStatus, R2Usage };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/r2-ops';
const bucketBase = (accountId: string, ref: BucketRef) => endpoint(base(accountId) + '/buckets', ref.name);
const jurisdiction = (ref: BucketRef) => (ref.jurisdiction === 'default' ? undefined : ref.jurisdiction);
const jq = (ref: BucketRef, extra: Record<string, string | undefined> = {}) => qs({ jurisdiction: jurisdiction(ref), ...extra });

export const r2OpsKeys = {
  usage: (accountId: string) => ['storage', accountId, 'r2', 'usage'] as const,
  multipart: (accountId: string) => ['storage', accountId, 'r2', 'multipart'] as const,
  sippy: (accountId: string, ref: BucketRef) => ['storage', accountId, 'r2', 'bucket', `${ref.jurisdiction}:${ref.name}`, 'sippy'] as const,
  uploads: (accountId: string, ref: BucketRef) => ['storage', accountId, 'r2', 'bucket', `${ref.jurisdiction}:${ref.name}`, 'uploads'] as const,
};

export const r2OpsApi = {
  usage: (accountId: string, signal?: AbortSignal) => api<R2Usage>(base(accountId) + '/usage', { signal }),
  multipartSupport: (accountId: string, signal?: AbortSignal) => api<R2MultipartSupport>(base(accountId) + '/multipart', { signal }),
  /** Global API Key only: the dedicated R2 token large uploads are signed with (credential:manage). */
  createUploadToken: (accountId: string) => api<{ uploadToken: R2UploadToken }>(base(accountId) + '/upload-token', { method: 'POST' }),
  removeUploadToken: (accountId: string) => api<{ removed: true; alreadyGone: boolean }>(base(accountId) + '/upload-token', { method: 'DELETE' }),
  sippy: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ sippy: R2SippyStatus }>(bucketBase(accountId, ref) + '/sippy' + jq(ref), { signal }),
  enableSippy: (accountId: string, ref: BucketRef, input: EnableR2SippyInput) =>
    api<{ sippy: R2SippyStatus }>(bucketBase(accountId, ref) + '/sippy' + jq(ref), { method: 'PUT', body: input }),
  disableSippy: (accountId: string, ref: BucketRef) =>
    api<{ sippy: R2SippyStatus }>(bucketBase(accountId, ref) + '/sippy' + jq(ref), { method: 'DELETE' }),
  incompleteUploads: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ uploads: R2IncompleteUpload[]; truncated: boolean }>(bucketBase(accountId, ref) + '/uploads' + jq(ref), { signal }),
  createUpload: (accountId: string, ref: BucketRef, input: CreateR2MultipartInput) =>
    api<{ upload: R2MultipartUpload }>(bucketBase(accountId, ref) + '/uploads' + jq(ref), { method: 'POST', body: input }),
  completeUpload: (accountId: string, ref: BucketRef, uploadId: string, input: CompleteR2MultipartInput) =>
    api<{ completed: R2CompletedUpload }>(endpoint(bucketBase(accountId, ref) + '/uploads', uploadId) + '/complete' + jq(ref), { method: 'POST', body: input }),
  abortUpload: (accountId: string, ref: BucketRef, uploadId: string, key: string) =>
    api<{ key: string; aborted: true; alreadyGone: boolean }>(endpoint(bucketBase(accountId, ref) + '/uploads', uploadId) + jq(ref, { key }), { method: 'DELETE' }),
};

// =======================================================================================
// Multipart transfer
// =======================================================================================

export interface TransferProgress {
  loaded: number;
  total: number;
  /** Averaged over the last few seconds; 0 until there is enough to tell. */
  bytesPerSecond: number;
  partsDone: number;
  partCount: number;
}

export interface LargeUpload {
  accountId: string;
  ref: BucketRef;
  key: string;
  file: File;
  storageClass?: R2StorageClass;
  signal: AbortSignal;
  onProgress: (progress: TransferProgress) => void;
  /** Parts sent at once. */
  concurrency?: number;
}

const PART_ATTEMPTS = 3;
const SPEED_WINDOW_MS = 5_000;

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

/** One part over XHR, which (unlike fetch) reports upload progress. */
function sendPart(url: string, blob: Blob, signal: AbortSignal, onLoaded: (bytes: number) => void): Promise<R2UploadedPart> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => onLoaded(event.loaded);
    xhr.onload = () => {
      signal.removeEventListener('abort', abort);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve((JSON.parse(xhr.responseText) as { part: R2UploadedPart }).part);
        } catch {
          reject(new ApiError(502));
        }
      } else reject(errorFrom(xhr.status, xhr.responseText));
    };
    xhr.onerror = () => {
      signal.removeEventListener('abort', abort);
      reject(new ApiError(0, 'network'));
    };
    xhr.onabort = () => {
      signal.removeEventListener('abort', abort);
      reject(new DOMException('Upload cancelled', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(blob);
  });
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = window.setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { window.clearTimeout(timer); reject(new DOMException('Upload cancelled', 'AbortError')); }, { once: true });
});

/** Uploads started in this tab and not finished: aborted on the server if the tab is closed mid-way. */
const running = new Map<string, () => void>();
let pagehideBound = false;

function track(id: string, abort: () => void) {
  running.set(id, abort);
  if (!pagehideBound) {
    pagehideBound = true;
    window.addEventListener('pagehide', () => { for (const fn of running.values()) fn(); });
  }
}

export function largeUploadsRunning() {
  return running.size > 0;
}

/**
 * create → parts in parallel (retried on network and server errors) → complete. On cancel or failure the upload is
 * aborted on the server, so no orphaned parts stay billed; an abort that finds the upload gone is fine.
 */
export async function uploadLargeFile({ accountId, ref, key, file, storageClass, signal, onProgress, concurrency = 4 }: LargeUpload): Promise<R2CompletedUpload> {
  const plan = planR2Multipart(file.size);
  if (!plan) throw new ApiError(422, 'too_large');
  const { upload } = await r2OpsApi.createUpload(accountId, ref, {
    key, size: file.size, contentType: file.type || undefined, storageClass: storageClass || undefined,
  });
  const abortUrl = '/api' + endpoint(bucketBase(accountId, ref) + '/uploads', upload.uploadId) + jq(ref, { key });
  track(upload.uploadId, () => { void fetch(abortUrl, { method: 'DELETE', keepalive: true, credentials: 'same-origin' }).catch(() => undefined); });

  // One failed part stops the others; the caller's signal stops them all.
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const loadedByPart = new Map<number, number>();
  const samples: Array<[number, number]> = [];
  const parts: R2UploadedPart[] = [];
  let next = 1;
  const report = () => {
    let loaded = 0;
    for (const bytes of loadedByPart.values()) loaded += bytes;
    const now = performance.now();
    samples.push([now, loaded]);
    while (samples.length > 2 && now - samples[0]![0] > SPEED_WINDOW_MS) samples.shift();
    const [t0, b0] = samples[0]!;
    const bytesPerSecond = now - t0 > 500 ? Math.max(0, ((loaded - b0) / (now - t0)) * 1000) : 0;
    onProgress({ loaded: Math.min(loaded, file.size), total: file.size, bytesPerSecond, partsDone: parts.length, partCount: plan.partCount });
  };

  const worker = async () => {
    while (next <= plan.partCount) {
      const partNumber = next++;
      const start = (partNumber - 1) * plan.partBytes;
      const blob = file.slice(start, Math.min(file.size, start + plan.partBytes));
      const url = '/api' + endpoint(bucketBase(accountId, ref) + '/uploads', upload.uploadId) + `/parts/${partNumber}` + jq(ref, { key });
      for (let attempt = 1; ; attempt++) {
        try {
          parts.push(await sendPart(url, blob, stop.signal, (bytes) => { loadedByPart.set(partNumber, bytes); report(); }));
          loadedByPart.set(partNumber, blob.size);
          report();
          break;
        } catch (error) {
          loadedByPart.set(partNumber, 0);
          const retryable = error instanceof ApiError && (error.status === 0 || error.status >= 500);
          if (!retryable || attempt >= PART_ATTEMPTS || stop.signal.aborted) throw error;
          await sleep(500 * 3 ** (attempt - 1), stop.signal);
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, plan.partCount) }, () => worker().catch((error) => { stop.abort(); throw error; })));
    parts.sort((a, b) => a.partNumber - b.partNumber);
    const { completed } = await r2OpsApi.completeUpload(accountId, ref, upload.uploadId, {
      key, parts: parts.map(({ partNumber, etag }) => ({ partNumber, etag })),
    });
    return completed;
  } catch (error) {
    await r2OpsApi.abortUpload(accountId, ref, upload.uploadId, key).catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    running.delete(upload.uploadId);
  }
}
