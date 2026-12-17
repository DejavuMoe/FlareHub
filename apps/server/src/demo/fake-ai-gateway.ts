import type { DemoAccount } from './data';
import { fail, notFound, ok, raw, route } from './router';
import { NOW, clone, hex, isoAgo, ms, nowIso, pick, rng, uuid } from './util';

// ---------------------------------------------------------------------------------------
// AI Gateway (`/accounts/{account_id}/ai-gateway/gateways`). Northwind has two gateways with a few hundred
// deterministic logs across Workers AI, OpenAI and Anthropic (cached and uncached, some errors); Aurora has one small
// gateway; Kite has none. New gateways must require authentication and it cannot be turned off again, as Cloudflare
// documents. Log bodies are generated on demand; a log whose request opted out of payload logging has none.
// Errors use Cloudflare's 7001 (input validation) and 7002 (not found) codes.
// ---------------------------------------------------------------------------------------

type Gateway = Record<string, unknown> & { id: string; created_at: string; modified_at: string };

interface Log {
  id: string;
  created_at: string;
  provider: string;
  model: string;
  model_type: string;
  path: string;
  cached: boolean;
  success: boolean;
  status_code: number;
  duration: number;
  tokens_in: number | null;
  tokens_out: number | null;
  cost: number;
  metadata: string;
  collect_log_payload: boolean;
  request_content_type: string;
  response_content_type: string;
  request_type: string;
  prompt: string;
}

const gateways = new Map<string, Gateway[]>();
const logs = new Map<string, Log[]>();

const ID = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/;
const PROVIDERS = new Set([
  'workers-ai', 'openai', 'anthropic', 'google-ai-studio', 'google-vertex-ai', 'azure-openai', 'aws-bedrock', 'mistral', 'groq', 'cohere',
  'deepseek', 'grok', 'perplexity-ai', 'openrouter', 'huggingface', 'replicate', 'cerebras', 'compat',
]);
const REQUIRED = ['cache_invalidate_on_update', 'cache_ttl', 'collect_logs', 'rate_limiting_interval', 'rate_limiting_limit'] as const;

const CATALOGUE: Array<{ provider: string; model: string; type: string; path: string; price: [number, number] }> = [
  { provider: 'workers-ai', model: '@cf/meta/llama-3.1-8b-instruct', type: 'chat', path: '@cf/meta/llama-3.1-8b-instruct', price: [0.282, 0.827] },
  { provider: 'workers-ai', model: '@cf/baai/bge-base-en-v1.5', type: 'embeddings', path: '@cf/baai/bge-base-en-v1.5', price: [0.067, 0] },
  { provider: 'openai', model: 'gpt-4o-mini', type: 'chat', path: 'chat/completions', price: [0.15, 0.6] },
  { provider: 'openai', model: 'gpt-4.1', type: 'chat', path: 'chat/completions', price: [2, 8] },
  { provider: 'openai', model: 'text-embedding-3-small', type: 'embeddings', path: 'embeddings', price: [0.02, 0] },
  { provider: 'anthropic', model: 'claude-sonnet-4-5', type: 'chat', path: 'v1/messages', price: [3, 15] },
  { provider: 'anthropic', model: 'claude-haiku-4-5', type: 'chat', path: 'v1/messages', price: [1, 5] },
];

const PROMPTS = [
  'Where is my order NW-10482? It was supposed to arrive Tuesday.',
  'Write a two-sentence product description for a cedar garden bench.',
  'Summarise this return request and suggest a refund amount.',
  'Translate "Your parcel has shipped" into German and French.',
  'Classify this review as positive, neutral or negative: "Sturdy, but the paint chipped in a week."',
  'Draft a polite reply to a customer asking to change their delivery address.',
];

function gateway(id: string, ageDays: number, extra: Record<string, unknown>): Gateway {
  return {
    id, internal_id: uuid(`aig:${id}`), created_at: isoAgo(ms.days(ageDays)), modified_at: isoAgo(ms.days(Math.max(0, ageDays - 9))),
    cache_ttl: 0, cache_invalidate_on_update: false, collect_logs: true, rate_limiting_interval: 0, rate_limiting_limit: 0, rate_limiting_technique: 'fixed',
    authentication: true, log_management: null, log_management_strategy: null, secret_name_format: 'id', is_default: false,
    ...extra,
  };
}

function seedLogs(account: DemoAccount, gatewayId: string, count: number, cacheOn: boolean, providers: string[]): Log[] {
  const next = rng(`aig-logs:${account.id}:${gatewayId}`);
  const pool = CATALOGUE.filter((entry) => providers.includes(entry.provider));
  const out: Log[] = [];
  let at = NOW - ms.minutes(3);
  for (let index = 0; index < count; index++) {
    const entry = pick(next, pool);
    const roll = next();
    const status = roll < 0.04 ? 429 : roll < 0.07 ? 500 : roll < 0.085 ? 401 : 200;
    const success = status === 200;
    const cached = success && cacheOn && next() < 0.3;
    const tokensIn = success ? 20 + Math.floor(next() * 900) : null;
    const tokensOut = success && entry.type === 'chat' ? 30 + Math.floor(next() * 600) : success ? 0 : null;
    const cost = cached || !success ? 0 : Math.round((((tokensIn ?? 0) * entry.price[0] + (tokensOut ?? 0) * entry.price[1]) / 1e6) * 1e7) / 1e7;
    out.push({
      id: `01${hex(`aig-log:${gatewayId}:${index}`, 24).toUpperCase()}`,
      created_at: new Date(at).toISOString(),
      provider: entry.provider, model: entry.model, model_type: entry.type, path: entry.path,
      cached, success, status_code: status,
      duration: cached ? 8 + Math.floor(next() * 30) : success ? 300 + Math.floor(next() * 4000) : 40 + Math.floor(next() * 400),
      tokens_in: tokensIn, tokens_out: tokensOut, cost,
      metadata: JSON.stringify({ user: `u_${hex(`aig-user:${index % 17}`, 6)}`, surface: pick(next, ['storefront', 'support', 'ops']) }),
      collect_log_payload: next() > 0.08,
      request_content_type: 'application/json', response_content_type: entry.type === 'chat' && next() < 0.2 ? 'text/event-stream' : 'application/json',
      request_type: entry.type === 'embeddings' ? 'embeddings' : 'chat',
      prompt: pick(next, PROMPTS),
    });
    at -= ms.minutes(2 + Math.floor(next() * 50));
  }
  return out;
}

function gatewaysOf(account: DemoAccount): Gateway[] {
  let list = gateways.get(account.id);
  if (list) return list;
  list = [];
  if (account.key === 'northwind') {
    list.push(
      gateway('storefront-assistant', 140, {
        cache_ttl: 300, cache_invalidate_on_update: true, rate_limiting_limit: 120, rate_limiting_interval: 60, rate_limiting_technique: 'sliding',
        log_management: 100_000, log_management_strategy: 'DELETE_OLDEST',
      }),
      // Created before Cloudflare required authentication; DLP was set up in the dashboard.
      gateway('support-bot', 300, { authentication: false, dlp: { enabled: true, action: 'FLAG', profiles: [uuid('dlp:pii')] } }),
    );
    logs.set(`${account.id}:storefront-assistant`, seedLogs(account, 'storefront-assistant', 260, true, ['workers-ai', 'openai', 'anthropic']));
    logs.set(`${account.id}:support-bot`, seedLogs(account, 'support-bot', 120, false, ['openai', 'anthropic']));
  } else if (account.key === 'aurora') {
    list.push(gateway('studio-captions', 25, { cache_ttl: 3600 }));
    logs.set(`${account.id}:studio-captions`, seedLogs(account, 'studio-captions', 18, true, ['workers-ai']));
  }
  gateways.set(account.id, list);
  return list;
}

function find(account: DemoAccount, id: string): Gateway {
  const found = gatewaysOf(account).find((item) => item.id === id);
  if (!found) fail(404, 7002, 'Not Found');
  return found;
}

const logsOf = (account: DemoAccount, id: string) => logs.get(`${account.id}:${id}`) ?? [];
const view = ({ prompt: _prompt, ...rest }: Log) => clone(rest);

/** Checks a create / update body the way Cloudflare's validation does (7001 with a path). */
function validate(body: unknown, current: Gateway | null): Record<string, unknown> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const missing = REQUIRED.filter((key) => !(key in input));
  if (!current) {
    if (typeof input.id !== 'string' || !ID.test(input.id) || input.id.length > 64) fail(400, 7001, 'Input Validation Error: id');
    if (input.authentication !== true) fail(400, 7001, 'Input Validation Error: new gateways must have authentication enabled');
  }
  if (missing.length) fail(400, 7001, `Input Validation Error: ${missing.join(', ')} required`);
  for (const key of ['cache_ttl', 'rate_limiting_interval', 'rate_limiting_limit'] as const) {
    const value = input[key];
    if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) fail(400, 7001, `Input Validation Error: ${key}`);
  }
  const logLimit = input.log_management;
  if (logLimit !== undefined && logLimit !== null && (typeof logLimit !== 'number' || logLimit < 10_000 || logLimit > 10_000_000)) {
    fail(400, 7001, 'Input Validation Error: log_management must be between 10000 and 10000000');
  }
  if (current?.authentication === true && input.authentication === false) fail(400, 7001, 'Input Validation Error: authentication cannot be disabled once enabled');
  const { id: _id, ...fields } = input;
  return fields;
}

function filtered(account: DemoAccount, id: string, q: URLSearchParams): Log[] {
  const bool = (name: string) => (q.has(name) ? q.get(name) === 'true' : undefined);
  const success = bool('success');
  const cached = bool('cached');
  const start = q.get('start_date');
  const end = q.get('end_date');
  const search = q.get('search')?.toLowerCase();
  const items = logsOf(account, id).filter((log) =>
    (!q.get('provider') || log.provider === q.get('provider'))
    && (!q.get('model') || log.model === q.get('model'))
    && (success === undefined || log.success === success)
    && (cached === undefined || log.cached === cached)
    && (!start || log.created_at >= new Date(start).toISOString())
    && (!end || log.created_at < new Date(end).toISOString())
    && (!search || log.metadata.toLowerCase().includes(search) || log.model.toLowerCase().includes(search) || log.id.toLowerCase().includes(search)));
  const direction = (q.get('order_by_direction') ?? q.get('direction')) === 'asc' ? 1 : -1;
  return items.sort((a, b) => direction * a.created_at.localeCompare(b.created_at));
}

function body(log: Log, part: 'request' | 'response') {
  if (part === 'request') {
    if (log.model_type === 'embeddings') return { model: log.model, input: [log.prompt] };
    if (log.provider === 'anthropic') return { model: log.model, max_tokens: 1024, messages: [{ role: 'user', content: log.prompt }] };
    return { model: log.model, messages: [{ role: 'system', content: 'You are Northwind\'s helpful shop assistant.' }, { role: 'user', content: log.prompt }] };
  }
  if (!log.success) return { error: { type: log.status_code === 429 ? 'rate_limit_error' : log.status_code === 401 ? 'authentication_error' : 'api_error', message: log.status_code === 429 ? 'Rate limit reached' : log.status_code === 401 ? 'Invalid API key' : 'Upstream provider error' } };
  if (log.model_type === 'embeddings') return { object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.0123, -0.0456, 0.0789, 0.0012] }], usage: { prompt_tokens: log.tokens_in } };
  const text = 'Thanks for reaching out! I have checked the details and here is what I found.';
  if (log.provider === 'anthropic') return { id: `msg_${hex(log.id, 20)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: log.tokens_in, output_tokens: log.tokens_out } };
  return { id: `chatcmpl-${hex(log.id, 20)}`, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text } }], usage: { prompt_tokens: log.tokens_in, completion_tokens: log.tokens_out } };
}

function findLog(account: DemoAccount, gatewayId: string, logId: string): Log {
  find(account, gatewayId);
  return logsOf(account, gatewayId).find((log) => log.id === logId) ?? notFound('Log');
}

export function registerAiGatewayRoutes(): void {
  route('GET', '/accounts/:accountId/ai-gateway/gateways', (req) => {
    const perPage = Math.min(Math.max(1, Number(req.query.get('per_page')) || 20), 100);
    const pageNo = Math.max(1, Number(req.query.get('page')) || 1);
    const search = req.query.get('search')?.toLowerCase();
    const items = gatewaysOf(req.account).filter((g) => !search || g.id.includes(search));
    const slice = items.slice((pageNo - 1) * perPage, pageNo * perPage);
    return ok(clone(slice), { result_info: { page: pageNo, per_page: perPage, count: slice.length, total_count: items.length } });
  });
  route('POST', '/accounts/:accountId/ai-gateway/gateways', (req) => {
    const fields = validate(req.body, null);
    const id = (req.body as { id: string }).id;
    const list = gatewaysOf(req.account);
    if (list.some((g) => g.id === id)) fail(400, 7003, `A gateway named ${id} already exists`);
    const created: Gateway = { ...gateway(id, 0, fields), created_at: nowIso(), modified_at: nowIso() };
    list.push(created);
    return clone(created);
  });
  route('GET', '/accounts/:accountId/ai-gateway/gateways/:id', (req) => clone(find(req.account, req.params.id!)));
  route('PUT', '/accounts/:accountId/ai-gateway/gateways/:id', (req) => {
    const current = find(req.account, req.params.id!);
    Object.assign(current, validate(req.body, current), { modified_at: nowIso() });
    return clone(current);
  });
  route('DELETE', '/accounts/:accountId/ai-gateway/gateways/:id', (req) => {
    const list = gatewaysOf(req.account);
    const current = find(req.account, req.params.id!);
    list.splice(list.indexOf(current), 1);
    logs.delete(`${req.account.id}:${current.id}`);
    return clone(current);
  });
  route('GET', '/accounts/:accountId/ai-gateway/gateways/:id/url/:provider', (req) => {
    find(req.account, req.params.id!);
    if (!PROVIDERS.has(req.params.provider!)) fail(400, 7001, `Input Validation Error: unknown provider ${req.params.provider}`);
    return `https://gateway.ai.cloudflare.com/v1/${req.account.id}/${req.params.id}/${req.params.provider}`;
  });

  route('GET', '/accounts/:accountId/ai-gateway/gateways/:id/logs', (req) => {
    find(req.account, req.params.id!);
    const perPage = Number(req.query.get('per_page') ?? 20);
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 50) fail(400, 7001, 'Input Validation Error: per_page must be between 1 and 50');
    const pageNo = Math.max(1, Number(req.query.get('page')) || 1);
    const items = filtered(req.account, req.params.id!, req.query);
    const slice = items.slice((pageNo - 1) * perPage, pageNo * perPage);
    return ok(slice.map(view), { result_info: { count: slice.length, per_page: perPage, total_count: items.length } });
  });
  route('GET', '/accounts/:accountId/ai-gateway/gateways/:id/logs/:logId', (req) => {
    const log = findLog(req.account, req.params.id!, req.params.logId!);
    const request = JSON.stringify(body(log, 'request'));
    const response = JSON.stringify(body(log, 'response'));
    return {
      ...view(log), request_size: request.length, response_size: response.length,
      request_head: log.collect_log_payload ? request.slice(0, 120) : null, request_head_complete: request.length <= 120,
      response_head: log.collect_log_payload ? response.slice(0, 120) : null, response_head_complete: response.length <= 120,
    };
  });
  for (const part of ['request', 'response'] as const) {
    route('GET', `/accounts/:accountId/ai-gateway/gateways/:id/logs/:logId/${part}`, (req) => {
      const log = findLog(req.account, req.params.id!, req.params.logId!);
      if (!log.collect_log_payload) fail(404, 7002, 'Log payload not found');
      return raw(JSON.stringify(body(log, part)), 'application/json');
    });
  }
}

/** Tests: forgets every change so the next read seeds the fixture again. */
export function resetAiGatewayFake(): void {
  gateways.clear();
  logs.clear();
}
