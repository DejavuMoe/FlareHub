import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { demoHarness } from './harness';

// R2 usage, Sippy and multipart uploads against the demo's fake Cloudflare. Northwind (account token) has three
// buckets, Sippy on northwind-assets (from AWS) and an interrupted upload in northwind-backups; Kite Labs is connected
// with a Global API Key, which has no S3 credentials: it uploads in parts with a dedicated R2 token created on request.
// The fake's state is shared across test files: what this file changes (Sippy on northwind-logs, objects it uploads,
// the part-size limit, Kite's bucket and tokens) is put back in afterAll.
const h = await demoHarness('r2-ops');
const { accountByKey } = await import('../demo/data');
const { fakeS3Limits, fakeMultipartUploads } = await import('../demo/fake-r2-extras');
const { r2Of } = await import('../demo/fake-storage');
const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/r2-ops`;
const B = `${base(nw.id)}/buckets`;

const owner = await h.owner('northwind', 'aurora', 'kite');
// R2 writes need platform:write, which an account admin has and an operator does not.
const operator = await h.user('admin', { account: nw.id });
const viewer = await h.user('viewer', { account: nw.id });
const defaultMinPart = fakeS3Limits.minPartBytes;
const KITE_BUCKET = 'kite-harness-uploads';
const KITE_NEW_TOKEN = { name: 'FlareHub R2 uploads — Kite Labs', permission: 'Workers R2 Storage Bucket Item Write' };
const uploadedKeys: string[] = [];

afterAll(async () => {
  fakeS3Limits.minPartBytes = defaultMinPart;
  await owner.del(`${B}/northwind-logs/sippy`);
  for (const key of uploadedKeys) r2Of(nw).get('northwind-logs')?.objects.delete(key);
  for (const upload of fakeMultipartUploads(nw).filter((u) => u.key.startsWith('harness/'))) {
    await owner.del(`${B}/${upload.bucket}/uploads/${encodeURIComponent(upload.uploadId)}?key=${encodeURIComponent(upload.key)}`);
  }
  r2Of(kite).delete(KITE_BUCKET);
  for (const token of (await owner.get(`/api/accounts/${kite.id}/api-tokens/user`)).body.tokens ?? []) {
    if (token.name.startsWith('FlareHub R2 uploads')) await owner.del(`/api/accounts/${kite.id}/api-tokens/user/${token.id}`);
  }
  h.cleanup();
});

/** A raw request (binary body) as `client`; the harness client JSON-encodes bodies. */
async function raw(client: InstanceType<typeof h.Client>, method: string, path: string, body: Uint8Array, headers: Record<string, string> = {}) {
  const cookies = (client as unknown as { cookies: Map<string, string> }).cookies;
  const res = await h.app.request(`http://localhost:3456${path}`, {
    method, body: body as unknown as BodyInit, headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), 'content-length': String(body.byteLength), ...headers },
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // binary download
  }
  return { status: res.status, body: parsed, bytes: new TextEncoder().encode(text) };
}

const partUrl = (bucket: string, uploadId: string, n: number, key: string) =>
  `${B}/${bucket}/uploads/${encodeURIComponent(uploadId)}/parts/${n}?key=${encodeURIComponent(key)}`;
const bytes = (length: number, seed: number) => Uint8Array.from({ length }, (_, i) => (i * 7 + seed) & 0xff);

describe('R2 usage', () => {
  test('reports storage per class, operations per class and per bucket, month to date', async () => {
    expect((await h.anonymous().get(`${base(nw.id)}/usage`)).status).toBe(401);
    const res = await viewer.get(`${base(nw.id)}/usage`);
    expect(res.status).toBe(200);
    const usage = res.body;
    expect(usage.freeTier).toEqual({ storageBytes: 10 * 2 ** 30, classAOperations: 1_000_000, classBOperations: 10_000_000 });
    expect(new Date(usage.period.since).getUTCDate()).toBe(1);
    expect(usage.storageError).toBeNull();
    expect(usage.analyticsError).toBeNull();
    // Standard: assets + logs; Infrequent Access: backups, with the interrupted upload's 24 MiB under `uploaded`.
    expect(usage.storage.standard.published.payloadBytes).toBeGreaterThan(7_400_000_000);
    expect(usage.storage.infrequentAccess.published.payloadBytes).toBeGreaterThan(38_000_000_000);
    expect(usage.storage.infrequentAccess.uploaded).toMatchObject({ objects: 1, payloadBytes: 24 * 1024 * 1024 });
    const ops = usage.operations;
    expect(ops.classA).toBeGreaterThan(0);
    expect(ops.classB).toBeGreaterThan(ops.classA);
    expect(ops.byAction.find((row: any) => row.action === 'GetObject')).toMatchObject({ operationClass: 'classB' });
    expect(ops.byAction.find((row: any) => row.action === 'DeleteObject')).toMatchObject({ operationClass: 'free' });
    expect(usage.buckets.map((b: any) => b.bucketName)).toEqual(['northwind-backups', 'northwind-assets', 'northwind-logs']);
    const assets = usage.buckets.find((b: any) => b.bucketName === 'northwind-assets');
    expect(assets.classB).toBeGreaterThan(assets.classA);
    expect(assets.objects).toBeGreaterThan(14_200);
    expect(usage.buckets.find((b: any) => b.bucketName === 'northwind-backups').uploads).toBe(1);
    const graphql = h.calls.filter((call) => call.path === '/graphql').at(-1)!;
    expect(graphql.body.variables).toMatchObject({ accountTag: nw.id, since: usage.period.since });
    expect(graphql.body.query).toContain('r2OperationsAdaptiveGroups');
    // An account-scoped viewer reads no other account.
    expect((await viewer.get(`${base(aurora.id)}/usage`)).status).toBe(404);
  });

  test('each source fails on its own', async () => {
    const restore = h.override('POST', /^\/graphql$/, () => new Response(JSON.stringify({ data: null, errors: [{ message: 'not authorized for that account' }] }), { headers: { 'Content-Type': 'application/json' } }));
    const noAnalytics = (await viewer.get(`${base(nw.id)}/usage`)).body;
    restore();
    expect(noAnalytics.analyticsError).toContain('not authorized');
    expect(noAnalytics.operations).toBeNull();
    expect(noAnalytics.storage.standard.published.objects).toBeGreaterThan(0);

    h.override('GET', /\/r2\/metrics$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const noMetrics = (await viewer.get(`${base(nw.id)}/usage`)).body;
    expect(noMetrics.storage).toBeNull();
    expect(noMetrics.storageError).toContain('Authentication error');
    expect(noMetrics.operations.classB).toBeGreaterThan(0);
  });
});

describe('Sippy', () => {
  const tokenSecret = createHash('sha256').update(nw.credential.secret).digest('hex');

  test('reads the migration status without credentials', async () => {
    const res = await viewer.get(`${B}/northwind-assets/sippy`);
    expect(res.status).toBe(200);
    expect(res.body.sippy).toEqual({
      enabled: true,
      source: { provider: 'aws', bucket: 'northwind-legacy-assets', region: 'us-east-1', bucketUrl: null, container: null },
      destination: { provider: 'r2', account: nw.id, bucket: 'northwind-assets', accessKeyId: nw.credential.tokenId },
    });
    expect((await viewer.get(`${B}/northwind-logs/sippy`)).body.sippy).toEqual({ enabled: false, source: null, destination: null });
    expect((await viewer.get(`${B}/no-such-bucket/sippy`)).status).toBe(404);
  });

  test('validates before Cloudflare sees anything; viewers cannot enable', async () => {
    const before = h.writes('/sippy').length;
    const aws = { provider: 'aws', bucket: 'legacy-logs', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
    expect((await viewer.put(`${B}/northwind-logs/sippy`, { source: aws, destination: { mode: 'flarehub' } })).status).toBe(403);
    const bad = await operator.put(`${B}/northwind-logs/sippy`, {
      source: { ...aws, region: 'Frankfurt', bucket: 'a..b', secretAccessKey: ' ' }, destination: { mode: 'keys', accessKeyId: 'nope', secretAccessKey: 'x' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining([
      'source.region', 'source.bucket', 'source.secretAccessKey', 'destination.accessKeyId', 'destination.secretAccessKey',
    ]));
    const gcs = await operator.put(`${B}/northwind-logs/sippy`, { source: { provider: 'gcs', bucket: 'UPPER', clientEmail: 'x', privateKey: 'k' }, destination: { mode: 'flarehub' } });
    expect(gcs.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['source.bucket', 'source.clientEmail', 'source.privateKey']));
    expect((await operator.put(`${B}/northwind-logs/sippy`, { source: aws, destination: { mode: 'flarehub' }, extra: 1 })).status).toBe(400);
    expect(h.writes('/sippy')).toHaveLength(before);
  });

  test('enables from GCS with the FlareHub token, keeping the source key out of answers and the audit log', async () => {
    const privateKey = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7harness\n-----END PRIVATE KEY-----\n';
    const res = await operator.put(`${B}/northwind-logs/sippy`, {
      source: { provider: 'gcs', bucket: 'northwind-old-logs', clientEmail: 'sippy@northwind.iam.gserviceaccount.com', privateKey },
      destination: { mode: 'flarehub' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.sippy).toMatchObject({ enabled: true, source: { provider: 'gcs', bucket: 'northwind-old-logs', region: null } });
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE KEY');
    expect(h.writes('/sippy').at(-1)).toMatchObject({
      method: 'PUT',
      body: {
        source: { provider: 'gcs', bucket: 'northwind-old-logs', clientEmail: 'sippy@northwind.iam.gserviceaccount.com', privateKey: privateKey.trim() },
        destination: { provider: 'r2', accessKeyId: nw.credential.tokenId, secretAccessKey: tokenSecret },
      },
    });
    const audit = h.audits('r2.sippy.enable').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
    expect(audit.summary).toContain('GCS bucket northwind-old-logs');
    expect(audit.summary).not.toContain('PRIVATE');
    expect(audit.summary).not.toContain(tokenSecret);
  });

  test('a source Cloudflare cannot read is refused, and the secret stays out of the error', async () => {
    const secretAccessKey = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const res = await operator.put(`${B}/northwind-logs/sippy`, {
      source: { provider: 'aws', bucket: 'private-archive', region: 'eu-west-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey },
      destination: { mode: 'keys', accessKeyId: 'a'.repeat(32), secretAccessKey: 'b'.repeat(64) },
    });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('could not list the source bucket');
    expect(JSON.stringify(res.body)).not.toContain(secretAccessKey);
    const audit = h.audits('r2.sippy.enable').at(-1)!;
    expect(audit.status).toBe('error');
    expect(audit.summary).toContain('R2 access key aaaa');
    expect(audit.summary).not.toContain(secretAccessKey);
  });

  test('disables', async () => {
    expect((await viewer.del(`${B}/northwind-logs/sippy`)).status).toBe(403);
    const res = await operator.del(`${B}/northwind-logs/sippy`);
    expect(res.status).toBe(200);
    expect(res.body.sippy.enabled).toBe(false);
    expect(h.audits('r2.sippy.disable').at(-1)).toMatchObject({ status: 'ok' });
    expect((await viewer.get(`${B}/northwind-logs/sippy`)).body.sippy.enabled).toBe(false);
  });
});

describe('multipart uploads', () => {
  test('API tokens sign S3 requests; a Global API Key needs its upload token first', async () => {
    expect((await viewer.get(`${base(nw.id)}/multipart`)).body).toEqual({ available: true, reason: null, via: 'credential', uploadToken: null, newUploadToken: null });
    expect((await owner.get(`${base(kite.id)}/multipart`)).body).toEqual({ available: false, reason: 'global_key_needs_token', via: null, uploadToken: null, newUploadToken: KITE_NEW_TOKEN });
    const refused = await owner.post(`${base(kite.id)}/buckets/any-bucket/uploads`, { key: 'big.bin', size: 50 * 1024 * 1024 });
    expect(refused.status).toBe(422);
    expect(refused.body.reason).toBe('global_key_needs_token');
  });

  test('lists the uploads that were never finished', async () => {
    const res = await viewer.get(`${B}/northwind-backups/uploads`);
    expect(res.status).toBe(200);
    expect(res.body.uploads).toEqual([expect.objectContaining({ key: 'weekly/2026-W48-full.tar.zst', storageClass: 'STANDARD_IA' })]);
    expect(res.body.truncated).toBe(false);
    expect((await viewer.get(`${B}/northwind-logs/uploads`)).body.uploads).toEqual([]);
  });

  test('validates before R2 is called', async () => {
    const before = h.calls.length;
    expect((await viewer.post(`${B}/northwind-logs/uploads`, { key: 'harness/x.bin', size: 100 })).status).toBe(403);
    const bad = await operator.post(`${B}/northwind-logs/uploads`, { key: 'harness/../x.bin', size: 0, storageClass: 'Glacier' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['key', 'size', 'storageClass']));
    expect((await operator.post(`${B}/northwind-logs/uploads/abc/complete`, { key: 'harness/x.bin', parts: [{ partNumber: 2, etag: '"a"' }, { partNumber: 1, etag: '"b"' }] })).status).toBe(400);
    expect((await raw(operator, 'PUT', partUrl('northwind-logs', 'abc', 0, 'harness/x.bin'), bytes(8, 1))).status).toBe(400);
    expect((await raw(operator, 'PUT', partUrl('northwind-logs', 'abc', 1, 'harness/x.bin'), bytes(8, 1), { 'content-length': String(65 * 1024 * 1024) })).status).toBe(422);
    expect((await raw(viewer, 'PUT', partUrl('northwind-logs', 'abc', 1, 'harness/x.bin'), bytes(8, 1))).status).toBe(403);
    // Validation needs no upstream call; only the token id lookup may have happened.
    expect(h.calls.slice(before).filter((call) => call.path !== `/accounts/${nw.id}/tokens/verify`)).toEqual([]);
  });

  test('uploads parts in parallel, completes, and the object reads back byte for byte', async () => {
    fakeS3Limits.minPartBytes = 16;
    const key = 'harness/video #1 (cut).bin';
    const created = await operator.post(`${B}/northwind-logs/uploads`, { key, size: 47, contentType: 'video/mp4', storageClass: 'InfrequentAccess' });
    expect(created.status).toBe(201);
    const { uploadId } = created.body.upload;
    expect(created.body.upload.key).toBe(key);
    expect(h.audits('r2.multipart.create').at(-1)!.summary).toContain(`'${key}'`);
    // The S3 request was signed with the token id and the fake verified the signature.
    expect(h.calls.find((call) => call.search === '?uploads=')).toMatchObject({ method: 'POST', path: '/northwind-logs/harness/video%20%231%20%28cut%29.bin' });

    const chunks = [bytes(20, 1), bytes(20, 2), bytes(7, 3)];
    const parts = await Promise.all(chunks.map((chunk, i) => raw(operator, 'PUT', partUrl('northwind-logs', uploadId, i + 1, key), chunk)));
    expect(parts.map((p) => p.status)).toEqual([200, 200, 200]);
    expect(parts[0]!.body.part).toMatchObject({ partNumber: 1, size: 20, etag: `"${createHash('md5').update(chunks[0]!).digest('hex')}"` });
    expect(h.audits('r2.multipart.part')).toEqual([]);

    const listed = (await viewer.get(`${B}/northwind-logs/uploads?prefix=harness/`)).body.uploads;
    expect(listed.map((u: any) => u.uploadId)).toEqual([uploadId]);

    const done = await operator.post(`${B}/northwind-logs/uploads/${encodeURIComponent(uploadId)}/complete`, {
      key, parts: parts.map((p) => ({ partNumber: p.body.part.partNumber, etag: p.body.part.etag })),
    });
    expect(done.status).toBe(200);
    expect(done.body.completed).toMatchObject({ key, parts: 3 });
    expect(done.body.completed.etag).toMatch(/^"[0-9a-f]{32}-3"$/);
    uploadedKeys.push(key);
    expect(h.audits('r2.multipart.complete').at(-1)).toMatchObject({ status: 'ok' });

    const object = (await viewer.get(`/api/accounts/${nw.id}/r2/northwind-logs/objects?prefix=harness/`)).body.objects[0];
    expect(object).toMatchObject({ key, size: 47, storageClass: 'InfrequentAccess', httpMetadata: { contentType: 'video/mp4' } });
    const download = await h.app.request(`http://localhost:3456/api/accounts/${nw.id}/r2/northwind-logs/raw/${encodeURIComponent(key)}`, {
      headers: { cookie: [...(viewer as unknown as { cookies: Map<string, string> }).cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(Uint8Array.from([...chunks[0]!, ...chunks[1]!, ...chunks[2]!]));
    expect((await viewer.get(`${B}/northwind-logs/uploads?prefix=harness/`)).body.uploads).toEqual([]);
  });

  test("R2's rules come back as the user's mistakes: small parts, wrong ETags, unknown uploads", async () => {
    fakeS3Limits.minPartBytes = defaultMinPart;
    const key = 'harness/too-small.bin';
    const { uploadId } = (await operator.post(`${B}/northwind-logs/uploads`, { key, size: 30 })).body.upload;
    const one = await raw(operator, 'PUT', partUrl('northwind-logs', uploadId, 1, key), bytes(20, 4));
    const two = await raw(operator, 'PUT', partUrl('northwind-logs', uploadId, 2, key), bytes(10, 5));
    const complete = (etag: string) => operator.post(`${B}/northwind-logs/uploads/${encodeURIComponent(uploadId)}/complete`, {
      key, parts: [{ partNumber: 1, etag }, { partNumber: 2, etag: two.body.part.etag }],
    });
    const wrongTag = await complete('"0123"');
    expect(wrongTag.status).toBe(400);
    expect(wrongTag.body.s3Code).toBe('InvalidPart');
    const small = await complete(one.body.part.etag);
    expect(small.status).toBe(400);
    expect(small.body.s3Code).toBe('EntityTooSmall');
    expect(h.audits('r2.multipart.complete').at(-1)).toMatchObject({ status: 'error' });

    expect((await raw(operator, 'PUT', partUrl('northwind-logs', 'no-such-upload', 1, key), bytes(4, 1))).status).toBe(404);

    expect((await viewer.del(`${B}/northwind-logs/uploads/${encodeURIComponent(uploadId)}?key=${encodeURIComponent(key)}`)).status).toBe(403);
    const aborted = await operator.del(`${B}/northwind-logs/uploads/${encodeURIComponent(uploadId)}?key=${encodeURIComponent(key)}`);
    expect(aborted.body).toEqual({ key, aborted: true, alreadyGone: false });
    // Aborting again (a retry after a lost answer, another tab) is not an error.
    const again = await operator.del(`${B}/northwind-logs/uploads/${encodeURIComponent(uploadId)}?key=${encodeURIComponent(key)}`);
    expect(again.body).toEqual({ key, aborted: true, alreadyGone: true });
    expect(h.audits('r2.multipart.abort').filter((row) => row.status === 'ok')).toHaveLength(2);
  });
});

describe('the dedicated R2 upload token of a Global-API-Key account', () => {
  const K = base(kite.id);
  const KB = `${K}/buckets/${KITE_BUCKET}`;
  const kitePart = (uploadId: string, n: number, key: string) =>
    `${KB}/uploads/${encodeURIComponent(uploadId)}/parts/${n}?key=${encodeURIComponent(key)}`;
  const tokensAtCloudflare = async () => (await owner.get(`/api/accounts/${kite.id}/api-tokens/user`)).body.tokens as Array<{ id: string; name: string; policies: any[] }>;
  const stored = () => h.database.sqlite
    .query<{ id: string; cf_account_id: string; token_id: string; encrypted_value: string; rejected_at: number | null }, []>(
      'SELECT id, cf_account_id, token_id, encrypted_value, rejected_at FROM r2_upload_tokens',
    ).all();
  let kiteAdmin: InstanceType<typeof h.Client>;

  /** Starts, sends and completes a two-part upload as `client`; returns the completion's reply. */
  async function uploadInParts(client: InstanceType<typeof h.Client>, key: string) {
    fakeS3Limits.minPartBytes = 16;
    const created = await client.post(`${KB}/uploads`, { key, size: 40 });
    if (created.status !== 201) return created;
    const { uploadId } = created.body.upload;
    const parts = [];
    for (const [i, chunk] of [bytes(24, 7), bytes(16, 8)].entries()) parts.push((await raw(client, 'PUT', kitePart(uploadId, i + 1, key), chunk)).body.part);
    return client.post(`${KB}/uploads/${encodeURIComponent(uploadId)}/complete`, { key, parts: parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })) });
  }

  test('creating or removing it is credential administration', async () => {
    // An account-scoped admin may upload (platform:write) but not manage credentials, which is global-only.
    kiteAdmin = await h.user('admin', { account: kite.id });
    const before = h.writes('/user/tokens').length;
    expect((await kiteAdmin.post(`${K}/upload-token`)).status).toBe(403);
    expect((await kiteAdmin.del(`${K}/upload-token`)).status).toBe(403);
    expect((await viewer.post(`${base(nw.id)}/upload-token`)).status).toBe(403);
    expect(h.writes('/user/tokens')).toHaveLength(before);
    // An account reached with an API token signs with that token and needs none.
    const notNeeded = await owner.post(`${base(nw.id)}/upload-token`);
    expect(notNeeded.status).toBe(409);
    expect(notNeeded.body.code).toBe('not_global_key');
    expect((await owner.del(`${K}/upload-token`)).status).toBe(404);
  });

  test('is created with one R2 permission on this account, audited, its value encrypted at rest', async () => {
    const res = await owner.post(`${K}/upload-token`);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.uploadToken).toEqual({
      name: 'FlareHub R2 uploads — Kite Labs', permission: 'Workers R2 Storage Bucket Item Write',
      createdAt: expect.any(Number), createdBy: expect.any(String), rejectedAt: null, rejection: null,
    });
    const call = h.writes('/user/tokens').at(-1)!;
    expect(call).toMatchObject({ method: 'POST', path: '/user/tokens' });
    expect(call.body).toEqual({
      name: 'FlareHub R2 uploads — Kite Labs',
      policies: [{
        effect: 'allow',
        permission_groups: [{ id: '2efd5506f9c8494dacb1fa10a3e7d5b6' }],
        resources: { [`com.cloudflare.api.account.${kite.id}`]: { 'com.cloudflare.edge.r2.bucket.*': '*' } },
      }],
    });
    expect(h.audits('r2.upload_token.create').at(-1)).toMatchObject({
      status: 'ok', targetScope: `account:${kite.id}`,
      summary: expect.stringContaining('Workers R2 Storage Bucket Item Write on every R2 bucket of Kite Labs'),
    });

    const [row] = stored();
    expect(row).toMatchObject({ cf_account_id: kite.id, rejected_at: null });
    expect(row!.encrypted_value).toStartWith('enc:v1:');
    const { decryptSecret } = await import('../crypto/vault');
    const { r2UploadTokenAad } = await import('../db/schema');
    const value = decryptSecret(row!.encrypted_value, r2UploadTokenAad(row!.id, kite.id, row!.token_id));
    expect(value).toStartWith('cfut_');
    // The ciphertext is bound to its row: moved to another row or account it does not decrypt.
    expect(() => decryptSecret(row!.encrypted_value, r2UploadTokenAad('other-row', kite.id, row!.token_id))).toThrow();
    expect(() => decryptSecret(row!.encrypted_value, r2UploadTokenAad(row!.id, nw.id, row!.token_id))).toThrow();
    // Neither the value nor the token id (the S3 access key id) reaches the browser.
    const support = await viewer.get(`${K}/multipart`);
    expect(support.status).toBe(404); // a Northwind viewer cannot see Kite at all
    const kiteSupport = (await kiteAdmin.get(`${K}/multipart`)).body;
    expect(kiteSupport).toMatchObject({ available: true, reason: null, via: 'upload_token', uploadToken: { name: 'FlareHub R2 uploads — Kite Labs' } });
    for (const body of [res.body, kiteSupport]) {
      expect(JSON.stringify(body)).not.toContain(value);
      expect(JSON.stringify(body)).not.toContain(row!.token_id);
    }
    // At Cloudflare it is a user token like any other.
    expect((await tokensAtCloudflare()).find((token) => token.id === row!.token_id)?.name).toBe('FlareHub R2 uploads — Kite Labs');

    const twice = await owner.post(`${K}/upload-token`);
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('upload_token_exists');
  });

  test('signs multipart uploads, and only those', async () => {
    expect((await owner.post(`/api/accounts/${kite.id}/r2`, { name: KITE_BUCKET })).status).toBe(201);
    const key = 'harness/kite-big.bin';
    const done = await uploadInParts(kiteAdmin, key);
    expect(done.status).toBe(200);
    expect(done.body.completed).toMatchObject({ key, parts: 2 });
    const object = r2Of(kite).get(KITE_BUCKET)!.objects.get(key)!;
    expect(object.size).toBe(40);
    expect(h.audits('r2.multipart.complete').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${kite.id}` });
    expect((await kiteAdmin.get(`${KB}/uploads`)).body.uploads).toEqual([]);
    // Uploading needs platform:write as before; a viewer of Kite cannot.
    const kiteViewer = await h.user('viewer', { account: kite.id });
    expect((await kiteViewer.post(`${KB}/uploads`, { key, size: 40 })).status).toBe(403);
    // Sippy keeps refusing FlareHub's own credentials on a Global API Key: the token serves uploads only.
    const sippy = await owner.put(`${KB}/sippy`, {
      source: { provider: 'aws', bucket: 'legacy', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      destination: { mode: 'flarehub' },
    });
    expect(sippy.status).toBe(422);
    expect(sippy.body.reason).toBe('global_key');
  });

  test('an S3 refusal while the token still works is a permission problem, not a dead token', async () => {
    h.override('POST', new RegExp(`^/${KITE_BUCKET}/`), () => new Response(
      '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>',
      { status: 403, headers: { 'Content-Type': 'application/xml' } },
    ), { once: true });
    const res = await kiteAdmin.post(`${KB}/uploads`, { key: 'harness/denied.bin', size: 40 });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain("FlareHub's R2 upload token 'FlareHub R2 uploads — Kite Labs' needs Workers R2 Storage Bucket Item Write");
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: '/user/tokens/verify' });
    expect(stored()[0]!.rejected_at).toBeNull();
  });

  test('a token rolled at Cloudflare is caught, explained, and replaced on request', async () => {
    const [before] = stored();
    expect((await owner.post(`/api/accounts/${kite.id}/api-tokens/user/${before!.token_id}/roll`)).status).toBe(200);
    const refused = await uploadInParts(kiteAdmin, 'harness/after-roll.bin');
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'r2_upload_token_rejected', reason: 'upload_token_rejected', s3Code: 'SignatureDoesNotMatch' });
    expect(refused.body.error).toContain('Someone who manages credentials can create a new one');
    const support = (await kiteAdmin.get(`${K}/multipart`)).body;
    expect(support).toMatchObject({ available: false, reason: 'upload_token_rejected', via: null, uploadToken: { rejectedAt: expect.any(Number), rejection: 'refused' } });
    // From now on uploads stop before R2 is asked.
    const calls = h.calls.length;
    expect((await kiteAdmin.post(`${KB}/uploads`, { key: 'harness/x.bin', size: 40 })).status).toBe(409);
    expect(h.calls.length).toBe(calls);

    const replaced = await owner.post(`${K}/upload-token`);
    expect(replaced.status).toBe(201);
    expect(replaced.body.uploadToken.rejectedAt).toBeNull();
    expect(h.writes(`/user/tokens/${before!.token_id}`).at(-1)?.method).toBe('DELETE');
    expect(h.audits('r2.upload_token.replace').at(-1)).toMatchObject({ status: 'ok', summary: expect.stringContaining('Replaced the rejected R2 upload token') });
    const rows = stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_id).not.toBe(before!.token_id);
    expect((await tokensAtCloudflare()).some((token) => token.id === before!.token_id)).toBe(false);
    expect((await uploadInParts(kiteAdmin, 'harness/after-replace.bin')).status).toBe(200);
  });

  test('a token deleted at Cloudflare is caught the same way', async () => {
    const [row] = stored();
    expect((await owner.del(`/api/accounts/${kite.id}/api-tokens/user/${row!.token_id}`)).status).toBe(204);
    const refused = await kiteAdmin.post(`${KB}/uploads`, { key: 'harness/after-delete.bin', size: 40 });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'r2_upload_token_rejected', s3Code: 'InvalidAccessKeyId' });
    expect(refused.body.error).toContain('deleted, disabled or rolled at Cloudflare');
  });

  test('removing it deletes it at Cloudflare and makes parts unavailable again', async () => {
    expect((await owner.post(`${K}/upload-token`)).status).toBe(201);
    const [row] = stored();
    const removed = await owner.del(`${K}/upload-token`);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ removed: true, alreadyGone: false });
    expect(h.writes(`/user/tokens/${row!.token_id}`).at(-1)?.method).toBe('DELETE');
    expect((await tokensAtCloudflare()).some((token) => token.id === row!.token_id)).toBe(false);
    expect(stored()).toEqual([]);
    expect(h.audits('r2.upload_token.delete').at(-1)).toMatchObject({ status: 'ok', summary: expect.stringContaining('deleted it at Cloudflare') });
    expect((await kiteAdmin.get(`${K}/multipart`)).body).toEqual({ available: false, reason: 'global_key_needs_token', via: null, uploadToken: null, newUploadToken: KITE_NEW_TOKEN });
    expect((await owner.del(`${K}/upload-token`)).status).toBe(404);

    // One already deleted at Cloudflare is simply forgotten.
    expect((await owner.post(`${K}/upload-token`)).status).toBe(201);
    const [again] = stored();
    await owner.del(`/api/accounts/${kite.id}/api-tokens/user/${again!.token_id}`);
    expect((await owner.del(`${K}/upload-token`)).body).toEqual({ removed: true, alreadyGone: true });
    expect(stored()).toEqual([]);
  });
});
