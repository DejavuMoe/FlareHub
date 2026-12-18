import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare Stream against the demo's fake Cloudflare: Northwind (6 videos in mixed states, 2 live inputs, a
// signing key, a watermark and a webhook), Aurora (a few of each) and Kite (no Stream subscription).
const h = await demoHarness('stream');
const { accountByKey } = await import('../demo/data');
const { answerDemoStreamUpload } = await import('../demo/fake-stream');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/stream`;
const nw = base(northwind.id);

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created = { videos: [] as string[], liveInputs: [] as string[], keys: [] as string[], watermarks: [] as string[] };
const ORIGINAL_WEBHOOK = 'https://hooks.northwind.example/stream';

afterAll(async () => {
  for (const uid of created.videos) await owner.del(`${nw}/videos/${uid}`);
  for (const uid of created.liveInputs) await owner.del(`${nw}/live-inputs/${uid}`);
  for (const id of created.keys) await owner.del(`${nw}/keys/${id}`);
  for (const uid of created.watermarks) await owner.del(`${nw}/watermarks/${uid}`);
  await owner.put(`${nw}/webhook`, { notificationUrl: ORIGINAL_WEBHOOK });
  h.cleanup();
});

const videos = async (query = '') => (await viewer.get(`${nw}/videos${query}`)).body.videos as any[];
const byName = async (name: string) => (await videos()).find((video) => video.name === name);

describe('Cloudflare Stream', () => {
  test('reads usage, or says the account has no Stream subscription', async () => {
    expect((await h.anonymous().get(nw)).status).toBe(401);
    const res = await viewer.get(nw);
    expect(res.body).toMatchObject({ available: true, usage: { videoCount: 6, minutesLimit: 10_000 } });
    const refused = await owner.get(base(kite.id));
    expect(refused.body).toEqual({
      available: false, notSubscribed: true,
      message: '10002: Authorization Failure: The authentication credentials are not authorized to perform the request. Verify the credentials and try again.; 10002: Cloudflare Stream not enabled',
    });
    expect((await owner.get(`${base(kite.id)}/live-inputs`)).status).toBe(502);
    // The same code without the "not enabled" note is a credential problem, not a missing subscription.
    const restore = h.override('GET', /\/stream\/storage-usage$/, () => h.cfError(403, 10002, 'Authorization Failure'));
    const denied = await owner.get(base(northwind.id));
    restore();
    expect(denied.body).toEqual({ available: false, message: '10002: Authorization Failure' });
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('a video being encoded becomes ready over a few reads', async () => {
    let tour = await byName('Warehouse tour 2026');
    expect(tour.state).toBe('inprogress');
    const first = tour.pctComplete;
    tour = await byName('Warehouse tour 2026');
    expect(tour.pctComplete).toBeGreaterThan(first);
    for (let i = 0; i < 8 && tour.state !== 'ready'; i++) tour = await byName('Warehouse tour 2026');
    expect(tour).toMatchObject({ state: 'ready', readyToStream: true });
    expect(tour.duration).toBeGreaterThan(0);
  });

  test('lists videos newest first with their state, thumbnail and player', async () => {
    const res = await viewer.get(`${nw}/videos`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(6);
    expect(res.body.cursor).toBeNull();
    expect(h.calls.at(-1)!.search).toContain('limit=50');
    const list = res.body.videos as any[];
    expect(list.map((video) => video.name)).toEqual([
      'Customer story: Harbor Café', 'Warehouse tour 2026', 'Spring collection lookbook', 'Holiday promo (vertical)', 'Barista training: milk steaming', 'Product launch livestream',
    ]);
    const error = list.find((video) => video.state === 'error');
    expect(error.errorReason).toContain('maximum duration');
    const ready = list[2];
    expect(ready).toMatchObject({ state: 'ready', readyToStream: true, duration: 94, width: 1920, height: 1080 });
    expect(ready.thumbnail).toStartWith('data:image/svg+xml;base64,');
    expect(ready.iframe).toMatch(new RegExp(`^https://customer-[0-9a-f]{16}\\.cloudflarestream\\.com/${ready.uid}/iframe$`));
    expect(ready.hls).toEndWith('/manifest/video.m3u8');
    // Search is Stream's own partial match on the name.
    expect((await videos('?q=barista')).map((video) => video.name)).toEqual(['Barista training: milk steaming']);
    expect(h.calls.at(-1)!.search).toContain('search=barista');
    expect((await viewer.get(`${nw}/videos?before=yesterday`)).status).toBe(400);
  });

  test('edits a video, checked before Cloudflare sees it', async () => {
    const barista = await byName('Barista training: milk steaming');
    const url = `${nw}/videos/${barista.uid}`;
    const before = h.writes(`/stream/${barista.uid}`).length;
    expect((await viewer.patch(url, { name: 'x' })).status).toBe(403);
    const bad = await admin.patch(url, { allowedOrigins: ['not a host'] });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0]).toMatchObject({ path: 'allowedOrigins.0', params: { key: 'hostname' } });
    expect((await admin.patch(url, {})).status).toBe(400);
    expect(h.writes(`/stream/${barista.uid}`)).toHaveLength(before);

    const res = await admin.patch(url, { name: 'Barista training: steaming milk', requireSignedURLs: false, allowedOrigins: ['Shop.Northwind.example'] });
    expect(res.status).toBe(200);
    expect(res.body.video).toMatchObject({ name: 'Barista training: steaming milk', requireSignedURLs: false, allowedOrigins: ['shop.northwind.example'] });
    expect(h.writes(`/stream/${barista.uid}`).at(-1)).toMatchObject({
      method: 'POST', body: { meta: { name: 'Barista training: steaming milk' }, requireSignedURLs: false, allowedOrigins: ['shop.northwind.example'] },
    });
    expect(h.audits('stream.video.update').at(-1)!.summary).toContain('signed URLs no longer required');
    await admin.patch(url, { name: barista.name, requireSignedURLs: true, allowedOrigins: barista.allowedOrigins });
    expect((await admin.patch(`${nw}/videos/missing`, { name: 'x' })).status).toBe(404);
  });

  test('uploads from a URL and through a one-time direct upload URL', async () => {
    expect((await admin.post(`${nw}/videos/copy`, { url: 'not a url' })).status).toBe(400);
    expect((await viewer.post(`${nw}/videos/copy`, { url: 'https://cdn.northwind.example/a.mp4' })).status).toBe(403);
    const copied = await admin.post(`${nw}/videos/copy`, { url: 'https://cdn.northwind.example/media/teaser.mp4', name: 'Teaser' });
    expect(copied.status).toBe(201);
    expect(copied.body.video).toMatchObject({ name: 'Teaser', state: 'downloading' });
    created.videos.push(copied.body.video.uid);
    expect(h.writes('/stream/copy').at(-1)).toMatchObject({ body: { url: 'https://cdn.northwind.example/media/teaser.mp4', meta: { name: 'Teaser' } } });
    expect(h.audits('stream.video.copy').at(-1)).toMatchObject({ status: 'ok' });

    expect((await admin.post(`${nw}/videos/direct-upload`, { maxDurationSeconds: 0 })).status).toBe(400);
    const direct = await admin.post(`${nw}/videos/direct-upload`, { name: 'Unboxing', maxDurationSeconds: 600 });
    expect(direct.status).toBe(201);
    expect(direct.headers.get('cache-control')).toBe('no-store');
    expect(direct.body.uploadUrl).toContain('/api/__demo/stream-upload/');
    created.videos.push(direct.body.uid);
    expect(h.audits('stream.video.direct_upload').at(-1)!.summary).not.toContain(direct.body.uploadUrl.split('/').at(-1));
    expect((await admin.get(`${nw}/videos/${direct.body.uid}`)).body.video.state).toBe('pendingupload');

    // The browser's part: the file goes to the upload URL itself, once.
    const form = new FormData();
    form.append('file', new File([new Uint8Array(2048)], 'unboxing.mp4', { type: 'video/mp4' }));
    expect((await answerDemoStreamUpload(new Request(direct.body.uploadUrl, { method: 'POST', body: form }))).status).toBe(200);
    expect((await answerDemoStreamUpload(new Request(direct.body.uploadUrl, { method: 'POST', body: form }))).status).toBe(404);
    const uploaded = (await admin.get(`${nw}/videos/${direct.body.uid}`)).body.video;
    expect(uploaded).toMatchObject({ name: 'Unboxing', size: 2048 });
    expect(['queued', 'inprogress']).toContain(uploaded.state);
  });

  test('deletes a video', async () => {
    const uid = created.videos.pop()!;
    expect((await viewer.del(`${nw}/videos/${uid}`)).status).toBe(403);
    expect((await admin.del(`${nw}/videos/${uid}`)).status).toBe(204);
    expect(h.audits('stream.video.delete').at(-1)!.summary).toContain('Unboxing');
    expect((await admin.del(`${nw}/videos/${uid}`)).status).toBe(404);
  });

  test('live inputs: never with their keys, which an audited reveal shows', async () => {
    const list = await viewer.get(`${nw}/live-inputs`);
    expect(list.body.liveInputs.map((input: any) => input.name)).toEqual(['Trade show booth', 'Weekly roastery stream']);
    const weekly = list.body.liveInputs[1];
    const detail = await viewer.get(`${nw}/live-inputs/${weekly.uid}`);
    expect(detail.body.liveInput).toMatchObject({ name: 'Weekly roastery stream', status: 'connected', recordingMode: 'automatic', deleteRecordingAfterDays: 90 });
    expect(detail.body.liveInput.rtmpsUrl).toBe('rtmps://live.cloudflare.com:443/live/');
    expect(JSON.stringify(detail.body)).not.toMatch(/streamKey|passphrase|webRTC\/publish/);

    expect((await viewer.post(`${nw}/live-inputs/${weekly.uid}/keys`)).status).toBe(403);
    const keys = await admin.post(`${nw}/live-inputs/${weekly.uid}/keys`);
    expect(keys.status).toBe(200);
    expect(keys.headers.get('cache-control')).toBe('no-store');
    expect(keys.body.rtmps.streamKey).toMatch(/^[0-9a-f]{32}k[0-9a-f]{32}$/);
    expect(keys.body.srt.passphrase).toMatch(/^[0-9a-f]{32}$/);
    expect(keys.body.webRtc.url).toEndWith('/webRTC/publish');
    const audit = h.audits('stream.live_input.reveal').at(-1)!;
    expect(audit.status).toBe('ok');
    expect(audit.summary).not.toContain(keys.body.rtmps.streamKey);
  });

  test('creates, edits and deletes a live input', async () => {
    const before = h.writes('/live_inputs').length;
    const bad = await admin.post(`${nw}/live-inputs`, { name: '', recordingMode: 'always', deleteRecordingAfterDays: 7 });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'recordingMode', 'deleteRecordingAfterDays']));
    expect(h.writes('/live_inputs')).toHaveLength(before);

    const res = await admin.post(`${nw}/live-inputs`, { name: 'Pop-up event', recordingMode: 'automatic', deleteRecordingAfterDays: 30 });
    expect(res.status).toBe(201);
    expect(res.body.liveInput).toMatchObject({ name: 'Pop-up event', recordingMode: 'automatic', deleteRecordingAfterDays: 30 });
    expect(JSON.stringify(res.body)).not.toContain('streamKey');
    const uid = res.body.liveInput.uid;
    created.liveInputs.push(uid);
    expect(h.writes('/live_inputs').at(-1)).toMatchObject({ body: { meta: { name: 'Pop-up event' }, recording: { mode: 'automatic' }, deleteRecordingAfterDays: 30 } });

    const edited = await admin.put(`${nw}/live-inputs/${uid}`, { name: 'Pop-up event (Saturday)', recordingMode: 'off', deleteRecordingAfterDays: null });
    expect(edited.body.liveInput).toMatchObject({ name: 'Pop-up event (Saturday)', recordingMode: 'off', deleteRecordingAfterDays: null });
    expect(h.writes('/live_inputs').at(-1)).toMatchObject({ method: 'PUT', body: { recording: { mode: 'off', timeoutSeconds: 0 }, enabled: true } });
    expect(h.audits('stream.live_input.update').at(-1)!.summary).toContain('recording off');

    expect((await viewer.del(`${nw}/live-inputs/${uid}`)).status).toBe(403);
    expect((await admin.del(`${nw}/live-inputs/${uid}`)).status).toBe(204);
    created.liveInputs.pop();
    expect((await admin.get(`${nw}/live-inputs/${uid}`)).status).toBe(404);
  });

  test('signing keys: the private key once, never in the list', async () => {
    const list = await viewer.get(`${nw}/keys`);
    expect(list.body.keys).toHaveLength(1);
    expect((await viewer.post(`${nw}/keys`)).status).toBe(403);
    const res = await admin.post(`${nw}/keys`);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.pem.length).toBeGreaterThan(100);
    expect(res.body.jwk.length).toBeGreaterThan(50);
    created.keys.push(res.body.key.id);
    const after = await viewer.get(`${nw}/keys`);
    expect(after.body.keys).toHaveLength(2);
    expect(JSON.stringify(after.body)).not.toMatch(/pem|jwk/);
    expect(h.audits('stream.key.create').at(-1)!.summary).not.toContain(res.body.pem);
    expect((await admin.del(`${nw}/keys/${res.body.key.id}`)).status).toBe(204);
    created.keys.pop();
    expect(h.audits('stream.key.delete').at(-1)!.summary).toContain('stop working');
    expect((await admin.del(`${nw}/keys/${res.body.key.id}`)).status).toBe(404);
  });

  test('watermark profiles from a URL or a file', async () => {
    expect((await viewer.get(`${nw}/watermarks`)).body.watermarks.map((mark: any) => mark.name)).toEqual(['Northwind logo']);
    expect((await admin.post(`${nw}/watermarks`, { name: 'x', url: 'https://a.example/x.png', opacity: 2 })).status).toBe(400);
    expect((await admin.post(`${nw}/watermarks`, { name: 'x' })).status).toBe(400);
    const res = await admin.post(`${nw}/watermarks`, { name: 'Sale badge', url: 'https://assets.northwind.example/sale.png', position: 'upperLeft', opacity: 0.5 });
    expect(res.status).toBe(201);
    expect(res.body.watermark).toMatchObject({ name: 'Sale badge', position: 'upperLeft', opacity: 0.5, downloadedFrom: 'https://assets.northwind.example/sale.png' });
    created.watermarks.push(res.body.watermark.uid);

    const form = new FormData();
    form.append('file', new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'badge.svg', { type: 'image/svg+xml' }));
    form.append('name', 'Badge file');
    form.append('scale', '0.2');
    const body = await new Response(form).text();
    const headers = { 'content-type': `multipart/form-data; boundary=${body.slice(2, body.indexOf('\r\n'))}`, 'content-length': String(Buffer.byteLength(body)) };
    const uploaded = await admin.request('POST', `${nw}/watermarks`, body, headers);
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.watermark).toMatchObject({ name: 'Badge file', scale: 0.2, position: 'upperRight' });
    created.watermarks.push(uploaded.body.watermark.uid);
    expect(h.audits('stream.watermark.create').at(-1)!.summary).toContain('file badge.svg');

    for (const uid of [...created.watermarks]) expect((await admin.del(`${nw}/watermarks/${uid}`)).status).toBe(204);
    created.watermarks.length = 0;
  });

  test('webhook: the URL is shown, the secret only once after it is set', async () => {
    const shown = await viewer.get(`${nw}/webhook`);
    expect(shown.body.webhook).toMatchObject({ notificationUrl: ORIGINAL_WEBHOOK });
    expect(JSON.stringify(shown.body)).not.toContain('secret');
    expect((await admin.put(`${nw}/webhook`, { notificationUrl: 'http://hooks.northwind.example/x' })).status).toBe(400);
    expect((await viewer.put(`${nw}/webhook`, { notificationUrl: 'https://hooks.northwind.example/v2' })).status).toBe(403);
    const set = await admin.put(`${nw}/webhook`, { notificationUrl: 'https://hooks.northwind.example/v2' });
    expect(set.status).toBe(200);
    expect(set.headers.get('cache-control')).toBe('no-store');
    expect(set.body.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(h.audits('stream.webhook.set').at(-1)!.summary).not.toContain(set.body.secret);
    expect(JSON.stringify((await viewer.get(`${nw}/webhook`)).body)).not.toContain(set.body.secret);
    expect((await admin.del(`${nw}/webhook`)).status).toBe(204);
    expect((await viewer.get(`${nw}/webhook`)).body.webhook).toBeNull();
  });
});
