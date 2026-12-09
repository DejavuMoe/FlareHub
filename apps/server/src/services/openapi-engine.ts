import type { Capability } from '@flarehub/shared';
import { sqlite } from '../db';
import type { AuthPrincipal } from '../auth/rbac';
import { hasCapability } from '../auth/rbac';
import { resolveScopeFilter } from '../auth/scope';
import { CF_API_BASE, CloudflareApiError, cfFetch, type CfAuth } from '../cloudflare/client';
import { credentialToAuth, getCredentialRow } from '../cloudflare/credential-store';
import { ApiError } from '../lib/errors';
import { buildFtsQuery } from '../routes/assets';
import {
  extractOperations,
  pathParamNames,
  replaceOpenApiIndex,
  type OpenApiParameter,
  type RiskLevel,
} from './openapi-index';
import { findZone } from './zone-context';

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
}

function toSummary(r: OpRow): OperationSummary {
  return {
    operationId: r.operation_id,
    method: r.method,
    path: r.path,
    tag: r.tag,
    summary: r.summary,
    riskLevel: r.risk_level as RiskLevel,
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
  return {
    source: row?.source ?? 'none',
    schemaCommitSha: row?.schema_commit_sha ?? null,
    syncedAt: row?.synced_at ?? null,
    operationCount: row?.operation_count ?? 0,
    schemaUrl: OPENAPI_SCHEMA_URL,
    tags: tags.map((t) => ({ tag: t.tag, count: t.n })),
  };
}

export function searchOperations(opts: { q?: string; tag?: string; method?: string; limit?: number; offset?: number }) {
  const limit = opts.limit ?? 25;
  const offset = opts.offset ?? 0;
  const tag = opts.tag?.trim() || null;
  const method = opts.method?.trim().toUpperCase() || null;
  const match = opts.q ? buildFtsQuery(opts.q) : null;

  if (opts.q && !match) return { total: 0, results: [] as OperationSummary[] };

  if (match) {
    const rows = sqlite
      .query<OpRow & { rank: number }, [string, string | null, string | null]>(
        `SELECT o.*, bm25(openapi_operations_fts, 4.0, 1.0, 2.0, 2.0, 6.0, 1.0) AS rank
           FROM openapi_operations_fts f
           JOIN openapi_operations o ON o.operation_id = f.operation_id
          WHERE openapi_operations_fts MATCH ?1
            AND (?2 IS NULL OR o.tag = ?2 COLLATE NOCASE)
            AND (?3 IS NULL OR o.method = ?3)
          ORDER BY rank`
      )
      .all(match, tag, method);
    return { total: rows.length, results: rows.slice(offset, offset + limit).map(toSummary) };
  }

  const total =
    sqlite
      .query<{ n: number }, [string | null, string | null]>(
        `SELECT COUNT(*) AS n FROM openapi_operations
          WHERE (?1 IS NULL OR tag = ?1 COLLATE NOCASE) AND (?2 IS NULL OR method = ?2)`
      )
      .get(tag, method)?.n ?? 0;
  const rows = sqlite
    .query<OpRow, [string | null, string | null, number, number]>(
      `SELECT * FROM openapi_operations
        WHERE (?1 IS NULL OR tag = ?1 COLLATE NOCASE) AND (?2 IS NULL OR method = ?2)
        ORDER BY tag, path, method LIMIT ?3 OFFSET ?4`
    )
    .all(tag, method, limit, offset);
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
  path: string;
  auth: CfAuth;
  targetScope: string;
  capability: Capability;
}

function accountCredential(cfAccountId: string): string | null {
  const row = sqlite
    .query<{ credential_id: string }, [string]>(
      `SELECT a.credential_id FROM cf_accounts a JOIN cf_credentials c ON c.id = a.credential_id
        WHERE a.cf_account_id = ? ORDER BY (c.status = 'active') DESC, a.synced_at DESC LIMIT 1`
    )
    .get(cfAccountId);
  return row?.credential_id ?? null;
}

/**
 * Resolves an execution request: RBAC (capability by method, scoped to the zone / account the
 * path targets), path-parameter substitution and credential injection. Throws ApiError.
 */
export async function planExecution(principal: AuthPrincipal, input: ExecuteInput): Promise<ExecutionPlan> {
  const op = getOperation(input.operationId);
  if (!op) throw new ApiError(404, `Unknown operation '${input.operationId}'`);
  const capability = op.requiredCapability;
  const params = { ...(input.pathParams ?? {}) };
  const names = pathParamNames(op.path);

  const zoneId = names.includes('zone_id') ? params.zone_id : undefined;
  const accountParam = names.find((n) => n === 'account_id' || n === 'account_identifier');
  let accountId = accountParam ? params[accountParam] : undefined;

  let credentialId: string | null = null;
  let targetScope = 'global';

  if (names.includes('zone_id')) {
    if (!zoneId) throw new ApiError(400, 'Missing path parameter: zone_id');
    const zone = findZone(zoneId);
    if (!zone || !hasCapability(principal, 'asset:read', { cfAccountId: zone.cfAccountId, cfZoneId: zone.cfZoneId })) {
      throw new ApiError(404, 'Zone not found or not accessible');
    }
    if (!hasCapability(principal, capability, { cfAccountId: zone.cfAccountId, cfZoneId: zone.cfZoneId })) {
      throw new ApiError(403, `Forbidden: '${capability}' is required for ${op.method} ${op.path} on zone ${zone.name}`);
    }
    credentialId = zone.credentialId;
    targetScope = `zone:${zone.cfZoneId}`;
    if (accountParam && !accountId) {
      accountId = zone.cfAccountId;
      params[accountParam] = accountId;
    }
  } else if (accountParam) {
    if (!accountId) throw new ApiError(400, `Missing path parameter: ${accountParam}`);
    if (!hasCapability(principal, capability, { cfAccountId: accountId })) {
      throw new ApiError(403, `Forbidden: '${capability}' is required for ${op.method} ${op.path} on account ${accountId}`);
    }
    credentialId = accountCredential(accountId);
    if (!credentialId) throw new ApiError(404, `No stored credential covers account ${accountId}`);
    targetScope = `account:${accountId}`;
  } else {
    // Unscoped endpoints (user tokens, zone creation, …) need the capability at global scope.
    if (!resolveScopeFilter(principal, capability).all) {
      throw new ApiError(403, `Forbidden: '${capability}' at global scope is required for ${op.method} ${op.path}`);
    }
  }

  // Zone / account scoped operations always use the credential that mirrors that resource;
  // only unscoped operations (already gated at global scope above) may pick one explicitly.
  credentialId = credentialId ?? input.credentialId ?? null;
  if (!credentialId) {
    throw new ApiError(400, 'This operation is not scoped to a zone or account; pass credentialId to choose a credential');
  }
  const cred = await getCredentialRow(credentialId);
  if (!cred) throw new ApiError(404, 'Credential not found');

  const missing = names.filter((n) => params[n] === undefined || params[n] === '');
  if (missing.length) throw new ApiError(400, `Missing path parameter(s): ${missing.join(', ')}`);
  const path = op.path.replace(/\{([^}]+)\}/g, (_m, name: string) => encodeURIComponent(String(params[name])));

  return { op, path, auth: credentialToAuth(cred), targetScope, capability };
}

export function curlFor(plan: ExecutionPlan, query?: ExecuteInput['query'], body?: unknown): string {
  const url = new URL(`${CF_API_BASE}${plan.path}`);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
  const parts = [`curl -X ${plan.op.method} '${url.toString()}'`, `-H 'Authorization: Bearer $CLOUDFLARE_API_TOKEN'`];
  if (body !== undefined) parts.push(`-H 'Content-Type: application/json'`, `--data '${JSON.stringify(body).replace(/'/g, "'\\''")}'`);
  return parts.join(' \\\n  ');
}

export async function executePlan(plan: ExecutionPlan, input: ExecuteInput) {
  const started = Date.now();
  try {
    const res = await cfFetch<unknown>(plan.auth, plan.path, {
      method: plan.op.method,
      query: input.query,
      body: plan.op.method === 'GET' ? undefined : input.body,
    });
    return {
      ok: true as const,
      status: 200,
      result: res.result,
      resultInfo: res.result_info ?? null,
      messages: res.messages,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof CloudflareApiError) {
      return {
        ok: false as const,
        status: err.status,
        errors: err.errors.length ? err.errors : [{ code: 0, message: err.message }],
        durationMs: Date.now() - started,
      };
    }
    throw err;
  }
}
