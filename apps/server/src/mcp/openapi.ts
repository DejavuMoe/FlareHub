import { z } from 'zod';
import { sqlite } from '../db';
import { buildFtsQuery } from '../routes/assets';
import { resolveAccount, resolveZone, type Method, type Operation } from './guardrails';
import { McpError, resourceId } from './tokens';

export const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const parameter = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).refine((value) => value !== '.' && value !== '..');
export const rawInput = {
  operation_id: z.string().min(1).max(200),
  account_id: resourceId,
  params: z.record(z.string(), parameter).default({}),
  query: z.record(z.string(), z.union([z.string().max(2048), z.number(), z.boolean()])).optional(),
  body: z.unknown().optional(),
  reason: z.string().trim().max(1000).optional(),
};

type IndexedOperation = { operation_id: string; method: string; path: string; tag: string; summary: string; spec_json: string };
const zonePath = '/zones/{zone_id}';
const dnsPath = `${zonePath}/dns_records/{dns_record_id}`;
const settingPath = `${zonePath}/settings/{setting_id}`;
const rulesetPath = `${zonePath}/rulesets/{ruleset_id}`;
const fallback = [
  ['get_zone', 'GET', zonePath, 'Zones', 'Get zone details and plan'],
  ['delete_zone', 'DELETE', zonePath, 'Zones', 'Delete a zone'],
  ['list_dns_records', 'GET', `${zonePath}/dns_records`, 'DNS', 'List DNS records'],
  ['get_dns_record', 'GET', dnsPath, 'DNS', 'Get a DNS record'],
  ['delete_dns_record', 'DELETE', dnsPath, 'DNS', 'Delete a DNS record'],
  ['get_zone_setting', 'GET', settingPath, 'Zone Settings', 'Get a zone setting including SSL, ECH and HTTP/3'],
  ['update_zone_setting', 'PATCH', settingPath, 'Zone Settings', 'Update a zone setting', { value: {} }],
  ['purge_cache', 'POST', `${zonePath}/purge_cache`, 'Cache', 'Purge zone cache', {
    purge_everything: { type: 'boolean' }, files: { type: 'array', items: { type: 'string', format: 'uri' } },
  }],
  ['list_rulesets', 'GET', `${zonePath}/rulesets`, 'Rulesets', 'List zone rulesets'],
  ['get_ruleset', 'GET', rulesetPath, 'Rulesets', 'Get a zone ruleset'],
  ['update_ruleset', 'PUT', rulesetPath, 'Rulesets', 'Update a zone ruleset', { rules: { type: 'array', items: { type: 'object' } } }],
  ['get_account', 'GET', '/accounts/{account_id}', 'Accounts', 'Get an account'],
] as const;
const fallbackOperations: IndexedOperation[] = fallback.map(([operation_id, method, path, tag, summary, properties]) => ({
  operation_id, method, path, tag, summary,
  spec_json: JSON.stringify({ parameters: [...path.matchAll(/\{([^}]+)\}/g)].map((match) => ({
    name: match[1], in: 'path', required: true, schema: { type: 'string' },
  })), ...(properties && { requestBody: { content: { 'application/json': { schema: { type: 'object', properties } } } } }) }),
}));

function hasTable(name: string): boolean {
  return !!sqlite.query('SELECT 1 FROM sqlite_master WHERE name = ? AND type = ?').get(name, 'table');
}

const columns = 'operation_id, method, path, tag, summary, spec_json';

function findOperation(id: string): IndexedOperation | undefined {
  const indexed = hasTable('openapi_operations')
    ? sqlite.query<IndexedOperation, [string]>(`SELECT ${columns} FROM openapi_operations WHERE operation_id = ?`).get(id)
    : null;
  return indexed ?? fallbackOperations.find((operation) => operation.operation_id === id);
}

export function searchOpenApi(query: string, tag?: string, method?: Method) {
  const match = buildFtsQuery(query);
  if (!match) return [];
  let rows: IndexedOperation[] = [];
  if (hasTable('openapi_operations')) {
    const filters = "(?2 IS NULL OR lower(tag) = lower(?2)) AND (?3 IS NULL OR upper(method) = ?3)";
    if (hasTable('openapi_operations_fts')) {
      rows = sqlite.query<IndexedOperation, [string, string | null, Method | null]>(`
        SELECT ${columns} FROM openapi_operations WHERE ${filters} AND operation_id IN (
          SELECT operation_id FROM openapi_operations_fts WHERE openapi_operations_fts MATCH ?1
        ) ORDER BY operation_id LIMIT 25
      `).all(match, tag ?? null, method ?? null);
    } else {
      rows = sqlite.query<IndexedOperation, [string, string | null, Method | null]>(`
        SELECT ${columns} FROM openapi_operations WHERE ${filters}
          AND instr(lower(operation_id || ' ' || path || ' ' || tag || ' ' || summary), lower(?1)) > 0
        ORDER BY operation_id LIMIT 25
      `).all(query, tag ?? null, method ?? null);
    }
  }
  if (!rows.length) {
    rows = fallbackOperations.filter((item) => (!tag || item.tag.toLowerCase() === tag.toLowerCase()) &&
      (!method || item.method === method) && query.toLowerCase().split(/\s+/).every((word) =>
        `${item.operation_id} ${item.path} ${item.tag} ${item.summary}`.toLowerCase().includes(word)));
  }
  return rows.map(({ spec_json: _spec, ...summary }) => summary);
}

export function inspectOpenApi(id: string) {
  const operation = findOperation(id);
  if (!operation) throw new McpError(404, 'OpenAPI operation not found');
  const { spec_json, ...summary } = operation;
  return { ...summary, spec: JSON.parse(spec_json) as unknown };
}

export function rawOperation(input: z.output<z.ZodObject<typeof rawInput>>): Operation {
  const operation = findOperation(input.operation_id);
  if (!operation) throw new McpError(404, 'OpenAPI operation not found');
  const method = z.enum(methods).safeParse(operation.method.toUpperCase());
  if (!method.success) throw new McpError(400, 'Unsupported OpenAPI operation method');
  const [, root, rootParam] = /^\/(accounts|zones)\/\{([\w-]+)\}(?:\/|$)/.exec(operation.path) ?? [];
  if (!root || !rootParam || /\/(?:[^/]*(?:token|secret|credential|private[_-]?key)[^/]*)(?:\/|$)/i.test(operation.path)) {
    throw new McpError(403, 'This OpenAPI operation has no supported resource scope');
  }
  const params = { ...input.params };
  if (root === 'accounts') {
    if (params[rootParam] && params[rootParam] !== input.account_id) throw new McpError(403, 'Account does not match the operation');
    params[rootParam] = input.account_id;
  }
  const path = operation.path.replace(/\{([\w-]+)\}/g, (_match, key: string) => {
    const value = params[key];
    if (!parameter.safeParse(value).success) throw new McpError(400, `Missing or invalid OpenAPI parameter: ${key}`);
    return value!;
  });
  if (!/^(?:\/[A-Za-z0-9_.-]+)+$/.test(path) || path.split('/').some((part) => part === '.' || part === '..')) {
    throw new McpError(400, 'Unsupported Cloudflare path');
  }
  const cfZoneId = root === 'zones' ? resourceId.parse(params[rootParam]) : undefined;
  const target = cfZoneId ? resolveZone(cfZoneId, input.account_id) : resolveAccount(input.account_id);
  if (method.data === 'GET' && input.body !== undefined) throw new McpError(400, 'GET does not accept a body');
  const previewPath = method.data !== 'GET' && /(^\/zones\/[^/]+$|\/dns_records\/[^/]+$|\/settings\/[^/]+$|\/rulesets\/[^/]+$)/.test(path)
    ? path : undefined;
  return { kind: 'raw', cfAccountId: input.account_id, cfZoneId, credentialId: target.credentialId,
    method: method.data, path, query: input.query, body: input.body, reason: input.reason, previewPath };
}
