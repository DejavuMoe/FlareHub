import { Hono } from 'hono';
import { z } from 'zod';
import { hasCapability } from '../auth/rbac';
import { requireAuth, requireCapability } from '../auth/session';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  DNS_CACHE_STALE_MS,
  classifyScanned,
  diffImport,
  exportBind,
  getCachedRecords,
  lastDnsSync,
  listScannedRecords,
  parseBind,
  parseJsonRecords,
  planReplacement,
  reverseSearch,
  reviewScannedRecords,
  syncZoneDns,
  triggerDnsScan,
  writableRecord,
  type DnsBatchOps,
  type DnsRecord,
  type ParseResult,
} from '../services/dns';
import { dnsIndexCoverage, refreshDnsIndex, syncZoneIndex, waitForSyncs } from '../services/dns-index';
import { auditedWrite } from '../services/dev-platform';
import { DnsChangeError, executeDnsChange, executeDnsCreation } from '../services/snapshots';
import {
  bulkJobsDraining,
  createBulkJob,
  finalizeBulkJob,
  getBulkJob,
  markBulkJobRunning,
  updateBulkItem,
} from '../services/power-tweaks';
import {
  actorFrom,
  listDistinctZones,
  principalCan,
  resolveZoneFor,
  zoneFromRequest,
  type ZoneContext,
} from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------

const RecordType = z
  .string()
  .trim()
  .min(1)
  .max(10)
  .transform((s) => s.toUpperCase());

const RecordSchema = z.object({
  type: RecordType,
  name: z.string().trim().min(1).max(255),
  content: z.string().max(4096).optional(),
  ttl: z.number().int().min(1).max(86400).optional(),
  proxied: z.boolean().optional(),
  priority: z.number().int().min(0).max(65535).optional(),
  comment: z.string().max(500).nullable().optional(),
  tags: z.array(z.string().max(100)).max(20).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
const RecordPatchSchema = RecordSchema.partial().refine((v) => Object.keys(v).length > 0, 'Nothing to update');

const ListQuery = z.object({
  refresh: z.enum(['true', 'false']).optional(),
  type: z.string().trim().optional(),
  q: z.string().trim().max(200).optional(),
});

const BatchSchema = z
  .object({
    action: z.enum(['set_proxied', 'set_ttl', 'delete']),
    recordIds: z.array(z.string().min(1)).min(1).max(1000),
    proxied: z.boolean().optional(),
    ttl: z.number().int().min(1).max(86400).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.action === 'set_proxied' && v.proxied === undefined) ctx.addIssue({ code: 'custom', path: ['proxied'], message: 'proxied is required' });
    if (v.action === 'set_ttl' && v.ttl === undefined) ctx.addIssue({ code: 'custom', path: ['ttl'], message: 'ttl is required' });
  });

const ExportQuery = z.object({ format: z.enum(['bind', 'json']).default('bind') });

const ImportSchema = z.object({
  format: z.enum(['bind', 'json']),
  content: z.union([z.string().max(5_000_000), z.array(z.unknown()), z.record(z.string(), z.unknown())]),
  removeMissing: z.boolean().default(false),
});

const ScanId = z.string().trim().min(1).max(32);
const ScanReviewSchema = z
  .object({
    accept: z.array(ScanId).max(500).default([]),
    reject: z.array(ScanId).max(500).default([]),
  })
  .strict()
  .refine((v) => v.accept.length + v.reject.length > 0, 'Nothing to review')
  .refine((v) => !v.accept.some((id) => v.reject.includes(id)), 'A record cannot be both accepted and rejected');

const ReverseQuery = z.object({
  q: z.string().trim().min(1).max(255),
  /** Re-sync every visible zone from Cloudflare before searching. */
  refresh: z.enum(['true', 'false']).optional(),
  mode: z.enum(['exact', 'contains']).default('contains'),
  types: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

const BulkReplaceSchema = z.object({
  find: z.string().trim().min(1).max(255),
  replace: z.string().trim().min(1).max(4096),
  mode: z.enum(['exact', 'contains']).default('exact'),
  types: z.array(RecordType).max(20).optional(),
  zoneIds: z.array(z.string().min(1)).max(1000).optional(),
});
const BulkExecuteSchema = BulkReplaceSchema.extend({
  /** Records picked in the preview; omitted = every writable match. */
  selection: z.array(z.object({ zoneId: z.string().min(1), recordId: z.string().min(1) })).max(5000).optional(),
});

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

/** SWR background refresh at background priority, shared with the search index's syncs of the zone. */
function revalidateInBackground(ctx: ZoneContext): boolean {
  void syncZoneIndex(ctx.zone, 'background');
  return true;
}

/**
 * How long cross-account search waits for zones that have never been synced before it answers.
 * Zones still syncing afterwards are reported in `coverage.syncing`, and the page polls.
 */
const INDEX_WAIT_MS = 8_000;

async function liveOrCached(ctx: ZoneContext, forceLive = false): Promise<DnsRecord[]> {
  if (forceLive || lastDnsSync(ctx.zone.cfZoneId) === null) return syncZoneDns(ctx);
  return getCachedRecords(ctx.zone.cfZoneId).records;
}

function parseImport(body: z.infer<typeof ImportSchema>, zoneName: string): ParseResult {
  if (body.format === 'bind') {
    if (typeof body.content !== 'string') throw new ApiError(400, 'BIND import expects content as a string');
    return parseBind(body.content, zoneName);
  }
  let input: unknown = body.content;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      throw new ApiError(400, 'JSON import content is not valid JSON');
    }
  }
  return parseJsonRecords(input, zoneName);
}

// ---------------------------------------------------------------------------------------
// `/api/zones/:zoneId/dns`
// ---------------------------------------------------------------------------------------

export const zoneDnsRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(ListQuery), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { refresh, type, q } = c.req.valid('query');
    const last = lastDnsSync(ctx.zone.cfZoneId);
    let records: DnsRecord[];
    let source: 'cache' | 'cloudflare' = 'cache';
    let stale = false;
    if (refresh === 'true' || last === null) {
      records = await syncZoneDns(ctx);
      source = 'cloudflare';
    } else {
      records = getCachedRecords(ctx.zone.cfZoneId).records;
      if (Date.now() - last > DNS_CACHE_STALE_MS) stale = revalidateInBackground(ctx);
    }
    const needle = q?.toLowerCase();
    const filtered = records.filter(
      (r) =>
        (!type || r.type.toUpperCase() === type.toUpperCase()) &&
        (!needle || r.name.toLowerCase().includes(needle) || (r.content ?? '').toLowerCase().includes(needle))
    );
    return c.json({
      zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan },
      source,
      syncedAt: lastDnsSync(ctx.zone.cfZoneId),
      revalidating: stale,
      records: filtered,
    });
  })

  .post('/', jsonBody(RecordSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const input = c.req.valid('json');
    const res = await executeDnsChange(ctx, { posts: [writableRecord(input)] }, {
      actor: actorFrom(c),
      action: 'dns.create',
      summary: `Create ${input.type} ${input.name}`,
      beforeStates: new Map(),
    });
    return c.json({ record: res.result.posts[0] ?? null, snapshotId: res.snapshotId }, 201);
  })

  .get('/export', queryParams(ExportQuery), async (c) => {
    const ctx = await zoneFromRequest(c);
    const records = await liveOrCached(ctx);
    if (c.req.valid('query').format === 'json') {
      return c.json({ zone: ctx.zone.name, exportedAt: new Date().toISOString(), records });
    }
    return c.body(exportBind(ctx.zone.name, records), 200, {
      'Content-Type': 'text/dns; charset=utf-8',
      'Content-Disposition': `attachment; filename="${ctx.zone.name}.zone"`,
    });
  })

  .post('/import/preview', jsonBody(ImportSchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    const body = c.req.valid('json');
    const parsed = parseImport(body, ctx.zone.name);
    const current = await syncZoneDns(ctx);
    const diff = diffImport(current, parsed.records, ctx.zone.name);
    return c.json({ zone: ctx.zone.name, removeMissing: body.removeMissing, parseErrors: parsed.errors, ...diff });
  })

  .post('/import/apply', jsonBody(ImportSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const body = c.req.valid('json');
    const parsed = parseImport(body, ctx.zone.name);
    if (parsed.errors.length) {
      throw new ApiError(422, 'The import has parse errors; fix them (see preview) before applying', {
        parseErrors: parsed.errors,
      });
    }
    const current = await syncZoneDns(ctx);
    const diff = diffImport(current, parsed.records, ctx.zone.name);
    const ops: Required<DnsBatchOps> = {
      posts: diff.added.map((r) => writableRecord(r)),
      puts: diff.modified.map((m) => ({
        id: m.id,
        ...writableRecord({ proxied: m.before.proxied, comment: m.before.comment, ...m.after }),
      })),
      patches: [],
      deletes: body.removeMissing ? diff.removed.map((r) => ({ id: r.id })) : [],
    };
    if (!ops.posts.length && !ops.puts.length && !ops.deletes.length) {
      return c.json({ applied: false, snapshotId: null, summary: diff.summary });
    }
    const before = new Map<string, DnsRecord | null>(current.map((r) => [r.id, r]));
    const res = await executeDnsChange(ctx, ops, {
      actor: actorFrom(c),
      action: 'dns.import',
      summary: `Import ${body.format.toUpperCase()}: +${ops.posts.length} ~${ops.puts.length} -${ops.deletes.length}`,
      beforeStates: before,
    });
    return c.json({
      applied: true,
      snapshotId: res.snapshotId,
      summary: { ...diff.summary, removedApplied: ops.deletes.length },
      created: res.result.posts.length,
      updated: res.result.puts.length,
      deleted: res.result.deletes.length,
    });
  })

  .post('/batch', jsonBody(BatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const body = c.req.valid('json');
    const live = await syncZoneDns(ctx);
    const byId = new Map(live.map((r) => [r.id, r]));
    const missing = body.recordIds.filter((id) => !byId.has(id));
    if (missing.length) throw new ApiError(404, `Records not found in zone: ${missing.slice(0, 10).join(', ')}`, { missing });
    const ops: DnsBatchOps = {};
    let skipped: string[] = [];
    if (body.action === 'delete') {
      ops.deletes = body.recordIds.map((id) => ({ id }));
    } else if (body.action === 'set_proxied') {
      const proxiable = body.recordIds.filter((id) => ['A', 'AAAA', 'CNAME'].includes(byId.get(id)!.type.toUpperCase()));
      skipped = body.recordIds.filter((id) => !proxiable.includes(id));
      ops.patches = proxiable.map((id) => ({ id, proxied: body.proxied! }));
    } else {
      ops.patches = body.recordIds.map((id) => ({ id, ttl: body.ttl! }));
    }
    if (!(ops.patches?.length || ops.deletes?.length)) {
      return c.json({ snapshotId: null, updated: 0, deleted: 0, skipped });
    }
    const res = await executeDnsChange(ctx, ops, {
      actor: actorFrom(c),
      action: `dns.batch.${body.action}`,
      summary: `Batch ${body.action} on ${body.recordIds.length - skipped.length} record(s)`,
      beforeStates: new Map(body.recordIds.map((id) => [id, byId.get(id) ?? null])),
    });
    return c.json({
      snapshotId: res.snapshotId,
      updated: res.result.patches.length,
      deleted: res.result.deletes.length,
      skipped,
    });
  })

  // --- Record scan ------------------------------------------------------------------------
  // Cloudflare looks up common names (apex, www, mail, MX, TXT, …) at the zone's current DNS
  // provider. Found records wait in a review list until they are accepted into the zone or rejected.

  .get('/scan', async (c) => {
    const ctx = await zoneFromRequest(c);
    const [scanned, current] = await Promise.all([listScannedRecords(ctx), liveOrCached(ctx)]);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, records: classifyScanned(scanned, current) });
  })

  .post('/scan', async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    await auditedWrite(
      { actor: actorFrom(c), action: 'dns.scan', targetScope: `zone:${ctx.zone.cfZoneId}`, summary: `Scan ${ctx.zone.name} for common DNS records`, secret: ctx.auth.secret },
      () => triggerDnsScan(ctx)
    );
    return c.json({ triggered: true }, 202);
  })

  .post('/scan/review', jsonBody(ScanReviewSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const body = c.req.valid('json');
    const actor = actorFrom(c);
    // Accepted records are sent as Cloudflare listed them, never as the client describes them.
    const scanned = new Map((await listScannedRecords(ctx)).map((r) => [r.id, r]));
    const missing = [...body.accept, ...body.reject].filter((id) => !scanned.has(id));
    if (missing.length) {
      throw new ApiError(409, 'Some scanned records are no longer waiting for review; reload the list', { missing });
    }
    const accepts = [...new Set(body.accept)].map((id) => scanned.get(id)!);
    const rejects = [...new Set(body.reject)];
    const names = accepts.slice(0, 5).map((r) => `${r.type} ${r.name}`).join(', ');
    const summary = `Review scanned records: ${accepts.length} accepted${accepts.length ? ` (${names}${accepts.length > 5 ? ', …' : ''})` : ''}, ${rejects.length} rejected`;
    if (!accepts.length) {
      const res = await auditedWrite(
        { actor, action: 'dns.scan.review', targetScope: `zone:${ctx.zone.cfZoneId}`, summary: `${summary} (${ctx.zone.name})`, secret: ctx.auth.secret },
        () => reviewScannedRecords(ctx, [], rejects)
      );
      return c.json({ accepted: [], rejected: res.rejected, snapshotId: null });
    }
    const res = await executeDnsCreation(ctx, { actor, action: 'dns.scan.review', summary }, async () => {
      const out = await reviewScannedRecords(ctx, accepts, rejects);
      return { ...out, created: out.accepted };
    });
    return c.json({ accepted: res.result.accepted, rejected: res.result.rejected, snapshotId: res.snapshotId });
  })

  .patch('/:recordId', jsonBody(RecordPatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const id = c.req.param('recordId');
    const patch = c.req.valid('json');
    const res = await executeDnsChange(ctx, { patches: [{ id, ...patch }] }, {
      actor: actorFrom(c),
      action: 'dns.update',
      summary: `Update record ${id} (${Object.keys(patch).join(', ')})`,
    });
    return c.json({ record: res.result.patches[0] ?? null, snapshotId: res.snapshotId });
  })

  .delete('/:recordId', async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const id = c.req.param('recordId');
    const res = await executeDnsChange(ctx, { deletes: [{ id }] }, {
      actor: actorFrom(c),
      action: 'dns.delete',
      summary: `Delete record ${id}`,
    });
    return c.json({ deleted: res.result.deletes.map((d) => d.id), snapshotId: res.snapshotId });
  });

// ---------------------------------------------------------------------------------------
// `/api/dns` — cross-account reverse search & bulk replace
// ---------------------------------------------------------------------------------------

function zonesVisibleTo(principal: Parameters<typeof principalCan>[0], restrictTo?: string[]) {
  const only = restrictTo?.length ? new Set(restrictTo) : null;
  return listDistinctZones().filter((z) => (!only || only.has(z.cfZoneId)) && principalCan(principal, z, 'asset:read'));
}

async function planBulkReplace(principal: Parameters<typeof principalCan>[0], body: z.infer<typeof BulkReplaceSchema>) {
  const zones = zonesVisibleTo(principal, body.zoneIds);
  await waitForSyncs(refreshDnsIndex(zones, { maxAgeMs: DNS_CACHE_STALE_MS, priority: 'interactive' }), INDEX_WAIT_MS);
  const hits = reverseSearch(body.find, zones, { mode: body.mode, types: body.types, limit: 5000 });
  const changes = planReplacement(hits, body.find, body.replace, body.mode);
  const zoneById = new Map(zones.map((z) => [z.cfZoneId, z]));
  // Writable needs both `dns:write` and `bulk:execute` on that record's own zone/account.
  return changes.map((ch) => {
    const zone = zoneById.get(ch.cfZoneId)!;
    return { ...ch, writable: principalCan(principal, zone, 'dns:write') && principalCan(principal, zone, 'bulk:execute') };
  });
}

export const dnsRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('asset:read'))

  .get('/reverse-search', queryParams(ReverseQuery), async (c) => {
    const principal = c.get('principal');
    const { q, mode, types, limit, refresh } = c.req.valid('query');
    const zones = zonesVisibleTo(principal);
    // Search reads the local cache: bring zones nobody has opened yet into it first (bounded wait),
    // and refresh out-of-date zones in the background.
    const syncs = refreshDnsIndex(zones, { maxAgeMs: DNS_CACHE_STALE_MS, force: refresh === 'true', priority: 'interactive' });
    await waitForSyncs(syncs, INDEX_WAIT_MS);
    const hits = reverseSearch(q, zones, {
      mode,
      types: types ? types.split(',').map((t) => t.trim()).filter(Boolean) : undefined,
      limit,
    });
    const byZone = new Map<string, { cfZoneId: string; zoneName: string; cfAccountId: string; count: number }>();
    for (const h of hits) {
      const z = byZone.get(h.cfZoneId) ?? { cfZoneId: h.cfZoneId, zoneName: h.zoneName, cfAccountId: h.cfAccountId, count: 0 };
      z.count++;
      byZone.set(h.cfZoneId, z);
    }
    return c.json({
      query: q,
      mode,
      total: hits.length,
      zones: [...byZone.values()],
      accounts: [...new Set(hits.map((h) => h.cfAccountId))],
      results: hits.map((h) => ({
        cfZoneId: h.cfZoneId,
        cfAccountId: h.cfAccountId,
        zoneName: h.zoneName,
        record: {
          id: h.record.id,
          type: h.record.type,
          name: h.record.name,
          content: h.record.content,
          proxied: Boolean(h.record.proxied),
          ttl: h.record.ttl,
        },
      })),
      coverage: dnsIndexCoverage(zones),
      note: 'Results come from the local DNS cache of every visible zone; pass refresh=true to re-sync all of them first.',
    });
  })

  .post('/bulk-replace/preview', jsonBody(BulkReplaceSchema), async (c) => {
    const body = c.req.valid('json');
    const changes = await planBulkReplace(c.get('principal'), body);
    return c.json({
      dryRun: true,
      find: body.find,
      replace: body.replace,
      mode: body.mode,
      total: changes.length,
      writable: changes.filter((ch) => ch.writable).length,
      zones: [...new Set(changes.map((ch) => ch.cfZoneId))].length,
      changes,
    });
  })

  .post('/bulk-replace/execute', requireCapability('bulk:execute'), jsonBody(BulkExecuteSchema), async (c) => {
    const principal = c.get('principal');
    if (!hasCapability(principal, 'dns:write')) throw new ApiError(403, "Forbidden: missing capability 'dns:write'");
    const body = c.req.valid('json');
    let changes = await planBulkReplace(principal, body);
    if (body.selection) {
      const picked = new Set(body.selection.map((s) => `${s.zoneId}|${s.recordId}`));
      changes = changes.filter((ch) => picked.has(`${ch.cfZoneId}|${ch.recordId}`));
    }
    const denied = changes.filter((ch) => !ch.writable);
    if (body.selection && denied.length) {
      throw new ApiError(403, `Forbidden: 'dns:write' or 'bulk:execute' is missing for ${denied.length} selected record(s)`, {
        zones: [...new Set(denied.map((d) => d.zoneName))],
      });
    }
    changes = changes.filter((ch) => ch.writable);
    if (!changes.length) throw new ApiError(404, 'No matching records to replace');

    const actor = actorFrom(c);
    const jobId = createBulkJob({
      kind: 'dns_bulk_replace',
      params: { find: body.find, replace: body.replace, mode: body.mode },
      createdBy: actor.userId,
      items: changes.map((ch) => ({
        cfZoneId: ch.cfZoneId,
        zoneName: ch.zoneName,
        target: `dns:${ch.recordId}`,
        beforeJson: JSON.stringify(ch.before),
        afterJson: JSON.stringify(ch.after),
      })),
    });
    markBulkJobRunning(jobId);
    const items = getBulkJob(jobId)!.items;
    const itemsByZone = new Map<string, typeof items>();
    for (const it of items) itemsByZone.set(it.cfZoneId, [...(itemsByZone.get(it.cfZoneId) ?? []), it]);

    const exhausted = new Set<string>();
    for (const [zoneId, zoneItems] of itemsByZone) {
      // Shutting down: stop between zones, finalizeBulkJob closes what is left as interrupted.
      if (bulkJobsDraining()) break;
      let ctx: ZoneContext;
      try {
        ctx = await resolveZoneFor(principal, zoneId, 'dns:write', 'background');
      } catch (err) {
        for (const it of zoneItems) updateBulkItem(it.id, { status: 'failed', error: (err as Error).message });
        continue;
      }
      if (exhausted.has(ctx.zone.credentialId)) {
        for (const it of zoneItems) updateBulkItem(it.id, { status: 'skipped', error: 'Deferred: rate-limit budget exhausted' });
        continue;
      }
      try {
        // Re-read live records so a record changed since the preview is never overwritten.
        const live = new Map((await syncZoneDns(ctx)).map((r) => [r.id, r]));
        const patches: Array<{ id: string; content: string }> = [];
        const before = new Map<string, DnsRecord | null>();
        for (const it of zoneItems) {
          const recordId = it.target.slice(4);
          const rec = live.get(recordId);
          const expected = JSON.parse(it.beforeJson ?? 'null') as string;
          if (!rec || rec.content !== expected) {
            updateBulkItem(it.id, { status: 'skipped', error: 'Record changed or removed since the preview' });
            continue;
          }
          patches.push({ id: recordId, content: JSON.parse(it.afterJson ?? 'null') as string });
          before.set(recordId, rec);
        }
        if (!patches.length) continue;
        const res = await executeDnsChange(ctx, { patches }, {
          actor,
          action: 'dns.bulk_replace',
          summary: `Bulk replace '${body.find}' → '${body.replace}' on ${patches.length} record(s)`,
          beforeStates: before,
        });
        const done = new Set(res.result.patches.map((r) => r.id));
        for (const it of zoneItems) {
          const recordId = it.target.slice(4);
          if (!before.has(recordId)) continue;
          updateBulkItem(it.id, done.has(recordId) ? { status: 'ok', snapshotId: res.snapshotId } : { status: 'failed', error: 'Not confirmed by Cloudflare' });
        }
      } catch (err) {
        const rateLimited = err instanceof RateLimitExceededError || (err instanceof DnsChangeError && err.rateLimited);
        if (rateLimited) exhausted.add(ctx.zone.credentialId);
        const message = sanitizeUpstreamMessage(err instanceof DnsChangeError ? err.upstream : err, [ctx.auth.secret]);
        // A partially applied batch reports per record; the kept snapshot covers every record.
        const perRecord = new Map(
          (err instanceof DnsChangeError ? err.recordResults : []).map((r) => [r.id, r] as const)
        );
        const snapshotId = err instanceof DnsChangeError ? err.snapshotId : null;
        for (const it of zoneItems) {
          if (getBulkJob(jobId)!.items.find((x) => x.id === it.id)?.status !== 'pending') continue;
          const r = perRecord.get(it.target.slice(4));
          if (r?.status === 'ok') updateBulkItem(it.id, { status: 'ok', snapshotId });
          else if (r?.status === 'not_attempted' || (!r && rateLimited)) {
            updateBulkItem(it.id, { status: 'skipped', error: `Not attempted: ${message}`, snapshotId });
          } else updateBulkItem(it.id, { status: rateLimited ? 'skipped' : 'failed', error: message, snapshotId });
        }
      }
    }
    const job = finalizeBulkJob(jobId);
    const final = getBulkJob(jobId)!;
    return c.json({
      jobId,
      status: job.status,
      report: { total: job.totalItems, ok: job.okItems, failed: job.failedItems, skipped: job.skippedItems },
      items: final.items.map((it) => ({
        cfZoneId: it.cfZoneId,
        zoneName: it.zoneName,
        recordId: it.target.slice(4),
        before: JSON.parse(it.beforeJson ?? 'null'),
        after: JSON.parse(it.afterJson ?? 'null'),
        status: it.status,
        error: it.error,
        snapshotId: it.snapshotId,
      })),
    });
  });
