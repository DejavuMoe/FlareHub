import type {
  CreatedStreamSigningKey, CreateLiveInputInput, CreateWatermarkInput, StreamCopyInput, StreamDirectUpload, StreamDirectUploadInput, StreamLiveInput,
  StreamLiveInputKeys, StreamLiveInputSummary, StreamOverview, StreamSigningKey, StreamVideo, StreamVideosPage, StreamWatermark, StreamWebhook,
  UpdateLiveInputInput, UpdateStreamVideoInput,
} from '@flarehub/shared';
import {
  CreateLiveInputSchema, CreateWatermarkSchema, SetStreamWebhookSchema, STREAM_PAGE_SIZE, STREAM_RECORDING_MODES, STREAM_STATES,
  STREAM_WATERMARK_MAX_BYTES, StreamCopySchema, StreamDirectUploadSchema, UpdateLiveInputSchema, UpdateStreamVideoSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfSend, cfSendOk, readEnvelope } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import { unavailable, type SubscriptionRefusal } from './dev-products';
import type { Actor } from './zone-context';

/**
 * Cloudflare Stream (`/accounts/{account_id}/stream`). Secrets never appear in a list or a detail: a live input's
 * stream key, SRT passphrase and WebRTC publish URL come only from `revealLiveInputKeys` (audited), a signing key's
 * private key and the webhook's signing secret only in the answer that created them. A direct upload URL lets
 * anyone holding it upload one video, so it is returned once and never logged.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);

const streamPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/stream${suffix}`);
const videoPath = (ctx: AccountContext, uid: string) => streamPath(ctx, `/${encodeURIComponent(uid)}`);
const liveInputPath = (ctx: AccountContext, uid: string) => streamPath(ctx, `/live_inputs/${encodeURIComponent(uid)}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const audit = (ctx: AccountContext, actor: Actor, action: string, summary: string) =>
  ({ actor, action, targetScope: scope(ctx), summary, secret: ctx.auth.secret });
const shortText = (text: string) => (text.length > 120 ? `${text.slice(0, 119)}…` : text);

const CUSTOMER_HOST = /^customer-[a-z0-9]+\.cloudflarestream\.com$/;

/** The customer subdomain Stream serves this account's videos from, read from a URL the API answered with. */
function customerHost(...urls: unknown[]): string | null {
  for (const value of urls) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && CUSTOMER_HOST.test(url.hostname)) return url.hostname;
    } catch {
      // not a URL
    }
  }
  return null;
}

/** A thumbnail the page may show: from Stream's delivery hosts, or an inline image. */
function thumbnailUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[a-z0-9+/=]+$/i.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && (CUSTOMER_HOST.test(url.hostname) || url.hostname === 'videodelivery.net')) return url.toString();
  } catch {
    // not a URL
  }
  return null;
}

export function serializeVideo(raw: unknown): StreamVideo | null {
  const r = obj(raw);
  const uid = r && str(r.uid);
  if (!r || !uid) return null;
  const status = obj(r.status) ?? {};
  const playback = obj(r.playback) ?? {};
  const input = obj(r.input) ?? {};
  const meta = obj(r.meta) ?? {};
  const state = (STREAM_STATES as readonly unknown[]).includes(status.state) ? (status.state as StreamVideo['state']) : 'queued';
  const pct = Number.parseFloat(String(status.pctComplete ?? ''));
  const host = customerHost(r.preview, playback.hls, playback.dash, r.thumbnail);
  return {
    uid,
    name: str(meta.name),
    thumbnail: thumbnailUrl(r.thumbnail),
    state,
    pctComplete: Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null,
    errorReason: str(status.errorReasonText) ?? str(status.errorReasonCode),
    duration: num(r.duration) !== null && (r.duration as number) >= 0 ? (r.duration as number) : null,
    size: num(r.size),
    width: num(input.width) !== null && (input.width as number) > 0 ? (input.width as number) : null,
    height: num(input.height) !== null && (input.height as number) > 0 ? (input.height as number) : null,
    created: str(r.created),
    modified: str(r.modified),
    readyToStream: r.readyToStream === true,
    requireSignedURLs: r.requireSignedURLs === true,
    allowedOrigins: strings(r.allowedOrigins),
    meta,
    hls: str(playback.hls),
    dash: str(playback.dash),
    preview: str(r.preview),
    iframe: host ? `https://${host}/${encodeURIComponent(uid)}/iframe` : null,
    liveInput: str(r.liveInput),
  };
}

const notFound = (err: unknown, what: string): never => {
  if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `${what} not found`);
  throw err;
};

/**
 * An account without Stream. Not in Cloudflare's docs; from community reports and live API sweeps: HTTP 403 with
 * `errors` [10002 "Authorization Failure…"] and `messages` [10002 "Cloudflare Stream not enabled"]. 10002 alone is
 * also what a credential without Stream access can get, so only the "not enabled" wording (or a subscription
 * mention) counts, never the code by itself.
 */
export const STREAM_NOT_SUBSCRIBED: SubscriptionRefusal = { codes: [], pattern: /\bnot enabled\b|\bsubscription\b/i };

/** Stored minutes against the allowance, or why the account cannot use Stream. */
export async function streamOverview(ctx: AccountContext): Promise<StreamOverview> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/storage-usage'), { priority: ctx.priority });
    const usage = obj(res.result) ?? {};
    return {
      available: true,
      usage: { videoCount: num(usage.videoCount) ?? 0, minutes: num(usage.totalStorageMinutes) ?? 0, minutesLimit: num(usage.totalStorageMinutesLimit) },
    };
  } catch (err) {
    return unavailable(ctx, err, STREAM_NOT_SUBSCRIBED);
  }
}

// ---------------------------------------------------------------- videos

/** One page of videos, newest first; `before` is the creation time of the last video already shown. */
export async function listVideos(ctx: AccountContext, opts: { q?: string; before?: string }): Promise<StreamVideosPage> {
  const res = await cfSend(ctx.auth, streamPath(ctx), {
    priority: ctx.priority, headers: { Accept: 'application/json' },
    query: { limit: STREAM_PAGE_SIZE, include_counts: true, search: opts.q || undefined, before: opts.before },
  });
  // The count sits beside `result`, where the envelope reader does not keep it.
  const envelope = obj(await res.clone().json().catch(() => null)) ?? {};
  const { result } = await readEnvelope<unknown[]>(res, ctx.auth);
  const batch = Array.isArray(result) ? result : [];
  const videos = batch.map(serializeVideo).filter((video): video is StreamVideo => video !== null);
  const total = num(envelope.total);
  const last = videos.at(-1)?.created ?? null;
  return { videos, total, cursor: batch.length >= STREAM_PAGE_SIZE ? last : null };
}

async function readVideo(ctx: AccountContext, uid: string): Promise<Raw> {
  try {
    const raw = obj((await cfFetch<unknown>(ctx.auth, videoPath(ctx, uid), { priority: ctx.priority })).result);
    if (raw) return raw;
  } catch (err) {
    notFound(err, 'Video');
  }
  throw new ApiError(404, 'Video not found');
}

export async function getVideo(ctx: AccountContext, uid: string): Promise<StreamVideo> {
  const video = serializeVideo(await readVideo(ctx, uid));
  if (!video) throw new ApiError(404, 'Video not found');
  return video;
}

/** Name (kept in `meta.name`, beside the video's other metadata), allowed origins and signed URLs. */
export async function updateVideo(ctx: AccountContext, actor: Actor, uid: string, input: UpdateStreamVideoInput): Promise<StreamVideo> {
  const parsed = UpdateStreamVideoSchema.parse(input);
  const current = await getVideo(ctx, uid);
  const body: Raw = {};
  const changes: string[] = [];
  if (parsed.name !== undefined && parsed.name !== (current.name ?? '')) {
    const { name: _old, ...rest } = current.meta;
    body.meta = parsed.name ? { ...rest, name: parsed.name } : rest;
    changes.push(parsed.name ? `name ${parsed.name}` : 'name cleared');
  }
  if (parsed.requireSignedURLs !== undefined && parsed.requireSignedURLs !== current.requireSignedURLs) {
    body.requireSignedURLs = parsed.requireSignedURLs;
    changes.push(`signed URLs ${parsed.requireSignedURLs ? 'required' : 'no longer required'}`);
  }
  if (parsed.allowedOrigins !== undefined && parsed.allowedOrigins.join(',') !== current.allowedOrigins.join(',')) {
    body.allowedOrigins = parsed.allowedOrigins;
    changes.push(parsed.allowedOrigins.length ? `allowed origins ${parsed.allowedOrigins.join(', ')}` : 'any origin allowed');
  }
  if (!changes.length) return current;
  return auditedWrite(audit(ctx, actor, 'stream.video.update', `Stream video ${current.name ?? uid}: ${changes.join('; ')}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, videoPath(ctx, uid), { priority: ctx.priority, method: 'POST', body });
    return serializeVideo(res.result) ?? current;
  });
}

export async function deleteVideo(ctx: AccountContext, actor: Actor, uid: string): Promise<void> {
  const current = await getVideo(ctx, uid);
  await auditedWrite(audit(ctx, actor, 'stream.video.delete', `Deleted Stream video ${current.name ?? uid} (${uid})`),
    () => cfSendOk(ctx.auth, videoPath(ctx, uid), { method: 'DELETE', priority: ctx.priority }));
}

/** Stream downloads the video from the URL itself. */
export async function copyVideo(ctx: AccountContext, actor: Actor, input: StreamCopyInput): Promise<StreamVideo> {
  const parsed = StreamCopySchema.parse(input);
  return auditedWrite(
    audit(ctx, actor, 'stream.video.copy', `Started a Stream upload from ${shortText(parsed.url)}${parsed.name ? ` as ${parsed.name}` : ''}`),
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/copy'), {
        priority: ctx.priority, method: 'POST',
        body: { url: parsed.url, requireSignedURLs: parsed.requireSignedURLs, ...(parsed.name ? { meta: { name: parsed.name } } : {}) },
      });
      const video = serializeVideo(res.result);
      if (!video) throw new ApiError(502, 'Cloudflare did not return the new video');
      return video;
    }
  );
}

/** A one-time URL the browser uploads the file to, straight to Cloudflare. */
export async function createDirectUpload(ctx: AccountContext, actor: Actor, input: StreamDirectUploadInput): Promise<StreamDirectUpload> {
  const parsed = StreamDirectUploadSchema.parse(input);
  return auditedWrite(
    audit(ctx, actor, 'stream.video.direct_upload', `Created a direct upload for Stream video ${parsed.name || '(unnamed)'}, up to ${parsed.maxDurationSeconds} s`),
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/direct_upload'), {
        priority: ctx.priority, method: 'POST',
        body: { maxDurationSeconds: parsed.maxDurationSeconds, requireSignedURLs: parsed.requireSignedURLs, ...(parsed.name ? { meta: { name: parsed.name } } : {}) },
      });
      const result = obj(res.result) ?? {};
      const uid = str(result.uid);
      const uploadUrl = str(result.uploadURL);
      let valid = false;
      try {
        valid = Boolean(uploadUrl) && ['https:', 'http:'].includes(new URL(uploadUrl!).protocol);
      } catch {
        valid = false;
      }
      if (!uid || !uploadUrl || !valid) throw new ApiError(502, 'Cloudflare did not return an upload URL');
      return { uid, uploadUrl };
    }
  );
}

// ---------------------------------------------------------------- live inputs

const liveName = (raw: Raw) => str(obj(raw.meta)?.name);

function serializeLiveSummary(raw: unknown): StreamLiveInputSummary | null {
  const r = obj(raw);
  const uid = r && str(r.uid);
  if (!r || !uid) return null;
  return {
    uid, name: liveName(r), created: str(r.created), modified: str(r.modified), enabled: r.enabled !== false,
    deleteRecordingAfterDays: num(r.deleteRecordingAfterDays),
  };
}

/** The detail without the stream key, the SRT passphrase or the WebRTC publish URL. */
export function serializeLiveInput(raw: unknown): StreamLiveInput | null {
  const summary = serializeLiveSummary(raw);
  if (!summary) return null;
  const r = raw as Raw;
  const recording = obj(r.recording) ?? {};
  const playback = obj(r.playback) ?? {};
  const status = typeof r.status === 'string' ? r.status : str(obj(obj(r.status)?.current)?.state);
  return {
    ...summary,
    status: status || null,
    recordingMode: (STREAM_RECORDING_MODES as readonly unknown[]).includes(recording.mode) ? (recording.mode as StreamLiveInput['recordingMode']) : 'off',
    requireSignedURLs: recording.requireSignedURLs === true,
    rtmpsUrl: str(obj(r.rtmps)?.url),
    srtUrl: str(obj(r.srt)?.url),
    srtStreamId: str(obj(r.srt)?.streamId),
    hls: str(playback.hls),
    dash: str(playback.dash),
  };
}

export async function listLiveInputs(ctx: AccountContext): Promise<StreamLiveInputSummary[]> {
  const res = await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/live_inputs'), { priority: ctx.priority, query: { include_counts: true } });
  const list = obj(res.result)?.liveInputs;
  return (Array.isArray(list) ? list : []).map(serializeLiveSummary).filter((input): input is StreamLiveInputSummary => input !== null)
    .sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''));
}

async function readLiveInput(ctx: AccountContext, uid: string): Promise<Raw> {
  try {
    const raw = obj((await cfFetch<unknown>(ctx.auth, liveInputPath(ctx, uid), { priority: ctx.priority })).result);
    if (raw) return raw;
  } catch (err) {
    notFound(err, 'Live input');
  }
  throw new ApiError(404, 'Live input not found');
}

export async function getLiveInput(ctx: AccountContext, uid: string): Promise<StreamLiveInput> {
  const input = serializeLiveInput(await readLiveInput(ctx, uid));
  if (!input) throw new ApiError(404, 'Live input not found');
  return input;
}

type LiveFields = ReturnType<typeof UpdateLiveInputSchema.parse>;
const describeLive = (input: LiveFields) =>
  `recording ${input.recordingMode}${input.deleteRecordingAfterDays ? `, recordings deleted after ${input.deleteRecordingAfterDays} days` : ''}${input.requireSignedURLs ? ', signed URLs required' : ''}`;

export async function createLiveInput(ctx: AccountContext, actor: Actor, input: CreateLiveInputInput): Promise<StreamLiveInput> {
  const parsed = CreateLiveInputSchema.parse(input);
  return auditedWrite(audit(ctx, actor, 'stream.live_input.create', `Created Stream live input ${parsed.name} (${describeLive(parsed)})`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/live_inputs'), {
      priority: ctx.priority, method: 'POST',
      body: {
        meta: { name: parsed.name },
        recording: { mode: parsed.recordingMode, requireSignedURLs: parsed.requireSignedURLs },
        ...(parsed.deleteRecordingAfterDays !== null ? { deleteRecordingAfterDays: parsed.deleteRecordingAfterDays } : {}),
      },
    });
    const created = serializeLiveInput(res.result);
    if (!created) throw new ApiError(502, 'Cloudflare did not return the new live input');
    return created;
  });
}

/** PUT replaces the input: recording options and metadata the form does not show keep their current value. */
export async function updateLiveInput(ctx: AccountContext, actor: Actor, uid: string, input: UpdateLiveInputInput): Promise<StreamLiveInput> {
  const parsed = UpdateLiveInputSchema.parse(input);
  const raw = await readLiveInput(ctx, uid);
  const body = {
    meta: { ...(obj(raw.meta) ?? {}), name: parsed.name },
    recording: { ...(obj(raw.recording) ?? {}), mode: parsed.recordingMode, requireSignedURLs: parsed.requireSignedURLs },
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
    ...(typeof raw.preferLowLatency === 'boolean' ? { preferLowLatency: raw.preferLowLatency } : {}),
    deleteRecordingAfterDays: parsed.deleteRecordingAfterDays,
  };
  return auditedWrite(audit(ctx, actor, 'stream.live_input.update', `Stream live input ${liveName(raw) ?? uid}: name ${parsed.name}, ${describeLive(parsed)}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, liveInputPath(ctx, uid), { priority: ctx.priority, method: 'PUT', body });
    const updated = serializeLiveInput(res.result);
    if (!updated) throw new ApiError(502, 'Cloudflare did not return the live input');
    return updated;
  });
}

export async function deleteLiveInput(ctx: AccountContext, actor: Actor, uid: string): Promise<void> {
  const raw = await readLiveInput(ctx, uid);
  await auditedWrite(audit(ctx, actor, 'stream.live_input.delete', `Deleted Stream live input ${liveName(raw) ?? uid} (${uid})`),
    () => cfSendOk(ctx.auth, liveInputPath(ctx, uid), { method: 'DELETE', priority: ctx.priority }));
}

/** What an encoder needs to publish; every reveal is audited and none is cached. */
export async function revealLiveInputKeys(ctx: AccountContext, actor: Actor, uid: string): Promise<StreamLiveInputKeys> {
  return auditedWrite(audit(ctx, actor, 'stream.live_input.reveal', `Revealed the stream keys of Stream live input ${uid}`), async () => {
    const raw = await readLiveInput(ctx, uid);
    const rtmps = obj(raw.rtmps) ?? {};
    const srt = obj(raw.srt) ?? {};
    return {
      rtmps: { url: str(rtmps.url), streamKey: str(rtmps.streamKey) },
      srt: { url: str(srt.url), streamId: str(srt.streamId), passphrase: str(srt.passphrase) },
      webRtc: { url: str(obj(raw.webRTC)?.url) },
    };
  });
}

// ---------------------------------------------------------------- signing keys

export async function listStreamKeys(ctx: AccountContext): Promise<StreamSigningKey[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, streamPath(ctx, '/keys'), { priority: ctx.priority });
  return (Array.isArray(res.result) ? res.result : []).map((raw) => ({ id: str(obj(raw)?.id) ?? '', created: str(obj(raw)?.created) }))
    .filter((key) => key.id).sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''));
}

/** A new RSA key: its private key (PEM and JWK) is returned this once. */
export async function createStreamKey(ctx: AccountContext, actor: Actor): Promise<CreatedStreamSigningKey> {
  return auditedWrite(audit(ctx, actor, 'stream.key.create', 'Created a Stream signing key'), async () => {
    const result = obj((await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/keys'), { priority: ctx.priority, method: 'POST', body: {} })).result) ?? {};
    const id = str(result.id);
    const pem = str(result.pem);
    const jwk = str(result.jwk);
    if (!id || !pem || !jwk) throw new ApiError(502, 'Cloudflare did not return the new signing key');
    return { key: { id, created: str(result.created) }, pem, jwk };
  });
}

/** Signed URLs made with the key stop working. */
export async function deleteStreamKey(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  await auditedWrite(audit(ctx, actor, 'stream.key.delete', `Deleted Stream signing key ${id}; URLs signed with it stop working`), async () => {
    try {
      await cfFetch(ctx.auth, streamPath(ctx, `/keys/${encodeURIComponent(id)}`), { priority: ctx.priority, method: 'DELETE' });
    } catch (err) {
      notFound(err, 'Signing key');
    }
  });
}

// ---------------------------------------------------------------- watermarks

export function serializeWatermark(raw: unknown): StreamWatermark | null {
  const r = obj(raw);
  const uid = r && str(r.uid);
  if (!r || !uid) return null;
  return {
    uid, name: str(r.name) ?? '', created: str(r.created), downloadedFrom: str(r.downloadedFrom),
    width: num(r.width), height: num(r.height), size: num(r.size),
    opacity: num(r.opacity) ?? 1, padding: num(r.padding) ?? 0.05, scale: num(r.scale) ?? 0.15, position: str(r.position) ?? 'upperRight',
  };
}

export async function listWatermarks(ctx: AccountContext): Promise<StreamWatermark[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, streamPath(ctx, '/watermarks'), { priority: ctx.priority });
  return (Array.isArray(res.result) ? res.result : []).map(serializeWatermark).filter((mark): mark is StreamWatermark => mark !== null);
}

const describeMark = (input: ReturnType<typeof CreateWatermarkSchema.parse>) =>
  `${input.position}, opacity ${input.opacity}, scale ${input.scale}, padding ${input.padding}`;

export const watermarkTooBig = () => new ApiError(422, `Watermark images are uploaded up to ${STREAM_WATERMARK_MAX_BYTES / 1024 / 1024} MiB`, {
  issues: [{ path: 'file', code: 'custom', message: 'The file is over the size limit', params: { key: 'tooBig' } }],
});

/** From an image URL Stream downloads, or from a file the browser sent. */
export async function createWatermark(ctx: AccountContext, actor: Actor, input: CreateWatermarkInput, file?: File): Promise<StreamWatermark> {
  const parsed = CreateWatermarkSchema.parse(input);
  if (!file && !parsed.url) {
    throw new ApiError(400, 'Choose an image file or enter its URL', { issues: [{ path: 'url', code: 'custom', message: 'Enter a URL', params: { key: 'required' } }] });
  }
  if (file && file.size > STREAM_WATERMARK_MAX_BYTES) throw watermarkTooBig();
  if (file && !file.type.startsWith('image/')) throw new ApiError(422, 'A watermark must be an image');
  const source = file ? `file ${shortText(file.name || 'upload')}` : shortText(parsed.url!);
  return auditedWrite(audit(ctx, actor, 'stream.watermark.create', `Created Stream watermark ${parsed.name || '(unnamed)'} from ${source} (${describeMark(parsed)})`), async () => {
    const fields = { name: parsed.name, opacity: parsed.opacity, padding: parsed.padding, scale: parsed.scale, position: parsed.position };
    let result: unknown;
    if (file) {
      const form = new FormData();
      form.append('file', file, file.name || 'watermark.png');
      for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
      const res = await cfSend(ctx.auth, streamPath(ctx, '/watermarks'), {
        method: 'POST', body: form, headers: { Accept: 'application/json' }, priority: ctx.priority, timeoutMs: 60_000,
      });
      result = (await readEnvelope<unknown>(res, ctx.auth)).result;
    } else {
      result = (await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/watermarks'), { priority: ctx.priority, method: 'POST', body: { ...fields, url: parsed.url } })).result;
    }
    const mark = serializeWatermark(result);
    if (!mark) throw new ApiError(502, 'Cloudflare did not return the new watermark');
    return mark;
  });
}

export async function deleteWatermark(ctx: AccountContext, actor: Actor, uid: string): Promise<void> {
  await auditedWrite(audit(ctx, actor, 'stream.watermark.delete', `Deleted Stream watermark ${uid}`), async () => {
    try {
      await cfFetch(ctx.auth, streamPath(ctx, `/watermarks/${encodeURIComponent(uid)}`), { priority: ctx.priority, method: 'DELETE' });
    } catch (err) {
      notFound(err, 'Watermark');
    }
  });
}

// ---------------------------------------------------------------- webhook

const webhookOf = (raw: unknown): StreamWebhook | null => {
  const r = obj(raw);
  const url = r && (str(r.notificationUrl) ?? str(r.notification_url));
  return r && url ? { notificationUrl: url, modified: str(r.modified) } : null;
};

/** The URL Stream notifies, never its signing secret. */
export async function getWebhook(ctx: AccountContext): Promise<StreamWebhook | null> {
  try {
    return webhookOf((await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/webhook'), { priority: ctx.priority })).result);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return null;
    throw err;
  }
}

/** Sets the URL; the signing secret Stream answers with is shown once. */
export async function setWebhook(ctx: AccountContext, actor: Actor, notificationUrl: string): Promise<{ webhook: StreamWebhook; secret: string | null }> {
  const parsed = SetStreamWebhookSchema.parse({ notificationUrl });
  return auditedWrite(audit(ctx, actor, 'stream.webhook.set', `Stream webhook set to ${shortText(parsed.notificationUrl)}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, streamPath(ctx, '/webhook'), { priority: ctx.priority, method: 'PUT', body: { notificationUrl: parsed.notificationUrl } });
    return { webhook: webhookOf(res.result) ?? { notificationUrl: parsed.notificationUrl, modified: null }, secret: str(obj(res.result)?.secret) };
  });
}

export async function deleteWebhook(ctx: AccountContext, actor: Actor): Promise<void> {
  await auditedWrite(audit(ctx, actor, 'stream.webhook.delete', 'Removed the Stream webhook'),
    () => cfFetch(ctx.auth, streamPath(ctx, '/webhook'), { priority: ctx.priority, method: 'DELETE' }));
}
