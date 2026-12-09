import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { cfFetch, cfFetchAll, CloudflareApiError, type CfAuth } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { accountPath, seg, stripSensitive, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

// =======================================================================================
// Cloudflare Tunnels
// =======================================================================================

/**
 * A tunnel as exposed to the UI: an explicit whitelist so tunnel secrets, connector tokens
 * or credentials files that Cloudflare may attach are never forwarded.
 */
export function serializeTunnel(raw: unknown) {
  const t = (raw ?? {}) as Record<string, any>;
  const connections = Array.isArray(t.connections) ? t.connections : [];
  return {
    id: str(t.id) ?? '',
    name: str(t.name) ?? '',
    status: str(t.status),
    tunType: str(t.tun_type),
    remoteConfig: typeof t.remote_config === 'boolean' ? t.remote_config : null,
    createdAt: str(t.created_at),
    deletedAt: str(t.deleted_at),
    connsActiveAt: str(t.conns_active_at),
    connsInactiveAt: str(t.conns_inactive_at),
    connections: connections.map((raw: unknown) => {
      const c = (raw ?? {}) as Record<string, unknown>;
      return {
        id: str(c.id) ?? str(c.uuid) ?? '',
        coloName: str(c.colo_name),
        clientId: str(c.client_id),
        clientVersion: str(c.client_version),
        originIp: str(c.origin_ip),
        openedAt: str(c.opened_at),
        isPendingReconnect: typeof c.is_pending_reconnect === 'boolean' ? c.is_pending_reconnect : null,
      };
    }),
  };
}

export async function listTunnels(ctx: AccountContext) {
  const items = await cfFetchAll<unknown>(ctx.auth, accountPath(ctx, '/cfd_tunnel'), {
    priority: ctx.priority,
    query: { is_deleted: false },
    perPage: 100,
    maxPages: 20,
  });
  return { tunnels: items.map(serializeTunnel) };
}

interface TunnelConfigResult {
  tunnel_id?: string;
  version?: number;
  config?: Record<string, unknown> | null;
  source?: string;
  created_at?: string;
}

/** Marker that replaces URL userinfo (`user:password@`) in tunnel service URLs. */
export const URL_CREDENTIALS_REDACTED = '[REDACTED]';
// Userinfo runs to the LAST `@` of the authority (as in WHATWG URL parsing), so a password
// that contains a raw `@` is masked entirely.
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi;

/** Masks embedded credentials: `https://user:secret@host` → `https://[REDACTED]@host`. */
export function redactUrlCredentials(text: string): string {
  return text.replace(URL_USERINFO_RE, `$1${URL_CREDENTIALS_REDACTED}@`);
}

/** Recursively masks URL userinfo in every string of a tunnel configuration. */
function redactConfigUrls(value: unknown, depth = 0): unknown {
  if (depth > 20) return null;
  if (typeof value === 'string') return redactUrlCredentials(value);
  if (Array.isArray(value)) return value.map((v) => redactConfigUrls(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactConfigUrls(v, depth + 1)])
    );
  }
  return value;
}

function serializeTunnelConfig(tunnelId: string, r: TunnelConfigResult | null | undefined) {
  const config = (redactConfigUrls(stripSensitive(r?.config ?? null)) ?? null) as Record<string, unknown> | null;
  return {
    tunnelId: r?.tunnel_id ?? tunnelId,
    version: typeof r?.version === 'number' ? r.version : null,
    source: r?.source ?? null,
    createdAt: r?.created_at ?? null,
    config: config ?? { ingress: [] },
  };
}

function tunnelConfigPath(ctx: AccountContext, tunnelId: string): string {
  return accountPath(ctx, `/cfd_tunnel/${seg('tunnelId', tunnelId)}/configurations`);
}

export async function getTunnelConfig(ctx: AccountContext, tunnelId: string) {
  const res = await cfFetch<TunnelConfigResult>(ctx.auth, tunnelConfigPath(ctx, tunnelId), { priority: ctx.priority });
  return serializeTunnelConfig(tunnelId, res.result);
}

const SERVICE_RE =
  /^(?:https?:\/\/[^\s]+|tcp:\/\/[^\s]+|ssh:\/\/[^\s]+|rdp:\/\/[^\s]+|smb:\/\/[^\s]+|unix:[^\s]+|unix\+tls:[^\s]+|http_status:[1-5]\d\d|hello_world|bastion|socks5)$/;
const HOSTNAME_RE = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i;

export const IngressRuleSchema = z
  .object({
    hostname: z.string().trim().max(253).optional(),
    path: z.string().max(1024).optional(),
    service: z.string().trim().min(1).max(2048),
    originRequest: z.record(z.unknown()).optional(),
  })
  .passthrough();

export const TunnelConfigInputSchema = z.object({
  config: z
    .object({
      ingress: z.array(IngressRuleSchema).min(1).max(1000),
      originRequest: z.record(z.unknown()).optional(),
      'warp-routing': z.object({ enabled: z.boolean() }).passthrough().optional(),
    })
    .passthrough(),
});
export type TunnelConfigInput = z.infer<typeof TunnelConfigInputSchema>;

export class IngressValidationError extends ApiError {
  constructor(message: string, issues: string[]) {
    super(422, message, { code: 'invalid_ingress', issues });
  }
}

function isCatchAll(rule: { hostname?: string; path?: string }): boolean {
  const host = rule.hostname?.trim() ?? '';
  return (host === '' || host === '*') && !rule.path;
}

/**
 * Validates `cloudflared` ingress rules the way the connector does: every service is a known
 * scheme, hostnames are well formed, and exactly the last rule is a catch-all (no hostname and
 * no path, e.g. `{ "service": "http_status:404" }`).
 */
export function validateIngress(ingress: Array<{ hostname?: string; path?: string; service: string }>): void {
  const issues = ingressIssues(ingress);
  if (issues.length) throw new IngressValidationError('Invalid tunnel ingress configuration', issues);
}

/**
 * Paths of every string in a tunnel configuration that still carries the `[REDACTED]` marker
 * (keys included). A configuration read back from GET masks credentials anywhere in it
 * (`originRequest.proxyAddress`, `warp-routing`, …); writing such a value back would replace
 * the real secret with the marker.
 */
export function findRedactedPlaceholders(value: unknown, path = 'config', depth = 0): string[] {
  if (depth > 20) return [];
  if (typeof value === 'string') return value.includes(URL_CREDENTIALS_REDACTED) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => findRedactedPlaceholders(v, `${path}[${i}]`, depth + 1));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => {
      const child = `${path}.${k}`;
      return [...(k.includes(URL_CREDENTIALS_REDACTED) ? [child] : []), ...findRedactedPlaceholders(v, child, depth + 1)];
    });
  }
  return [];
}

/** Full write-time validation: ingress rules plus no redaction marker anywhere in the config. */
export function validateTunnelConfig(config: TunnelConfigInput['config']): void {
  const issues = ingressIssues(config.ingress);
  for (const path of findRedactedPlaceholders(config)) {
    // Masked ingress service credentials already have a rule-specific issue.
    const rule = /^config\.ingress\[(\d+)\]\.service$/.exec(path);
    if (rule && issues.includes(`Rule #${Number(rule[1]) + 1}: service credentials are redacted; enter the real credentials or remove them`)) continue;
    issues.push(`${path}: contains the ${URL_CREDENTIALS_REDACTED} placeholder; enter the real value or remove it`);
  }
  if (issues.length) throw new IngressValidationError('Invalid tunnel ingress configuration', issues);
}

function ingressIssues(ingress: Array<{ hostname?: string; path?: string; service: string }>): string[] {
  const issues: string[] = [];
  if (!ingress.length) issues.push('At least one ingress rule is required');
  ingress.forEach((rule, i) => {
    const n = i + 1;
    if (!SERVICE_RE.test(rule.service)) {
      issues.push(`Rule #${n}: unsupported service '${redactUrlCredentials(rule.service)}'`);
    } else if (rule.service.includes(`${URL_CREDENTIALS_REDACTED}@`)) {
      // A config read back from GET carries masked credentials; writing it would replace the
      // real ones with the marker.
      issues.push(`Rule #${n}: service credentials are redacted; enter the real credentials or remove them`);
    }
    const host = rule.hostname?.trim();
    if (host && host !== '*' && !HOSTNAME_RE.test(host)) issues.push(`Rule #${n}: invalid hostname '${host}'`);
    if (i < ingress.length - 1 && isCatchAll(rule)) {
      issues.push(`Rule #${n} matches every request but is not the last rule; rules after it are unreachable`);
    }
  });
  const last = ingress[ingress.length - 1];
  if (last && !isCatchAll(last)) {
    issues.push('The last ingress rule must be a catch-all without hostname or path (e.g. { "service": "http_status:404" })');
  }
  return issues;
}

function describeIngress(config: Record<string, unknown> | null | undefined): string {
  const ingress = Array.isArray(config?.ingress) ? (config!.ingress as Array<Record<string, unknown>>) : [];
  const text = ingress
    .map((r) => `${str(r.hostname) ?? '*'}${str(r.path) ? `${r.path}` : ''} → ${redactUrlCredentials(str(r.service) ?? '?')}`)
    .join(', ');
  return text.length > 1500 ? `${text.slice(0, 1499)}…` : text;
}

/**
 * Replaces a remotely managed tunnel's configuration. The previous ingress is captured in a
 * pre-write audit entry before Cloudflare is called, so the old routing can be recovered even
 * if the write (or the process) fails half way.
 */
export async function updateTunnelConfig(ctx: AccountContext, tunnelId: string, input: TunnelConfigInput, actor: Actor) {
  validateTunnelConfig(input.config);
  const targetScope = `account:${ctx.cfAccountId}`;
  const before = await getTunnelConfig(ctx, tunnelId);
  const preWriteId = await recordAudit({
    actorUserId: actor.userId,
    action: 'tunnel.config.prewrite',
    targetScope,
    summary: `Tunnel ${tunnelId} config before update (version ${before.version ?? '?'}): ${describeIngress(before.config)}`,
    status: 'ok',
    ip: actor.ip ?? null,
  });

  const started = Date.now();
  const summary = `Tunnel ${tunnelId} ingress → ${describeIngress(input.config)} (pre-write ${preWriteId})`;
  try {
    const res = await cfFetch<TunnelConfigResult>(ctx.auth, tunnelConfigPath(ctx, tunnelId), {
      method: 'PUT',
      body: { config: input.config },
      priority: ctx.priority,
    });
    await recordAudit({
      actorUserId: actor.userId,
      action: 'tunnel.config.update',
      targetScope,
      summary,
      status: 'ok',
      durationMs: Date.now() - started,
      ip: actor.ip ?? null,
    });
    return { before, after: serializeTunnelConfig(tunnelId, res.result), preWriteAuditId: preWriteId };
  } catch (err) {
    await recordAudit({
      actorUserId: actor.userId,
      action: 'tunnel.config.update',
      targetScope,
      summary: `${summary} failed: ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`,
      status: 'error',
      cfStatusCode: err instanceof CloudflareApiError ? err.status : null,
      durationMs: Date.now() - started,
      ip: actor.ip ?? null,
    });
    throw err;
  }
}

// =======================================================================================
// Email Routing
// =======================================================================================

const EmailMatcherSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }),
  z.object({ type: z.literal('literal'), field: z.literal('to'), value: z.string().trim().email().max(320) }),
]);

const EmailActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('forward'), value: z.array(z.string().trim().email().max(320)).min(1).max(25) }),
  z.object({ type: z.literal('worker'), value: z.array(z.string().trim().min(1).max(255)).length(1) }),
  z.object({ type: z.literal('drop') }),
]);

export const EmailRuleInputSchema = z.object({
  name: z.string().trim().max(256).optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(1_000_000).optional(),
  matchers: z.array(EmailMatcherSchema).min(1).max(20),
  actions: z.array(EmailActionSchema).min(1).max(20),
});
export type EmailRuleInput = z.infer<typeof EmailRuleInputSchema>;

export function serializeEmailRule(raw: unknown) {
  const r = (raw ?? {}) as Record<string, any>;
  return {
    id: str(r.id) ?? str(r.tag) ?? '',
    name: str(r.name),
    enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    priority: typeof r.priority === 'number' ? r.priority : null,
    matchers: Array.isArray(r.matchers)
      ? r.matchers.map((m: any) => ({ type: str(m?.type), field: str(m?.field), value: str(m?.value) }))
      : [],
    actions: Array.isArray(r.actions)
      ? r.actions.map((a: any) => ({
          type: str(a?.type),
          value: Array.isArray(a?.value) ? a.value.filter((v: unknown) => typeof v === 'string') : [],
        }))
      : [],
  };
}

export async function getEmailRouting(auth: CfAuth, cfZoneId: string) {
  const base = `/zones/${encodeURIComponent(cfZoneId)}/email/routing`;
  const settings = await cfFetch<Record<string, unknown>>(auth, base);
  const rules = await cfFetchAll<unknown>(auth, `${base}/rules`, { perPage: 50, maxPages: 20 });
  const s = settings.result ?? {};
  return {
    settings: {
      id: str(s.id) ?? str(s.tag),
      name: str(s.name),
      enabled: typeof s.enabled === 'boolean' ? s.enabled : null,
      status: str(s.status),
      skipWizard: typeof s.skip_wizard === 'boolean' ? s.skip_wizard : null,
      created: str(s.created),
      modified: str(s.modified),
    },
    rules: rules.map(serializeEmailRule),
  };
}

function rulesPath(cfZoneId: string, ruleId?: string): string {
  const base = `/zones/${encodeURIComponent(cfZoneId)}/email/routing/rules`;
  return ruleId === undefined ? base : `${base}/${seg('ruleId', ruleId)}`;
}

export async function createEmailRule(auth: CfAuth, cfZoneId: string, input: EmailRuleInput) {
  const res = await cfFetch<unknown>(auth, rulesPath(cfZoneId), { method: 'POST', body: input });
  return serializeEmailRule(res.result);
}

export async function updateEmailRule(auth: CfAuth, cfZoneId: string, ruleId: string, input: EmailRuleInput) {
  const res = await cfFetch<unknown>(auth, rulesPath(cfZoneId, ruleId), { method: 'PUT', body: input });
  return serializeEmailRule(res.result);
}

export async function deleteEmailRule(auth: CfAuth, cfZoneId: string, ruleId: string) {
  await cfFetch<unknown>(auth, rulesPath(cfZoneId, ruleId), { method: 'DELETE' });
  return { id: ruleId, deleted: true };
}

export function describeEmailRule(input: EmailRuleInput): string {
  const m = input.matchers.map((x) => (x.type === 'all' ? 'all' : `to=${x.value}`)).join(' & ');
  const a = input.actions.map((x) => (x.type === 'drop' ? 'drop' : `${x.type}:${x.value.join('|')}`)).join(', ');
  return `${input.name ? `"${input.name}" ` : ''}${m} → ${a}${input.enabled ? '' : ' (disabled)'}`;
}

export async function listEmailAddresses(ctx: AccountContext) {
  const items = await cfFetchAll<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/email/routing/addresses'), {
    priority: ctx.priority,
    perPage: 50,
    maxPages: 20,
  });
  return {
    addresses: items.map((a) => ({
      id: str(a.id) ?? str(a.tag) ?? '',
      email: str(a.email) ?? '',
      verified: str(a.verified),
      created: str(a.created),
      modified: str(a.modified),
    })),
  };
}
