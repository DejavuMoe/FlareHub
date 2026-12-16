import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-dns-scan-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
process.env.FLAREHUB_ORIGIN = 'http://localhost:3456';
process.env.FLAREHUB_WEB_DIST = join(dataDir, 'no-web-dist');
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webDistDir = join(dataDir, 'no-web-dist');

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();

const { createApp } = await import('../app');
const { setCloudflareFetch } = await import('../cloudflare/client');
const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
const { BUILTIN_ROLE_IDS } = await import('@flarehub/shared');

cfRateLimiter.reset();
const app = createApp();

class Client {
  private cookies = new Map<string, string>();

  async request(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await app.request(`http://localhost:3456${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const idx = pair!.indexOf('=');
      const name = pair!.slice(0, idx).trim();
      const value = pair!.slice(idx + 1).trim();
      if (!value || /max-age=0/i.test(sc)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  get = (path: string) => this.request('GET', path);
  post = (path: string, body?: unknown) => this.request('POST', path, body ?? {});
}

// ---------------------------------------------------------------------------------------
// Fake Cloudflare: one zone with an apex A and a www CNAME, and five scanned records
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-dns-scan-token-1234567890abcdef';
const calls: Array<{ method: string; path: string; body: any }> = [];
type Rec = { id: string; type: string; name: string; content: string; ttl: number; proxied?: boolean; priority?: number };
let records: Rec[] = [
  { id: 'r-apex', type: 'A', name: 'alpha.com', content: '192.0.2.1', ttl: 1, proxied: true },
  { id: 'r-www', type: 'CNAME', name: 'www.alpha.com', content: 'alpha.com', ttl: 1, proxied: true },
];
let scanned: Rec[] = [
  { id: 's-apex', type: 'A', name: 'alpha.com', content: '192.0.2.1', ttl: 3600, proxied: false },
  { id: 's-www', type: 'CNAME', name: 'www.alpha.com', content: 'sites.host.test', ttl: 3600, proxied: false },
  { id: 's-ftp', type: 'A', name: 'ftp.alpha.com', content: '192.0.2.1', ttl: 3600, proxied: false },
  { id: 's-mx', type: 'MX', name: 'alpha.com', content: 'mx1.mail.test', ttl: 3600, priority: 10 },
  { id: 's-txt', type: 'TXT', name: 'alpha.com', content: '"v=spf1 -all"', ttl: 3600 },
];
let created = 0;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 500, total_pages: 1, count: r.length, total_count: r.length } });
const zone = {
  id: 'zone-scan', name: 'alpha.com', status: 'pending', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
  plan: { id: 'free', legacy_id: 'free', name: 'Free' }, name_servers: ['ada.ns.cloudflare.com'], created_on: '2026-12-01T00:00:00Z',
};

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, body });
  if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return page([{ id: 'acc-A', name: 'Account A' }]);
  if (path === '/zones') return page([zone]);
  if (path === '/zones/zone-scan') return ok(zone);
  if (path === '/zones/zone-scan/dns_records' && method === 'GET') return page(records);
  if (path === '/zones/zone-scan/dns_records/scan/trigger' && method === 'POST') return ok(null);
  if (path === '/zones/zone-scan/dns_records/scan/review' && method === 'GET') return ok(scanned);
  if (path === '/zones/zone-scan/dns_records/scan/review' && method === 'POST') {
    const accepts: Rec[] = [];
    for (const item of body.accepts ?? []) {
      if (records.some((r) => r.name === item.name && (r.type === 'CNAME' || item.type === 'CNAME'))) {
        return fail(400, 81053, 'An A, AAAA, or CNAME record with that host already exists.');
      }
      const match = scanned.find((s) => s.type === item.type && s.name === item.name && s.content === item.content);
      if (!match) return fail(400, 1004, 'Not a scanned record');
      accepts.push({ ...item, id: `new-${++created}` });
    }
    records.push(...accepts);
    const rejects = (body.rejects ?? []).map((r: { id: string }) => r.id);
    const taken = new Set(accepts.map((a) => `${a.type} ${a.name} ${a.content}`));
    scanned = scanned.filter((s) => !rejects.includes(s.id) && !taken.has(`${s.type} ${s.name} ${s.content}`));
    return ok({ accepts, rejects });
  }
  const single = path.match(/^\/zones\/zone-scan\/dns_records\/([\w-]+)$/);
  if (single && method === 'GET') {
    const found = records.find((r) => r.id === single[1]);
    return found ? ok(found) : fail(404, 81044, 'Record does not exist.');
  }
  if (path === '/zones/zone-scan/dns_records/batch' && method === 'POST') {
    const deletes = (body.deletes ?? []).map((d: { id: string }) => records.find((r) => r.id === d.id)!);
    records = records.filter((r) => !deletes.some((d: Rec) => d.id === r.id));
    return ok({ deletes, patches: [], puts: [], posts: [] });
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const base = '/api/zones/zone-scan/dns/scan';
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);
const reviews = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/scan/review'));
const snapshotCount = () => dbModule.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM config_snapshots').get()!.n;

afterAll(() => {
  setCloudflareFetch();
  try {
    dbModule.sqlite.close();
  } catch {
    // ignore
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

describe('DNS record scan', () => {
  test('setup: owner, credential and a read-only user', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'scan-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    expect((await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN })).status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'scan-viewer@example.com', password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-scan' }],
    });
    expect(user.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'scan-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
  });

  test('lists scanned records with how each fits the zone', async () => {
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.zone).toEqual({ name: 'alpha.com', plan: 'free' });
    const fit = Object.fromEntries(res.body.records.map((r: any) => [r.id, r.fit]));
    expect(fit).toEqual({ 's-apex': 'exists', 's-www': 'conflict', 's-ftp': 'new', 's-mx': 'new', 's-txt': 'new' });
    const www = res.body.records.find((r: any) => r.id === 's-www');
    expect(www.clash).toEqual({ id: 'r-www', type: 'CNAME', name: 'www.alpha.com', content: 'alpha.com' });
  });

  test('starting a scan needs dns:write and is audited', async () => {
    expect((await viewer.post(base)).status).toBe(403);
    const res = await owner.post(base);
    expect(res.status).toBe(202);
    expect(calls.filter((c) => c.path.endsWith('/scan/trigger'))).toHaveLength(1);
    expect(audit('dns.scan')).toEqual([{ status: 'ok', summary: 'Scan alpha.com for common DNS records' }]);
  });

  test('validates the review and refuses records that are no longer waiting', async () => {
    expect((await viewer.post(`${base}/review`, { accept: ['s-ftp'] })).status).toBe(403);
    expect((await owner.post(`${base}/review`, {})).status).toBe(400);
    expect((await owner.post(`${base}/review`, { accept: ['s-ftp'], reject: ['s-ftp'] })).status).toBe(400);
    expect((await owner.post(`${base}/review`, { accept: ['s-ftp'], extra: true })).status).toBe(400);
    const gone = await owner.post(`${base}/review`, { accept: ['s-ftp'], reject: ['s-nope'] });
    expect(gone.status).toBe(409);
    expect(gone.body.missing).toEqual(['s-nope']);
    expect(reviews()).toHaveLength(0);
  });

  test('accepts and rejects in one call, sending the records as Cloudflare listed them', async () => {
    const before = snapshotCount();
    const res = await owner.post(`${base}/review`, { accept: ['s-ftp', 's-mx'], reject: ['s-apex'] });
    expect(res.status).toBe(200);
    expect(reviews().at(-1)!.body).toEqual({
      accepts: [
        { type: 'A', name: 'ftp.alpha.com', content: '192.0.2.1', ttl: 3600, proxied: false },
        { type: 'MX', name: 'alpha.com', content: 'mx1.mail.test', ttl: 3600, priority: 10 },
      ],
      rejects: [{ id: 's-apex' }],
    });
    expect(res.body.accepted.map((r: any) => r.id)).toEqual(['new-1', 'new-2']);
    expect(res.body.rejected).toEqual(['s-apex']);
    expect(snapshotCount()).toBe(before + 1);
    const snapshot = dbModule.sqlite
      .query<{ snapshot_json: string }, [string]>('SELECT snapshot_json FROM config_snapshots WHERE id = ?')
      .get(res.body.snapshotId)!;
    expect(JSON.parse(snapshot.snapshot_json).state).toEqual({ 'new-1': null, 'new-2': null });
    expect(audit('dns.scan.review').at(-1)).toEqual({
      status: 'ok',
      summary: `Review scanned records: 2 accepted (A ftp.alpha.com, MX alpha.com), 1 rejected (alpha.com; snapshot ${res.body.snapshotId})`,
    });
    // The new records are in the local cache straight away.
    const list = await owner.get('/api/zones/zone-scan/dns');
    expect(list.body.records.map((r: any) => r.id).sort()).toEqual(['new-1', 'new-2', 'r-apex', 'r-www']);

    // Rolling the snapshot back deletes what was accepted.
    const rollback = await owner.post(`/api/snapshots/${res.body.snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    expect(records.map((r) => r.id).sort()).toEqual(['r-apex', 'r-www']);
  });

  test('rejecting alone takes no snapshot', async () => {
    const before = snapshotCount();
    const res = await owner.post(`${base}/review`, { reject: ['s-txt'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: [], rejected: ['s-txt'], snapshotId: null });
    expect(snapshotCount()).toBe(before);
    expect(audit('dns.scan.review').at(-1)).toEqual({ status: 'ok', summary: 'Review scanned records: 0 accepted, 1 rejected (alpha.com)' });
  });

  test('a refused accept leaves no snapshot and is audited as failed', async () => {
    const before = snapshotCount();
    const res = await owner.post(`${base}/review`, { accept: ['s-www'] });
    expect(res.status).toBe(502);
    expect(snapshotCount()).toBe(before);
    const last = audit('dns.scan.review').at(-1)!;
    expect(last.status).toBe('error');
    expect(last.summary).toContain('Review scanned records: 1 accepted (CNAME www.alpha.com), 0 rejected failed (alpha.com)');
    expect(scanned.map((s) => s.id)).toEqual(['s-www']);
  });
});
