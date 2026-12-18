import type { VerifyContext } from './verify-lib';

/**
 * Cloudflare Images and Stream, part of the hub self-check: Kite Labs has neither subscription and is told so;
 * every other account reads both without a secret in sight, and on Northwind every write path runs once: an image
 * uploaded as a file and from a URL, signed, previewed and deleted; a variant and a signing key created, edited,
 * revealed and deleted; a video copied, a direct upload filled, a video edited and deleted; a live input created,
 * edited, its keys revealed and deleted; a Stream signing key, a watermark and the webhook set and removed.
 */
export async function verifyMedia(ctx: VerifyContext): Promise<void> {
  for (const account of ctx.accounts) {
    const im = `/api/accounts/${account.cfAccountId}/images`;
    const st = `/api/accounts/${account.cfAccountId}/stream`;
    const images = await ctx.get(im);
    const stream = await ctx.get(st);
    if (account.name === 'Kite Labs') {
      ctx.check(images?.available === false && images.notSubscribed === true && stream?.available === false && stream.notSubscribed === true,
        'Kite Labs is told it has no Images or Stream subscription', JSON.stringify({ images, stream }).slice(0, 200));
      continue;
    }
    ctx.check(images?.available === true && images.stats?.allowed > 0, `${account.name}: Images usage`, JSON.stringify(images).slice(0, 160));
    ctx.check(stream?.available === true && stream.usage?.videoCount > 0, `${account.name}: Stream usage`, JSON.stringify(stream).slice(0, 160));
    const page = await ctx.get(`${im}/images`);
    const keys = await ctx.get(`${im}/keys`);
    ctx.check(Array.isArray(page?.images) && page.images.length > 0 && Array.isArray(keys?.keys) && !JSON.stringify(keys).includes('value'),
      `${account.name}: images and signing key names, without values`, JSON.stringify(keys).slice(0, 160));
    const videos = await ctx.get(`${st}/videos`);
    const inputs = await ctx.get(`${st}/live-inputs`);
    ctx.check(Array.isArray(videos?.videos) && videos.videos.length > 0 && Array.isArray(inputs?.liveInputs), `${account.name}: Stream videos and live inputs`, JSON.stringify(videos).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;

    // Images: previews, uploads, signed URLs, variants and signing keys.
    const first = page.images[0];
    const preview = await ctx.request('GET', `${im}/images/${first.id}/preview`);
    ctx.check(preview.status === 200 && preview.headers.get('content-type')?.startsWith('image/'), 'an image preview streams through FlareHub', `${preview.status}`);
    const form = new FormData();
    form.append('file', new File(['<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'], 'verify.svg', { type: 'image/svg+xml' }));
    const uploaded = (await ctx.send('POST', `${im}/images`, undefined, { rawBody: form, expect: 201 }))?.image;
    ctx.check(uploaded?.filename === 'verify.svg', 'an image file is uploaded', JSON.stringify(uploaded).slice(0, 160));
    await ctx.send('POST', `${im}/images/url`, { url: 'ftp://nope.example/a.png' }, { expect: 400 });
    const fetched = (await ctx.send('POST', `${im}/images/url`, { url: 'https://cdn.northwind.example/verify.png' }, { expect: 201 }))?.image;
    for (const image of [uploaded, fetched]) {
      if (!image?.id) continue;
      const signed = (await ctx.send('PATCH', `${im}/images/${image.id}`, { requireSignedURLs: true }))?.image;
      ctx.check(signed?.requireSignedURLs === true, 'an image requires signed URLs', JSON.stringify(signed).slice(0, 160));
      await ctx.send('DELETE', `${im}/images/${image.id}`, undefined, { expect: 204 });
    }
    await ctx.send('POST', `${im}/variants`, { id: 'bad-id', fit: 'cover', width: 10, height: 10, metadata: 'none' }, { expect: 400 });
    const variant = (await ctx.send('POST', `${im}/variants`, { id: 'verify', fit: 'cover', width: 64, height: 64, metadata: 'none' }, { expect: 201 }))?.variant;
    if (variant?.id) {
      const edited = (await ctx.send('PATCH', `${im}/variants/verify`, { fit: 'pad', width: 64, height: 32, metadata: 'keep', neverRequireSignedURLs: true }))?.variant;
      ctx.check(edited?.fit === 'pad' && edited.neverRequireSignedURLs === true, 'an image variant is edited', JSON.stringify(edited).slice(0, 160));
      await ctx.send('DELETE', `${im}/variants/verify`, undefined, { expect: 204 });
    }
    const key = await ctx.send('POST', `${im}/keys`, { name: 'verify' }, { expect: 201 });
    const revealed = key?.value && await ctx.send('POST', `${im}/keys/verify/reveal`);
    ctx.check(key?.value && revealed?.value === key.value, 'an image signing key is shown once and revealed again', '');
    if (key?.value) await ctx.send('DELETE', `${im}/keys/verify`, undefined, { expect: 204 });

    // Stream: videos, uploads, live inputs, keys, watermarks and the webhook.
    const copied = (await ctx.send('POST', `${st}/videos/copy`, { url: 'https://cdn.northwind.example/verify.mp4', name: 'verify copy' }, { expect: 201 }))?.video;
    ctx.check(copied?.state === 'downloading', 'a video is copied from a URL', JSON.stringify(copied).slice(0, 160));
    const direct = await ctx.send('POST', `${st}/videos/direct-upload`, { name: 'verify upload', maxDurationSeconds: 60 }, { expect: 201 });
    if (direct?.uploadUrl) {
      const file = new FormData();
      file.append('file', new File([new Uint8Array(1024)], 'verify.mp4', { type: 'video/mp4' }));
      const sent = await ctx.request('POST', new URL(direct.uploadUrl).pathname, undefined, { rawBody: file });
      const filled = (await ctx.get(`${st}/videos/${direct.uid}`))?.video;
      ctx.check(sent.status === 200 && filled?.size === 1024, 'a direct upload URL takes the file once', `${sent.status} ${JSON.stringify(filled).slice(0, 120)}`);
    }
    for (const video of [copied, direct]) {
      if (!video?.uid) continue;
      await ctx.send('PATCH', `${st}/videos/${video.uid}`, { allowedOrigins: ['not a host'] }, { expect: 400 });
      const edited = (await ctx.send('PATCH', `${st}/videos/${video.uid}`, { name: 'verify edited', requireSignedURLs: true, allowedOrigins: ['northwind.example'] }))?.video;
      ctx.check(edited?.name === 'verify edited' && edited.requireSignedURLs === true, 'a video is edited', JSON.stringify(edited).slice(0, 160));
      await ctx.send('DELETE', `${st}/videos/${video.uid}`, undefined, { expect: 204 });
    }
    const input = (await ctx.send('POST', `${st}/live-inputs`, { name: 'verify live', recordingMode: 'automatic' }, { expect: 201 }))?.liveInput;
    if (input?.uid) {
      ctx.check(!JSON.stringify(input).includes('streamKey'), 'a live input is created without its stream key', '');
      await ctx.send('PUT', `${st}/live-inputs/${input.uid}`, { name: 'verify live', recordingMode: 'off', deleteRecordingAfterDays: 7 }, { expect: 400 });
      const edited = (await ctx.send('PUT', `${st}/live-inputs/${input.uid}`, { name: 'verify live 2', recordingMode: 'off' }))?.liveInput;
      ctx.check(edited?.recordingMode === 'off', 'a live input is edited', JSON.stringify(edited).slice(0, 160));
      const secrets = await ctx.send('POST', `${st}/live-inputs/${input.uid}/keys`);
      ctx.check(secrets?.rtmps?.streamKey && secrets.srt?.passphrase, 'a live input reveals its keys', '');
      await ctx.send('DELETE', `${st}/live-inputs/${input.uid}`, undefined, { expect: 204 });
    }
    const signing = await ctx.send('POST', `${st}/keys`, undefined, { expect: 201 });
    ctx.check(signing?.pem && signing.key?.id, 'a Stream signing key is created with its private key', '');
    if (signing?.key?.id) await ctx.send('DELETE', `${st}/keys/${signing.key.id}`, undefined, { expect: 204 });
    const mark = (await ctx.send('POST', `${st}/watermarks`, { name: 'verify', url: 'https://assets.northwind.example/verify.png', position: 'center' }, { expect: 201 }))?.watermark;
    ctx.check(mark?.position === 'center', 'a watermark profile is created', JSON.stringify(mark).slice(0, 160));
    if (mark?.uid) await ctx.send('DELETE', `${st}/watermarks/${mark.uid}`, undefined, { expect: 204 });
    const hook = (await ctx.get(`${st}/webhook`))?.webhook;
    const set = await ctx.send('PUT', `${st}/webhook`, { notificationUrl: 'https://hooks.northwind.example/verify' });
    ctx.check(set?.secret && !JSON.stringify(await ctx.get(`${st}/webhook`)).includes(set.secret), 'the Stream webhook secret is shown once', '');
    await ctx.send('DELETE', `${st}/webhook`, undefined, { expect: 204 });
    if (hook?.notificationUrl) await ctx.send('PUT', `${st}/webhook`, { notificationUrl: hook.notificationUrl });
  }
}
