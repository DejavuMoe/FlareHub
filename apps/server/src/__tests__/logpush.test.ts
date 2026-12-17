import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Logpush against the demo's fake Cloudflare: Northwind's main zone (Enterprise) pushes HTTP requests to R2 and
// firewall events to Datadog (failing), the Northwind account pushes its audit log to S3; northwind-shop.example
// (Business) has no Logpush but does have Instant Logs; Kite Labs has no Enterprise zone, so only Workers trace
// events can be pushed from its account.
const h = await demoHarness('logpush');
const { accountByKey, zoneByName } = await import('../demo/data');
const { demoOwnershipToken, demoInstantLogsConnector, openInstantLogSessions, resetDemoLogpush } = await import('../demo/fake-logpush');
const { setInstantLogsConnector, normalizeInstantLog, instantLogsFilter } = await import('../services/logpush');
setInstantLogsConnector(demoInstantLogsConnector);
const { hex } = await import('../demo/util');

const northwind = accountByKey('northwind');
const kite = accountByKey('kite');
const zone = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const cdn = zoneByName('northwind-cdn.example');
const zoneBase = `/api/zones/${zone.id}/logpush`;
const accountBase = (id: string) => `/api/accounts/${id}/logpush`;

const owner = await h.owner('northwind', 'kite');
const zoneAdmin = await h.user('admin', { zone: zone.id });
const accountAdmin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { zone: zone.id });
const viewer = await h.user('viewer', { zone: zone.id });

afterAll(() => {
  setInstantLogsConnector(null);
  resetDemoLogpush('zone', zone.id);
  resetDemoLogpush('account', northwind.id);
  resetDemoLogpush('account', kite.id);
  h.cleanup();
});

const R2_SECRET = hex('lp-r2-secret', 64);
const DD_KEY = hex('lp-dd-key', 32);
const SECRET = 'q7Zr0secretAccessKeyValue9x';
const r2 = (path: string) => `r2://verify-logs/${path}/{DATE}?account-id=${northwind.id}&access-key-id=AKIAVERIFY0001&secret-access-key=${SECRET}`;
const FIELDS = ['ClientIP', 'ClientRequestHost', 'EdgeResponseStatus', 'RayID'];

/** Reads SSE frames until `until` says stop (or the stream ends), then hangs up. */
async function readEvents(client: typeof owner, path: string, until: (events: Array<{ event: string; data: any }>) => boolean) {
  const abort = new AbortController();
  const response = await client.open(path, abort.signal);
  const events: Array<{ event: string; data: any }> = [];
  if (response.status !== 200) return { status: response.status, events, body: await response.json() };
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (!until(events)) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const event = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      events.push({ event, data: data ? JSON.parse(data) : null });
    }
  }
  abort.abort();
  await reader.cancel().catch(() => undefined);
  return { status: response.status, events, headers: response.headers };
}

describe('Logpush jobs', () => {
  test('lists zone jobs with redacted destinations, batch settings and failures', async () => {
    expect((await h.anonymous().get(zoneBase)).status).toBe(401);
    const res = await viewer.get(zoneBase);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    const [http, firewall] = res.body.jobs;
    expect(http).toMatchObject({
      id: 400101, name: 'http-requests-r2', dataset: 'http_requests', enabled: true, destinationType: 'r2', outputType: 'ndjson', timestampFormat: 'rfc3339',
      maxUploadIntervalSeconds: 30, fields: expect.arrayContaining(['ClientIP', 'RayID']), lastError: null,
    });
    expect(http.destination).toBe(`r2://northwind-logs/http/{DATE}?account-id=${zone.accountId}&access-key-id=REDACTED&secret-access-key=REDACTED`);
    expect(firewall).toMatchObject({ destinationType: 'datadog', errorMessage: expect.stringContaining('403 Forbidden'), lastError: expect.any(String) });
    expect(firewall.destination).toContain('header_DD-API-KEY=REDACTED');
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(R2_SECRET);
    expect(text).not.toContain(DD_KEY);
    expect(text).not.toContain('destination_conf');
    // The detail is redacted the same way.
    expect(JSON.stringify((await viewer.get(`${zoneBase}/jobs/400101`)).body)).not.toContain(R2_SECRET);
    expect((await viewer.get(`${zoneBase}/jobs/1`)).status).toBe(404);
    expect((await viewer.get(`${zoneBase}/jobs/abc`)).status).toBe(400);
  });

  test('a zone below Enterprise reads as unavailable with the reason; account jobs list per account', async () => {
    const shopJobs = await owner.get(`/api/zones/${shop.id}/logpush`);
    expect(shopJobs.body).toMatchObject({ available: false, jobs: [], reason: expect.stringContaining('Enterprise') });
    const account = await accountAdmin.get(accountBase(northwind.id));
    expect(account.body.jobs).toHaveLength(1);
    expect(account.body.jobs[0]).toMatchObject({ dataset: 'audit_logs', destinationType: 's3', destination: 's3://northwind-audit/cloudflare/{DATE}?region=eu-west-1&sse=AES256' });
    expect((await owner.get(accountBase(kite.id))).body).toMatchObject({ available: true, jobs: [] });
    expect((await viewer.get(accountBase(northwind.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('dataset fields come from Cloudflare; a dataset of the other scope is refused first', async () => {
    const fields = await viewer.get(`${zoneBase}/datasets/http_requests/fields`);
    expect(fields.body.fields).toEqual(expect.arrayContaining([{ name: 'ClientIP', description: 'IP address of the client.' }]));
    const calls = h.calls.length;
    const wrong = await viewer.get(`${zoneBase}/datasets/audit_logs/fields`);
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('dataset_scope');
    expect(h.calls).toHaveLength(calls);
    expect((await owner.get(`${accountBase(northwind.id)}/datasets/audit_logs/fields`)).body.fields.length).toBeGreaterThan(5);
  });

  test('writes need zone:manage on the zone and credential:manage for accounts', async () => {
    const job = { dataset: 'http_requests', destination: r2('rbac'), fields: FIELDS };
    expect((await viewer.post(`${zoneBase}/jobs`, job)).status).toBe(403);
    expect((await operator.post(`${zoneBase}/jobs`, job)).status).toBe(403);
    expect((await operator.post(`${zoneBase}/destination/check`, { destination: r2('rbac') })).status).toBe(403);
    expect((await operator.put(`${zoneBase}/jobs/400101`, { enabled: false })).status).toBe(403);
    expect((await accountAdmin.post(`${accountBase(northwind.id)}/jobs`, { ...job, dataset: 'audit_logs' })).status).toBe(403);
    expect((await accountAdmin.del(`${accountBase(northwind.id)}/jobs/400201`)).status).toBe(403);
    expect(h.writes('/logpush/jobs')).toHaveLength(0);
  });

  test('validates a job before Cloudflare sees it', async () => {
    const before = h.writes('/logpush').length;
    const bad = await zoneAdmin.post(`${zoneBase}/jobs`, {
      dataset: 'http_requests', destination: 'ftp://logs.example.com', fields: [], filter: '{nope', maxUploadBytes: 1000, maxUploadIntervalSeconds: 10, name: 'bad name!',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['destination', 'fields', 'filter', 'maxUploadBytes', 'maxUploadIntervalSeconds', 'name']));
    expect((await zoneAdmin.post(`${zoneBase}/jobs`, { dataset: 'http_requests', destination: r2('x'), fields: FIELDS, surprise: 1 })).status).toBe(400);
    const wrongScope = await zoneAdmin.post(`${zoneBase}/jobs`, { dataset: 'audit_logs', destination: r2('x'), fields: FIELDS });
    expect(wrongScope.body.code).toBe('dataset_scope');
    expect(h.writes('/logpush')).toHaveLength(before);
  });

  test('checks a destination and whether it needs an ownership challenge', async () => {
    const missingKeys = await zoneAdmin.post(`${zoneBase}/destination/check`, { destination: 'r2://bucket/path?account-id=abc' });
    expect(missingKeys.body).toMatchObject({ valid: false, ownershipRequired: false, exists: false, message: expect.stringContaining('access-key-id') });
    const s3 = await zoneAdmin.post(`${zoneBase}/destination/check`, { destination: 's3://bucket/logs?region=us-east-1' });
    expect(s3.body).toMatchObject({ valid: true, ownershipRequired: true });
  });

  let createdId = 0;

  test('creates a job behind an ownership challenge, never echoing or auditing the destination secrets', async () => {
    const destination = 'gs://northwind-verify/http/{DATE}';
    const job = { dataset: 'http_requests', destination, fields: FIELDS, name: 'verify-gcs', outputType: 'csv', timestampFormat: 'unix', sampleRate: 0.5, maxUploadRecords: 5000 };
    const unproven = await zoneAdmin.post(`${zoneBase}/jobs`, job);
    expect(unproven.status).toBe(502);
    expect(unproven.body.error).toContain('ownership_challenge');

    const challenge = await zoneAdmin.post(`${zoneBase}/ownership`, { destination });
    expect(challenge.body).toMatchObject({ valid: true, filename: expect.stringMatching(/^ownership-challenge-/) });
    expect(h.audits('logpush.ownership.request').at(-1)).toMatchObject({ status: 'ok', summary: expect.stringContaining('gs://northwind-verify') });
    expect((await zoneAdmin.post(`${zoneBase}/ownership/validate`, { destination, challenge: 'wrong-token' })).body.valid).toBe(false);
    const token = demoOwnershipToken(destination);
    expect((await zoneAdmin.post(`${zoneBase}/ownership/validate`, { destination, challenge: token })).body.valid).toBe(true);

    const res = await zoneAdmin.post(`${zoneBase}/jobs`, { ...job, ownershipChallenge: token });
    expect(res.status).toBe(201);
    createdId = res.body.job.id;
    expect(res.body.job).toMatchObject({ name: 'verify-gcs', enabled: true, destinationType: 'gcs', fields: FIELDS, outputType: 'csv', sampleRate: 0.5, maxUploadRecords: 5000 });
    expect(h.writes('/logpush/jobs').at(-1)).toMatchObject({
      method: 'POST', body: {
        dataset: 'http_requests', destination_conf: destination, ownership_challenge: token, enabled: true, name: 'verify-gcs', max_upload_records: 5000,
        output_options: { field_names: FIELDS, output_type: 'csv', timestamp_format: 'unix', sample_rate: 0.5 },
      },
    });

    // A destination with credentials: they reach Cloudflare and nothing else.
    const keyed = await zoneAdmin.post(`${zoneBase}/jobs`, { dataset: 'firewall_events', destination: r2('fw'), fields: ['Action', 'ClientIP', 'RayID'] });
    expect(keyed.status).toBe(201);
    expect(JSON.stringify(keyed.body)).not.toContain(SECRET);
    expect(keyed.body.job.destination).toContain('secret-access-key=REDACTED');
    expect(h.writes('/logpush/jobs').at(-1)!.body.destination_conf).toContain(SECRET);
    const audit = h.audits('logpush.job.create').at(-1)!;
    expect(audit.summary).toContain('firewall_events → r2://verify-logs/fw/{DATE}');
    expect(audit.summary).not.toContain(SECRET);
    expect((await zoneAdmin.del(`${zoneBase}/jobs/${keyed.body.job.id}`)).status).toBe(204);
  });

  test("Cloudflare's errors are passed on with the destination's secrets scrubbed", async () => {
    h.override('POST', /\/logpush\/jobs$/, (call) => h.cfError(400, 1003, `Could not write to ${call.body.destination_conf}`), { once: true });
    const res = await zoneAdmin.post(`${zoneBase}/jobs`, { dataset: 'http_requests', destination: r2('scrub'), fields: FIELDS });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('Could not write to r2://verify-logs/scrub');
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    const audit = h.audits('logpush.job.create').at(-1)!;
    expect(audit.status).toBe('error');
    expect(audit.summary).not.toContain(SECRET);
    // Unknown fields are Cloudflare's to refuse.
    const unknown = await zoneAdmin.post(`${zoneBase}/jobs`, { dataset: 'http_requests', destination: r2('u'), fields: ['NoSuchField'] });
    expect(unknown.body.error).toContain('NoSuchField');
  });

  test('edits and toggles a job, keeping the stored destination', async () => {
    const off = await zoneAdmin.put(`${zoneBase}/jobs/400101`, { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.job.enabled).toBe(false);
    const put = h.writes('/logpush/jobs/400101').at(-1)!;
    expect(put.method).toBe('PUT');
    expect(put.body.destination_conf).toContain(R2_SECRET);
    expect(put.body).toMatchObject({ enabled: false, name: 'http-requests-r2', output_options: { output_type: 'ndjson', timestamp_format: 'rfc3339' } });
    expect(h.audits('logpush.job.update').at(-1)!.summary).toBe('Logpush job http-requests-r2 (http_requests): disabled');
    expect((await zoneAdmin.put(`${zoneBase}/jobs/400101`, { enabled: true })).body.job.enabled).toBe(true);

    const edited = await zoneAdmin.put(`${zoneBase}/jobs/${createdId}`, { fields: ['ClientIP', 'RayID'], filter: '{"where":{"key":"EdgeResponseStatus","operator":"geq","value":500}}', maxUploadIntervalSeconds: 60 });
    expect(edited.body.job).toMatchObject({ fields: ['ClientIP', 'RayID'], maxUploadIntervalSeconds: 60, outputType: 'csv', filter: expect.stringContaining('geq') });
    expect(h.audits('logpush.job.update').at(-1)!.summary).toContain('2 fields; filter changed; batch limits');
    expect((await zoneAdmin.put(`${zoneBase}/jobs/${createdId}`, {})).status).toBe(400);
  });

  test('deletes a job', async () => {
    expect((await viewer.del(`${zoneBase}/jobs/${createdId}`)).status).toBe(403);
    expect((await zoneAdmin.del(`${zoneBase}/jobs/${createdId}`)).status).toBe(204);
    expect(h.audits('logpush.job.delete').at(-1)).toMatchObject({ status: 'ok', summary: expect.stringContaining('verify-gcs') });
    expect((await zoneAdmin.del(`${zoneBase}/jobs/${createdId}`)).status).toBe(404);
    expect((await viewer.get(zoneBase)).body.jobs).toHaveLength(2);
  });

  test('an account without an Enterprise zone may push only Workers trace events', async () => {
    const refused = await owner.post(`${accountBase(kite.id)}/jobs`, { dataset: 'audit_logs', destination: r2('kite'), fields: ['ActionType', 'When'] });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('Enterprise');
    const traces = await owner.post(`${accountBase(kite.id)}/jobs`, { dataset: 'workers_trace_events', destination: r2('kite'), fields: ['ScriptName', 'Outcome'], enabled: false });
    expect(traces.status).toBe(201);
    expect(h.audits('logpush.job.create').at(-1)).toMatchObject({ targetScope: `account:${kite.id}`, status: 'ok' });
    expect((await owner.del(`${accountBase(kite.id)}/jobs/${traces.body.job.id}`)).status).toBe(204);
  });
});

describe('Instant Logs', () => {
  test('streams requests over SSE and ends the session when the viewer leaves', async () => {
    const result = await readEvents(zoneAdmin, `${zoneBase}/instant-logs/stream?sample=1`, (events) => events.filter((e) => e.event === 'log').length >= 2);
    expect(result.status).toBe(200);
    expect(result.headers?.get('content-type')).toContain('text/event-stream');
    expect(result.events[0]).toMatchObject({ event: 'ready', data: { id: expect.any(String) } });
    const log = result.events.find((e) => e.event === 'log')!.data;
    expect(log).toMatchObject({ method: expect.any(String), host: expect.stringContaining('northwind.example'), path: expect.stringMatching(/^\//), status: expect.any(Number), country: expect.stringMatching(/^[A-Z]{2}$/) });
    expect(h.writes('/logpush/edge/jobs').at(-1)).toMatchObject({ method: 'POST', body: { sample: 1, filter: '', fields: expect.stringContaining('ClientRequestHost') } });
    expect(h.audits('logpush.instant_logs.start').at(-1)).toMatchObject({ status: 'ok', summary: 'Started Instant Logs on northwind.example (sample 1/1)' });
    for (let i = 0; i < 50 && openInstantLogSessions().length; i++) await Bun.sleep(20);
    expect(openInstantLogSessions()).toHaveLength(0);
  });

  test('filters reach Cloudflare as a Logpush filter', async () => {
    const result = await readEvents(zoneAdmin, `${zoneBase}/instant-logs/stream?sample=1&minStatus=4`, (events) => events.filter((e) => e.event === 'log').length >= 1);
    expect(result.events.filter((e) => e.event === 'log').every((e) => e.data.status >= 400)).toBe(true);
    expect(JSON.parse(h.writes('/logpush/edge/jobs').at(-1)!.body.filter)).toEqual({ where: { and: [{ key: 'EdgeResponseStatus', operator: 'geq', value: 400 }] } });
    expect(instantLogsFilter({ sample: 1, host: '*.shop.example', path: '/api' })).toBe(JSON.stringify({ where: { and: [
      { key: 'ClientRequestHost', operator: 'contains', value: '.shop.example' }, { key: 'ClientRequestURI', operator: 'contains', value: '/api' },
    ] } }));
    expect((await readEvents(zoneAdmin, `${zoneBase}/instant-logs/stream?sample=7`, () => true)).status).toBe(400);
  });

  test('needs zone:manage and a Business or Enterprise plan', async () => {
    expect((await readEvents(viewer, `${zoneBase}/instant-logs/stream`, () => true)).status).toBe(403);
    expect((await readEvents(operator, `${zoneBase}/instant-logs/stream`, () => true)).status).toBe(403);
    const pro = await readEvents(owner, `/api/zones/${cdn.id}/logpush/instant-logs/stream`, () => true);
    expect(pro.status).toBe(502);
    expect((pro as any).body.error).toContain('Business or Enterprise');
    expect(h.audits('logpush.instant_logs.start').at(-1)).toMatchObject({ status: 'error' });
    expect((await owner.get(`/api/zones/${shop.id}/logpush/instant-logs`)).body.sessions).toEqual([]);
  });

  test('normalizes Instant Logs lines', () => {
    expect(normalizeInstantLog({ hello: 1 })).toBeNull();
    expect(normalizeInstantLog({ RayID: 'abc', EdgeStartTimestamp: 1_700_000_000_000_000_000, ClientCountry: 'de', ClientRequestHost: 'a.example', EdgeResponseStatus: 200 }))
      .toMatchObject({ timestamp: 1_700_000_000_000, country: 'DE', host: 'a.example', status: 200, method: 'GET', path: '/' });
    expect(normalizeInstantLog({ RayID: 'x', EdgeStartTimestamp: '2026-01-02T03:04:05Z' })!.timestamp).toBe(Date.parse('2026-01-02T03:04:05Z'));
    expect(normalizeInstantLog({ RayID: 'x', EdgeStartTimestamp: 1_700_000_000 })!.timestamp).toBe(1_700_000_000_000);
  });
});
