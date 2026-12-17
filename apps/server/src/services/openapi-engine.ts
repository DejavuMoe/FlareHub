import { randomUUID } from 'node:crypto';
import type { Capability } from '@flarehub/shared';
import { sqlite } from '../db';
import type { AuthPrincipal } from '../auth/rbac';
import { hasCapability } from '../auth/rbac';
import { resolveScopeFilter } from '../auth/scope';
import { CF_API_BASE, CloudflareApiError, assertCloudflareApiUrl, cfFetch, type CfAuth } from '../cloudflare/client';
import { sanitizeUpstreamMessage, withholdPrivateKeys } from '../cloudflare/redact';
import { PREFERRED_CREDENTIAL_ORDER, credentialToAuth, getCredentialRow } from '../cloudflare/credential-store';
import { ApiError } from '../lib/errors';
import { buildFtsQuery } from '../routes/assets';
import {
  extractOperations,
  isRetiredOperation,
  OPENAPI_CATEGORIES,
  pathParamNames,
  replaceOpenApiIndex,
  type OpenApiCategory,
  type OpenApiParameter,
  type RiskLevel,
} from './openapi-index';
import { getLiveRecordsByIds } from './dns';
import { captureSnapshot, getSnapshot, updateSnapshotState, type SnapshotPayload } from './snapshots';
import { findZone, normalizePlan, type ZoneContext, type ZoneRow } from './zone-context';
import { readResource, type ResourceRef } from './zone-resources';

export const OPENAPI_SCHEMA_URL =
  process.env.FLAREHUB_OPENAPI_SCHEMA_URL || 'https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json';
const GITHUB_COMMIT_URL = 'https://api.github.com/repos/cloudflare/api-schemas/commits/main';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let schemaFetch: FetchLike = (input, init) => fetch(input, init);

/** Overrides the transport used to download the OpenAPI schema (tests / air-gapped mirrors). */
export function setOpenApiFetch(impl?: FetchLike): void {
  schemaFetch = impl ?? ((input, init) => fetch(input, init));
}

export interface OperationSummary {
  operationId: string;
  method: string;
  path: string;
  tag: string;
  summary: string;
  riskLevel: RiskLevel;
  category: OpenApiCategory;
}

export interface OperationDetail extends OperationSummary {
  description: string;
  parameters: OpenApiParameter[];
  requestBody: unknown;
  permissions: string[];
  requiredCapability: Capability;
}

interface OpRow {
  operation_id: string;
  method: string;
  path: string;
  tag: string;
  summary: string;
  description: string;
  risk_level: string;
  spec_json: string;
  category: OpenApiCategory;
}

function toSummary(r: OpRow): OperationSummary {
  return {
    operationId: r.operation_id,
    method: r.method,
    path: r.path,
    tag: r.tag,
    summary: r.summary,
    riskLevel: r.risk_level as RiskLevel,
    category: r.category,
  };
}

/** Capability needed to execute an operation: reads need `openapi:read`, writes `openapi:execute_write`. */
export function capabilityForOperation(op: { method: string; riskLevel: RiskLevel }): Capability {
  return op.riskLevel === 'L0' ? 'openapi:read' : 'openapi:execute_write';
}

export function getOpenApiMeta() {
  const row = sqlite
    .query<{ source: string; schema_commit_sha: string | null; synced_at: number; operation_count: number }, []>(
      `SELECT source, schema_commit_sha, synced_at, operation_count FROM openapi_meta WHERE id = 'current'`
    )
    .get();
  const tags = sqlite
    .query<{ tag: string; n: number }, []>('SELECT tag, COUNT(*) AS n FROM openapi_operations GROUP BY tag ORDER BY tag')
    .all();
  const counts = sqlite
    .query<{ category: OpenApiCategory; n: number }, []>('SELECT category, COUNT(*) AS n FROM openapi_operations GROUP BY category')
    .all();
  const byCategory = new Map(counts.map(({ category, n }) => [category, n] as const));
  return {
    source: row?.source ?? 'none',
    schemaCommitSha: row?.schema_commit_sha ?? null,
    syncedAt: row?.synced_at ?? null,
    operationCount: row?.operation_count ?? 0,
    schemaUrl: OPENAPI_SCHEMA_URL,
    tags: tags.map((t) => ({ tag: t.tag, count: t.n })),
    categories: OPENAPI_CATEGORIES.map((id) => ({ id, count: byCategory.get(id) ?? 0 })),
  };
}

export function searchOperations(opts: {
  q?: string; tag?: string; method?: string; category?: OpenApiCategory; limit?: number; offset?: number;
}) {
  const limit = opts.limit ?? 25;
  const offset = opts.offset ?? 0;
  const tag = opts.tag?.trim() || null;
  const method = opts.method?.trim().toUpperCase() || null;
  const category = opts.category ?? null;
  const match = opts.q ? buildFtsQuery(opts.q) : null;

  if (opts.q && !match) return { total: 0, results: [] as OperationSummary[] };

  if (match) {
    // With the whole API indexed, plain BM25 lets the hundreds of Radar statistics endpoints crowd out the resource
    // the words name. Two tie-breakers come first: the words joined as a path resource ("dns records" → dns_records),
    // and Radar only when asked for.
    const words: string[] = opts.q!.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const resource = words.length > 1 ? `%${words.join('_')}%` : null;
    const wantsRadar = words.includes('radar') ? 1 : 0;
    const rows = sqlite
      .query<OpRow & { rank: number }, [string, string | null, string | null, OpenApiCategory | null, string | null, number]>(
        `SELECT o.*, bm25(openapi_operations_fts, 4.0, 1.0, 2.0, 2.0, 6.0, 1.0) AS rank
           FROM openapi_operations_fts f
           JOIN openapi_operations o ON o.operation_id = f.operation_id
          WHERE openapi_operations_fts MATCH ?1
            AND (?2 IS NULL OR o.tag = ?2 COLLATE NOCASE)
            AND (?3 IS NULL OR o.method = ?3)
            AND (?4 IS NULL OR o.category = ?4)
          ORDER BY CASE WHEN ?5 IS NOT NULL AND o.path LIKE ?5 THEN 0 ELSE 1 END,
                   CASE WHEN ?6 = 0 AND o.path LIKE '/radar/%' THEN 1 ELSE 0 END,
                   rank`
      )
      .all(match, tag, method, category, resource, wantsRadar);
    return { total: rows.length, results: rows.slice(offset, offset + limit).map(toSummary) };
  }

  const total =
    sqlite
      .query<{ n: number }, [string | null, string | null, OpenApiCategory | null]>(
        `SELECT COUNT(*) AS n FROM openapi_operations
          WHERE (?1 IS NULL OR tag = ?1 COLLATE NOCASE) AND (?2 IS NULL OR method = ?2)
            AND (?3 IS NULL OR category = ?3)`
      )
      .get(tag, method, category)?.n ?? 0;
  const rows = sqlite
    .query<OpRow, [string | null, string | null, OpenApiCategory | null, number, number]>(
      `SELECT * FROM openapi_operations
        WHERE (?1 IS NULL OR tag = ?1 COLLATE NOCASE) AND (?2 IS NULL OR method = ?2)
          AND (?3 IS NULL OR category = ?3)
        ORDER BY tag, path, method LIMIT ?4 OFFSET ?5`
    )
    .all(tag, method, category, limit, offset);
  return { total, results: rows.map(toSummary) };
}

export function getOperation(operationId: string): OperationDetail | null {
  const row = sqlite.query<OpRow, [string]>('SELECT * FROM openapi_operations WHERE operation_id = ?').get(operationId);
  if (!row) return null;
  const spec = JSON.parse(row.spec_json) as {
    parameters?: OpenApiParameter[];
    requestBody?: unknown;
    permissions?: string[];
  };
  const summary = toSummary(row);
  return {
    ...summary,
    description: row.description,
    parameters: spec.parameters ?? [],
    requestBody: spec.requestBody ?? null,
    permissions: spec.permissions ?? [],
    requiredCapability: capabilityForOperation(summary),
  };
}

/**
 * Downloads the latest `cloudflare/api-schemas` openapi.json, extracts the operations and
 * rebuilds `openapi_operations` + `openapi_operations_fts` in one transaction.
 */
export async function syncOpenApiFromGithub(url = OPENAPI_SCHEMA_URL) {
  const started = Date.now();
  const res = await schemaFetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new ApiError(502, `Failed to download OpenAPI schema: HTTP ${res.status}`);
  let doc: Record<string, unknown>;
  try {
    doc = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new ApiError(502, 'OpenAPI schema is not valid JSON');
  }
  const operations = extractOperations(doc);
  if (!operations.length) throw new ApiError(502, 'OpenAPI schema contains no operations; index left unchanged');

  let sha: string | null = null;
  try {
    const commit = await schemaFetch(GITHUB_COMMIT_URL, {
      headers: { Accept: 'application/vnd.github.sha', 'User-Agent': 'flarehub' },
      signal: AbortSignal.timeout(10_000),
    });
    if (commit.ok) {
      const text = (await commit.text()).trim();
      if (/^[0-9a-f]{40}$/i.test(text)) sha = text;
    }
  } catch {
    // The commit SHA is informational only.
  }
  const count = replaceOpenApiIndex(sqlite, operations, { source: 'github', schemaCommitSha: sha });
  return { operationCount: count, schemaCommitSha: sha, durationMs: Date.now() - started };
}

// ---------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------

export interface ExecuteInput {
  operationId: string;
  pathParams?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  credentialId?: string;
}

export interface ExecutionPlan {
  op: OperationDetail;
  /** Path relative to the API base, e.g. `/zones/abc/dns_records`. */
  path: string;
  /** Fully built and verified request URL (without query string). */
  url: string;
  auth: CfAuth;
  targetScope: string;
  capability: Capability;
  /** Zone targeted by the path, when any (used for pre-write snapshots). */
  zone: ZoneRow | null;
}

const ZONE_PARAMS = new Set(['zone_id', 'zone_identifier']);
const ACCOUNT_PARAMS = new Set(['account_id', 'account_identifier']);

/** The retired batch endpoint; zone settings must be written one by one. */
export const isRetiredZoneSettingsBatch = isRetiredOperation;

/**
 * Rejects path-parameter values that could change the request path once substituted:
 * `.` / `..` segments, separators (`/`, `\`), their percent-encodings and control characters.
 */
export function validatePathParam(name: string, value: string): void {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new ApiError(400, `Invalid path parameter '${name}': malformed percent-encoding`);
  }
  if (
    !value ||
    value.length > 512 ||
    /[/\\]/.test(value) ||
    /%2f|%5c/i.test(value) ||
    /[\u0000-\u001f\u007f]/.test(decoded) ||
    /[/\\]/.test(decoded) ||
    /^\.{1,2}$/.test(decoded.trim())
  ) {
    throw new ApiError(400, `Invalid path parameter '${name}': it must be a single path segment`);
  }
}

/**
 * Substitutes path parameters and verifies the final URL is a Cloudflare API URL
 * (origin https://api.cloudflare.com, path under /client/v4/) and that normalization did not
 * move it to a different path.
 */
export function buildOperationUrl(template: string, params: Record<string, string>): { path: string; url: string } {
  const names = pathParamNames(template);
  const missing = names.filter((n) => params[n] === undefined || params[n] === '');
  if (missing.length) throw new ApiError(400, `Missing path parameter(s): ${missing.join(', ')}`);
  for (const n of names) validatePathParam(n, params[n]!);
  const path = template.replace(/\{([^}]+)\}/g, (_m, name: string) => encodeURIComponent(params[name]!));
  const raw = `${CF_API_BASE}${path}`;
  let url: URL;
  try {
    url = assertCloudflareApiUrl(raw);
  } catch {
    throw new ApiError(400, 'The operation does not resolve to a Cloudflare API URL');
  }
  // URL normalization (dot segments, duplicate slashes) must not have changed the path.
  if (url.pathname !== new URL(CF_API_BASE).pathname.replace(/\/+$/, '') + path || url.search || url.hash) {
    throw new ApiError(400, 'The operation path changed during URL normalization');
  }
  return { path, url: `${url.origin}${url.pathname}` };
}

function accountCredential(cfAccountId: string): string | null {
  const row = sqlite
    .query<{ credential_id: string }, [string]>(
      `SELECT a.credential_id FROM cf_accounts a JOIN cf_credentials c ON c.id = a.credential_id
        WHERE a.cf_account_id = ? ORDER BY ${PREFERRED_CREDENTIAL_ORDER} LIMIT 1`
    )
    .get(cfAccountId);
  return row?.credential_id ?? null;
}

/**
 * Resolves an execution request in a fixed order:
 * 1. operation lookup and the retired-endpoint guard;
 * 2. path-parameter validation and strict URL verification (before any credential is chosen);
 * 3. RBAC for EVERY scope the path references (zone and account), by method capability;
 * 4. credential injection.
 */
export async function planExecution(principal: AuthPrincipal, input: ExecuteInput): Promise<ExecutionPlan> {
  const op = getOperation(input.operationId);
  if (!op) throw new ApiError(404, `Unknown operation '${input.operationId}'`);
  if (isRetiredZoneSettingsBatch(op.method, op.path)) {
    throw new ApiError(
      410,
      'PATCH /zones/{zone_id}/settings (batch edit) is retired by Cloudflare. Use PATCH /zones/{zone_id}/settings/{setting_id} for each setting instead.'
    );
  }
  const capability = op.requiredCapability;
  const params = { ...(input.pathParams ?? {}) };
  const names = pathParamNames(op.path);
  const zoneParam = names.find((n) => ZONE_PARAMS.has(n));
  const accountParam = names.find((n) => ACCOUNT_PARAMS.has(n));

  // Zone lookup is needed to auto-fill a missing account id; the zone id itself is validated
  // as a path segment first.
  let zone: ZoneRow | null = null;
  if (zoneParam) {
    const zoneId = params[zoneParam];
    if (!zoneId) throw new ApiError(400, `Missing path parameter: ${zoneParam}`);
    validatePathParam(zoneParam, zoneId);
    zone = findZone(zoneId);
    if (!zone || !hasCapability(principal, 'asset:read', { cfAccountId: zone.cfAccountId, cfZoneId: zone.cfZoneId })) {
      throw new ApiError(404, 'Zone not found or not accessible');
    }
    if (accountParam && !params[accountParam]) params[accountParam] = zone.cfAccountId;
  }

  const { path, url } = buildOperationUrl(op.path, params);

  // Authorize every scope present in the path.
  const accountId = accountParam ? params[accountParam]! : null;
  if (zone) {
    if (accountId && accountId !== zone.cfAccountId) {
      throw new ApiError(403, `Zone ${zone.name} does not belong to account ${accountId}`);
    }
    if (!hasCapability(principal, capability, { cfAccountId: zone.cfAccountId, cfZoneId: zone.cfZoneId })) {
      throw new ApiError(403, `Forbidden: '${capability}' is required for ${op.method} ${op.path} on zone ${zone.name}`);
    }
  }
  if (accountId && !hasCapability(principal, capability, { cfAccountId: accountId })) {
    throw new ApiError(403, `Forbidden: '${capability}' is required for ${op.method} ${op.path} on account ${accountId}`);
  }
  if (!zone && !accountId && !resolveScopeFilter(principal, capability).all) {
    // Unscoped endpoints (user tokens, zone creation, …) need the capability at global scope.
    throw new ApiError(403, `Forbidden: '${capability}' at global scope is required for ${op.method} ${op.path}`);
  }

  // Credential selection happens only after the URL and every scope were verified. Zone /
  // account scoped operations use the credential mirroring that resource.
  let credentialId: string | null = null;
  let targetScope = 'global';
  if (zone) {
    credentialId = zone.credentialId;
    targetScope = `zone:${zone.cfZoneId}`;
  } else if (accountId) {
    credentialId = accountCredential(accountId);
    if (!credentialId) throw new ApiError(404, `No stored credential covers account ${accountId}`);
    targetScope = `account:${accountId}`;
  } else {
    credentialId = input.credentialId ?? null;
  }
  if (!credentialId) {
    throw new ApiError(400, 'This operation is not scoped to a zone or account; pass credentialId to choose a credential');
  }
  const cred = await getCredentialRow(credentialId);
  if (!cred) throw new ApiError(404, 'Credential not found');

  return { op, path, url, auth: credentialToAuth(cred), targetScope, capability, zone };
}

export function curlFor(plan: ExecutionPlan, query?: ExecuteInput['query'], body?: unknown): string {
  const url = new URL(plan.url);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
  const parts = [`curl -X ${plan.op.method} '${url.toString()}'`, `-H "Authorization: Bearer $CF_API_TOKEN"`];
  if (body !== undefined) parts.push(`-H 'Content-Type: application/json'`, `--data '${JSON.stringify(body).replace(/'/g, "'\\''")}'`);
  return parts.join(' \\\n  ');
}

// ---------------------------------------------------------------------------------------
// Pre-write snapshots for raw writes
// ---------------------------------------------------------------------------------------

export interface RawSnapshotTarget {
  kind: 'dns_records' | 'resource';
  ref?: ResourceRef;
  /** DNS record ids touched (state recorded before the write). */
  recordIds?: string[];
  /** A DNS record create: the created id is recorded as null after the write. */
  createsRecord?: boolean;
  /** A ruleset addressed by id: its phase is resolved before snapshotting. */
  rulesetId?: string;
}

/**
 * Maps a mutating raw call on a zone to the resource it changes (DNS records, rulesets, Bot
 * Management, zone settings). Returns null for calls Flarehub cannot snapshot.
 */
export function rawSnapshotTarget(method: string, path: string, body: unknown): RawSnapshotTarget | null {
  const m = method.toUpperCase();
  if (m === 'GET') return null;
  const rel = /^\/zones\/[^/]+(\/.*)$/.exec(path)?.[1];
  if (!rel) return null;
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  let match: RegExpExecArray | null;
  if (rel === '/dns_records' && m === 'POST') return { kind: 'dns_records', recordIds: [], createsRecord: true };
  if (rel === '/dns_records/batch' && m === 'POST') {
    const ids = ['deletes', 'patches', 'puts']
      .flatMap((k) => (Array.isArray(b[k]) ? (b[k] as Array<{ id?: unknown }>) : []))
      .map((x) => x?.id)
      .filter((id): id is string => typeof id === 'string');
    return { kind: 'dns_records', recordIds: ids, createsRecord: Array.isArray(b.posts) && b.posts.length > 0 };
  }
  if ((match = /^\/dns_records\/([^/]+)$/.exec(rel)) && ['PUT', 'PATCH', 'DELETE'].includes(m)) {
    return { kind: 'dns_records', recordIds: [decodeURIComponent(match[1]!)] };
  }
  if ((match = /^\/rulesets\/phases\/([^/]+)\/entrypoint$/.exec(rel)) && m === 'PUT') {
    return { kind: 'resource', ref: { type: 'ruleset', key: decodeURIComponent(match[1]!) } };
  }
  if ((match = /^\/rulesets\/([^/]+)(\/rules(\/[^/]+)?)?$/.exec(rel)) && match[1] !== 'phases') {
    return { kind: 'resource', rulesetId: decodeURIComponent(match[1]!) };
  }
  if (rel === '/bot_management' && ['PUT', 'PATCH'].includes(m)) return { kind: 'resource', ref: { type: 'bot_management' } };
  if ((match = /^\/settings\/([^/]+)$/.exec(rel)) && m === 'PATCH') {
    return { kind: 'resource', ref: { type: 'zone_setting', key: decodeURIComponent(match[1]!) } };
  }
  return null;
}

export interface RawSnapshotResult {
  snapshotId: string | null;
  createsRecord: boolean;
  error: string | null;
}

/**
 * Best-effort pre-write snapshot for a raw OpenAPI write: failures to read the current state
 * are reported but never block the call (the operation itself is already authorized).
 */
export async function captureRawPreWriteSnapshot(
  plan: ExecutionPlan,
  input: ExecuteInput,
  auditId: string,
  actorUserId: string | null
): Promise<RawSnapshotResult> {
  const target = plan.zone ? rawSnapshotTarget(plan.op.method, plan.path, input.body) : null;
  if (!target || !plan.zone) return { snapshotId: null, createsRecord: false, error: null };
  const ctx: ZoneContext = { zone: plan.zone, auth: plan.auth, plan: normalizePlan(plan.zone.planId), priority: 'interactive' };
  const summary = `Raw ${plan.op.method} ${plan.path} (${plan.op.operationId})`;
  try {
    if (target.kind === 'dns_records') {
      const live = target.recordIds?.length ? await getLiveRecordsByIds(ctx, target.recordIds) : new Map();
      const state: Record<string, unknown> = {};
      for (const id of target.recordIds ?? []) state[id] = live.get(id) ?? null;
      const snapshotId = captureSnapshot(ctx.zone.cfZoneId, 'dns_records', summary, { ref: { type: 'dns_records', key: null }, state }, auditId, actorUserId);
      return { snapshotId, createsRecord: Boolean(target.createsRecord), error: null };
    }
    let ref = target.ref;
    if (!ref && target.rulesetId) {
      const rs = await cfFetch<{ phase?: string; kind?: string }>(
        ctx.auth,
        `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}/rulesets/${encodeURIComponent(target.rulesetId)}`
      );
      if (rs.result?.phase && rs.result.kind === 'zone') ref = { type: 'ruleset', key: rs.result.phase };
    }
    if (!ref) return { snapshotId: null, createsRecord: false, error: 'Resource cannot be snapshotted' };
    const state = await readResource(ctx, ref);
    const snapshotId = captureSnapshot(ctx.zone.cfZoneId, ref.type, summary, { ref: { type: ref.type, key: ref.key ?? null }, state }, auditId, actorUserId);
    return { snapshotId, createsRecord: false, error: null };
  } catch (err) {
    return { snapshotId: null, createsRecord: false, error: sanitizeUpstreamMessage(err, [plan.auth.secret]) };
  }
}

function createdRecordIds(result: unknown): string[] {
  if (!result || typeof result !== 'object') return [];
  const r = result as { id?: unknown; posts?: Array<{ id?: unknown }> };
  if (typeof r.id === 'string') return [r.id];
  return (r.posts ?? []).map((p) => p?.id).filter((id): id is string => typeof id === 'string');
}

export async function executePlan(
  plan: ExecutionPlan,
  input: ExecuteInput,
  opts: { auditId?: string; actorUserId?: string | null } = {}
) {
  const started = Date.now();
  const snapshot =
    plan.op.method === 'GET'
      ? { snapshotId: null, createsRecord: false, error: null }
      : await captureRawPreWriteSnapshot(plan, input, opts.auditId ?? randomUUID(), opts.actorUserId ?? null);
  try {
    const res = await cfFetch<unknown>(plan.auth, plan.path, {
      method: plan.op.method,
      query: input.query,
      body: plan.op.method === 'GET' ? undefined : input.body,
    });
    if (snapshot.snapshotId && snapshot.createsRecord) {
      // Records created by the call did not exist before: a rollback deletes them.
      const row = getSnapshot(snapshot.snapshotId);
      if (row) {
        const payload = JSON.parse(row.snapshotJson) as SnapshotPayload;
        const state = { ...((payload.state ?? {}) as Record<string, unknown>) };
        for (const id of createdRecordIds(res.result)) state[id] = null;
        updateSnapshotState(snapshot.snapshotId, { ...payload, state });
      }
    }
    return {
      ok: true as const,
      status: 200,
      result: withholdPrivateKeys(res.result),
      resultInfo: res.result_info ?? null,
      messages: res.messages,
      snapshotId: snapshot.snapshotId,
      snapshotError: snapshot.error,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof CloudflareApiError) {
      return {
        ok: false as const,
        status: err.status,
        errors: err.errors.length ? err.errors : [{ code: 0, message: err.message }],
        snapshotId: snapshot.snapshotId,
        snapshotError: snapshot.error,
        durationMs: Date.now() - started,
      };
    }
    throw err;
  }
}
