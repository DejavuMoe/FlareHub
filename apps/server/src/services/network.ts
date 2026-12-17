import { CidrText, CreateVirtualNetworkSchema, FORMATS, UpdateVirtualNetworkSchema, type CreateVirtualNetworkInput, type UpdateVirtualNetworkInput } from '@flarehub/shared';
import { z } from 'zod';
import type { AuthPrincipal } from '../auth/rbac';
import { recordAudit } from '../audit/logger';
import { cfFetch, cfFetchAll, CloudflareApiError, type CfAuth } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, seg, stripSensitive, type AccountContext } from './dev-platform';
import { normalizeContent, normalizeName, type DnsRecord } from './dns';
import { executeDnsChange } from './snapshots';
import { listDistinctZones, principalCan, resolveZoneFor, type Actor, type ZoneContext, type ZoneRow } from './zone-context';

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

/** No control characters (names end up in audit summaries and Cloudflare paths). */
const PRINTABLE_RE = /^[^\u0000-\u001f\u007f]*$/;

// =======================================================================================
// Cloudflare Tunnels
// =======================================================================================

function serializeConnection(raw: unknown) {
  const c = (raw ?? {}) as Record<string, unknown>;
  return {
    id: str(c.id) ?? str(c.uuid) ?? '',
    coloName: str(c.colo_name),
    clientId: str(c.client_id),
    clientVersion: str(c.client_version),
    originIp: str(c.origin_ip),
    openedAt: str(c.opened_at),
    isPendingReconnect: bool(c.is_pending_reconnect),
  };
}

/**
 * A tunnel as exposed to the UI: an explicit whitelist so tunnel secrets, connector tokens
 * or credentials files that Cloudflare may attach are never forwarded.
 */
export function serializeTunnel(raw: unknown) {
  const t = (raw ?? {}) as Record<string, any>;
  const connections = (Array.isArray(t.connections) ? t.connections : []).map(serializeConnection);
  const remoteConfig = typeof t.remote_config === 'boolean' ? t.remote_config : null;
  return {
    id: str(t.id) ?? '',
    name: str(t.name) ?? '',
    status: str(t.status),
    tunType: str(t.tun_type),
    remoteConfig,
    /** `cloudflare` (remotely managed) or `local` (config file on the origin). */
    configSrc: str(t.config_src) ?? (remoteConfig === null ? null : remoteConfig ? 'cloudflare' : 'local'),
    createdAt: str(t.created_at),
    deletedAt: str(t.deleted_at),
    connsActiveAt: str(t.conns_active_at),
    connsInactiveAt: str(t.conns_inactive_at),
    /** Distinct connectors (cloudflared replicas) behind the listed connections. */
    connectorCount: new Set(connections.map((c) => c.clientId ?? c.id)).size,
    connections,
  };
}

export const TunnelListQuerySchema = z.object({ deleted: z.enum(['true', 'false']).optional() });

export async function listTunnels(ctx: AccountContext, opts: { includeDeleted?: boolean } = {}) {
  const items = await cfFetchAll<unknown>(ctx.auth, accountPath(ctx, '/cfd_tunnel'), {
    priority: ctx.priority,
    // `is_deleted=false` hides deleted tunnels; omitting it lists every tunnel.
    query: { is_deleted: opts.includeDeleted ? undefined : false },
    perPage: 100,
    maxPages: 20,
  });
  return { tunnels: items.map(serializeTunnel) };
}

function tunnelPath(ctx: AccountContext, tunnelId: string, sub = ''): string {
  return accountPath(ctx, `/cfd_tunnel/${seg('tunnelId', tunnelId)}${sub}`);
}

export async function getTunnel(ctx: AccountContext, tunnelId: string) {
  const res = await cfFetch<unknown>(ctx.auth, tunnelPath(ctx, tunnelId), { priority: ctx.priority });
  return serializeTunnel(res.result);
}

export const TunnelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(PRINTABLE_RE, 'Name must not contain control characters');
export const TunnelCreateSchema = z.object({ name: TunnelNameSchema });
export const TunnelRenameSchema = z.object({ name: TunnelNameSchema });
export const TunnelDeleteQuerySchema = z.object({ cleanup: z.enum(['true', 'false']).optional() });

/** Creates a remotely managed tunnel (ingress is configured from the dashboard / API). */
export async function createTunnel(ctx: AccountContext, name: string) {
  const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, '/cfd_tunnel'), {
    method: 'POST',
    body: { name, config_src: 'cloudflare' },
    priority: ctx.priority,
  });
  return serializeTunnel(res.result);
}

export async function renameTunnel(ctx: AccountContext, tunnelId: string, name: string) {
  const res = await cfFetch<unknown>(ctx.auth, tunnelPath(ctx, tunnelId), {
    method: 'PATCH',
    body: { name },
    priority: ctx.priority,
  });
  return serializeTunnel(res.result);
}

/**
 * Deletes a tunnel. Cloudflare refuses while connections are registered, so `cleanup` first
 * removes every connector's (possibly stale) connections.
 */
export async function deleteTunnel(ctx: AccountContext, tunnelId: string, opts: { cleanup?: boolean } = {}) {
  if (opts.cleanup) await cleanupTunnelConnections(ctx, tunnelId);
  await cfFetch<unknown>(ctx.auth, tunnelPath(ctx, tunnelId), { method: 'DELETE', priority: ctx.priority });
  return { id: tunnelId, deleted: true as const, cleanedUp: Boolean(opts.cleanup) };
}

/**
 * The connector token (`cloudflared tunnel run --token …`). A secret: callers must never log
 * it or put it in an audit entry.
 */
export async function getTunnelToken(ctx: AccountContext, tunnelId: string): Promise<string> {
  const res = await cfFetch<unknown>(ctx.auth, tunnelPath(ctx, tunnelId, '/token'), { priority: ctx.priority });
  if (typeof res.result !== 'string' || !res.result) throw new ApiError(502, 'Cloudflare did not return a tunnel token');
  return res.result;
}

/** One cloudflared replica (connector) and its edge connections. */
export function serializeConnector(raw: unknown) {
  const c = (raw ?? {}) as Record<string, unknown>;
  return {
    id: str(c.id) ?? '',
    version: str(c.version),
    arch: str(c.arch),
    runAt: str(c.run_at),
    configVersion: typeof c.config_version === 'number' ? c.config_version : null,
    features: Array.isArray(c.features) ? c.features.filter((f): f is string => typeof f === 'string') : [],
    connections: (Array.isArray(c.conns) ? c.conns : []).map(serializeConnection),
  };
}

export async function listTunnelConnectors(ctx: AccountContext, tunnelId: string) {
  const res = await cfFetch<unknown[]>(ctx.auth, tunnelPath(ctx, tunnelId, '/connections'), { priority: ctx.priority });
  return { connectors: (Array.isArray(res.result) ? res.result : []).map(serializeConnector) };
}

export const ConnectionsCleanupQuerySchema = z.object({ clientId: z.string().trim().uuid().optional() });

/** Removes the connections of one connector (`clientId`) or of every connector. */
export async function cleanupTunnelConnections(ctx: AccountContext, tunnelId: string, clientId?: string) {
  await cfFetch<unknown>(ctx.auth, tunnelPath(ctx, tunnelId, '/connections'), {
    method: 'DELETE',
    query: { client_id: clientId },
    priority: ctx.priority,
  });
  return { tunnelId, clientId: clientId ?? null, cleaned: true as const };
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
type SerializedTunnelConfig = ReturnType<typeof serializeTunnelConfig>;

function tunnelConfigPath(ctx: AccountContext, tunnelId: string): string {
  return tunnelPath(ctx, tunnelId, '/configurations');
}

async function readRawTunnelConfig(ctx: AccountContext, tunnelId: string): Promise<TunnelConfigResult> {
  const res = await cfFetch<TunnelConfigResult>(ctx.auth, tunnelConfigPath(ctx, tunnelId), { priority: ctx.priority });
  return res.result ?? {};
}

export async function getTunnelConfig(ctx: AccountContext, tunnelId: string) {
  return serializeTunnelConfig(tunnelId, await readRawTunnelConfig(ctx, tunnelId));
}

const SERVICE_RE =
  /^(?:https?:\/\/[^\s]+|tcp:\/\/[^\s]+|ssh:\/\/[^\s]+|rdp:\/\/[^\s]+|smb:\/\/[^\s]+|unix:[^\s]+|unix\+tls:[^\s]+|http_status:[1-5]\d\d|hello_world|bastion|socks5)$/;

export const IngressRuleSchema = z
  .object({
    hostname: z.string().trim().max(253).optional(),
    path: z.string().max(1024).optional(),
    service: z.string().trim().min(1).max(2048),
    originRequest: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const TunnelConfigInputSchema = z.object({
  config: z
    .object({
      ingress: z.array(IngressRuleSchema).min(1).max(1000),
      originRequest: z.record(z.string(), z.unknown()).optional(),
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
    if (host && host !== '*' && !FORMATS.wildcardHostname.test(host.toLowerCase())) issues.push(`Rule #${n}: invalid hostname '${host}'`);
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
  const text = ingress.map(describeRule).join(', ');
  return text.length > 1500 ? `${text.slice(0, 1499)}…` : text;
}

function describeRule(r: Record<string, unknown>): string {
  return `${str(r.hostname) ?? '*'}${str(r.path) ? `${r.path}` : ''} → ${redactUrlCredentials(str(r.service) ?? '?')}`;
}

/**
 * Writes a full tunnel configuration. The previous ingress is captured in a pre-write audit
 * entry before Cloudflare is called, so the old routing can be recovered even if the write (or
 * the process) fails half way.
 */
async function commitTunnelConfig(
  ctx: AccountContext,
  tunnelId: string,
  before: SerializedTunnelConfig,
  next: Record<string, unknown>,
  actor: Actor,
  audit: { action: string; summary: (preWriteId: string) => string }
) {
  const targetScope = `account:${ctx.cfAccountId}`;
  const preWriteId = await recordAudit({
    actorUserId: actor.userId,
    action: 'tunnel.config.prewrite',
    targetScope,
    summary: `Tunnel ${tunnelId} config before update (version ${before.version ?? '?'}): ${describeIngress(before.config)}`,
    status: 'ok',
    ip: actor.ip ?? null,
  });

  const started = Date.now();
  const summary = audit.summary(preWriteId);
  try {
    const res = await cfFetch<TunnelConfigResult>(ctx.auth, tunnelConfigPath(ctx, tunnelId), {
      method: 'PUT',
      body: { config: next },
      priority: ctx.priority,
    });
    await recordAudit({
      actorUserId: actor.userId,
      action: audit.action,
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
      action: audit.action,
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

/** Replaces a remotely managed tunnel's whole configuration (raw editor / API clients). */
export async function updateTunnelConfig(ctx: AccountContext, tunnelId: string, input: TunnelConfigInput, actor: Actor) {
  validateTunnelConfig(input.config);
  const before = await getTunnelConfig(ctx, tunnelId);
  return commitTunnelConfig(ctx, tunnelId, before, input.config, actor, {
    action: 'tunnel.config.update',
    summary: (preWriteId) => `Tunnel ${tunnelId} ingress → ${describeIngress(input.config)} (pre-write ${preWriteId})`,
  });
}

// ---------------------------------------------------------------------------------------
// Public hostnames: rule-level ingress edits
// ---------------------------------------------------------------------------------------

const seconds = z.number().int().min(0).max(86_400);
const OriginRequestInputSchema = z
  .object({
    noTLSVerify: z.boolean().optional(),
    httpHostHeader: z.string().trim().min(1).max(255).optional(),
    originServerName: z.string().trim().min(1).max(255).optional(),
    caPool: z.string().trim().min(1).max(1024).optional(),
    connectTimeout: seconds.optional(),
    tlsTimeout: seconds.optional(),
    tcpKeepAlive: seconds.optional(),
    keepAliveTimeout: seconds.optional(),
    keepAliveConnections: z.number().int().min(0).max(100_000).optional(),
    noHappyEyeballs: z.boolean().optional(),
    disableChunkedEncoding: z.boolean().optional(),
    http2Origin: z.boolean().optional(),
    matchSNItoHost: z.boolean().optional(),
    proxyType: z.string().trim().max(32).optional(),
    access: z
      .object({
        required: z.boolean().optional(),
        teamName: z.string().trim().min(1).max(255),
        audTag: z.array(z.string().trim().min(1).max(255)).min(1).max(50),
      })
      .passthrough()
      .optional(),
  })
  // Options FlareHub has no form field for (bastionMode, proxyAddress …) are carried through.
  .passthrough();

export const IngressRuleInputSchema = z
  .object({
    hostname: z.string().trim().toLowerCase().min(1).max(253),
    path: z.string().trim().max(1024).optional(),
    service: z.string().trim().min(1).max(2048),
    originRequest: OriginRequestInputSchema.optional(),
  })
  .passthrough();
export type IngressRuleInput = z.infer<typeof IngressRuleInputSchema>;

const VersionSchema = z.number().int().min(0).optional();
const DnsTargetSchema = z.object({ zoneId: z.string().trim().min(1).max(64) });

export const IngressAddSchema = z.object({
  version: VersionSchema,
  /** Position among the hostname rules (0 = first); default: last before the catch-all. */
  position: z.number().int().min(0).max(10_000).optional(),
  rule: IngressRuleInputSchema,
  /** Create / update the proxied CNAME `<hostname> → <tunnel>.cfargotunnel.com` in this zone. */
  dns: DnsTargetSchema.optional(),
});
export const IngressUpdateSchema = z.object({
  version: VersionSchema,
  rule: IngressRuleInputSchema,
  dns: DnsTargetSchema.optional(),
  /** When the hostname changes: remove the old hostname's tunnel CNAME from this zone. */
  previousDns: DnsTargetSchema.optional(),
});
export const IngressMoveSchema = z.object({ version: VersionSchema, to: z.number().int().min(0).max(10_000) });
export const IngressDeleteQuerySchema = z.object({
  version: z.coerce.number().int().min(0).optional(),
  dnsZoneId: z.string().trim().min(1).max(64).optional(),
});
export const CatchAllServiceSchema = z.object({ version: VersionSchema, service: z.string().trim().min(1).max(2048) });

type RawRule = { hostname?: string; path?: string; service: string; originRequest?: Record<string, unknown>; [k: string]: unknown };

export type IngressMutation =
  | { kind: 'add'; rule: IngressRuleInput; position?: number }
  | { kind: 'update'; index: number; rule: IngressRuleInput }
  | { kind: 'delete'; index: number }
  | { kind: 'move'; index: number; to: number }
  | { kind: 'catch-all'; service: string };

/** Mirrors `stripSensitive` in dev-platform: keys withheld from the UI when a config is read. */
const WITHHELD_KEY = /secret|token|password|passwd|credential|private|key_base64|jwk|certificate_pem|api_key/i;

/**
 * A rule edited in the UI comes from a redacted read: credentials in URLs show as
 * `[REDACTED]` and secret-looking keys are missing. Restores both from the stored rule so an
 * edit never replaces a real secret with the marker or silently drops it.
 */
export function restoreWithheld(next: unknown, real: unknown, depth = 0): unknown {
  if (depth > 20) return next;
  if (typeof next === 'string') {
    return next.includes(URL_CREDENTIALS_REDACTED) && typeof real === 'string' && redactUrlCredentials(real) === next ? real : next;
  }
  if (Array.isArray(next)) return next.map((v, i) => restoreWithheld(v, Array.isArray(real) ? real[i] : undefined, depth + 1));
  if (next && typeof next === 'object') {
    const r = real && typeof real === 'object' && !Array.isArray(real) ? (real as Record<string, unknown>) : {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(next as Record<string, unknown>)) out[k] = restoreWithheld(v, r[k], depth + 1);
    for (const [k, v] of Object.entries(r)) if (WITHHELD_KEY.test(k) && !(k in out)) out[k] = v;
    return out;
  }
  return next;
}

function cleanRule(input: Record<string, unknown>): RawRule {
  const { hostname, path, service, originRequest, ...extra } = input as RawRule;
  const rule: RawRule = { ...extra, service: String(service).trim() };
  if (hostname) rule.hostname = String(hostname).trim().toLowerCase();
  if (path && String(path).trim()) rule.path = String(path).trim();
  if (originRequest && typeof originRequest === 'object' && Object.keys(originRequest).length) rule.originRequest = originRequest;
  return rule;
}

function splitIngress(config: Record<string, unknown>): { rules: RawRule[]; catchAll: RawRule } {
  const ingress = Array.isArray(config.ingress) ? (config.ingress as RawRule[]) : [];
  const last = ingress[ingress.length - 1];
  if (last && isCatchAll(last)) return { rules: ingress.slice(0, -1), catchAll: last };
  return { rules: ingress, catchAll: { service: 'http_status:404' } };
}

function sameTarget(a: { hostname?: string; path?: string }, b: { hostname?: string; path?: string }) {
  return (a.hostname ?? '').toLowerCase() === (b.hostname ?? '').toLowerCase() && (a.path ?? '') === (b.path ?? '');
}

function redactRule(rule: RawRule) {
  return redactConfigUrls(stripSensitive(rule)) as Record<string, unknown>;
}

/**
 * Applies one public-hostname change to the stored (unredacted) configuration and writes it
 * back. `version` guards against overwriting a configuration that changed since the UI read it.
 */
export async function mutateIngress(
  ctx: AccountContext,
  tunnelId: string,
  actor: Actor,
  mutation: IngressMutation,
  expectedVersion?: number
) {
  const current = await readRawTunnelConfig(ctx, tunnelId);
  if (expectedVersion !== undefined && typeof current.version === 'number' && current.version !== expectedVersion) {
    throw new ApiError(409, 'The tunnel configuration changed since it was loaded. Reload and try again.', {
      code: 'config_changed',
      currentVersion: current.version,
    });
  }
  const raw = (current.config && typeof current.config === 'object' ? current.config : {}) as Record<string, unknown>;
  const { rules, catchAll } = splitIngress(raw);
  const next = [...rules];
  let nextCatchAll = catchAll;
  let previous: RawRule | null = null;
  let change = '';
  const checkIndex = (index: number) => {
    if (index < 0 || index >= rules.length) throw new ApiError(404, `Public hostname #${index + 1} does not exist`);
  };

  switch (mutation.kind) {
    case 'add': {
      const rule = cleanRule(mutation.rule);
      if (rules.some((r) => sameTarget(r, rule))) {
        throw new ApiError(409, `A public hostname for ${rule.hostname}${rule.path ?? ''} already exists on this tunnel`);
      }
      const at = Math.min(mutation.position ?? next.length, next.length);
      next.splice(at, 0, rule);
      change = `add ${describeRule(rule)}`;
      break;
    }
    case 'update': {
      checkIndex(mutation.index);
      previous = rules[mutation.index]!;
      const rule = cleanRule(restoreWithheld(mutation.rule, previous) as Record<string, unknown>);
      if (rules.some((r, i) => i !== mutation.index && sameTarget(r, rule))) {
        throw new ApiError(409, `A public hostname for ${rule.hostname}${rule.path ?? ''} already exists on this tunnel`);
      }
      next[mutation.index] = rule;
      change = `update #${mutation.index + 1} ${describeRule(previous)} ⇒ ${describeRule(rule)}`;
      break;
    }
    case 'delete': {
      checkIndex(mutation.index);
      previous = next.splice(mutation.index, 1)[0]!;
      change = `delete #${mutation.index + 1} ${describeRule(previous)}`;
      break;
    }
    case 'move': {
      checkIndex(mutation.index);
      const to = Math.min(mutation.to, rules.length - 1);
      const [rule] = next.splice(mutation.index, 1);
      next.splice(to, 0, rule!);
      change = `move ${describeRule(rule!)} from #${mutation.index + 1} to #${to + 1}`;
      break;
    }
    case 'catch-all': {
      const service = restoreWithheld(mutation.service, catchAll.service) as string;
      nextCatchAll = { ...catchAll, service };
      change = `catch-all → ${redactUrlCredentials(service)}`;
      break;
    }
  }

  const config = { ...raw, ingress: [...next, nextCatchAll] };
  validateTunnelConfig(config as TunnelConfigInput['config']);
  const result = await commitTunnelConfig(ctx, tunnelId, serializeTunnelConfig(tunnelId, current), config, actor, {
    action: `tunnel.hostname.${mutation.kind === 'catch-all' ? 'catch_all' : mutation.kind}`,
    summary: (preWriteId) => `Tunnel ${tunnelId}: ${change} (pre-write ${preWriteId})`,
  });
  return {
    config: result.after,
    preWriteAuditId: result.preWriteAuditId,
    previous: previous ? redactRule(previous) : null,
    /** Hostnames still used by a rule after the change (DNS clean-up must keep those). */
    hostnames: next.map((r) => (r.hostname ?? '').toLowerCase()).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------------------
// Public hostnames: DNS routes (`<hostname>` CNAME → `<tunnel-id>.cfargotunnel.com`)
// ---------------------------------------------------------------------------------------

export function tunnelCnameTarget(tunnelId: string): string {
  return `${tunnelId.toLowerCase()}.cfargotunnel.com`;
}

export function hostnameInZone(hostname: string, zoneName: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const apex = zoneName.toLowerCase().replace(/\.$/, '');
  return host === apex || host.endsWith(`.${apex}`);
}

/**
 * Resolves the zone a tunnel hostname's DNS route is written to: `dns:write` on that zone,
 * same account as the tunnel and, when given, the hostname inside the zone.
 */
export async function resolveTunnelDnsZone(
  principal: AuthPrincipal,
  ctx: AccountContext,
  zoneId: string,
  hostname?: string
): Promise<ZoneContext> {
  const zctx = await resolveZoneFor(principal, zoneId, 'dns:write');
  if (zctx.zone.cfAccountId !== ctx.cfAccountId) {
    throw new ApiError(400, `Zone ${zctx.zone.name} belongs to a different account than this tunnel`);
  }
  if (hostname !== undefined && !hostnameInZone(hostname, zctx.zone.name)) {
    throw new ApiError(400, `Hostname ${hostname} is not part of zone ${zctx.zone.name}`);
  }
  return zctx;
}

export interface DnsRouteOutcome {
  hostname: string;
  zoneId: string;
  zoneName: string;
  status: 'created' | 'updated' | 'unchanged' | 'deleted' | 'skipped' | 'conflict' | 'error';
  recordId?: string | null;
  previousContent?: string | null;
  message?: string;
}

async function recordsNamed(zctx: ZoneContext, name: string): Promise<DnsRecord[]> {
  return cfFetchAll<DnsRecord>(zctx.auth, `/zones/${encodeURIComponent(zctx.zone.cfZoneId)}/dns_records`, {
    query: { name },
    perPage: 100,
    maxPages: 1,
    priority: zctx.priority,
  });
}

/** Creates the proxied CNAME for a tunnel hostname, or repoints an existing CNAME. */
export async function routeHostnameToTunnel(
  zctx: ZoneContext,
  tunnel: { id: string; name?: string | null },
  hostname: string,
  actor: Actor
): Promise<DnsRouteOutcome> {
  const base = { hostname, zoneId: zctx.zone.cfZoneId, zoneName: zctx.zone.name };
  const target = tunnelCnameTarget(tunnel.id);
  try {
    const existing = await recordsNamed(zctx, hostname);
    const cname = existing.find((r) => r.type?.toUpperCase() === 'CNAME');
    if (cname) {
      if (normalizeContent('CNAME', cname.content) === target && cname.proxied === true) {
        return { ...base, status: 'unchanged', recordId: cname.id };
      }
      const res = await executeDnsChange(zctx, { patches: [{ id: cname.id, content: target, proxied: true }] }, {
        actor,
        action: 'dns.update',
        summary: `Route ${hostname} to tunnel ${tunnel.name ?? tunnel.id}: CNAME ${cname.content} → ${target}`,
        beforeStates: new Map([[cname.id, cname]]),
      });
      return { ...base, status: 'updated', recordId: res.result.patches[0]?.id ?? cname.id, previousContent: cname.content };
    }
    const blocking = existing.filter((r) => ['A', 'AAAA'].includes(r.type?.toUpperCase()));
    if (blocking.length) {
      const types = [...new Set(blocking.map((r) => r.type.toUpperCase()))].join('/');
      return { ...base, status: 'conflict', message: `${hostname} already has ${types} records; remove them in DNS to route it through the tunnel` };
    }
    const res = await executeDnsChange(
      zctx,
      {
        posts: [{
          type: 'CNAME',
          name: hostname,
          content: target,
          proxied: true,
          ttl: 1,
          comment: `Cloudflare Tunnel ${tunnel.name ?? tunnel.id}`.slice(0, 100),
        }],
      },
      { actor, action: 'dns.create', summary: `Route ${hostname} to tunnel ${tunnel.name ?? tunnel.id}: CNAME → ${target}`, beforeStates: new Map() }
    );
    return { ...base, status: 'created', recordId: res.result.posts[0]?.id ?? null };
  } catch (err) {
    return { ...base, status: 'error', message: sanitizeUpstreamMessage(err, [zctx.auth.secret]) };
  }
}

/** Deletes the tunnel CNAME of a hostname (only a CNAME that points to this tunnel). */
export async function unrouteHostnameFromTunnel(
  zctx: ZoneContext,
  tunnel: { id: string; name?: string | null },
  hostname: string,
  actor: Actor
): Promise<DnsRouteOutcome> {
  const base = { hostname, zoneId: zctx.zone.cfZoneId, zoneName: zctx.zone.name };
  const target = tunnelCnameTarget(tunnel.id);
  try {
    if (!hostnameInZone(hostname, zctx.zone.name)) {
      return { ...base, status: 'skipped', message: `${hostname} is not part of zone ${zctx.zone.name}` };
    }
    const existing = await recordsNamed(zctx, hostname);
    const cname = existing.find((r) => r.type?.toUpperCase() === 'CNAME' && normalizeContent('CNAME', r.content) === target);
    if (!cname) return { ...base, status: 'skipped', message: `No CNAME for ${hostname} points to this tunnel` };
    await executeDnsChange(zctx, { deletes: [{ id: cname.id }] }, {
      actor,
      action: 'dns.delete',
      summary: `Remove tunnel route ${hostname}: delete CNAME → ${target}`,
      beforeStates: new Map([[cname.id, cname]]),
    });
    return { ...base, status: 'deleted', recordId: cname.id };
  } catch (err) {
    return { ...base, status: 'error', message: sanitizeUpstreamMessage(err, [zctx.auth.secret]) };
  }
}

/**
 * Live DNS state of every public hostname: routed (CNAME to this tunnel), routed elsewhere,
 * or missing. Hostnames outside the caller's visible zones report `no_zone`.
 */
export async function hostnameDnsStatus(principal: AuthPrincipal, ctx: AccountContext, tunnelId: string) {
  const config = await readRawTunnelConfig(ctx, tunnelId);
  const { rules } = splitIngress((config.config ?? {}) as Record<string, unknown>);
  const hostnames = [...new Set(rules.map((r) => (r.hostname ?? '').toLowerCase()).filter((h) => h && h !== '*'))].slice(0, 50);
  const zones = listDistinctZones()
    .filter((z) => z.cfAccountId === ctx.cfAccountId && principalCan(principal, z, 'asset:read'))
    .sort((a, b) => b.name.length - a.name.length);
  const target = tunnelCnameTarget(tunnelId);
  const contexts = new Map<string, ZoneContext>();
  const routes = [];
  for (const hostname of hostnames) {
    const zone: ZoneRow | undefined = zones.find((z) => hostnameInZone(hostname, z.name));
    if (!zone) {
      routes.push({ hostname, zoneId: null, zoneName: null, status: 'no_zone' as const, content: null });
      continue;
    }
    let zctx = contexts.get(zone.cfZoneId);
    if (!zctx) {
      zctx = await resolveZoneFor(principal, zone.cfZoneId);
      contexts.set(zone.cfZoneId, zctx);
    }
    const records = await recordsNamed(zctx, hostname);
    const cname = records.find((r) => r.type?.toUpperCase() === 'CNAME');
    const other = records.find((r) => ['A', 'AAAA'].includes(r.type?.toUpperCase()));
    const status = cname
      ? normalizeContent('CNAME', cname.content) === target ? (cname.proxied ? 'routed' : 'unproxied') : 'elsewhere'
      : other ? 'elsewhere' : 'missing';
    routes.push({ hostname, zoneId: zone.cfZoneId, zoneName: zone.name, status, content: cname?.content ?? other?.content ?? null });
  }
  return { target, routes };
}

// ---------------------------------------------------------------------------------------
// Private networks (tunnel routes / virtual networks)
// ---------------------------------------------------------------------------------------

const RouteCommentSchema = z.string().trim().max(100).regex(PRINTABLE_RE, 'Comment must not contain control characters');

export const TunnelRouteCreateSchema = z.object({
  network: CidrText,
  comment: RouteCommentSchema.optional(),
  virtualNetworkId: z.string().trim().uuid().optional(),
});
export const TunnelRouteUpdateSchema = z
  .object({ network: CidrText.optional(), comment: RouteCommentSchema.optional(), virtualNetworkId: z.string().trim().uuid().optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update');

export function serializeTunnelRoute(raw: unknown) {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    id: str(r.id) ?? '',
    network: str(r.network) ?? '',
    comment: str(r.comment),
    tunnelId: str(r.tunnel_id),
    tunnelName: str(r.tunnel_name),
    tunType: str(r.tun_type),
    virtualNetworkId: str(r.virtual_network_id),
    virtualNetworkName: str(r.virtual_network_name),
    createdAt: str(r.created_at),
    deletedAt: str(r.deleted_at),
  };
}

export async function listTunnelRoutes(ctx: AccountContext, tunnelId: string) {
  const items = await cfFetchAll<unknown>(ctx.auth, accountPath(ctx, '/teamnet/routes'), {
    priority: ctx.priority,
    query: { tunnel_id: tunnelId, is_deleted: false },
    perPage: 1000,
    maxPages: 5,
  });
  return { routes: items.map(serializeTunnelRoute) };
}

async function getTunnelRoute(ctx: AccountContext, routeId: string) {
  const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/teamnet/routes/${seg('routeId', routeId)}`), { priority: ctx.priority });
  return serializeTunnelRoute(res.result);
}

/** A route of this tunnel (404 when the id belongs to another tunnel). */
export async function getOwnTunnelRoute(ctx: AccountContext, tunnelId: string, routeId: string) {
  const route = await getTunnelRoute(ctx, routeId);
  if (route.tunnelId && route.tunnelId !== tunnelId) throw new ApiError(404, 'Route not found on this tunnel');
  return route;
}

export async function createTunnelRoute(ctx: AccountContext, tunnelId: string, input: z.infer<typeof TunnelRouteCreateSchema>) {
  const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, '/teamnet/routes'), {
    method: 'POST',
    body: {
      network: input.network,
      tunnel_id: tunnelId,
      ...(input.comment ? { comment: input.comment } : {}),
      ...(input.virtualNetworkId ? { virtual_network_id: input.virtualNetworkId } : {}),
    },
    priority: ctx.priority,
  });
  return serializeTunnelRoute(res.result);
}

export async function updateTunnelRoute(ctx: AccountContext, routeId: string, input: z.infer<typeof TunnelRouteUpdateSchema>) {
  const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/teamnet/routes/${seg('routeId', routeId)}`), {
    method: 'PATCH',
    body: {
      ...(input.network !== undefined ? { network: input.network } : {}),
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
      ...(input.virtualNetworkId !== undefined ? { virtual_network_id: input.virtualNetworkId } : {}),
    },
    priority: ctx.priority,
  });
  return serializeTunnelRoute(res.result);
}

export async function deleteTunnelRoute(ctx: AccountContext, routeId: string) {
  await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/teamnet/routes/${seg('routeId', routeId)}`), {
    method: 'DELETE',
    priority: ctx.priority,
  });
  return { id: routeId, deleted: true as const };
}

export function serializeVirtualNetwork(raw: unknown, routeCount = 0) {
  const v = (raw ?? {}) as Record<string, unknown>;
  return {
    id: str(v.id) ?? '',
    name: str(v.name) ?? '',
    comment: str(v.comment) || null,
    isDefault: v.is_default_network === true,
    createdAt: str(v.created_at),
    /** Private network routes that use it: Cloudflare refuses to delete a network while any are left. */
    routeCount,
  };
}
export type VirtualNetworkView = ReturnType<typeof serializeVirtualNetwork>;

const vnetsPath = (ctx: AccountContext, vnetId?: string) =>
  accountPath(ctx, `/teamnet/virtual_networks${vnetId ? `/${seg('virtualNetworkId', vnetId)}` : ''}`);

/** Every live private network route of the account (all tunnels). */
async function listAccountRoutes(ctx: AccountContext, query: Record<string, string | boolean> = {}) {
  const items = await cfFetchAll<unknown>(ctx.auth, accountPath(ctx, '/teamnet/routes'), {
    priority: ctx.priority,
    query: { is_deleted: false, ...query },
    perPage: 1000,
    maxPages: 5,
  });
  return items.map(serializeTunnelRoute);
}

/** The account's virtual networks, the default first, each with the number of routes it holds. */
export async function listVirtualNetworks(ctx: AccountContext) {
  const [items, routes] = await Promise.all([
    cfFetchAll<Record<string, unknown>>(ctx.auth, vnetsPath(ctx), { priority: ctx.priority, query: { is_deleted: false }, perPage: 1000, maxPages: 5 }),
    listAccountRoutes(ctx),
  ]);
  const counts = new Map<string, number>();
  const fallback = str(items.find((v) => v.is_default_network === true)?.id);
  for (const route of routes) {
    // A route created without a network lives in the default one.
    const vnetId = route.virtualNetworkId ?? fallback;
    if (vnetId) counts.set(vnetId, (counts.get(vnetId) ?? 0) + 1);
  }
  const virtualNetworks = items.map((v) => serializeVirtualNetwork(v, counts.get(str(v.id) ?? '') ?? 0))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  return { virtualNetworks };
}

async function readVirtualNetwork(ctx: AccountContext, vnetId: string) {
  try {
    const res = await cfFetch<unknown>(ctx.auth, vnetsPath(ctx, vnetId), { priority: ctx.priority });
    const vnet = serializeVirtualNetwork(res.result);
    if (vnet.id) return vnet;
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
  throw new ApiError(404, 'Virtual network not found');
}

/** The private network routes of one virtual network (what keeps it from being deleted). */
export async function virtualNetworkRoutes(ctx: AccountContext, vnetId: string) {
  const vnet = await readVirtualNetwork(ctx, vnetId);
  return { virtualNetwork: vnet, routes: await listAccountRoutes(ctx, { virtual_network_id: vnet.id }) };
}

export async function createVirtualNetwork(ctx: AccountContext, actor: Actor, input: CreateVirtualNetworkInput) {
  const parsed = CreateVirtualNetworkSchema.parse(input);
  return auditedWrite(
    {
      actor, action: 'tunnel.vnet.create', targetScope: `account:${ctx.cfAccountId}`, secret: ctx.auth.secret,
      summary: `Created virtual network ${parsed.name}${parsed.isDefault ? ' as the default network' : ''}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, vnetsPath(ctx), {
        priority: ctx.priority, method: 'POST', body: { name: parsed.name, comment: parsed.comment, is_default_network: parsed.isDefault },
      });
      const vnet = serializeVirtualNetwork(res.result);
      if (!vnet.id) throw new ApiError(502, 'Cloudflare did not return the new virtual network');
      return vnet;
    }
  );
}

export async function updateVirtualNetwork(ctx: AccountContext, actor: Actor, vnetId: string, input: UpdateVirtualNetworkInput) {
  const parsed = UpdateVirtualNetworkSchema.parse(input);
  const current = await readVirtualNetwork(ctx, vnetId);
  const changes = [
    parsed.name !== undefined && parsed.name !== current.name && `renamed to ${parsed.name}`,
    parsed.comment !== undefined && parsed.comment !== (current.comment ?? '') && 'comment changed',
    parsed.isDefault && !current.isDefault && 'made the default network',
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'tunnel.vnet.update', targetScope: `account:${ctx.cfAccountId}`, summary: `Virtual network ${current.name}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, vnetsPath(ctx, current.id), {
        priority: ctx.priority, method: 'PATCH',
        body: {
          ...(parsed.name !== undefined ? { name: parsed.name } : {}),
          ...(parsed.comment !== undefined ? { comment: parsed.comment } : {}),
          ...(parsed.isDefault ? { is_default_network: true } : {}),
        },
      });
      const vnet = serializeVirtualNetwork(res.result, current.routeCount);
      return vnet.id ? vnet : { ...current, ...parsed, comment: parsed.comment ?? current.comment, isDefault: parsed.isDefault ?? current.isDefault };
    }
  );
}

/**
 * Deletes a virtual network. Cloudflare refuses while routes still use it (and always for the default network);
 * the refusal is answered with 409 and the routes in the way, so the user can move or delete them first.
 */
export async function deleteVirtualNetwork(ctx: AccountContext, actor: Actor, vnetId: string) {
  const current = await readVirtualNetwork(ctx, vnetId);
  try {
    await auditedWrite(
      { actor, action: 'tunnel.vnet.delete', targetScope: `account:${ctx.cfAccountId}`, summary: `Deleted virtual network ${current.name} (${current.id})`, secret: ctx.auth.secret },
      () => cfFetch(ctx.auth, vnetsPath(ctx, current.id), { priority: ctx.priority, method: 'DELETE' })
    );
  } catch (err) {
    if (!(err instanceof CloudflareApiError) || err.status < 400 || err.status >= 500) throw err;
    const routes = await listAccountRoutes(ctx, { virtual_network_id: current.id }).catch(() => []);
    if (current.isDefault) {
      throw new ApiError(409, 'The default virtual network cannot be deleted. Make another network the default first.', { code: 'vnet_default', cfErrors: err.errors });
    }
    if (routes.length) {
      throw new ApiError(409, `${routes.length === 1 ? 'A private network route still uses' : `${routes.length} private network routes still use`} this virtual network. Move or delete them first.`, {
        code: 'vnet_in_use', routes, cfErrors: err.errors,
      });
    }
    throw err;
  }
  return { id: current.id, deleted: true as const };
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

function serializeEmailAction(a: any) {
  return {
    type: str(a?.type),
    value: Array.isArray(a?.value) ? a.value.filter((v: unknown) => typeof v === 'string') : [],
  };
}

export function serializeEmailRule(raw: unknown) {
  const r = (raw ?? {}) as Record<string, any>;
  return {
    id: str(r.id) ?? str(r.tag) ?? '',
    name: str(r.name),
    enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    priority: typeof r.priority === 'number' ? r.priority : null,
    /** `api` (dashboard / API) or `wrangler` (owned by a Worker's wrangler config). */
    source: str(r.source),
    matchers: Array.isArray(r.matchers)
      ? r.matchers.map((m: any) => ({ type: str(m?.type), field: str(m?.field), value: str(m?.value) }))
      : [],
    actions: Array.isArray(r.actions) ? r.actions.map(serializeEmailAction) : [],
  };
}

function serializeEmailSettings(raw: unknown) {
  const s = (raw ?? {}) as Record<string, unknown>;
  return {
    id: str(s.id) ?? str(s.tag),
    name: str(s.name),
    enabled: bool(s.enabled),
    status: str(s.status),
    skipWizard: bool(s.skip_wizard),
    supportSubaddress: bool(s.support_subaddress),
    created: str(s.created),
    modified: str(s.modified),
  };
}

function emailBase(cfZoneId: string): string {
  return `/zones/${encodeURIComponent(cfZoneId)}/email/routing`;
}

export async function getEmailRouting(auth: CfAuth, cfZoneId: string) {
  const base = emailBase(cfZoneId);
  const settings = await cfFetch<Record<string, unknown>>(auth, base);
  const rules = await cfFetchAll<unknown>(auth, `${base}/rules`, { perPage: 50, maxPages: 20 });
  return { settings: serializeEmailSettings(settings.result), rules: rules.map(serializeEmailRule) };
}

function rulesPath(cfZoneId: string, ruleId?: string): string {
  const base = `${emailBase(cfZoneId)}/rules`;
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

export const EmailRuleToggleSchema = z.object({ enabled: z.boolean() });

/**
 * Enables / disables a rule without the caller re-sending it: the stored rule is read and
 * written back with only `enabled` changed. Rules owned by a Worker's wrangler config are
 * refused (their owner tag is write-only, so they cannot be written back safely).
 */
export async function setEmailRuleEnabled(auth: CfAuth, cfZoneId: string, ruleId: string, enabled: boolean) {
  const res = await cfFetch<Record<string, unknown>>(auth, rulesPath(cfZoneId, ruleId));
  const rule = res.result ?? {};
  if (rule.source === 'wrangler') {
    throw new ApiError(409, 'This rule is managed by a Worker (wrangler); change it in the Worker configuration');
  }
  const body: Record<string, unknown> = {
    actions: rule.actions,
    matchers: rule.matchers,
    enabled,
    ...(typeof rule.name === 'string' ? { name: rule.name } : {}),
    ...(typeof rule.priority === 'number' ? { priority: rule.priority } : {}),
  };
  const updated = await cfFetch<unknown>(auth, rulesPath(cfZoneId, ruleId), { method: 'PUT', body });
  return serializeEmailRule(updated.result);
}

export function describeEmailRule(input: EmailRuleInput): string {
  const m = input.matchers.map((x) => (x.type === 'all' ? 'all' : `to=${x.value}`)).join(' & ');
  const a = input.actions.map((x) => (x.type === 'drop' ? 'drop' : `${x.type}:${x.value.join('|')}`)).join(', ');
  return `${input.name ? `"${input.name}" ` : ''}${m} → ${a}${input.enabled ? '' : ' (disabled)'}`;
}

// ---------------------------------------------------------------------------------------
// Email Routing: zone status, DNS records, settings
// ---------------------------------------------------------------------------------------

/** Enables Email Routing: Cloudflare adds and locks the required MX / SPF / DKIM records. */
export async function enableEmailRouting(zctx: ZoneContext) {
  const res = await cfFetch<unknown>(zctx.auth, `${emailBase(zctx.zone.cfZoneId)}/dns`, {
    method: 'POST',
    body: { name: zctx.zone.name },
    priority: zctx.priority,
  });
  return serializeEmailSettings(res.result);
}

/** Disables Email Routing and removes the MX records it added. */
export async function disableEmailRouting(zctx: ZoneContext) {
  const res = await cfFetch<unknown>(zctx.auth, `${emailBase(zctx.zone.cfZoneId)}/dns`, {
    method: 'DELETE',
    body: { name: zctx.zone.name },
    priority: zctx.priority,
  });
  return serializeEmailSettings(res.result);
}

/** Unlocks the MX records Email Routing locked, so they can be edited in DNS. */
export async function unlockEmailRoutingDns(zctx: ZoneContext) {
  const res = await cfFetch<unknown>(zctx.auth, `${emailBase(zctx.zone.cfZoneId)}/dns`, {
    method: 'PATCH',
    body: { name: zctx.zone.name },
    priority: zctx.priority,
  });
  return serializeEmailSettings(res.result);
}

export const EmailSettingsUpdateSchema = z
  .object({ supportSubaddress: z.boolean().optional() })
  .refine((v) => v.supportSubaddress !== undefined, 'Nothing to update');

export async function updateEmailRoutingSettings(zctx: ZoneContext, input: z.infer<typeof EmailSettingsUpdateSchema>) {
  const res = await cfFetch<unknown>(zctx.auth, emailBase(zctx.zone.cfZoneId), {
    method: 'PATCH',
    body: { support_subaddress: input.supportSubaddress },
    priority: zctx.priority,
  });
  return serializeEmailSettings(res.result);
}

type RecordState = 'ok' | 'mismatch' | 'missing';

/** Identity of a TXT record's purpose (`v=spf1`, `v=DKIM1` …) for "same record, other value". */
function txtKind(content: string): string {
  return normalizeContent('TXT', content).split(/[\s;]/)[0]!.toLowerCase();
}

/**
 * The DNS records Email Routing needs, each compared with the zone's live records:
 * `ok` (present), `mismatch` (a record of the same kind holds another value) or `missing`.
 * MX records at those names that Email Routing does not use are reported as `extra`.
 */
export async function getEmailRoutingDns(zctx: ZoneContext) {
  const res = await cfFetch<unknown>(zctx.auth, `${emailBase(zctx.zone.cfZoneId)}/dns`, { priority: zctx.priority });
  const raw = res.result as unknown;
  let required: Array<Record<string, unknown>> = [];
  let errors: Array<{ code: string | null; message: string | null }> = [];
  if (Array.isArray(raw)) {
    required = raw as Array<Record<string, unknown>>;
  } else if (raw && typeof raw === 'object') {
    // Newer API shape: `{ record: [...], errors: [{ code, missing: {...} }] }`.
    const r = raw as Record<string, unknown>;
    required = Array.isArray(r.record) ? (r.record as Array<Record<string, unknown>>) : [];
    errors = (Array.isArray(r.errors) ? r.errors : []).map((e: any) => ({ code: str(e?.code), message: str(e?.message) ?? str(e?.missing?.name) }));
  }

  const zoneName = zctx.zone.name;
  const wanted = required.map((r) => ({
    type: (str(r.type) ?? '').toUpperCase(),
    name: normalizeName(str(r.name) ?? '@', zoneName),
    content: str(r.content) ?? '',
    priority: typeof r.priority === 'number' ? r.priority : null,
    ttl: typeof r.ttl === 'number' ? r.ttl : null,
  }));
  const names = [...new Set(wanted.map((w) => w.name))].slice(0, 6);
  const live: DnsRecord[] = [];
  for (const name of names) live.push(...(await recordsNamed(zctx, name)));

  const records = wanted.map((w) => {
    const sameName = live.filter((l) => l.type?.toUpperCase() === w.type && l.name?.toLowerCase() === w.name);
    const match = sameName.find((l) => normalizeContent(w.type, l.content) === normalizeContent(w.type, w.content));
    // Several MX records coexist (unused ones are listed in `extra`); a TXT record conflicts
    // with another TXT of the same purpose (SPF, DKIM …).
    const sameKind = w.type === 'MX' ? [] : w.type === 'TXT' ? sameName.filter((l) => txtKind(l.content) === txtKind(w.content)) : sameName;
    const state: RecordState = match ? 'ok' : sameKind.length ? 'mismatch' : 'missing';
    return {
      ...w,
      state,
      current: (match ? [match] : sameKind).map((l) => ({ id: l.id, content: l.content, priority: typeof l.priority === 'number' ? l.priority : null })),
    };
  });
  const wantedMx = new Set(wanted.filter((w) => w.type === 'MX').map((w) => `${w.name}|${normalizeContent('MX', w.content)}`));
  const mxNames = new Set(wanted.filter((w) => w.type === 'MX').map((w) => w.name));
  const extra = live
    .filter((l) => l.type?.toUpperCase() === 'MX' && mxNames.has(l.name?.toLowerCase()) && !wantedMx.has(`${l.name.toLowerCase()}|${normalizeContent('MX', l.content)}`))
    .map((l) => ({ id: l.id, type: 'MX', name: l.name, content: l.content, priority: typeof l.priority === 'number' ? l.priority : null }));
  return { records, extra, errors };
}

// ---------------------------------------------------------------------------------------
// Email Routing: catch-all rule
// ---------------------------------------------------------------------------------------

const DestinationEmail = z.string().trim().email().max(90);

export const CatchAllInputSchema = z.object({
  enabled: z.boolean(),
  name: z.string().trim().max(256).optional(),
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('drop') }),
    z.object({ type: z.literal('forward'), value: z.array(DestinationEmail).length(1) }),
    z.object({ type: z.literal('worker'), value: z.array(z.string().trim().min(1).max(90)).length(1) }),
  ]),
});
export type CatchAllInput = z.infer<typeof CatchAllInputSchema>;

function serializeCatchAll(raw: unknown) {
  const r = (raw ?? {}) as Record<string, any>;
  return {
    id: str(r.id) ?? str(r.tag),
    name: str(r.name),
    enabled: bool(r.enabled),
    source: str(r.source),
    actions: Array.isArray(r.actions) ? r.actions.map(serializeEmailAction) : [],
  };
}

export async function getCatchAll(zctx: ZoneContext) {
  const res = await cfFetch<unknown>(zctx.auth, `${rulesPath(zctx.zone.cfZoneId)}/catch_all`, { priority: zctx.priority });
  return serializeCatchAll(res.result);
}

export async function updateCatchAll(zctx: ZoneContext, input: CatchAllInput) {
  const res = await cfFetch<unknown>(zctx.auth, `${rulesPath(zctx.zone.cfZoneId)}/catch_all`, {
    method: 'PUT',
    body: {
      enabled: input.enabled,
      ...(input.name ? { name: input.name } : {}),
      matchers: [{ type: 'all' }],
      actions: [input.action],
    },
    priority: zctx.priority,
  });
  return serializeCatchAll(res.result);
}

export function describeCatchAll(input: CatchAllInput): string {
  const a = input.action.type === 'drop' ? 'drop' : `${input.action.type}:${input.action.value.join('|')}`;
  return `catch-all → ${a}${input.enabled ? '' : ' (disabled)'}`;
}

// ---------------------------------------------------------------------------------------
// Email Routing: destination addresses (account level)
// ---------------------------------------------------------------------------------------

function serializeAddress(a: Record<string, unknown>) {
  return {
    id: str(a.id) ?? str(a.tag) ?? '',
    email: str(a.email) ?? '',
    verified: str(a.verified),
    created: str(a.created),
    modified: str(a.modified),
  };
}

export async function listEmailAddresses(ctx: AccountContext) {
  const items = await cfFetchAll<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/email/routing/addresses'), {
    priority: ctx.priority,
    perPage: 50,
    maxPages: 20,
  });
  return { addresses: items.map(serializeAddress) };
}

export const EmailAddressCreateSchema = z.object({ email: DestinationEmail });

/** Adds a destination address; Cloudflare emails it a verification link. */
export async function createEmailAddress(ctx: AccountContext, email: string) {
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/email/routing/addresses'), {
    method: 'POST',
    body: { email },
    priority: ctx.priority,
  });
  return serializeAddress(res.result ?? {});
}

export async function deleteEmailAddress(ctx: AccountContext, addressId: string) {
  await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/email/routing/addresses/${seg('addressId', addressId)}`), {
    method: 'DELETE',
    priority: ctx.priority,
  });
  return { id: addressId, deleted: true as const };
}
