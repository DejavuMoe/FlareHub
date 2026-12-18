import { afterAll, describe, expect, test } from 'bun:test';
import * as router from '../demo/router';
import { demoHarness } from './harness';

// KV bulk writes / deletes / exports and D1 imports / exports against the demo's fake Cloudflare. Everything runs on
// scratch resources created here and removed in afterAll, so the seeded namespaces and databases stay as they are.

const h = await demoHarness('storage-transfer');
const { accountByKey } = await import('../demo/data');
const { setTransferFetch, d1TransferTiming, resetD1Transfers, resumeD1Transfers, suspendD1Transfers } = await import('../services/d1-transfer');
const database = await import('../db');
const { demoTransferFetch } = await import('../demo/fake-storage-transfer');
const { KV_BULK_MAX_PAIRS, KV_EXPORT_MAX_KEYS } = await import('@flarehub/shared');

const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const A = `/api/accounts/${nw.id}`;
const UP = `/accounts/${nw.id}`;

async function cf(method: string, path: string, body?: unknown): Promise<any> {
  const res = await router.dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${nw.credential.secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return ((await res.json()) as { result: unknown }).result;
}

setTransferFetch(demoTransferFetch);
const pollMs = d1TransferTiming.pollMs;
d1TransferTiming.pollMs = 5;

await h.owner('northwind', 'aurora');
const admin = await h.user('admin', { account: nw.id });
const viewer = await h.user('viewer', { account: nw.id });

const ns = (await cf('POST', `${UP}/storage/kv/namespaces`, { title: 'harness-bulk' })).id as string;
const bigNs = (await cf('POST', `${UP}/storage/kv/namespaces`, { title: 'harness-bulk-big' })).id as string;
const db = await cf('POST', `${UP}/d1/database`, { name: 'harness-transfer' });
const db2 = await cf('POST', `${UP}/d1/database`, { name: 'harness-transfer-2' });
await cf('POST', `${UP}/d1/database/${db.uuid}/query`, {
  sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body BLOB); INSERT INTO notes (title, body) VALUES ('it''s here', X'00ff'), ('second', NULL); CREATE TABLE tags (name TEXT PRIMARY KEY);",
});

afterAll(async () => {
  for (const id of [ns, bigNs]) await cf('DELETE', `${UP}/storage/kv/namespaces/${id}`);
  for (const d of [db, db2]) await cf('DELETE', `${UP}/d1/database/${d.uuid}`);
  d1TransferTiming.pollMs = pollMs;
  setTransferFetch(null);
  resetD1Transfers();
  h.cleanup();
});

const kv = (suffix = '') => `${A}/kv/${ns}${suffix}`;
const future = () => Math.floor(Date.now() / 1000) + 3600;

describe('KV bulk write', () => {
  test('previews new and overwritten keys', async () => {
    await cf('PUT', `${UP}/storage/kv/namespaces/${ns}/bulk`, [{ key: 'user:1', value: 'old' }, { key: 'other', value: 'x' }]);
    const res = await viewer.post(kv('/bulk/preview'), { keys: ['user:1', 'user:2', 'user:3'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ total: 3, existing: 1, fresh: 2, exact: true });
    // Only the keys' common prefix is listed.
    expect(h.calls.at(-1)!.search).toContain('prefix=user%3A');
  });

  test('writes text, base64, expiring and annotated pairs, auditing counts only', async () => {
    const res = await admin.put(kv('/bulk'), {
      entries: [
        { key: 'user:1', value: 'secret-value-1' },
        { key: 'user:2', value: Buffer.from([0, 1, 2, 250]).toString('base64'), base64: true },
        { key: 'user:3', value: '{"a":1}', expiration_ttl: 3600, metadata: { owner: 'harness' } },
        { key: 'user:4', value: 'later', expiration: future() },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ requested: 4, written: 4, unsuccessfulKeys: [] });
    const write = h.writes(`/storage/kv/namespaces/${ns}/bulk`).at(-1)!;
    expect(write.method).toBe('PUT');
    expect(write.body[1]).toEqual({ key: 'user:2', value: 'AAEC+g==', base64: true });
    expect(write.body[2]).toMatchObject({ expiration_ttl: 3600, metadata: { owner: 'harness' } });
    const audit = h.audits('kv.bulk_write').at(-1)!;
    expect(audit.status).toBe('ok');
    expect(audit.summary).toContain('bulk write 4 key(s)');
    expect(audit.summary).toContain('1 base64');
    expect(audit.summary).not.toContain('secret-value-1');
    const raw = await h.app.request(`http://localhost:3456${kv('/raw/user%3A2')}`, { headers: { cookie: (await loginCookie()) } });
    expect([...new Uint8Array(await raw.arrayBuffer())]).toEqual([0, 1, 2, 250]);
  });

  test('validates the whole file before Cloudflare sees it', async () => {
    const before = h.writes('/bulk').length;
    const bad = [
      { entries: [] },
      { entries: [{ key: 'a', value: '1' }, { key: 'a', value: '2' }] },
      { entries: [{ key: 'a', value: '1', expiration_ttl: 30 }] },
      { entries: [{ key: 'a', value: 'not base64!', base64: true }] },
      { entries: [{ key: 'a', value: '1', expiration: 1000 }] },
      { entries: [{ key: 'k'.repeat(513), value: '1' }] },
      { entries: [{ key: 'a', value: '1', metadata: { blob: 'x'.repeat(1100) } }] },
      { entries: Array.from({ length: KV_BULK_MAX_PAIRS + 1 }, (_, i) => ({ key: `k${i}`, value: '' })) },
    ];
    for (const body of bad) expect((await admin.put(kv('/bulk'), body)).status).toBe(400);
    expect((await viewer.put(kv('/bulk'), { entries: [{ key: 'a', value: '1' }] })).status).toBe(403);
    expect((await admin.put(`/api/accounts/${aurora.id}/kv/${ns}/bulk`, { entries: [{ key: 'a', value: '1' }] })).status).toBe(404);
    expect(h.writes('/bulk')).toHaveLength(before);
  });

  test('passes on a Cloudflare refusal, audited as failed', async () => {
    const restore = h.override('PUT', /\/bulk$/, () => h.cfError(413, 10007, 'payload too large'), { once: true });
    const res = await admin.put(kv('/bulk'), { entries: [{ key: 'z', value: '1' }] });
    restore();
    expect(res.status).toBe(502);
    expect(h.audits('kv.bulk_write').at(-1)).toMatchObject({ status: 'error' });
  });
});

describe('KV export and bulk delete', () => {
  test('exports keys with values in the bulk format, binary values as base64', async () => {
    const res = await viewer.get(kv('/export?prefix=user%3A'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toMatchObject({ namespaceId: ns, prefix: 'user:', count: 4, truncated: null, skipped: 0 });
    const byKey = Object.fromEntries(res.body.entries.map((entry: any) => [entry.key, entry]));
    expect(byKey['user:1']).toEqual({ key: 'user:1', value: 'secret-value-1' });
    expect(byKey['user:2']).toEqual({ key: 'user:2', value: 'AAEC+g==', base64: true });
    expect(byKey['user:3']).toMatchObject({ value: '{"a":1}', metadata: { owner: 'harness' } });
    expect(byKey['user:3'].expiration).toBeGreaterThan(Date.now() / 1000);
    // What was exported writes back unchanged.
    expect((await admin.put(kv('/bulk'), { entries: res.body.entries })).status).toBe(200);
    expect(h.audits('kv.export').at(-1)).toMatchObject({ status: 'ok' });
    expect(h.audits('kv.export').at(-1)!.summary).not.toContain('secret-value-1');
  });

  test('reads values one by one when the bulk read refuses the batch', async () => {
    const restore = h.override('POST', /\/bulk\/get$/, () => h.cfError(400, 10026, 'binary values are not supported'), { once: true });
    const res = await viewer.get(kv('/export'));
    restore();
    expect(res.body.count).toBe(5);
    expect(res.body.entries.find((entry: any) => entry.key === 'user:2')).toMatchObject({ base64: true, value: 'AAEC+g==' });
    expect(h.calls.filter((call) => call.method === 'GET' && call.path.includes(`/namespaces/${ns}/values/`)).length).toBeGreaterThanOrEqual(5);
  });

  test('lists key names under a prefix and deletes them in one request', async () => {
    const names = await viewer.get(kv('/key-names?prefix=user%3A'));
    expect(names.body).toEqual({ names: ['user:1', 'user:2', 'user:3', 'user:4'], capped: false });
    const deleted = await admin.post(kv('/bulk-delete'), { keys: names.body.names });
    expect(deleted.body).toMatchObject({ requested: 4, deleted: 4 });
    expect((await viewer.get(kv('/key-names'))).body.names).toEqual(['other']);
  });

  test('stops an export at the key cap and says so', async () => {
    const big = `${A}/kv/${bigNs}`;
    const entries = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ key: `k${String(from + i).padStart(5, '0')}`, value: 'v' }));
    expect((await admin.put(`${big}/bulk`, { entries: entries(0, KV_BULK_MAX_PAIRS) })).status).toBe(200);
    expect((await admin.put(`${big}/bulk`, { entries: entries(KV_BULK_MAX_PAIRS, 5) })).status).toBe(200);
    const res = await viewer.get(`${big}/export`);
    expect(res.body).toMatchObject({ count: KV_EXPORT_MAX_KEYS, truncated: 'keys' });
    const names = await viewer.get(`${big}/key-names`);
    expect(names.body.names).toHaveLength(KV_BULK_MAX_PAIRS);
    expect(names.body.capped).toBe(true);
    const preview = await viewer.post(`${big}/bulk/preview`, { keys: ['k00001', 'k10004', 'new'] });
    expect(preview.body).toEqual({ total: 3, existing: 2, fresh: 1, exact: true });
  }, 60_000);
});

async function loginCookie(): Promise<string> {
  const cookies = (admin as unknown as { cookies: Map<string, string> }).cookies;
  return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Polls a transfer until it is no longer running. */
async function settle(databaseId: string, id: string) {
  for (let i = 0; i < 200; i++) {
    const res = await viewer.get(`${A}/d1/${databaseId}/transfers/${id}`);
    if (res.body.transfer.status !== 'running') return res.body.transfer;
    await Bun.sleep(5);
  }
  throw new Error('transfer did not finish');
}

describe('D1 export', () => {
  test('exports schema and data through the polling flow and streams the dump', async () => {
    const started = await admin.post(`${A}/d1/${db.uuid}/export`, {});
    expect(started.status).toBe(202);
    expect(started.body.transfer).toMatchObject({ kind: 'export', status: 'running', phase: 'exporting', databaseName: 'harness-transfer', downloadable: false });
    // One database runs one transfer at a time.
    expect((await admin.post(`${A}/d1/${db.uuid}/export`, {})).status).toBe(409);
    const done = await settle(db.uuid, started.body.transfer.id);
    expect(done).toMatchObject({ status: 'complete', phase: 'done', downloadable: true, error: null });
    expect(done.filename).toMatch(/^harness-transfer-.*\.sql$/);
    expect(done.messages.length).toBeGreaterThan(0);
    expect(JSON.stringify(done)).not.toContain(demoHost());
    const polls = h.writes(`/d1/database/${db.uuid}/export`);
    expect(polls[0]!.body).toEqual({ output_format: 'polling' });
    expect(polls.at(-1)!.body).toMatchObject({ output_format: 'polling', current_bookmark: done.atBookmark });

    const file = await h.app.request(`http://localhost:3456${A}/d1/${db.uuid}/transfers/${done.id}/download`, { headers: { cookie: await loginCookie() } });
    expect(file.status).toBe(200);
    expect(file.headers.get('content-disposition')).toContain('attachment');
    const sql = await file.text();
    expect(sql).toContain('CREATE TABLE notes');
    expect(sql).toContain(`VALUES(1,'it''s here',X'00ff')`);
    expect(h.audits('d1.export').at(-1)).toMatchObject({ status: 'ok' });
    expect(h.audits('d1.export').at(-1)!.summary).toContain('schema and data, all tables');

    const listed = await viewer.get(`${A}/d1/${db.uuid}/transfers`);
    expect(listed.body.transfers[0].id).toBe(done.id);
    expect((await viewer.get(`${A}/d1/${db.uuid}/transfers/${done.id}/download`)).status).toBe(403);
  });

  test('exports chosen tables without data', async () => {
    const started = await admin.post(`${A}/d1/${db.uuid}/export`, { noData: true, tables: ['tags'] });
    const done = await settle(db.uuid, started.body.transfer.id);
    expect(h.writes(`/d1/database/${db.uuid}/export`).at(-1)!.body.dump_options).toEqual({ no_data: true, tables: ['tags'] });
    const file = await h.app.request(`http://localhost:3456${A}/d1/${db.uuid}/transfers/${done.id}/download`, { headers: { cookie: await loginCookie() } });
    const sql = await file.text();
    expect(sql).toContain('CREATE TABLE tags');
    expect(sql).not.toContain('notes');
  });

  test('reports a failed export and validates options', async () => {
    const failed = await admin.post(`${A}/d1/${db.uuid}/export`, { tables: ['missing'] });
    const done = await settle(db.uuid, failed.body.transfer.id);
    expect(done).toMatchObject({ status: 'error', downloadable: false });
    expect(done.error).toContain('no such table');
    expect(h.audits('d1.export').at(-1)).toMatchObject({ status: 'error' });
    expect((await admin.post(`${A}/d1/${db.uuid}/export`, { noData: true, noSchema: true })).status).toBe(400);
    expect((await viewer.post(`${A}/d1/${db.uuid}/export`, {})).status).toBe(403);
    expect((await viewer.get(`${A}/d1/${db.uuid}/transfers/not-a-transfer`)).status).toBe(404);
  });
});

function demoHost() {
  return 'd1-transfer.flarehub-demo.example';
}

describe('D1 import', () => {
  const sqlFile = "CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT);\nINSERT INTO people (name) VALUES ('Ada'), ('Grace;Hopper');\nINSERT INTO people (name) VALUES ('Linus');\n";

  test('needs the database name typed exactly, audited as denied', async () => {
    const mark = h.writes('/import').length;
    const res = await admin.post(`${A}/d1/${db2.uuid}/import`, { filename: 'people.sql', sql: sqlFile, confirmName: 'harness-transfer' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('confirm_mismatch');
    expect(h.audits('d1.import').at(-1)).toMatchObject({ status: 'denied' });
    expect((await viewer.post(`${A}/d1/${db2.uuid}/import`, { filename: 'people.sql', sql: sqlFile, confirmName: 'harness-transfer-2' })).status).toBe(403);
    expect((await admin.post(`${A}/d1/${db2.uuid}/import`, { filename: 'people.sql', sql: '', confirmName: 'harness-transfer-2' })).status).toBe(400);
    expect(h.writes('/import')).toHaveLength(mark);
  });

  test('uploads, ingests and polls to the final counts', async () => {
    const started = await admin.post(`${A}/d1/${db2.uuid}/import`, { filename: 'people.sql', sql: sqlFile, confirmName: 'harness-transfer-2' });
    expect(started.status).toBe(202);
    expect(started.body.transfer).toMatchObject({ kind: 'import', status: 'running', filename: 'people.sql', bytes: new TextEncoder().encode(sqlFile).byteLength });
    const done = await settle(db2.uuid, started.body.transfer.id);
    expect(done).toMatchObject({ status: 'complete', result: { numQueries: 3, rowsWritten: 3 } });
    expect(done.result.finalBookmark).toBeTruthy();
    const actions = h.writes(`/d1/database/${db2.uuid}/import`).map((call) => call.body.action);
    expect(actions.slice(-4)).toEqual(['init', 'ingest', 'poll', 'poll']);
    expect(h.writes(`/d1/database/${db2.uuid}/import`).at(-4)!.body.etag).toMatch(/^[0-9a-f]{32}$/);
    const rows = await viewer.post(`${A}/d1/${db2.uuid}/query`, { sql: 'SELECT name FROM people ORDER BY id' });
    expect(JSON.stringify(rows.body)).toContain('Grace;Hopper');
    const audit = h.audits('d1.import').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok' });
    expect(audit.summary).toContain('import people.sql');
    expect(audit.summary).not.toContain('Ada');
  });

  test('a failing import changes nothing and reports why', async () => {
    const started = await admin.post(`${A}/d1/${db2.uuid}/import`, {
      filename: 'broken.sql', sql: "INSERT INTO people (name) VALUES ('Margaret');\nBEGIN TRANSACTION;\n", confirmName: 'harness-transfer-2',
    });
    const done = await settle(db2.uuid, started.body.transfer.id);
    expect(done.status).toBe('error');
    expect(done.error).toContain('transaction');
    const rows = await viewer.post(`${A}/d1/${db2.uuid}/query`, { sql: 'SELECT count(*) AS n FROM people' });
    expect(JSON.stringify(rows.body)).toContain('3');
    expect(h.audits('d1.import').at(-1)).toMatchObject({ status: 'error' });
  });

  test('a corrupted upload is caught by its checksum', async () => {
    setTransferFetch(async (input, init) => {
      if ((init?.method ?? 'GET') === 'PUT') return new Response(null, { status: 200, headers: { ETag: '"00000000000000000000000000000000"' } });
      return demoTransferFetch(input, init);
    });
    const started = await admin.post(`${A}/d1/${db2.uuid}/import`, { filename: 'other.sql', sql: 'SELECT 1;', confirmName: 'harness-transfer-2' });
    const done = await settle(db2.uuid, started.body.transfer.id);
    setTransferFetch(demoTransferFetch);
    expect(done.status).toBe('error');
    expect(done.error).toContain('checksum');
  });
});

// A restart is simulated by `suspendD1Transfers` (the runners stop where they are, as if the process died, and their
// jobs stay `running` in the database) followed by `resumeD1Transfers`, which the server runs at startup.
describe('D1 transfers across a restart', () => {
  /** Polls a transfer until `ready` holds. */
  async function waitFor(databaseId: string, id: string, ready: (transfer: any) => boolean) {
    for (let i = 0; i < 200; i++) {
      const res = await viewer.get(`${A}/d1/${databaseId}/transfers/${id}`);
      if (ready(res.body.transfer)) return res.body.transfer;
      await Bun.sleep(5);
    }
    throw new Error('transfer never got there');
  }

  /** Starts an export and lets its runner die after D1's first answer. */
  async function exportCutShort() {
    d1TransferTiming.pollMs = 60_000;
    const started = await admin.post(`${A}/d1/${db.uuid}/export`, {});
    expect(started.status).toBe(202);
    const id = started.body.transfer.id as string;
    await waitFor(db.uuid, id, (t) => Boolean(t.atBookmark));
    // A job this process is still running is never picked up twice.
    expect(resumeD1Transfers()).toBe(0);
    suspendD1Transfers();
    d1TransferTiming.pollMs = 5;
    return id;
  }

  test('a running export keeps polling with its bookmark and completes', async () => {
    const audits = h.audits('d1.export').length;
    const id = await exportCutShort();
    const mark = h.writes(`/d1/database/${db.uuid}/export`).length;
    // Nothing was recorded for the runner that died: the job is still open.
    expect(h.audits('d1.export')).toHaveLength(audits);
    expect((await viewer.get(`${A}/d1/${db.uuid}/transfers/${id}`)).body.transfer.status).toBe('running');

    expect(resumeD1Transfers()).toBe(1);
    const done = await settle(db.uuid, id);
    expect(done).toMatchObject({ status: 'complete', phase: 'done', downloadable: true, error: null });
    // The resumed runner polled the export already running at D1 instead of starting another.
    const polls = h.writes(`/d1/database/${db.uuid}/export`).slice(mark);
    expect(polls.length).toBeGreaterThan(0);
    for (const poll of polls) expect(poll.body.current_bookmark).toBe(done.atBookmark);
    expect(h.audits('d1.export')).toHaveLength(audits + 1);
    expect(h.audits('d1.export').at(-1)).toMatchObject({ status: 'ok' });

    // The signed link is kept encrypted and never reaches the browser.
    const row = database.sqlite.query<{ signed_url_enc: string }, [string]>('SELECT signed_url_enc FROM d1_transfers WHERE id = ?').get(id)!;
    expect(row.signed_url_enc).toStartWith('enc:v1:');
    expect(row.signed_url_enc).not.toContain(demoHost());
    expect(JSON.stringify(done)).not.toContain(demoHost());
    const file = await h.app.request(`http://localhost:3456${A}/d1/${db.uuid}/transfers/${id}/download`, { headers: { cookie: await loginCookie() } });
    expect(file.status).toBe(200);
    expect(await file.text()).toContain('CREATE TABLE notes');
  });

  test('the time limit counts from the original start', async () => {
    const id = await exportCutShort();
    const max = d1TransferTiming.maxDurationMs;
    d1TransferTiming.maxDurationMs = 1;
    try {
      await Bun.sleep(5);
      expect(resumeD1Transfers()).toBe(1);
      const done = await settle(db.uuid, id);
      expect(done).toMatchObject({ status: 'error', downloadable: false });
      expect(done.error).toContain('Gave up waiting for D1');
    } finally {
      d1TransferTiming.maxDurationMs = max;
    }
  });

  test('an import that was ingesting keeps polling to its final counts', async () => {
    d1TransferTiming.pollMs = 60_000;
    const started = await admin.post(`${A}/d1/${db2.uuid}/import`, {
      filename: 'more.sql', sql: "INSERT INTO people (name) VALUES ('Barbara');\n", confirmName: 'harness-transfer-2',
    });
    const id = started.body.transfer.id as string;
    await waitFor(db2.uuid, id, (t) => t.phase === 'importing' && Boolean(t.atBookmark));
    suspendD1Transfers();
    d1TransferTiming.pollMs = 5;
    const mark = h.writes(`/d1/database/${db2.uuid}/import`).length;

    expect(resumeD1Transfers()).toBe(1);
    const done = await settle(db2.uuid, id);
    expect(done).toMatchObject({ status: 'complete', result: { numQueries: 1, rowsWritten: 1 } });
    expect(h.writes(`/d1/database/${db2.uuid}/import`).slice(mark).map((call) => call.body.action)).toEqual(['poll', 'poll']);
    expect(h.audits('d1.import').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('an import cut short while uploading is closed as failed, and the old runner does not go on', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached = () => {};
    const uploading = new Promise<void>((resolve) => { reached = resolve; });
    setTransferFetch(async (input, init) => {
      if ((init?.method ?? 'GET') === 'PUT') {
        reached();
        await gate;
      }
      return demoTransferFetch(input, init);
    });
    try {
      const mark = h.writes(`/d1/database/${db2.uuid}/import`).length;
      const started = await admin.post(`${A}/d1/${db2.uuid}/import`, { filename: 'late.sql', sql: "INSERT INTO people (name) VALUES ('Frances');\n", confirmName: 'harness-transfer-2' });
      const id = started.body.transfer.id as string;
      await uploading;
      suspendD1Transfers();

      expect(resumeD1Transfers()).toBe(1);
      const done = await settle(db2.uuid, id);
      expect(done).toMatchObject({ status: 'error', phase: 'done', result: null });
      expect(done.error).toContain('while the SQL file was uploading');
      const audit = h.audits('d1.import').at(-1)!;
      expect(audit).toMatchObject({ status: 'error' });
      expect(audit.summary).toContain('import late.sql');

      // The upload the dead runner was waiting on finishes: it must neither ingest nor touch the job.
      release();
      await Bun.sleep(30);
      expect(h.writes(`/d1/database/${db2.uuid}/import`).slice(mark).map((call) => call.body.action)).toEqual(['init']);
      expect((await viewer.get(`${A}/d1/${db2.uuid}/transfers/${id}`)).body.transfer).toMatchObject({ status: 'error', error: done.error });
      const rows = await viewer.post(`${A}/d1/${db2.uuid}/query`, { sql: "SELECT count(*) AS n FROM people WHERE name = 'Frances'" });
      expect(JSON.stringify(rows.body)).toContain('"n":0');
    } finally {
      release();
      setTransferFetch(demoTransferFetch);
    }
  });

  test('finished jobs stay listed for the keep window only', async () => {
    const listed = (await viewer.get(`${A}/d1/${db.uuid}/transfers`)).body.transfers as Array<{ id: string }>;
    expect(listed.length).toBeGreaterThan(0);
    const oldest = listed.at(-1)!.id;
    database.sqlite.run('UPDATE d1_transfers SET finished_at = ? WHERE id = ?', [Date.now() - 56 * 60_000, oldest]);
    const after = (await viewer.get(`${A}/d1/${db.uuid}/transfers`)).body.transfers as Array<{ id: string }>;
    expect(after.map((t) => t.id)).not.toContain(oldest);
    expect(after).toHaveLength(listed.length - 1);
  });
});
