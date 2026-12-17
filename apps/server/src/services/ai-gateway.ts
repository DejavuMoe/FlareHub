import type {
  AiGateway, AiGatewayBodyPart, AiGatewayList, AiGatewayLog, AiGatewayLogBody, AiGatewayLogPage, AiGatewayLogQuery, CreateAiGatewayInput,
  UpdateAiGatewayInput,
} from '@flarehub/shared';
import {
  AI_GATEWAY_AUTH_LOCKED_ISSUE, AI_GATEWAY_LOG_STRATEGIES, CreateAiGatewaySchema, UpdateAiGatewaySchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { productRefusal } from './ai-common';
import { accountPath, auditedWrite, cfRaw, readCapped, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * AI Gateways of an account (`/accounts/{account_id}/ai-gateway/gateways`) and their request logs. A log's stored
 * request and response bodies (prompts, completions) are the customer's data: they are read only on demand, by
 * someone who may change the gateway, and never written into an audit summary. Log details leave out the body
 * previews (`request_head`, `response_head`) for the same reason.
 */

type Raw = Record<string, unknown>;
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const gatewaysPath = (ctx: AccountContext) => accountPath(ctx, '/ai-gateway/gateways');
const gatewayPath = (ctx: AccountContext, id: string, suffix = '') => `${gatewaysPath(ctx)}/${encodeURIComponent(id)}${suffix}`;
const PER_PAGE = 50;
const MAX_PAGES = 20;
/** Largest stored body FlareHub relays to the browser. */
const BODY_LIMIT = 256 * 1024;

/** Request fields of `PUT /gateways/{id}` FlareHub does not edit; their current values are sent back unchanged. */
const KEPT_ON_UPDATE = [
  'byok_only', 'dlp', 'guardrails', 'log_classification', 'logpush', 'logpush_public_key', 'multiprovider_enabled', 'otel', 'retry_backoff',
  'retry_delay', 'retry_max_attempts', 'secret_name_format', 'spend_limits', 'store_id', 'stripe', 'workers_ai_billing_mode', 'zdr',
] as const;

/** Features configured in Cloudflare that the gateway view names but does not edit. */
function extras(r: Raw): string[] {
  const out: string[] = [];
  if (obj(r.dlp).enabled === true) out.push('dlp');
  if (r.guardrails && typeof r.guardrails === 'object') out.push('guardrails');
  if (r.logpush === true) out.push('logpush');
  if (obj(r.spend_limits).enabled === true) out.push('spendLimits');
  if (num(r.retry_max_attempts)) out.push('retries');
  if (Array.isArray(r.otel) && r.otel.length) out.push('otel');
  if (r.zdr === true) out.push('zdr');
  if (r.byok_only === true) out.push('byokOnly');
  return out;
}

export function serializeGateway(raw: unknown): AiGateway | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    internalId: str(r.internal_id),
    createdAt: str(r.created_at),
    modifiedAt: str(r.modified_at),
    cacheTtl: num(r.cache_ttl) ?? 0,
    cacheInvalidateOnUpdate: r.cache_invalidate_on_update === true,
    collectLogs: r.collect_logs === true,
    rateLimitingLimit: num(r.rate_limiting_limit) ?? 0,
    rateLimitingInterval: num(r.rate_limiting_interval) ?? 0,
    rateLimitingTechnique: r.rate_limiting_technique === 'sliding' ? 'sliding' : 'fixed',
    authentication: r.authentication === true,
    logManagement: num(r.log_management),
    logManagementStrategy: (AI_GATEWAY_LOG_STRATEGIES as readonly unknown[]).includes(r.log_management_strategy)
      ? r.log_management_strategy as AiGateway['logManagementStrategy'] : null,
    isDefault: r.is_default === true,
    extras: extras(r),
  };
}

export function serializeLog(raw: unknown, detail = false): AiGatewayLog | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    createdAt: str(r.created_at) ?? '',
    provider: str(r.provider) ?? 'unknown',
    model: str(r.model) ?? '',
    modelType: str(r.model_type),
    path: str(r.path) ?? '',
    success: r.success === true,
    cached: r.cached === true,
    statusCode: num(r.status_code),
    durationMs: num(r.duration) ?? 0,
    tokensIn: num(r.tokens_in),
    tokensOut: num(r.tokens_out),
    cost: num(r.cost),
    payloadStored: r.collect_log_payload !== false,
    requestType: str(r.request_type),
    requestContentType: str(r.request_content_type),
    responseContentType: str(r.response_content_type),
    metadata: str(r.metadata),
    ...(detail ? { requestSize: num(r.request_size), responseSize: num(r.response_size) } : {}),
  };
}

// =======================================================================================
// Gateways
// =======================================================================================

export async function listGateways(ctx: AccountContext): Promise<AiGatewayList> {
  const gateways: AiGateway[] = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await cfFetch<unknown[]>(ctx.auth, gatewaysPath(ctx), { priority: ctx.priority, query: { page, per_page: PER_PAGE } });
      const batch = Array.isArray(res.result) ? res.result : [];
      gateways.push(...batch.map(serializeGateway).filter((g): g is AiGateway => g !== null));
      const info = obj(res.result_info);
      if (batch.length < PER_PAGE || (typeof info.total_pages === 'number' && page >= info.total_pages)) break;
    }
  } catch (err) {
    const refusal = productRefusal(err);
    if (refusal) return { ...refusal, gateways: [] };
    throw err;
  }
  gateways.sort((a, b) => a.id.localeCompare(b.id));
  return { available: true, gateways };
}

async function readGateway(ctx: AccountContext, id: string): Promise<Raw> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, gatewayPath(ctx, id), { priority: ctx.priority });
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'AI Gateway not found');
    throw err;
  }
  throw new ApiError(404, 'AI Gateway not found');
}

export async function getGateway(ctx: AccountContext, id: string): Promise<AiGateway> {
  const gateway = serializeGateway(await readGateway(ctx, id));
  if (!gateway) throw new ApiError(404, 'AI Gateway not found');
  return gateway;
}

function settingsBody(input: ReturnType<typeof UpdateAiGatewaySchema.parse>) {
  return {
    cache_ttl: input.cacheTtl,
    cache_invalidate_on_update: input.cacheInvalidateOnUpdate,
    collect_logs: input.collectLogs,
    rate_limiting_limit: input.rateLimitingLimit,
    rate_limiting_interval: input.rateLimitingInterval,
    rate_limiting_technique: input.rateLimitingTechnique,
    authentication: input.authentication,
    log_management: input.logManagement,
    log_management_strategy: input.logManagementStrategy,
  };
}

/** One line per setting, for audit summaries. */
function describe(input: ReturnType<typeof UpdateAiGatewaySchema.parse>) {
  return [
    input.cacheTtl > 0 ? `cache ${input.cacheTtl}s` : 'no cache',
    input.rateLimitingLimit > 0 ? `rate limit ${input.rateLimitingLimit}/${input.rateLimitingInterval}s ${input.rateLimitingTechnique}` : 'no rate limit',
    input.collectLogs ? `logs on${input.logManagement ? ` (keep ${input.logManagement}, ${input.logManagementStrategy ?? 'default'})` : ''}` : 'logs off',
    input.authentication ? 'authenticated' : 'unauthenticated',
  ];
}

export async function createGateway(ctx: AccountContext, actor: Actor, input: CreateAiGatewayInput): Promise<AiGateway> {
  const parsed = CreateAiGatewaySchema.parse(input);
  return auditedWrite(
    { actor, action: 'ai-gateway.gateway.create', targetScope: scope(ctx), summary: `Created AI Gateway ${parsed.id}: ${describe(parsed).join(', ')}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gatewaysPath(ctx), { priority: ctx.priority, method: 'POST', body: { id: parsed.id, ...settingsBody(parsed) } });
      const gateway = serializeGateway(res.result);
      if (!gateway) throw new ApiError(502, 'Cloudflare did not return the new gateway');
      return gateway;
    }
  );
}

/**
 * PUT replaces the gateway's settings: features FlareHub does not edit (DLP, guardrails, Logpush, spend limits …)
 * are sent back with their current values so they survive. Authentication, once on, cannot be turned off.
 */
export async function updateGateway(ctx: AccountContext, actor: Actor, id: string, input: UpdateAiGatewayInput): Promise<AiGateway> {
  const parsed = UpdateAiGatewaySchema.parse(input);
  const raw = await readGateway(ctx, id);
  const current = serializeGateway(raw)!;
  if (current.authentication && !parsed.authentication) {
    throw new ApiError(400, AI_GATEWAY_AUTH_LOCKED_ISSUE.message, { issues: [AI_GATEWAY_AUTH_LOCKED_ISSUE] });
  }
  const kept = Object.fromEntries(KEPT_ON_UPDATE.filter((key) => raw[key] !== undefined && raw[key] !== null).map((key) => [key, raw[key]]));
  const before = describe(current);
  const changes = describe(parsed).filter((line, index) => line !== before[index]);
  if (parsed.cacheInvalidateOnUpdate !== current.cacheInvalidateOnUpdate) changes.push(`invalidate cache on update ${parsed.cacheInvalidateOnUpdate ? 'on' : 'off'}`);
  return auditedWrite(
    { actor, action: 'ai-gateway.gateway.update', targetScope: scope(ctx), summary: `AI Gateway ${id}: ${changes.join(', ') || 'no visible change'}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gatewayPath(ctx, id), { priority: ctx.priority, method: 'PUT', body: { ...kept, ...settingsBody(parsed) } });
      return serializeGateway(res.result) ?? { ...current, ...parsed };
    }
  );
}

export async function deleteGateway(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  await getGateway(ctx, id);
  await auditedWrite(
    { actor, action: 'ai-gateway.gateway.delete', targetScope: scope(ctx), summary: `Deleted AI Gateway ${id} and its logs`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, gatewayPath(ctx, id), { priority: ctx.priority, method: 'DELETE' })
  );
}

/** The endpoint an application calls to reach `provider` through the gateway. */
export async function gatewayUrl(ctx: AccountContext, id: string, provider: string): Promise<string> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, gatewayPath(ctx, id, `/url/${encodeURIComponent(provider)}`), { priority: ctx.priority });
    const url = str(res.result);
    if (!url) throw new ApiError(502, 'Cloudflare did not return the gateway URL');
    return url;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'AI Gateway not found');
    throw err;
  }
}

// =======================================================================================
// Logs
// =======================================================================================

export async function listLogs(ctx: AccountContext, id: string, query: AiGatewayLogQuery): Promise<AiGatewayLogPage> {
  try {
    const res = await cfFetch<unknown[]>(ctx.auth, gatewayPath(ctx, id, '/logs'), {
      priority: ctx.priority,
      query: {
        page: query.page, per_page: query.perPage, order_by: 'created_at', order_by_direction: 'desc',
        provider: query.provider, model: query.model, success: query.success, cached: query.cached,
        start_date: query.since, end_date: query.until, search: query.search,
      },
    });
    const logs = (Array.isArray(res.result) ? res.result : []).map((log) => serializeLog(log)).filter((log): log is AiGatewayLog => log !== null);
    const info = obj(res.result_info);
    return { logs, page: query.page, perPage: query.perPage, totalCount: num(info.total_count) ?? (query.page - 1) * query.perPage + logs.length };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'AI Gateway not found');
    throw err;
  }
}

export async function getLog(ctx: AccountContext, id: string, logId: string): Promise<AiGatewayLog> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, gatewayPath(ctx, id, `/logs/${encodeURIComponent(logId)}`), { priority: ctx.priority });
    const log = serializeLog(res.result, true);
    if (!log) throw new ApiError(404, 'Log not found');
    return log;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Log not found');
    throw err;
  }
}

/**
 * A stored request or response body, relayed as Cloudflare returns it (capped). The read is recorded in the audit
 * log by who, which log and which part, never by content.
 */
export async function logBody(ctx: AccountContext, actor: Actor, id: string, logId: string, part: AiGatewayBodyPart): Promise<AiGatewayLogBody> {
  return auditedWrite(
    { actor, action: 'ai-gateway.log.body', targetScope: scope(ctx), summary: `Viewed the stored ${part} body of log ${logId} on AI Gateway ${id}`, secret: ctx.auth.secret },
    async () => {
      let res: Response;
      try {
        res = await cfRaw(ctx, gatewayPath(ctx, id, `/logs/${encodeURIComponent(logId)}/${part}`), { method: 'GET' });
      } catch (err) {
        if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `No stored ${part} body for this log`);
        throw err;
      }
      const { bytes, truncated } = await readCapped(res, BODY_LIMIT);
      const text = new TextDecoder().decode(bytes);
      let body: unknown = text;
      if (!truncated) {
        try {
          body = JSON.parse(text);
        } catch {
          // Not JSON (a streamed or binary answer): relayed as text.
        }
      }
      // Tolerate a standard envelope around the body.
      const envelope = obj(body);
      if (envelope.success === true && 'result' in envelope) body = envelope.result;
      return { part, body, truncated };
    }
  );
}
