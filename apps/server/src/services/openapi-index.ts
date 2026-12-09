import type { Database } from 'bun:sqlite';

/**
 * Pure (database-handle–parameterised) helpers for the M5 OpenAPI index. Kept free of the
 * `db` module so `initDatabase()` can seed the index without an import cycle.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type RiskLevel = 'L0' | 'L1' | 'L2';

export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  description?: string;
  schema?: unknown;
}

export interface OpenApiOperation {
  operationId: string;
  method: HttpMethod;
  path: string;
  tag: string;
  summary: string;
  description?: string;
  parameters?: OpenApiParameter[];
  /** Request body schema (possibly truncated / with unresolved `$ref`s). */
  requestBody?: unknown;
  /** Cloudflare token permission groups that grant this operation, when known. */
  permissions?: string[];
}

export interface OpenApiSeedFile {
  schemaCommitSha?: string | null;
  generatedFrom?: string;
  operations: OpenApiOperation[];
}

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const MAX_SPEC_JSON = 16_000;
const MAX_DESCRIPTION = 1_000;

/**
 * Default guardrail tier of a raw API operation (SPEC M6):
 * - L0: reads;
 * - L1: POST (creates / actions) on ordinary resources;
 * - L2: PUT / PATCH / DELETE, and POSTs that purge caches, or touch tokens / members.
 * Reads that return credentials (tunnel tokens, secrets, keys) are raised to L1 so a
 * read-only `openapi:read` holder cannot exfiltrate them through the raw executor.
 */
const SECRET_READ = /\/(token|secrets?|keys?|private_key|credentials)(\/|$)/i;

export function riskLevelFor(method: string, path: string): RiskLevel {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD') return SECRET_READ.test(path.replace(/\{[^}]+\}/g, 'x')) ? 'L1' : 'L0';
  // GraphQL Analytics is a read-only query API despite using POST.
  if (m === 'POST' && path === '/graphql') return 'L0';
  if (m === 'POST' && !/purge_cache|\/tokens|\/members|\/rulesets/.test(path)) return 'L1';
  return 'L2';
}

/** Names of `{param}` placeholders in an OpenAPI path template. */
export function pathParamNames(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
}

/**
 * Endpoints Cloudflare has retired and FlareHub must never index or execute.
 * `PATCH /zones/{zone_id}/settings` (multi-setting batch edit) is deprecated in favour of
 * `PATCH /zones/{zone_id}/settings/{setting_id}`.
 */
export function isRetiredOperation(method: string, path: string): boolean {
  return method.toUpperCase() === 'PATCH' && /^\/zones\/\{[^}]+\}\/settings\/?$/.test(path);
}

export function replaceOpenApiIndex(
  sqlite: Database,
  operations: OpenApiOperation[],
  meta: { source: 'seed' | 'github'; schemaCommitSha: string | null }
): number {
  const seen = new Set<string>();
  const ops = operations.filter((op) => {
    if (!op?.operationId || seen.has(op.operationId)) return false;
    seen.add(op.operationId);
    return METHODS.includes(op.method) && typeof op.path === 'string' && !isRetiredOperation(op.method, op.path);
  });

  sqlite.transaction(() => {
    sqlite.run('DELETE FROM openapi_operations');
    sqlite.run('DELETE FROM openapi_operations_fts');
    const insertOp = sqlite.prepare(
      `INSERT INTO openapi_operations (operation_id, method, path, tag, summary, description, risk_level, spec_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertFts = sqlite.prepare(
      `INSERT INTO openapi_operations_fts (operation_id, method, path, tag, summary, description)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const op of ops) {
      const description = (op.description ?? '').slice(0, MAX_DESCRIPTION);
      const parameters = op.parameters?.length
        ? op.parameters
        : pathParamNames(op.path).map((name) => ({ name, in: 'path' as const, required: true }));
      let specJson = JSON.stringify({
        parameters,
        requestBody: op.requestBody ?? null,
        permissions: op.permissions ?? [],
      });
      if (specJson.length > MAX_SPEC_JSON) {
        specJson = JSON.stringify({ parameters, requestBody: { truncated: true }, permissions: op.permissions ?? [] });
      }
      insertOp.run(
        op.operationId,
        op.method,
        op.path,
        op.tag || 'Other',
        op.summary || op.operationId,
        description,
        riskLevelFor(op.method, op.path),
        specJson
      );
      // Paths are indexed with separators spelled out so `dns_records` / `zone_id` are searchable.
      insertFts.run(
        op.operationId,
        op.method,
        `${op.path} ${op.path.replace(/[{}/_-]+/g, ' ')}`,
        op.tag || 'Other',
        op.summary || '',
        description
      );
    }
    sqlite.run(
      `INSERT INTO openapi_meta (id, source, schema_commit_sha, synced_at, operation_count)
       VALUES ('current', ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET source = excluded.source, schema_commit_sha = excluded.schema_commit_sha,
         synced_at = excluded.synced_at, operation_count = excluded.operation_count`,
      [meta.source, meta.schemaCommitSha, Date.now(), ops.length]
    );
  })();
  return ops.length;
}

// ---------------------------------------------------------------------------------------
// Extraction from a full OpenAPI 3 document (cloudflare/api-schemas openapi.json)
// ---------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

function resolveRef(doc: Json, value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const ref = (value as Json).$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return value;
  let node: unknown = doc;
  for (const part of ref.slice(2).split('/')) {
    if (!node || typeof node !== 'object') return value;
    node = (node as Json)[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return node ?? value;
}

/** Keeps a schema small: top-level shape with nested `$ref`s left unresolved. */
function compactSchema(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.slice(0, 20).map((s) => compactSchema(s, depth + 1));
  const s = schema as Json;
  if (typeof s.$ref === 'string') return { $ref: s.$ref };
  if (depth > 3) return { type: s.type ?? 'object' };
  const out: Json = {};
  for (const key of ['type', 'description', 'enum', 'required', 'format', 'example', 'default']) {
    if (s[key] !== undefined) out[key] = key === 'description' ? String(s[key]).slice(0, 300) : s[key];
  }
  if (s.properties && typeof s.properties === 'object') {
    const props: Json = {};
    for (const [k, v] of Object.entries(s.properties as Json).slice(0, 40)) props[k] = compactSchema(v, depth + 1);
    out.properties = props;
  }
  if (s.items) out.items = compactSchema(s.items, depth + 1);
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    if (Array.isArray(s[key])) out[key] = (s[key] as unknown[]).slice(0, 10).map((x) => compactSchema(x, depth + 1));
  }
  return out;
}

/** Walks `paths` of an OpenAPI document and returns the compact operation list. */
export function extractOperations(doc: Json): OpenApiOperation[] {
  const paths = (doc.paths ?? {}) as Record<string, Json>;
  const ops: OpenApiOperation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== 'object') continue;
    const shared = Array.isArray(item.parameters) ? (item.parameters as unknown[]) : [];
    for (const method of METHODS) {
      const raw = item[method.toLowerCase()] as Json | undefined;
      if (!raw || typeof raw !== 'object' || isRetiredOperation(method, path)) continue;
      const operationId =
        typeof raw.operationId === 'string' && raw.operationId ? raw.operationId : `${method.toLowerCase()} ${path}`;
      const params = [...shared, ...(Array.isArray(raw.parameters) ? (raw.parameters as unknown[]) : [])]
        .map((p) => resolveRef(doc, p) as Json)
        .filter((p) => p && typeof p.name === 'string' && typeof p.in === 'string')
        .map((p) => ({
          name: p.name as string,
          in: p.in as OpenApiParameter['in'],
          required: Boolean(p.required),
          description: typeof p.description === 'string' ? p.description.slice(0, 300) : undefined,
          schema: compactSchema(resolveRef(doc, p.schema)),
        }));
      const body = resolveRef(doc, raw.requestBody) as Json | undefined;
      const content = body?.content as Record<string, Json> | undefined;
      const jsonSchema = content?.['application/json']?.schema;
      const permissions = Array.isArray(raw['x-api-token-group'])
        ? (raw['x-api-token-group'] as unknown[]).filter((x): x is string => typeof x === 'string')
        : undefined;
      ops.push({
        operationId,
        method,
        path,
        tag: Array.isArray(raw.tags) && typeof raw.tags[0] === 'string' ? (raw.tags[0] as string) : 'Other',
        summary: typeof raw.summary === 'string' ? raw.summary : operationId,
        description: typeof raw.description === 'string' ? raw.description.slice(0, MAX_DESCRIPTION) : '',
        parameters: params,
        requestBody: jsonSchema ? compactSchema(resolveRef(doc, jsonSchema)) : undefined,
        permissions,
      });
    }
  }
  return ops;
}
