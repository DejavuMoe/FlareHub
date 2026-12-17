import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { sqlite } from '../db';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import type { ZoneContext } from './zone-context';

/** A DNS record as returned by Cloudflare (`/zones/{zone_id}/dns_records`). */
export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  proxiable?: boolean;
  ttl: number;
  priority?: number;
  comment?: string | null;
  tags?: string[];
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Fields accepted when creating / overwriting a record. */
export interface DnsRecordInput {
  type: string;
  name: string;
  content?: string;
  ttl?: number;
  proxied?: boolean;
  priority?: number;
  comment?: string | null;
  tags?: string[];
  data?: Record<string, unknown>;
}

export interface DnsBatchOps {
  posts?: DnsRecordInput[];
  patches?: Array<Partial<DnsRecordInput> & { id: string }>;
  puts?: Array<DnsRecordInput & { id: string }>;
  deletes?: Array<{ id: string }>;
}

export interface DnsBatchResult {
  posts: DnsRecord[];
  patches: DnsRecord[];
  puts: DnsRecord[];
  deletes: Array<{ id: string }>;
  /** Per-record outcome, in request order. */
  records: DnsRecordResult[];
}

/** Free plan limit of changes in one `POST /dns_records/batch` call. */
export const DNS_BATCH_CHUNK = 200;
/** Cache age after which `GET /api/zones/:id/dns` revalidates in the background (SWR). */
export const DNS_CACHE_STALE_MS = 5 * 60 * 1000;

const WRITABLE_KEYS = ['type', 'name', 'content', 'ttl', 'proxied', 'priority', 'comment', 'tags', 'data'] as const;

export function writableRecord(rec: Partial<DnsRecord> | DnsRecordInput): DnsRecordInput {
  const out: Record<string, unknown> = {};
  for (const k of WRITABLE_KEYS) {
    const v = (rec as Record<string, unknown>)[k];
    if (v !== undefined && v !== null) out[k] = v;
  }
  // Only proxiable types accept `proxied`.
  if (out.proxied !== undefined && !['A', 'AAAA', 'CNAME'].includes(String(out.type ?? '').toUpperCase())) {
    delete out.proxied;
  }
  if (Array.isArray(out.tags) && out.tags.length === 0) delete out.tags;
  return out as unknown as DnsRecordInput;
}

function dnsPath(ctx: ZoneContext, suffix = ''): string {
  return `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}/dns_records${suffix}`;
}

// ---------------------------------------------------------------------------------------
// Local cache (cf_dns_records_cache) + Cmd+K index (cf_assets_fts)
// ---------------------------------------------------------------------------------------

interface CacheRow {
  cf_record_id: string;
  raw_json: string;
  synced_at: number;
}

export function getCachedRecords(cfZoneId: string): { records: DnsRecord[]; syncedAt: number | null } {
  const rows = sqlite
    .query<CacheRow, [string]>(
      'SELECT cf_record_id, raw_json, synced_at FROM cf_dns_records_cache WHERE cf_zone_id = ? ORDER BY name, type'
    )
    .all(cfZoneId);
  if (!rows.length) return { records: [], syncedAt: null };
  return {
    records: rows.map((r) => JSON.parse(r.raw_json) as DnsRecord),
    syncedAt: Math.min(...rows.map((r) => r.synced_at)),
  };
}

/** When a zone was last synced, also for zones without a record to carry `synced_at`. Belongs to the open database. */
const zoneSyncMarker = new Map<string, number>();

/** Forgets every sync marker: the database they describe was closed (tests open one per file). */
export function forgetDnsSyncMarkers(): void {
  zoneSyncMarker.clear();
}

/** When the zone's DNS cache was last fully synced (also covers zones with zero records). */
export function lastDnsSync(cfZoneId: string): number | null {
  return dnsSyncTimes([cfZoneId]).get(cfZoneId) ?? null;
}

/**
 * Last full DNS sync of each zone that has one, read in a single query. A zone missing from the
 * result has never been synced (since start, for zones without any record).
 */
export function dnsSyncTimes(cfZoneIds: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (!cfZoneIds.length) return out;
  const rows = sqlite
    .query<{ cf_zone_id: string; synced_at: number }, [string]>(
      `SELECT cf_zone_id, MIN(synced_at) AS synced_at FROM cf_dns_records_cache
        WHERE cf_zone_id IN (SELECT value FROM json_each(?1))
        GROUP BY cf_zone_id`
    )
    .all(JSON.stringify(cfZoneIds));
  for (const r of rows) out.set(r.cf_zone_id, r.synced_at);
  for (const id of cfZoneIds) {
    const marker = zoneSyncMarker.get(id);
    if (marker !== undefined) out.set(id, marker);
  }
  return out;
}

/**
 * Search rows are addressed by rowid, which each cache row remembers in `fts_rowid`. FTS5 can only look a row up
 * fast by rowid or by a text match, so deleting "the row of this record" any other way scans the whole index, once
 * per record.
 */
function upsertCacheRows(ctx: ZoneContext, records: DnsRecord[], syncedAt: number): void {
  const prior = sqlite.prepare<{ fts_rowid: number | null }, [string, string]>(
    'SELECT fts_rowid FROM cf_dns_records_cache WHERE cf_zone_id = ? AND cf_record_id = ?'
  );
  const delFts = sqlite.prepare('DELETE FROM cf_assets_fts WHERE rowid = ?');
  const insFts = sqlite.prepare(
    `INSERT INTO cf_assets_fts (asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, content)
     VALUES ('dns', ?, ?, ?, ?, ?, ?)`
  );
  const upsert = sqlite.prepare(
    `INSERT INTO cf_dns_records_cache (id, cf_zone_id, cf_record_id, type, name, content, proxied, ttl, priority, comment, raw_json, synced_at, fts_rowid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cf_zone_id, cf_record_id) DO UPDATE SET
       type = excluded.type, name = excluded.name, content = excluded.content, proxied = excluded.proxied,
       ttl = excluded.ttl, priority = excluded.priority, comment = excluded.comment,
       raw_json = excluded.raw_json, synced_at = excluded.synced_at, fts_rowid = excluded.fts_rowid`
  );
  for (const r of records) {
    const stale = prior.get(ctx.zone.cfZoneId, r.id)?.fts_rowid;
    if (stale != null) delFts.run(stale);
    const ftsRowid = insFts.run(
      r.id,
      ctx.zone.cfAccountId,
      ctx.zone.cfZoneId,
      r.name,
      `${r.type} · ${r.content ?? ''} · ${ctx.zone.name}`,
      `${r.name} ${r.type} ${r.content ?? ''} ${r.comment ?? ''}`
    ).lastInsertRowid;
    upsert.run(
      randomUUID(),
      ctx.zone.cfZoneId,
      r.id,
      r.type,
      r.name,
      r.content ?? '',
      r.proxied ? 1 : 0,
      r.ttl ?? 1,
      r.priority ?? null,
      r.comment ?? null,
      JSON.stringify(r),
      syncedAt,
      ftsRowid
    );
  }
}

function removeCacheRows(cfZoneId: string, ids: string[]): void {
  const delFts = sqlite.prepare(
    'DELETE FROM cf_assets_fts WHERE rowid = (SELECT fts_rowid FROM cf_dns_records_cache WHERE cf_zone_id = ? AND cf_record_id = ?)'
  );
  const del = sqlite.prepare('DELETE FROM cf_dns_records_cache WHERE cf_zone_id = ? AND cf_record_id = ?');
  for (const id of ids) {
    delFts.run(cfZoneId, id);
    del.run(cfZoneId, id);
  }
}

/** Replaces the zone's cached records (and their FTS rows) with `records`. */
export function replaceZoneCache(ctx: ZoneContext, records: DnsRecord[], syncedAt = Date.now()): void {
  sqlite.transaction(() => {
    sqlite.run('DELETE FROM cf_assets_fts WHERE rowid IN (SELECT fts_rowid FROM cf_dns_records_cache WHERE cf_zone_id = ?)', [ctx.zone.cfZoneId]);
    sqlite.run('DELETE FROM cf_dns_records_cache WHERE cf_zone_id = ?', [ctx.zone.cfZoneId]);
    upsertCacheRows(ctx, records, syncedAt);
  })();
  zoneSyncMarker.set(ctx.zone.cfZoneId, syncedAt);
}

/** Lists every live record of the zone from Cloudflare. */
export async function listLiveRecords(ctx: ZoneContext): Promise<DnsRecord[]> {
  return cfFetchAll<DnsRecord>(ctx.auth, dnsPath(ctx), { priority: ctx.priority, perPage: 500 });
}

/** Full sync: Cloudflare → cf_dns_records_cache + cf_assets_fts. Returns the live records. */
export async function syncZoneDns(ctx: ZoneContext): Promise<DnsRecord[]> {
  const records = await listLiveRecords(ctx);
  replaceZoneCache(ctx, records);
  return records;
}

/** Live state of specific records (null = record does not exist). */
export async function getLiveRecordsByIds(ctx: ZoneContext, ids: string[]): Promise<Map<string, DnsRecord | null>> {
  const out = new Map<string, DnsRecord | null>();
  const unique = [...new Set(ids)];
  if (unique.length <= 3) {
    for (const id of unique) {
      try {
        const res = await cfFetch<DnsRecord>(ctx.auth, dnsPath(ctx, `/${encodeURIComponent(id)}`), {
          priority: ctx.priority,
        });
        out.set(id, res.result ?? null);
      } catch (err) {
        if (err instanceof CloudflareApiError && err.status === 404) out.set(id, null);
        else throw err;
      }
    }
    return out;
  }
  const live = await listLiveRecords(ctx);
  const byId = new Map(live.map((r) => [r.id, r]));
  for (const id of unique) out.set(id, byId.get(id) ?? null);
  return out;
}

/** Outcome of one record operation inside a (possibly chunked) DNS batch. */
export interface DnsRecordResult {
  op: 'delete' | 'patch' | 'put' | 'post';
  id: string | null;
  name?: string;
  type?: string;
  status: 'ok' | 'failed' | 'not_attempted';
  error?: string;
}

/**
 * Raised when a chunk of a DNS batch fails. Earlier chunks may already be applied: `partial`
 * holds what Cloudflare confirmed (already mirrored into the local cache) and
 * `recordResults` the per-record status.
 */
export class DnsBatchError extends Error {
  constructor(
    readonly upstream: unknown,
    readonly partial: DnsBatchResult,
    readonly recordResults: DnsRecordResult[]
  ) {
    super(upstream instanceof Error ? upstream.message : String(upstream));
    this.name = 'DnsBatchError';
  }

  get appliedCount(): number {
    return this.recordResults.filter((r) => r.status === 'ok').length;
  }
}

const OP_NAME = { deletes: 'delete', patches: 'patch', puts: 'put', posts: 'post' } as const;

/**
 * Applies record changes through `POST /zones/{zone_id}/dns_records/batch` (deletes → patches
 * → puts → posts, atomic per call), chunked to the Free-plan batch size, and keeps the local
 * cache / FTS index in step with what Cloudflare returned. When a later chunk fails, the
 * chunks already applied stay mirrored in the cache and a DnsBatchError reports them.
 */
export async function applyDnsBatch(ctx: ZoneContext, ops: DnsBatchOps): Promise<DnsBatchResult> {
  const queue: Array<{ kind: keyof DnsBatchOps; item: unknown }> = [
    ...(ops.deletes ?? []).map((item) => ({ kind: 'deletes' as const, item })),
    ...(ops.patches ?? []).map((item) => ({ kind: 'patches' as const, item })),
    ...(ops.puts ?? []).map((item) => ({ kind: 'puts' as const, item })),
    ...(ops.posts ?? []).map((item) => ({ kind: 'posts' as const, item })),
  ];
  const result: DnsBatchResult = { posts: [], patches: [], puts: [], deletes: [], records: [] };
  const describe = (kind: keyof DnsBatchOps, item: unknown) => {
    const it = (item ?? {}) as { id?: string; name?: string; type?: string };
    return { op: OP_NAME[kind], id: it.id ?? null, name: it.name, type: it.type };
  };

  let failure: unknown = null;
  for (let i = 0; i < queue.length; i += DNS_BATCH_CHUNK) {
    const chunk = queue.slice(i, i + DNS_BATCH_CHUNK);
    if (failure) {
      for (const { kind, item } of chunk) result.records.push({ ...describe(kind, item), status: 'not_attempted' });
      continue;
    }
    const body: Record<string, unknown[]> = {};
    for (const { kind, item } of chunk) (body[kind] ??= []).push(item);
    try {
      const res = await cfFetch<Partial<DnsBatchResult>>(ctx.auth, dnsPath(ctx, '/batch'), {
        method: 'POST',
        body,
        priority: ctx.priority,
      });
      const r = res.result ?? {};
      const posts = r.posts ?? [];
      result.posts.push(...posts);
      result.patches.push(...(r.patches ?? []));
      result.puts.push(...(r.puts ?? []));
      // Cloudflare echoes deleted records; fall back to the requested ids.
      const deleted = (r.deletes ?? []).length
        ? (r.deletes ?? []).map((d) => ({ id: d.id }))
        : ((body.deletes ?? []) as Array<{ id: string }>);
      result.deletes.push(...deleted);
      let postIndex = 0;
      for (const { kind, item } of chunk) {
        const d = describe(kind, item);
        if (kind === 'posts') d.id = posts[postIndex++]?.id ?? null;
        result.records.push({ ...d, status: 'ok' });
      }
    } catch (err) {
      failure = err;
      const message = err instanceof Error ? err.message : String(err);
      for (const { kind, item } of chunk) result.records.push({ ...describe(kind, item), status: 'failed', error: message });
    }
  }

  const now = Date.now();
  sqlite.transaction(() => {
    removeCacheRows(
      ctx.zone.cfZoneId,
      result.deletes.map((d) => d.id)
    );
    upsertCacheRows(ctx, [...result.patches, ...result.puts, ...result.posts], now);
  })();
  if (failure) throw new DnsBatchError(failure, result, result.records);
  return result;
}

// ---------------------------------------------------------------------------------------
// Record scan (`/dns_records/scan/trigger`, `/dns_records/scan/review`)
// ---------------------------------------------------------------------------------------

/**
 * How a scanned record fits the zone: `new`, already there (`exists`: same type, name and
 * content), or refused by Cloudflare if accepted (`conflict`: a CNAME next to an A, AAAA or
 * CNAME of the same name).
 */
export type ScanFit = 'new' | 'exists' | 'conflict';

export interface ScannedRecord extends DnsRecord {
  fit: ScanFit;
  /** The zone record that makes it a duplicate or a conflict. */
  clash?: { id: string; type: string; name: string; content: string };
}

/** Starts Cloudflare's asynchronous scan for common records. Results arrive in the review list over time. */
export async function triggerDnsScan(ctx: ZoneContext): Promise<void> {
  await cfFetch(ctx.auth, dnsPath(ctx, '/scan/trigger'), { method: 'POST', priority: ctx.priority });
}

/** Records the scan has found so far that are still waiting to be accepted or rejected. */
export async function listScannedRecords(ctx: ZoneContext): Promise<DnsRecord[]> {
  const res = await cfFetch<DnsRecord[]>(ctx.auth, dnsPath(ctx, '/scan/review'), { priority: ctx.priority });
  return Array.isArray(res.result) ? res.result : [];
}

export function classifyScanned(scanned: DnsRecord[], zone: DnsRecord[]): ScannedRecord[] {
  const host = (name: string) => name.toLowerCase().replace(/\.$/, '');
  const addressLike = (type: string) => ['A', 'AAAA', 'CNAME'].includes(type.toUpperCase());
  const brief = (r: DnsRecord) => ({ id: r.id, type: r.type, name: r.name, content: r.content });
  return scanned.map((rec): ScannedRecord => {
    const type = rec.type.toUpperCase();
    const sameName = zone.filter((r) => host(r.name) === host(rec.name));
    const exact = sameName.find(
      (r) => r.type.toUpperCase() === type && normalizeContent(r.type, r.content) === normalizeContent(type, rec.content)
    );
    if (exact) return { ...rec, fit: 'exists', clash: brief(exact) };
    const conflict = sameName.find(
      (r) => addressLike(r.type) && addressLike(type) && (type === 'CNAME' || r.type.toUpperCase() === 'CNAME')
    );
    if (conflict) return { ...rec, fit: 'conflict', clash: brief(conflict) };
    return { ...rec, fit: 'new' };
  });
}

/**
 * Accepts and rejects scanned records in one call. Accepted records become permanent zone records,
 * which Cloudflare returns with their ids and which join the local cache. Rejected records are dropped.
 */
export async function reviewScannedRecords(
  ctx: ZoneContext,
  accepts: DnsRecord[],
  rejectIds: string[]
): Promise<{ accepted: DnsRecord[]; rejected: string[] }> {
  const res = await cfFetch<{ accepts?: DnsRecord[]; rejects?: string[] }>(ctx.auth, dnsPath(ctx, '/scan/review'), {
    method: 'POST',
    body: { accepts: accepts.map((r) => writableRecord(r)), rejects: rejectIds.map((id) => ({ id })) },
    priority: ctx.priority,
  });
  const accepted = res.result?.accepts ?? [];
  if (accepted.length) sqlite.transaction(() => upsertCacheRows(ctx, accepted, Date.now()))();
  return { accepted, rejected: res.result?.rejects ?? rejectIds };
}

// ---------------------------------------------------------------------------------------
// Normalisation helpers
// ---------------------------------------------------------------------------------------

export function normalizeName(name: string, zoneName: string): string {
  const n = name.trim().toLowerCase();
  const zone = zoneName.toLowerCase().replace(/\.$/, '');
  if (n === '@' || n === '') return zone;
  if (n.endsWith('.')) return n.slice(0, -1);
  if (n === zone || n.endsWith(`.${zone}`)) return n;
  return `${n}.${zone}`;
}

/** TXT contents compare without surrounding quotes / quoted-chunk splitting. */
export function normalizeContent(type: string, content: string): string {
  const t = type.toUpperCase();
  let c = (content ?? '').trim();
  if (t === 'TXT' || t === 'SPF') {
    // Cloudflare may return TXT content quoted (possibly split in 255-byte chunks).
    if (c.startsWith('"') && c.endsWith('"')) {
      const chunks = c.match(/"((?:[^"\\]|\\.)*)"/g) ?? [];
      c = chunks.map((s) => s.slice(1, -1).replace(/\\"/g, '"')).join('');
    }
    return c;
  }
  if (['CNAME', 'NS', 'PTR', 'MX'].includes(t)) return c.toLowerCase().replace(/\.$/, '');
  if (t === 'AAAA') return c.toLowerCase();
  return c;
}

// ---------------------------------------------------------------------------------------
// BIND export / parse
// ---------------------------------------------------------------------------------------

function ownerName(name: string): string {
  return `${name.replace(/\.$/, '')}.`;
}

function quoteTxt(content: string): string {
  const c = normalizeContent('TXT', content);
  const parts: string[] = [];
  for (let i = 0; i < c.length; i += 255) parts.push(`"${c.slice(i, i + 255).replace(/"/g, '\\"')}"`);
  return parts.join(' ') || '""';
}

function fqdn(value: string): string {
  const v = value.trim();
  return v.endsWith('.') ? v : `${v}.`;
}

function bindRdata(r: DnsRecord): string {
  const type = r.type.toUpperCase();
  switch (type) {
    case 'TXT':
    case 'SPF':
      return quoteTxt(r.content);
    case 'CNAME':
    case 'NS':
    case 'PTR':
      return fqdn(r.content);
    case 'MX':
      return `${r.priority ?? 10} ${fqdn(r.content)}`;
    case 'SRV': {
      const d = (r.data ?? {}) as Record<string, unknown>;
      if (d.target !== undefined) return `${d.priority ?? r.priority ?? 0} ${d.weight ?? 0} ${d.port ?? 0} ${fqdn(String(d.target))}`;
      return `${r.priority ?? 0} ${r.content}`;
    }
    case 'CAA': {
      const d = (r.data ?? {}) as Record<string, unknown>;
      if (d.tag !== undefined) return `${d.flags ?? 0} ${d.tag} "${d.value ?? ''}"`;
      return r.content;
    }
    default:
      return r.content;
  }
}

/** Standard BIND zone file; Cloudflare-specific flags are kept in `cf_tags=` comments. */
export function exportBind(zoneName: string, records: DnsRecord[]): string {
  const lines = [
    `;; Zone: ${zoneName}`,
    `;; Exported by Flarehub at ${new Date().toISOString()}`,
    `$ORIGIN ${fqdn(zoneName)}`,
    `$TTL 3600`,
    '',
  ];
  const sorted = [...records].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  for (const r of sorted) {
    const tags: string[] = [];
    if (['A', 'AAAA', 'CNAME'].includes(r.type.toUpperCase())) tags.push(`cf-proxied:${r.proxied ? 'true' : 'false'}`);
    const ttl = r.ttl && r.ttl > 1 ? r.ttl : 1;
    const comment = tags.length ? ` ; cf_tags=${tags.join(',')}` : '';
    lines.push(`${ownerName(r.name)}\t${ttl}\tIN\t${r.type.toUpperCase()}\t${bindRdata(r)}${comment}`);
  }
  return `${lines.join('\n')}\n`;
}

/** A record parsed from an import file (no id yet). */
export interface ParsedRecord extends DnsRecordInput {
  content: string;
  ttl: number;
}

export interface ParseResult {
  records: ParsedRecord[];
  errors: Array<{ line: number; message: string }>;
}

const SUPPORTED_TYPES = new Set(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'PTR', 'SPF', 'HTTPS', 'SVCB', 'DS', 'TLSA', 'NAPTR', 'LOC', 'CERT', 'DNSKEY', 'SMIMEA', 'SSHFP', 'URI']);
const CLASSES = new Set(['IN', 'CH', 'HS']);

/** Splits a zone file into logical entries, joining parenthesised multi-line records. */
function logicalLines(text: string): Array<{ line: number; text: string; comment: string }> {
  const out: Array<{ line: number; text: string; comment: string }> = [];
  const raw = text.replace(/\r\n?/g, '\n').split('\n');
  let buffer = '';
  let comment = '';
  let startLine = 0;
  let depth = 0;
  raw.forEach((line, idx) => {
    // Strip comments outside quotes.
    let inQuote = false;
    let code = '';
    let lineComment = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '"' && line[i - 1] !== '\\') inQuote = !inQuote;
      if (ch === ';' && !inQuote) {
        lineComment = line.slice(i + 1).trim();
        break;
      }
      code += ch;
    }
    if (!buffer) startLine = idx + 1;
    for (const ch of code) {
      if (ch === '(') depth++;
      if (ch === ')') depth = Math.max(0, depth - 1);
    }
    buffer += (buffer ? ' ' : '') + code.replace(/[()]/g, ' ');
    if (lineComment) comment = comment ? `${comment} ${lineComment}` : lineComment;
    // Owner inheritance relies on leading whitespace, so keep it on the first physical line.
    if (depth === 0) {
      if (buffer.trim()) out.push({ line: startLine, text: buffer, comment });
      buffer = '';
      comment = '';
    }
  });
  if (buffer.trim()) out.push({ line: startLine, text: buffer, comment });
  return out;
}

function tokenize(s: string): string[] {
  return s.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? [];
}

const isTtl = (t: string) => /^\d+[smhdw]?$/i.test(t) || /^(\d+[smhdw])+$/i.test(t);

function parseTtl(t: string): number {
  if (/^\d+$/.test(t)) return Number(t);
  let total = 0;
  for (const m of t.toLowerCase().matchAll(/(\d+)([smhdw])/g)) {
    const n = Number(m[1]);
    total += n * ({ s: 1, m: 60, h: 3600, d: 86400, w: 604800 } as Record<string, number>)[m[2]!]!;
  }
  return total;
}

/** Parses a BIND zone file into Cloudflare record inputs (SOA is ignored). */
export function parseBind(text: string, zoneName: string): ParseResult {
  const records: ParsedRecord[] = [];
  const errors: ParseResult['errors'] = [];
  let origin = fqdn(zoneName).toLowerCase();
  let defaultTtl = 1;
  let lastOwner = origin;

  const absolute = (name: string): string => {
    if (name === '@') return origin.replace(/\.$/, '');
    if (name.endsWith('.')) return name.slice(0, -1).toLowerCase();
    return `${name}.${origin}`.replace(/\.$/, '').toLowerCase();
  };

  for (const entry of logicalLines(text)) {
    const startsWithSpace = /^\s/.test(entry.text);
    const tokens = tokenize(entry.text.trim());
    if (!tokens.length) continue;
    const head = tokens[0]!.toUpperCase();
    if (head === '$ORIGIN') {
      origin = fqdn(tokens[1] ?? origin).toLowerCase();
      continue;
    }
    if (head === '$TTL') {
      defaultTtl = parseTtl(tokens[1] ?? '1') || 1;
      continue;
    }
    if (head.startsWith('$')) continue;

    let i = 0;
    let owner = lastOwner;
    if (!startsWithSpace) {
      owner = absolute(tokens[0]!);
      i = 1;
    }
    lastOwner = owner;
    let ttl = defaultTtl;
    // [ttl] [class] or [class] [ttl]
    for (let k = 0; k < 2 && i < tokens.length; k++) {
      const t = tokens[i]!;
      if (isTtl(t)) {
        ttl = parseTtl(t);
        i++;
      } else if (CLASSES.has(t.toUpperCase())) {
        i++;
      }
    }
    const type = tokens[i]?.toUpperCase();
    const rdata = tokens.slice(i + 1);
    if (!type) {
      errors.push({ line: entry.line, message: 'Missing record type' });
      continue;
    }
    if (type === 'SOA') continue;
    if (!SUPPORTED_TYPES.has(type)) {
      errors.push({ line: entry.line, message: `Unsupported record type ${type}` });
      continue;
    }
    if (!rdata.length) {
      errors.push({ line: entry.line, message: `Missing data for ${type} record` });
      continue;
    }
    const proxiedTag = /cf-proxied:(true|false)/i.exec(entry.comment);
    const rec: ParsedRecord = { type, name: owner, content: '', ttl: ttl > 0 ? ttl : 1 };
    if (proxiedTag && ['A', 'AAAA', 'CNAME'].includes(type)) rec.proxied = proxiedTag[1]!.toLowerCase() === 'true';
    const target = (t: string) => absolute(t);

    switch (type) {
      case 'MX':
        rec.priority = Number(rdata[0]);
        rec.content = target(rdata[1] ?? '');
        if (!Number.isFinite(rec.priority) || !rdata[1]) {
          errors.push({ line: entry.line, message: 'MX needs "<priority> <exchange>"' });
          continue;
        }
        break;
      case 'CNAME':
      case 'NS':
      case 'PTR':
        rec.content = target(rdata[0]!);
        break;
      case 'TXT':
      case 'SPF':
        rec.content = rdata.map((p) => (p.startsWith('"') ? p.slice(1, -1).replace(/\\"/g, '"') : p)).join('');
        break;
      case 'SRV': {
        const [priority, weight, port, tgt] = rdata;
        if (tgt === undefined) {
          errors.push({ line: entry.line, message: 'SRV needs "<priority> <weight> <port> <target>"' });
          continue;
        }
        rec.priority = Number(priority);
        rec.data = { priority: Number(priority), weight: Number(weight), port: Number(port), target: target(tgt) };
        rec.content = `${Number(weight)} ${Number(port)} ${target(tgt)}`;
        break;
      }
      case 'CAA': {
        const [flags, tag, ...value] = rdata;
        const v = value.join(' ').replace(/^"|"$/g, '');
        rec.data = { flags: Number(flags), tag, value: v };
        rec.content = `${Number(flags)} ${tag} "${v}"`;
        break;
      }
      default:
        rec.content = rdata.join(' ');
    }
    records.push(rec);
  }
  return { records, errors };
}

/** Accepts `{ records: [...] }`, a bare array, or a Flarehub JSON export. */
export function parseJsonRecords(input: unknown, zoneName: string): ParseResult {
  const list = Array.isArray(input) ? input : (input as { records?: unknown })?.records;
  const errors: ParseResult['errors'] = [];
  const records: ParsedRecord[] = [];
  if (!Array.isArray(list)) return { records, errors: [{ line: 0, message: 'Expected an array of records' }] };
  list.forEach((raw, idx) => {
    const r = raw as Partial<DnsRecord>;
    if (!r || typeof r.type !== 'string' || typeof r.name !== 'string' || (typeof r.content !== 'string' && !r.data)) {
      errors.push({ line: idx + 1, message: 'Each record needs type, name and content' });
      return;
    }
    records.push({
      ...writableRecord(r),
      type: r.type.toUpperCase(),
      name: normalizeName(r.name, zoneName),
      content: String(r.content ?? ''),
      ttl: typeof r.ttl === 'number' && r.ttl > 0 ? r.ttl : 1,
    });
  });
  return { records, errors };
}

// ---------------------------------------------------------------------------------------
// Import diff
// ---------------------------------------------------------------------------------------

export interface ImportDiff {
  added: ParsedRecord[];
  modified: Array<{ id: string; before: DnsRecord; after: ParsedRecord; changes: string[] }>;
  unchanged: DnsRecord[];
  removed: DnsRecord[];
  summary: { added: number; modified: number; unchanged: number; removed: number };
}

function fieldChanges(before: DnsRecord, after: ParsedRecord): string[] {
  const changes: string[] = [];
  if (normalizeContent(before.type, before.content) !== normalizeContent(after.type, after.content)) changes.push('content');
  if ((before.ttl ?? 1) !== (after.ttl ?? 1)) changes.push('ttl');
  if (after.proxied !== undefined && Boolean(before.proxied) !== after.proxied) changes.push('proxied');
  if (after.priority !== undefined && (before.priority ?? null) !== after.priority) changes.push('priority');
  if (after.comment !== undefined && (before.comment ?? '') !== (after.comment ?? '')) changes.push('comment');
  return changes;
}

/**
 * Four-way diff between the zone's current records and an import:
 * 1. same type + name + content → unchanged, or modified when TTL / proxied / priority differ;
 * 2. otherwise, when exactly one unmatched current record shares type + name → modified;
 * 3. remaining imported records → added; remaining current records → removed.
 * SOA and apex NS records managed by Cloudflare are never reported as removed.
 */
export function diffImport(current: DnsRecord[], imported: ParsedRecord[], zoneName: string): ImportDiff {
  const zone = zoneName.toLowerCase();
  const unmatched = new Set(current.map((r) => r.id));
  const key = (type: string, name: string) => `${type.toUpperCase()}|${name.toLowerCase().replace(/\.$/, '')}`;
  const byKey = new Map<string, DnsRecord[]>();
  for (const r of current) {
    const k = key(r.type, r.name);
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }

  const diff: ImportDiff = {
    added: [],
    modified: [],
    unchanged: [],
    removed: [],
    summary: { added: 0, modified: 0, unchanged: 0, removed: 0 },
  };
  const pending: ParsedRecord[] = [];

  for (const rec of imported) {
    const candidates = (byKey.get(key(rec.type, rec.name)) ?? []).filter((r) => unmatched.has(r.id));
    const exact = candidates.find(
      (r) => normalizeContent(r.type, r.content) === normalizeContent(rec.type, rec.content)
    );
    if (exact) {
      unmatched.delete(exact.id);
      const changes = fieldChanges(exact, rec);
      if (changes.length) diff.modified.push({ id: exact.id, before: exact, after: rec, changes });
      else diff.unchanged.push(exact);
    } else {
      pending.push(rec);
    }
  }
  for (const rec of pending) {
    const candidates = (byKey.get(key(rec.type, rec.name)) ?? []).filter((r) => unmatched.has(r.id));
    const importedSiblings = pending.filter((p) => key(p.type, p.name) === key(rec.type, rec.name)).length;
    if (candidates.length === 1 && importedSiblings === 1) {
      const before = candidates[0]!;
      unmatched.delete(before.id);
      diff.modified.push({ id: before.id, before, after: rec, changes: fieldChanges(before, rec) });
    } else {
      diff.added.push(rec);
    }
  }
  for (const r of current) {
    if (!unmatched.has(r.id)) continue;
    if (r.type.toUpperCase() === 'SOA') continue;
    if (r.type.toUpperCase() === 'NS' && r.name.toLowerCase() === zone) continue;
    diff.removed.push(r);
  }
  diff.summary = {
    added: diff.added.length,
    modified: diff.modified.length,
    unchanged: diff.unchanged.length,
    removed: diff.removed.length,
  };
  return diff;
}

// ---------------------------------------------------------------------------------------
// Cross-account reverse search & bulk replace
// ---------------------------------------------------------------------------------------

export interface ReverseSearchHit {
  cfZoneId: string;
  cfAccountId: string;
  zoneName: string;
  record: DnsRecord;
}

interface SearchRow {
  cf_zone_id: string;
  raw_json: string;
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isHex = (c: string | undefined) => c !== undefined && /^[0-9a-f]$/i.test(c);

/**
 * Whether the occurrence of the IP address `ip` at `index` of `text` is that whole address rather
 * than part of a longer one: 203.0.113.10 inside 203.0.113.100 or 10.203.0.113.10, 2001:db8::1
 * inside 2001:db8::10 or 2001:db8::1:5. Anything else may surround it (`ip4:…/32`, quotes, a
 * hostname such as 203.0.113.10.nip.io).
 */
function wholeAddressAt(text: string, index: number, ip: string, family: 4 | 6): boolean {
  const before = text[index - 1];
  const after = text[index + ip.length];
  if (family === 4) {
    if (isDigit(before) || (before === '.' && isDigit(text[index - 2]))) return false;
    return !(isDigit(after) || (after === '.' && isDigit(text[index + ip.length + 1])));
  }
  if (isHex(before) || isHex(after) || after === ':') return false;
  // A colon before the address only belongs to SPF's `ip6:` prefix; otherwise it is a longer address.
  return before !== ':' || /ip6:$/i.test(text.slice(0, index));
}

/**
 * Start offsets of the occurrences of `find` in `content` (case-insensitive) that a "contains"
 * search or replace acts on: every occurrence, or for an IP address only whole addresses.
 */
function containedAt(content: string, find: string): number[] {
  const out: number[] = [];
  if (!find) return out;
  const family = isIP(find);
  // Offsets come from the original text: lower-casing can change the length of some characters.
  const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  for (let m = re.exec(content); m; m = re.exec(content)) {
    if (family === 0 || wholeAddressAt(content, m.index, find, family as 4 | 6)) {
      out.push(m.index);
    } else {
      // Not a whole address here: look again from the next character, not after this one.
      re.lastIndex = m.index + 1;
    }
  }
  return out;
}

/**
 * Finds cached records whose content matches `q` (exact, case-insensitive) or contains it,
 * restricted to `zoneIds` (the caller's authorized zones, resolved by RBAC beforehand). An IP
 * address only matches whole addresses: 203.0.113.10 does not find 203.0.113.100.
 */
export function reverseSearch(
  q: string,
  zones: Array<{ cfZoneId: string; cfAccountId: string; name: string }>,
  opts: { mode?: 'exact' | 'contains'; types?: string[]; limit?: number } = {}
): ReverseSearchHit[] {
  if (!zones.length) return [];
  const byId = new Map(zones.map((z) => [z.cfZoneId, z]));
  const needle = q.trim();
  const mode = opts.mode ?? 'contains';
  const like = `%${needle.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const rows = sqlite
    .query<SearchRow, [string, string, string, string, number]>(
      `SELECT cf_zone_id, raw_json FROM cf_dns_records_cache
        WHERE cf_zone_id IN (SELECT value FROM json_each(?1))
          AND (content = ?2 COLLATE NOCASE OR (?4 = 'contains' AND content LIKE ?3 ESCAPE '\\'))
        ORDER BY name
        LIMIT ?5`
    )
    .all(JSON.stringify([...byId.keys()]), needle, like, mode, opts.limit ?? 2000);
  const types = opts.types?.map((t) => t.toUpperCase());
  return rows
    .map((r) => {
      const z = byId.get(r.cf_zone_id)!;
      return { cfZoneId: z.cfZoneId, cfAccountId: z.cfAccountId, zoneName: z.name, record: JSON.parse(r.raw_json) as DnsRecord };
    })
    .filter((h) => !types?.length || types.includes(h.record.type.toUpperCase()))
    .filter((h) => mode === 'exact' || containedAt(h.record.content ?? '', needle).length > 0);
}

export interface ReplacementChange {
  cfZoneId: string;
  zoneName: string;
  recordId: string;
  type: string;
  name: string;
  before: string;
  after: string;
}

/**
 * The new content of a record for a find/replace, or null when it does not match. In "contains"
 * mode every occurrence is replaced, except that an IP address is only replaced where it stands
 * as a whole address (see {@link reverseSearch}). `replace` is inserted literally.
 */
export function replaceContent(content: string, find: string, replace: string, mode: 'exact' | 'contains'): string | null {
  if (content.toLowerCase() === find.toLowerCase()) return replace;
  if (mode !== 'contains') return null;
  const at = containedAt(content, find);
  if (!at.length) return null;
  let out = '';
  let from = 0;
  for (const i of at) {
    out += content.slice(from, i) + replace;
    from = i + find.length;
  }
  return out + content.slice(from);
}

export function planReplacement(
  hits: ReverseSearchHit[],
  find: string,
  replace: string,
  mode: 'exact' | 'contains'
): ReplacementChange[] {
  const out: ReplacementChange[] = [];
  for (const h of hits) {
    const after = replaceContent(h.record.content, find, replace, mode);
    if (after === null || after === h.record.content) continue;
    out.push({
      cfZoneId: h.cfZoneId,
      zoneName: h.zoneName,
      recordId: h.record.id,
      type: h.record.type,
      name: h.record.name,
      before: h.record.content,
      after,
    });
  }
  return out;
}
