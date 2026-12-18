import { accountById, type DemoAccount } from './data';
import { demoArt } from './fake-images';
import { FakeError, fail, notFound, ok, raw, route, type FakeRequest } from './router';
import { clone, hex, isoAgo, ms, newId, nowIso, rand } from './util';

// ---------------------------------------------------------------------------------------
// Cloudflare Stream (`/accounts/{account_id}/stream`). Kite Labs has no Stream subscription: every call is refused
// with 403. Videos that are being processed move one step on each read (downloading → queued → inprogress with a
// growing pctComplete → ready), so a page polling the list sees an upload finish. Thumbnails are inline SVGs; the
// player and playback URLs name the account's customer subdomain, as Cloudflare's do. A direct upload URL points at
// the demo server itself (`/api/__demo/stream-upload/…`, answered by `answerDemoStreamUpload`), so the browser's
// upload is real but never leaves the machine. Error codes are the fake's own, except the missing subscription.
// ---------------------------------------------------------------------------------------

interface Video {
  uid: string;
  meta: Record<string, unknown>;
  created: string;
  modified: string;
  uploaded: string | null;
  size: number | null;
  duration: number;
  width: number;
  height: number;
  requireSignedURLs: boolean;
  allowedOrigins: string[];
  liveInput: string | null;
  state: string;
  pct: number;
  error: { code: string; text: string } | null;
  /** Moves on each read until ready. */
  advancing: boolean;
  /** The copy source fails once downloaded. */
  failsWith?: { code: string; text: string };
  uploadExpiry: string | null;
  maxDurationSeconds: number | null;
}

interface LiveInput {
  uid: string;
  meta: Record<string, unknown>;
  created: string;
  modified: string;
  enabled: boolean;
  deleteRecordingAfterDays: number | null;
  preferLowLatency: boolean;
  recording: { mode: string; requireSignedURLs: boolean; allowedOrigins: string[]; hideLiveViewerCount: boolean; timeoutSeconds: number };
  status: string | null;
  streamKey: string;
  passphrase: string;
}

interface Watermark {
  uid: string;
  name: string;
  created: string;
  downloadedFrom: string | null;
  width: number;
  height: number;
  size: number;
  opacity: number;
  padding: number;
  scale: number;
  position: string;
}

interface StreamState {
  customer: string;
  minutesLimit: number;
  videos: Video[];
  liveInputs: LiveInput[];
  keys: Array<{ id: string; created: string }>;
  watermarks: Watermark[];
  webhook: { notificationUrl: string; modified: string; secret: string } | null;
}

const states = new Map<string, StreamState>();
/** Direct upload tokens → the video they fill. */
const uploads = new Map<string, { accountId: string; uid: string }>();
const MAX_DIRECT_UPLOAD_BYTES = 200 * 1024 * 1024;
const POSITIONS = ['upperRight', 'upperLeft', 'lowerLeft', 'lowerRight', 'center'];
export const DEMO_STREAM_UPLOAD_PATH = '/api/__demo/stream-upload/';

function video(account: DemoAccount, name: string, ageHours: number, extra: Partial<Video> = {}): Video {
  const seed = `${account.id}:video:${name}`;
  return {
    uid: hex(seed, 32), meta: { name }, created: isoAgo(ms.hours(ageHours)), modified: isoAgo(ms.hours(Math.max(0, ageHours - 2))),
    uploaded: isoAgo(ms.hours(ageHours)), size: Math.round(20_000_000 + rand(`${seed}:size`) * 400_000_000), duration: Math.round(30 + rand(`${seed}:d`) * 600),
    width: 1920, height: 1080, requireSignedURLs: false, allowedOrigins: [], liveInput: null, state: 'ready', pct: 100, error: null, advancing: false,
    uploadExpiry: null, maxDurationSeconds: null, ...extra,
  };
}

function liveInput(account: DemoAccount, name: string, ageDays: number, extra: Partial<LiveInput> = {}): LiveInput {
  const seed = `${account.id}:live:${name}`;
  return {
    uid: hex(seed, 32), meta: { name }, created: isoAgo(ms.days(ageDays)), modified: isoAgo(ms.days(Math.max(0, ageDays - 3))), enabled: true,
    deleteRecordingAfterDays: null, preferLowLatency: false,
    recording: { mode: 'automatic', requireSignedURLs: false, allowedOrigins: [], hideLiveViewerCount: false, timeoutSeconds: 0 },
    status: null, streamKey: `${hex(`${seed}:key`, 32)}k${hex(`${seed}:key2`, 32)}`, passphrase: hex(`${seed}:srt`, 32), ...extra,
  };
}

function stateOf(account: DemoAccount): StreamState {
  let state = states.get(account.id);
  if (!state) {
    state = { customer: `customer-${hex(`stream-customer:${account.id}`, 16)}`, minutesLimit: 1_000, videos: [], liveInputs: [], keys: [], watermarks: [], webhook: null };
    if (account.key === 'northwind') {
      state.minutesLimit = 10_000;
      const weekly = liveInput(account, 'Weekly roastery stream', 120, { status: 'connected', deleteRecordingAfterDays: 90 });
      state.liveInputs.push(weekly, liveInput(account, 'Trade show booth', 14, { recording: { ...weekly.recording, mode: 'off' } }));
      state.videos.push(
        video(account, 'Spring collection lookbook', 30, { duration: 94 }),
        video(account, 'Barista training: milk steaming', 220, { duration: 312, requireSignedURLs: true, allowedOrigins: ['northwind.example', '*.northwind.example'] }),
        video(account, 'Warehouse tour 2026', 1, { state: 'inprogress', pct: 35, advancing: true, duration: -1 }),
        video(account, 'Customer story: Harbor Café', 0.5, { state: 'queued', pct: 0, duration: -1 }),
        video(account, 'Holiday promo (vertical)', 48, {
          state: 'error', pct: 0, duration: -1, width: 1080, height: 1920,
          error: { code: 'ERR_DURATION_EXCEED_CONSTRAINT', text: 'The video is longer than the maximum duration set for its upload.' },
        }),
        video(account, 'Product launch livestream', 400, { duration: 3_612, liveInput: weekly.uid }),
      );
      state.keys.push({ id: hex(`${account.id}:stream-key:1`, 32), created: isoAgo(ms.days(200)) });
      state.watermarks.push({
        uid: hex(`${account.id}:watermark:logo`, 32), name: 'Northwind logo', created: isoAgo(ms.days(150)), downloadedFrom: 'https://assets.northwind.example/logo-white.png',
        width: 360, height: 120, size: 18_342, opacity: 0.8, padding: 0.05, scale: 0.12, position: 'lowerRight',
      });
      state.webhook = { notificationUrl: 'https://hooks.northwind.example/stream', modified: isoAgo(ms.days(60)), secret: hex(`${account.id}:webhook-secret`, 64) };
    } else if (account.key === 'aurora') {
      state.videos.push(
        video(account, 'Showreel 2026', 72, { duration: 148 }),
        video(account, 'Behind the scenes: studio lights', 300, { duration: 421, width: 3840, height: 2160 }),
        video(account, 'Client review cut', 3, { state: 'queued', pct: 0, duration: -1 }),
      );
      state.liveInputs.push(liveInput(account, 'Studio live', 40));
      state.keys.push({ id: hex(`${account.id}:stream-key:1`, 32), created: isoAgo(ms.days(80)) });
      state.watermarks.push({
        uid: hex(`${account.id}:watermark:mark`, 32), name: 'Aurora mark', created: isoAgo(ms.days(70)), downloadedFrom: null,
        width: 200, height: 200, size: 9_120, opacity: 0.6, padding: 0.04, scale: 0.1, position: 'upperRight',
      });
    }
    states.set(account.id, state);
  }
  return state;
}

/**
 * Stream is a subscription: Kite Labs has none. Answered as community reports show Cloudflare answering it (10002 in
 * `errors`, "Cloudflare Stream not enabled" in `messages`); Cloudflare's docs do not list it. 10011 is Stream's
 * "storage capacity exceeded", not this.
 */
function entitled(req: FakeRequest): StreamState {
  if (req.account.key === 'kite') {
    throw new FakeError(403, 10002, 'Authorization Failure: The authentication credentials are not authorized to perform the request. Verify the credentials and try again.',
      false, [{ code: 10002, message: 'Cloudflare Stream not enabled' }]);
  }
  return stateOf(req.account);
}

/** One processing step, as a read sees it. */
function advance(v: Video): void {
  if (!v.advancing) return;
  if (v.state === 'downloading') {
    if (v.failsWith) {
      Object.assign(v, { state: 'error', error: v.failsWith, advancing: false });
      return;
    }
    Object.assign(v, { state: 'queued', pct: 0 });
  } else if (v.state === 'queued') Object.assign(v, { state: 'inprogress', pct: 20 });
  else if (v.state === 'inprogress') {
    v.pct = Math.min(100, v.pct + 15);
    if (v.pct >= 100) Object.assign(v, { state: 'ready', advancing: false, duration: v.duration > 0 ? v.duration : Math.round(45 + rand(v.uid) * 240) });
  }
  v.modified = nowIso();
}

const thumbnailOf = (v: Video) =>
  `data:image/svg+xml;base64,${Buffer.from(demoArt(`video:${v.uid}`, String(v.meta.name ?? ''), 320, 180)).toString('base64')}`;

function apiVideo(state: StreamState, v: Video) {
  const base = `https://${state.customer}.cloudflarestream.com/${v.uid}`;
  const ready = v.state === 'ready';
  return {
    uid: v.uid, creator: null, thumbnail: thumbnailOf(v), thumbnailTimestampPct: 0, readyToStream: ready, readyToStreamAt: ready ? v.modified : null,
    status: { state: v.state, pctComplete: String(v.pct), errorReasonCode: v.error?.code ?? '', errorReasonText: v.error?.text ?? '' },
    meta: clone(v.meta), created: v.created, modified: v.modified, scheduledDeletion: null, size: v.size, preview: `${base}/watch`,
    allowedOrigins: [...v.allowedOrigins], requireSignedURLs: v.requireSignedURLs, uploaded: v.uploaded, uploadExpiry: v.uploadExpiry,
    maxSizeBytes: null, maxDurationSeconds: v.maxDurationSeconds, duration: ready ? v.duration : -1,
    input: { width: v.size ? v.width : -1, height: v.size ? v.height : -1 },
    playback: { hls: `${base}/manifest/video.m3u8`, dash: `${base}/manifest/video.mpd` },
    watermark: null, liveInput: v.liveInput ?? undefined, clippedFrom: null, publicDetails: null, customerCode: state.customer.replace(/^customer-/, ''),
  };
}

function findVideo(state: StreamState, uid: string): Video {
  return state.videos.find((v) => v.uid === uid) ?? fail(404, 10003, 'Video not found');
}

function apiLiveSummary(input: LiveInput) {
  return { uid: input.uid, meta: clone(input.meta), created: input.created, modified: input.modified, enabled: input.enabled, deleteRecordingAfterDays: input.deleteRecordingAfterDays };
}

function apiLiveInput(state: StreamState, input: LiveInput) {
  const host = `https://${state.customer}.cloudflarestream.com`;
  return {
    ...apiLiveSummary(input), preferLowLatency: input.preferLowLatency, recording: clone(input.recording), status: input.status,
    rtmps: { url: 'rtmps://live.cloudflare.com:443/live/', streamKey: input.streamKey },
    rtmpsPlayback: { url: 'rtmps://live.cloudflare.com:443/live/', streamKey: `${input.streamKey}p` },
    srt: { url: 'srt://live.cloudflare.com:778', streamId: input.uid, passphrase: input.passphrase },
    srtPlayback: { url: 'srt://live.cloudflare.com:778', streamId: `play${input.uid}`, passphrase: `${input.passphrase}p` },
    webRTC: { url: `${host}/${input.streamKey}/webRTC/publish` },
    webRTCPlayback: { url: `${host}/${input.uid}/webRTC/play` },
    playback: { hls: `${host}/${input.uid}/manifest/video.m3u8`, dash: `${host}/${input.uid}/manifest/video.mpd` },
    keysRotatedAt: null,
  };
}

function findLive(state: StreamState, uid: string): LiveInput {
  return state.liveInputs.find((input) => input.uid === uid) ?? fail(404, 10004, 'Live input not found');
}

const bodyOf = (req: FakeRequest) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;

/** The fields of a live input create / update, checked the way Cloudflare does. */
function liveFields(input: Record<string, unknown>, current?: LiveInput): Partial<LiveInput> {
  const fields: Partial<LiveInput> = {};
  if (input.meta !== undefined) {
    if (!input.meta || typeof input.meta !== 'object') fail(400, 10010, 'meta must be an object');
    fields.meta = clone(input.meta as Record<string, unknown>);
  }
  if (input.recording !== undefined) {
    const rec = (input.recording && typeof input.recording === 'object' ? input.recording : {}) as Record<string, unknown>;
    if (rec.mode !== undefined && !['off', 'automatic'].includes(String(rec.mode))) fail(400, 10011, 'recording.mode must be off or automatic');
    const base = current?.recording ?? { mode: 'off', requireSignedURLs: false, allowedOrigins: [], hideLiveViewerCount: false, timeoutSeconds: 0 };
    fields.recording = {
      mode: rec.mode !== undefined ? String(rec.mode) : base.mode,
      requireSignedURLs: typeof rec.requireSignedURLs === 'boolean' ? rec.requireSignedURLs : base.requireSignedURLs,
      allowedOrigins: Array.isArray(rec.allowedOrigins) ? rec.allowedOrigins.map(String) : base.allowedOrigins,
      hideLiveViewerCount: typeof rec.hideLiveViewerCount === 'boolean' ? rec.hideLiveViewerCount : base.hideLiveViewerCount,
      timeoutSeconds: typeof rec.timeoutSeconds === 'number' ? rec.timeoutSeconds : base.timeoutSeconds,
    };
  }
  if (input.deleteRecordingAfterDays !== undefined) {
    const days = input.deleteRecordingAfterDays;
    if (days !== null && (typeof days !== 'number' || days < 30)) fail(400, 10012, 'deleteRecordingAfterDays must be at least 30');
    fields.deleteRecordingAfterDays = days as number | null;
  }
  if (typeof input.enabled === 'boolean') fields.enabled = input.enabled;
  if (typeof input.preferLowLatency === 'boolean') fields.preferLowLatency = input.preferLowLatency;
  return fields;
}

function videoChanges(input: Record<string, unknown>): Partial<Video> {
  const fields: Partial<Video> = {};
  if (input.meta !== undefined) {
    if (!input.meta || typeof input.meta !== 'object' || Array.isArray(input.meta)) fail(400, 10005, 'meta must be an object');
    fields.meta = clone(input.meta as Record<string, unknown>);
  }
  if (input.requireSignedURLs !== undefined) {
    if (typeof input.requireSignedURLs !== 'boolean') fail(400, 10005, 'requireSignedURLs must be a boolean');
    fields.requireSignedURLs = input.requireSignedURLs;
  }
  if (input.allowedOrigins !== undefined) {
    if (!Array.isArray(input.allowedOrigins) || !input.allowedOrigins.every((origin) => typeof origin === 'string')) fail(400, 10005, 'allowedOrigins must list hostnames');
    fields.allowedOrigins = [...(input.allowedOrigins as string[])];
  }
  return fields;
}

function newVideo(state: StreamState, name: string | undefined, extra: Partial<Video>): Video {
  const created: Video = {
    uid: newId('stream-video'), meta: name ? { name } : {}, created: nowIso(), modified: nowIso(), uploaded: null, size: null, duration: -1,
    width: 1920, height: 1080, requireSignedURLs: false, allowedOrigins: [], liveInput: null, state: 'queued', pct: 0, error: null, advancing: true,
    uploadExpiry: null, maxDurationSeconds: null, ...extra,
  };
  state.videos.push(created);
  return created;
}

const metaName = (input: Record<string, unknown>) => {
  const meta = input.meta && typeof input.meta === 'object' ? (input.meta as Record<string, unknown>) : {};
  const name = typeof meta.name === 'string' ? meta.name : typeof input.name === 'string' ? input.name : undefined;
  return name || undefined;
};

export function registerStreamRoutes(): void {
  route('GET', '/accounts/:accountId/stream/storage-usage', (req) => {
    const state = entitled(req);
    const seconds = state.videos.filter((v) => v.state === 'ready').reduce((sum, v) => sum + Math.max(0, v.duration), 0);
    return { creator: null, totalStorageMinutes: Math.round(seconds / 60), totalStorageMinutesLimit: state.minutesLimit, videoCount: state.videos.length };
  });

  route('GET', '/accounts/:accountId/stream', (req) => {
    const state = entitled(req);
    const limit = req.query.has('limit') ? Number(req.query.get('limit')) : 1000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) fail(400, 10001, 'limit must be between 1 and 1000');
    const search = req.query.get('search')?.toLowerCase();
    const exact = req.query.get('video_name');
    const status = req.query.get('status');
    const before = req.query.get('before');
    if (before && Number.isNaN(Date.parse(before))) fail(400, 10002, 'before must be a date-time');
    const asc = req.query.get('asc') === 'true';
    for (const v of state.videos) advance(v);
    const matching = state.videos
      .filter((v) => !search || String(v.meta.name ?? '').toLowerCase().includes(search))
      .filter((v) => !exact || v.meta.name === exact)
      .filter((v) => !status || v.state === status)
      .sort((a, b) => (asc ? 1 : -1) * a.created.localeCompare(b.created));
    const after = before ? matching.filter((v) => (asc ? v.created > before : v.created < before)) : matching;
    const slice = after.slice(0, limit);
    const counts = req.query.get('include_counts') === 'true';
    const body: Record<string, unknown> = { success: true, errors: [], messages: [], result: slice.map((v) => apiVideo(state, v)) };
    if (counts) Object.assign(body, { total: matching.length, range: after.length });
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  });

  route('GET', '/accounts/:accountId/stream/:uid', (req) => {
    const state = entitled(req);
    const v = findVideo(state, req.params.uid!);
    advance(v);
    return apiVideo(state, v);
  });
  route('POST', '/accounts/:accountId/stream/:uid', (req) => {
    const state = entitled(req);
    const v = findVideo(state, req.params.uid!);
    Object.assign(v, videoChanges(bodyOf(req)), { modified: nowIso() });
    return apiVideo(state, v);
  });
  route('DELETE', '/accounts/:accountId/stream/:uid', (req) => {
    const state = entitled(req);
    const v = findVideo(state, req.params.uid!);
    state.videos.splice(state.videos.indexOf(v), 1);
    return raw('', 'text/plain');
  });

  route('POST', '/accounts/:accountId/stream/copy', (req) => {
    const state = entitled(req);
    const input = bodyOf(req);
    let source: URL;
    try {
      source = new URL(String(input.url ?? ''));
    } catch {
      return fail(400, 10010, 'url must be a valid URL');
    }
    if (!['http:', 'https:'].includes(source.protocol)) fail(400, 10010, 'url must use http or https');
    const changes = videoChanges(input);
    const name = metaName(input) ?? (decodeURIComponent(source.pathname.split('/').filter(Boolean).at(-1) ?? '') || undefined);
    const created = newVideo(state, name, {
      ...changes, meta: { ...(changes.meta ?? {}), ...(name ? { name } : {}) }, state: 'downloading', uploaded: nowIso(),
      size: Math.round(10_000_000 + rand(source.toString()) * 200_000_000),
      failsWith: source.hostname.endsWith('.invalid') ? { code: 'ERR_FETCH_ORIGIN_ERROR', text: `The origin ${source.hostname} could not be reached.` } : undefined,
    });
    return apiVideo(state, created);
  });

  route('POST', '/accounts/:accountId/stream/direct_upload', (req) => {
    const state = entitled(req);
    const input = bodyOf(req);
    const max = input.maxDurationSeconds;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 36_000) fail(400, 10006, 'maxDurationSeconds must be between 1 and 36000');
    const changes = videoChanges(input);
    const name = metaName(input);
    const created = newVideo(state, name, {
      ...changes, meta: { ...(changes.meta ?? {}), ...(name ? { name } : {}) }, state: 'pendingupload', advancing: false,
      uploadExpiry: new Date(Date.now() + 30 * 60_000).toISOString(), maxDurationSeconds: max,
    });
    const token = hex(`stream-upload:${newId('stream-upload')}`, 32);
    uploads.set(token, { accountId: req.account.id, uid: created.uid });
    const origin = (process.env.FLAREHUB_ORIGIN || 'http://localhost:3466').replace(/\/+$/, '');
    return { uid: created.uid, uploadURL: `${origin}${DEMO_STREAM_UPLOAD_PATH}${token}`, scheduledDeletion: null, watermark: null };
  });

  route('GET', '/accounts/:accountId/stream/live_inputs', (req) => {
    const state = entitled(req);
    const result: Record<string, unknown> = { liveInputs: state.liveInputs.map(apiLiveSummary) };
    if (req.query.get('include_counts') === 'true') Object.assign(result, { range: state.liveInputs.length, total: state.liveInputs.length });
    return result;
  });
  route('POST', '/accounts/:accountId/stream/live_inputs', (req) => {
    const state = entitled(req);
    const seed = newId('stream-live');
    const created: LiveInput = {
      ...liveInput(req.account, seed, 0), uid: seed, meta: {}, created: nowIso(), modified: nowIso(),
      recording: { mode: 'off', requireSignedURLs: false, allowedOrigins: [], hideLiveViewerCount: false, timeoutSeconds: 0 },
    };
    Object.assign(created, liveFields(bodyOf(req)));
    state.liveInputs.push(created);
    return apiLiveInput(state, created);
  });
  route('GET', '/accounts/:accountId/stream/live_inputs/:liveInputId', (req) => {
    const state = entitled(req);
    return apiLiveInput(state, findLive(state, req.params.liveInputId!));
  });
  route('PUT', '/accounts/:accountId/stream/live_inputs/:liveInputId', (req) => {
    const state = entitled(req);
    const current = findLive(state, req.params.liveInputId!);
    Object.assign(current, liveFields(bodyOf(req), current), { modified: nowIso() });
    return apiLiveInput(state, current);
  });
  route('DELETE', '/accounts/:accountId/stream/live_inputs/:liveInputId', (req) => {
    const state = entitled(req);
    const current = findLive(state, req.params.liveInputId!);
    state.liveInputs.splice(state.liveInputs.indexOf(current), 1);
    return raw('', 'text/plain');
  });

  route('GET', '/accounts/:accountId/stream/keys', (req) => entitled(req).keys.map((key) => ({ ...key })));
  route('POST', '/accounts/:accountId/stream/keys', (req) => {
    const state = entitled(req);
    const id = newId('stream-key');
    const created = { id, created: nowIso() };
    state.keys.push(created);
    const material = Buffer.from(hex(`stream-key-material:${id}`, 256)).toString('base64');
    const pem = Buffer.from(`-----BEGIN RSA PRIVATE KEY-----\n${material.match(/.{1,64}/g)!.join('\n')}\n-----END RSA PRIVATE KEY-----\n`).toString('base64');
    const jwk = Buffer.from(JSON.stringify({ kty: 'RSA', kid: id, alg: 'RS256', n: material.slice(0, 86), e: 'AQAB', d: material.slice(86, 172) })).toString('base64');
    return { ...created, pem, jwk };
  });
  route('DELETE', '/accounts/:accountId/stream/keys/:keyId', (req) => {
    const state = entitled(req);
    const index = state.keys.findIndex((key) => key.id === req.params.keyId);
    if (index < 0) notFound('Signing key');
    state.keys.splice(index, 1);
    return 'ok';
  });

  route('GET', '/accounts/:accountId/stream/watermarks', (req) => entitled(req).watermarks.map((mark) => ({ ...mark })));
  route('GET', '/accounts/:accountId/stream/watermarks/:uid', (req) => {
    const mark = entitled(req).watermarks.find((entry) => entry.uid === req.params.uid) ?? notFound('Watermark');
    return { ...mark };
  });
  route('POST', '/accounts/:accountId/stream/watermarks', async (req) => {
    const state = entitled(req);
    let input: Record<string, unknown>;
    let size = 0;
    let downloadedFrom: string | null = null;
    if (req.contentType.startsWith('multipart/form-data')) {
      const form = await req.formData();
      const file = form.get('file');
      if (!(file instanceof File) || !file.size) return fail(400, 10020, 'file is required');
      size = file.size;
      input = Object.fromEntries([...form.entries()].filter(([key]) => key !== 'file').map(([key, value]) => [key, key === 'name' || key === 'position' ? String(value) : Number(value)]));
    } else {
      input = bodyOf(req);
      if (typeof input.url !== 'string' || !/^https?:\/\//.test(input.url)) fail(400, 10021, 'url is required');
      if (new URL(input.url as string).hostname.endsWith('.invalid')) fail(400, 10022, 'The watermark image could not be downloaded');
      downloadedFrom = input.url as string;
      size = 12_000 + Math.round(rand(downloadedFrom) * 20_000);
    }
    for (const key of ['opacity', 'padding', 'scale'] as const) {
      if (input[key] !== undefined && (typeof input[key] !== 'number' || Number.isNaN(input[key]) || (input[key] as number) < 0 || (input[key] as number) > 1)) {
        fail(400, 10023, `${key} must be between 0 and 1`);
      }
    }
    if (input.position !== undefined && !POSITIONS.includes(String(input.position))) fail(400, 10024, 'Unknown position');
    const created: Watermark = {
      uid: newId('stream-watermark'), name: typeof input.name === 'string' ? input.name : '', created: nowIso(), downloadedFrom, width: 320, height: 120, size,
      opacity: (input.opacity as number | undefined) ?? 1, padding: (input.padding as number | undefined) ?? 0.05, scale: (input.scale as number | undefined) ?? 0.15,
      position: (input.position as string | undefined) ?? 'upperRight',
    };
    state.watermarks.push(created);
    return { ...created };
  });
  route('DELETE', '/accounts/:accountId/stream/watermarks/:uid', (req) => {
    const state = entitled(req);
    const index = state.watermarks.findIndex((mark) => mark.uid === req.params.uid);
    if (index < 0) notFound('Watermark');
    state.watermarks.splice(index, 1);
    return 'ok';
  });

  const webhookBody = (hook: NonNullable<StreamState['webhook']>) =>
    ({ notificationUrl: hook.notificationUrl, notification_url: hook.notificationUrl, modified: hook.modified, secret: hook.secret });
  route('GET', '/accounts/:accountId/stream/webhook', (req) => {
    const hook = entitled(req).webhook ?? notFound('Webhook');
    return webhookBody(hook);
  });
  route('PUT', '/accounts/:accountId/stream/webhook', (req) => {
    const state = entitled(req);
    const input = bodyOf(req);
    const url = String(input.notificationUrl ?? input.notification_url ?? '');
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) fail(400, 10030, 'notificationUrl must be a valid URL');
    state.webhook = { notificationUrl: url, modified: nowIso(), secret: hex(`stream-webhook:${newId('stream-webhook')}`, 64) };
    return webhookBody(state.webhook);
  });
  route('DELETE', '/accounts/:accountId/stream/webhook', (req) => {
    const state = entitled(req);
    if (!state.webhook) notFound('Webhook');
    state.webhook = null;
    return 'ok';
  });
}

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': '*' };

/**
 * The demo's stand-in for Stream's one-time upload URL: takes the browser's multipart upload, as Cloudflare's does,
 * and starts processing the video. Mounted by the demo server only (main.ts), never by the product.
 */
export async function answerDemoStreamUpload(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const token = new URL(request.url).pathname.slice(DEMO_STREAM_UPLOAD_PATH.length);
  const upload = uploads.get(token);
  const reply = (status: number, code: number, message: string) => {
    const body = status < 300 ? ok(null) : new Response(JSON.stringify({ success: false, errors: [{ code, message }], messages: [], result: null }));
    return new Response(body.body, { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  };
  if (request.method !== 'POST') return reply(405, 10040, 'Use POST');
  const account = upload && accountById(upload.accountId);
  const target = account && stateOf(account).videos.find((v) => v.uid === upload.uid);
  if (!upload || !target || target.state !== 'pendingupload') return reply(404, 10041, 'This upload URL is not valid or was already used');
  if (target.uploadExpiry && Date.parse(target.uploadExpiry) < Date.now()) return reply(410, 10042, 'This upload URL has expired');
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_DIRECT_UPLOAD_BYTES + 64 * 1024) return reply(413, 10043, 'Basic uploads are limited to 200 MB; use a tus upload');
  const form = await request.formData().catch(() => null);
  const file = form?.get('file');
  if (!(file instanceof File) || !file.size) return reply(400, 10044, 'Send the video as the "file" field of a multipart form');
  uploads.delete(token);
  Object.assign(target, {
    state: 'queued', advancing: true, size: file.size, uploaded: nowIso(), modified: nowIso(), uploadExpiry: null,
    meta: target.meta.name ? target.meta : { ...target.meta, name: file.name || 'Uploaded video' },
  });
  return reply(200, 0, '');
}
