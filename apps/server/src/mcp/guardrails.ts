import { and, eq, gt, lte } from 'drizzle-orm';
import type { ApprovalView, Capability } from '@flarehub/shared';
import { recordAudit } from '../audit/logger';
import { hasCapability, loadPrincipal, type AuthPrincipal } from '../auth/rbac';
import { cfFetch, CloudflareApiError, type CfAuth, type CfFetchOptions } from '../cloudflare/client';
import { credentialToAuth } from '../cloudflare/credential-store';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { decryptSecret, encryptSecret } from '../crypto/vault';
import { db } from '../db';
import { approvalRequests, riskLevels } from '../db/mcp-tables';
import { cfAccounts, cfCredentials, cfZones } from '../db/schema';
import { dispatchApproval } from '../notifications/dispatcher';
import { McpError, refreshMcpIdentity, type McpIdentity, type RiskLevel, type ScopeTarget } from './tokens';
import { log } from '../lib/log';
import { publish } from '../services/live-events';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Operation = ScopeTarget & {
  credentialId: string;
  kind: 'dns' | 'cache' | 'tweak' | 'raw' | 'zone_read' | 'account_read';
  method: Method;
  path: string;
  body?: unknown;
  query?: CfFetchOptions['query'];
  reason?: string;
  previewPath?: string;
  /** Audit name of a read tool; `zone_read` and `account_read` cover several of them. */
  tool?: string;
};
type Approval = typeof approvalRequests.$inferSelect;
type Via = 'web' | 'telegram' | 'feishu';

/**
 * Copies of one zone or account mirrored by several credentials, in the order FlareHub prefers those credentials:
 * the one connected first leads, as `PREFERRED_CREDENTIAL_ORDER` does for the web routes (callers skip inactive ones).
 */
function preferredFirst<T extends { credentialId: string }>(rows: T[]): T[] {
  if (rows.length < 2) return rows;
  const created = new Map(db.select({ id: cfCredentials.id, createdAt: cfCredentials.createdAt }).from(cfCredentials).all()
    .map((row) => [row.id, row.createdAt]));
  return [...rows].sort((a, b) => (created.get(a.credentialId) ?? 0) - (created.get(b.credentialId) ?? 0) || a.credentialId.localeCompare(b.credentialId));
}

export function resolveZone(cfZoneId: string, cfAccountId?: string, credentialId?: string) {
  const rows = preferredFirst(db.select().from(cfZones).where(eq(cfZones.cfZoneId, cfZoneId)).all());
  const zone = rows.find((row) => (!credentialId || row.credentialId === credentialId) &&
    (!cfAccountId || row.cfAccountId === cfAccountId) && credentialIsActive(row.credentialId));
  if (!zone || rows.some((row) => row.cfAccountId !== zone.cfAccountId)) throw new McpError(404, 'Zone unavailable');
  return zone;
}

export function resolveAccount(cfAccountId: string, credentialId?: string) {
  const rows = preferredFirst(db.select().from(cfAccounts).where(eq(cfAccounts.cfAccountId, cfAccountId)).all());
  const account = rows.find((row) => (!credentialId || row.credentialId === credentialId) && credentialIsActive(row.credentialId));
  if (!account) throw new McpError(404, 'Account unavailable');
  return account;
}

function credentialIsActive(credentialId: string): boolean {
  const row = db.select().from(cfCredentials).where(eq(cfCredentials.id, credentialId)).get();
  return !!row && row.status === 'active' && (row.expiresAt === null || row.expiresAt > Date.now());
}

function operationAuth(operation: Operation) {
  if (operation.cfZoneId) resolveZone(operation.cfZoneId, operation.cfAccountId, operation.credentialId);
  else resolveAccount(operation.cfAccountId, operation.credentialId);
  const row = db.select().from(cfCredentials).where(eq(cfCredentials.id, operation.credentialId)).get();
  if (!row || (row.authType === 'account_token' && row.accountIdHint !== operation.cfAccountId)) {
    throw new McpError(403, 'Cloudflare credential is outside the target account');
  }
  return credentialToAuth(row);
}

export function classifyRisk(operation: Operation): RiskLevel {
  if (operation.method === 'GET') return 'L0';
  const body = operation.body as Record<string, unknown> | undefined;
  if (operation.kind === 'dns' && (operation.method === 'POST' || operation.method === 'PATCH')) return 'L1';
  if (body && Object.keys(body).length === 1) {
    if (operation.kind === 'cache' && Array.isArray(body.files) && body.files.length === 1) return 'L1';
    if (operation.kind === 'tweak' && (body.enable_js === false || /\/settings\/(ech|http3)$/.test(operation.path))) return 'L1';
  }
  return 'L2';
}

function requiredCapabilities(operation: Operation): Capability[] {
  if (operation.kind === 'zone_read' || operation.kind === 'account_read') return ['asset:read'];
  if (operation.kind === 'dns') return ['dns:write'];
  if (operation.kind === 'cache') return ['cache:purge'];
  if (operation.kind === 'tweak') return ['tweaks:write'];
  if (operation.method === 'GET') return ['openapi:read'];
  const caps: Capability[] = ['openapi:execute_write'];
  if (/\/dns_records(?:\/|$)/.test(operation.path)) caps.push('dns:write');
  if (/\/purge_cache$/.test(operation.path)) caps.push('cache:purge');
  const ssl = /\/(ssl|settings\/(ssl|ssl_automatic_mode|min_tls_version|tls_1_3))(?:\/|$)/.test(operation.path);
  const waf = /\/(rulesets|firewall|filters|settings\/waf)(?:\/|$)/.test(operation.path);
  const bulkSettings = /^\/zones\/[^/]+\/settings$/.test(operation.path);
  if (ssl || bulkSettings) caps.push('ssl:write');
  if (waf || bulkSettings) caps.push('rulesets:write');
  if (bulkSettings || (!ssl && !waf && /\/(bot_management|settings)(?:\/|$)/.test(operation.path))) caps.push('tweaks:write');
  return caps;
}

function authorize(identity: McpIdentity, operation: Operation) {
  const risk = classifyRisk(operation);
  if (riskLevels.indexOf(risk) > riskLevels.indexOf(identity.token.maxRiskLevel) ||
    (operation.kind === 'raw' && !identity.token.allowRawOpenapi) ||
    requiredCapabilities(operation).some((cap) => !hasCapability(identity.principal, cap, operation))) {
    throw new McpError(403, 'Token cannot perform this operation in scope');
  }
  return risk;
}

export async function findDnsRecords(identity: McpIdentity, operation: Operation, query: CfFetchOptions['query']) {
  authorize(identity, operation);
  const auth = operationAuth(operation);
  const { result } = await cfFetch<Array<{ id: string; name: string; type: string }>>(auth, operation.path, { query });
  if (!Array.isArray(result)) throw new McpError(502, 'Cloudflare returned an invalid DNS list');
  return result;
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      /authorization|secret|password|token|private[_-]?key|api[_-]?key/i.test(key) ? '[REDACTED]' : redact(item),
    ]));
  }
  return typeof value === 'string' ? sanitizeUpstreamMessage(value) : value;
}

async function dryRun(operation: Operation, auth: ReturnType<typeof operationAuth>) {
  let before: unknown = null;
  let beforeAvailable = operation.kind === 'dns' && operation.method === 'POST';
  if (operation.previewPath) {
    try {
      const { result } = await cfFetch(auth, operation.previewPath);
      const fields = operation.body && !Array.isArray(operation.body) ? Object.keys(operation.body) : [];
      before = redact(result && typeof result === 'object' && fields.length
        ? Object.fromEntries(Object.entries(result).filter(([key]) => fields.includes(key)))
        : result);
      beforeAvailable = true;
    } catch (err) {
      if (!(err instanceof CloudflareApiError || err instanceof RateLimitExceededError)) throw err;
    }
  }
  return { method: operation.method, path: operation.path, beforeAvailable, before,
    after: operation.method === 'DELETE' ? null : redact(operation.body ?? null), query: redact(operation.query ?? {}) };
}

function targetScope(target: { cfZoneId?: string | null; cfAccountId: string }) {
  return target.cfZoneId ? `zone:${target.cfZoneId}` : `account:${target.cfAccountId}`;
}

function actionType(operation: Operation): string {
  if (operation.kind === 'raw') return `cf_api_execute ${operation.method}`;
  return { dns: 'upsert_dns_record', cache: 'purge_zone_cache', tweak: 'apply_power_tweak', zone_read: operation.tool ?? 'get_zone_plan_limits', account_read: operation.tool ?? 'account_read' }[operation.kind];
}

/**
 * A read that is not one REST call (a GraphQL analytics query): authorized like any `zone_read` (asset:read in
 * scope, never queued for approval), run with the operation's credential and audited under the tool's name.
 */
export async function guardRead<T>(identity: McpIdentity, operation: Operation, read: (auth: CfAuth) => Promise<T>): Promise<T> {
  const live = await refreshMcpIdentity(identity.token.id);
  if (!live) throw new McpError(403, 'Token is no longer authorized');
  authorize(live, { ...operation, kind: 'zone_read', method: 'GET' });
  return await runOperation(live, operation, undefined, read) as T;
}

async function runOperation(
  identity: McpIdentity,
  operation: Operation,
  approvalId?: string,
  execute: (auth: CfAuth) => Promise<unknown> = async (auth) => (await cfFetch(auth, operation.path, operation)).result,
) {
  const start = Date.now();
  const audit = {
    actorUserId: identity.token.userId, actorMcpTokenId: identity.token.id,
    action: `mcp.${actionType(operation)}`, targetScope: targetScope(operation),
    summary: `${operation.method} ${operation.path}${approvalId ? ` (approval ${approvalId})` : ''}`,
  };
  let result: unknown;
  try {
    result = await execute(operationAuth(operation));
  } catch (err) {
    await recordAudit({ ...audit, status: 'error', durationMs: Date.now() - start,
      cfStatusCode: err instanceof CloudflareApiError ? err.status : null });
    throw err;
  }
  await recordAudit({ ...audit, status: 'ok', durationMs: Date.now() - start });
  return redact(result);
}

export async function guardOperation(identity: McpIdentity, operation: Operation) {
  const live = await refreshMcpIdentity(identity.token.id);
  if (!live) throw new McpError(403, 'Token is no longer authorized');
  const riskLevel = authorize(live, operation);
  if (riskLevel === 'L0') return { status: 'executed', result: await runOperation(live, operation) };

  const queue = riskLevel === 'L2' || !live.policy.autoApproveL1;
  const reason = sanitizeUpstreamMessage(operation.reason ?? '');
  if (riskLevel === 'L2' && !reason) throw new McpError(400, 'A reason is required for high-risk writes');
  const diff = await dryRun(operation, operationAuth(operation));
  const current = await refreshMcpIdentity(live.token.id);
  if (!current) throw new McpError(403, 'Token is no longer authorized');
  authorize(current, operation);
  if (!queue) {
    if (operation.previewPath && !diff.beforeAvailable) throw new McpError(502, 'Could not capture the current Cloudflare state');
    await recordAudit({ actorUserId: current.token.userId, actorMcpTokenId: current.token.id,
      action: 'mcp.write_preview', targetScope: targetScope(operation), summary: JSON.stringify(diff), status: 'ok' });
    return { status: 'executed', result: await runOperation(current, operation) };
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const request = db.insert(approvalRequests).values({
    id, mcpTokenId: current.token.id, requesterUserId: current.token.userId, cfCredentialId: operation.credentialId,
    cfAccountId: operation.cfAccountId, cfZoneId: operation.cfZoneId, actionType: actionType(operation), riskLevel,
    reason: reason || 'MCP token requires approval for safe writes',
    requestPayloadJson: JSON.stringify({ encrypted: encryptSecret(JSON.stringify(operation), `approval:${id}`) }),
    dryRunDiffJson: JSON.stringify(diff), expiresAt: now + 24 * 60 * 60 * 1000, createdAt: now,
  }).returning().get();
  await recordAudit({ actorUserId: current.token.userId, actorMcpTokenId: current.token.id,
    action: 'mcp.approval_requested', targetScope: targetScope(operation), summary: `${request.actionType} (${id})`, status: 'ok' });
  publish('approvals');
  await dispatchApproval(request, current.token.name);
  return { status: 'pending_approval', approvalId: id, message: 'A scoped approver must approve this Cloudflare operation.' };
}

export function canSeeApproval(principal: AuthPrincipal, approval: Approval) {
  return approval.requesterUserId === principal.userId || canDecideApproval(principal, approval);
}

function canDecideApproval(principal: AuthPrincipal, approval: Approval) {
  return hasCapability(principal, 'approval:decide', {
    cfAccountId: approval.cfAccountId, cfZoneId: approval.cfZoneId ?? undefined,
  });
}

export function expireApprovals() {
  const now = Date.now();
  const expired = db.update(approvalRequests).set({ status: 'expired' })
    .where(and(eq(approvalRequests.status, 'pending'), lte(approvalRequests.expiresAt, now))).returning({ id: approvalRequests.id }).all().length;
  // A process can stop after submitting a write. Leave its outcome uncertain and never replay it.
  const interrupted = db.update(approvalRequests).set({ status: 'failed', executionResultJson: JSON.stringify({
    error: 'Execution was interrupted. Check upstream state before submitting a new request.',
  }) }).where(and(eq(approvalRequests.status, 'approved'), lte(approvalRequests.decidedAt, now - 120_000))).returning({ id: approvalRequests.id }).all().length;
  if (expired || interrupted) publish('approvals');
}

export function serializeApproval({ requestPayloadJson: _payload, dryRunDiffJson, executionResultJson, ...row }: Approval): ApprovalView {
  return { ...row, dryRunDiff: JSON.parse(dryRunDiffJson),
    executionResult: executionResultJson ? JSON.parse(executionResultJson) : null };
}

async function executeApproval(approval: Approval, deciderUserId: string) {
  let status: 'executed' | 'failed' = 'failed';
  let executionResult: unknown;
  try {
    const { encrypted } = JSON.parse(approval.requestPayloadJson) as { encrypted: string };
    const operation = JSON.parse(decryptSecret(encrypted, `approval:${approval.id}`)) as Operation;
    const identity = approval.mcpTokenId && await refreshMcpIdentity(approval.mcpTokenId);
    const decider = await loadPrincipal(deciderUserId);
    if (!identity || identity.token.userId !== approval.requesterUserId || !decider || !canDecideApproval(decider, approval) ||
      operation.cfZoneId !== (approval.cfZoneId ?? undefined) || operation.cfAccountId !== approval.cfAccountId ||
      operation.credentialId !== approval.cfCredentialId) {
      throw new McpError(403, 'Approval parties or target are no longer authorized');
    }
    authorize(identity, operation);
    executionResult = { result: await runOperation(identity, operation, approval.id) };
    status = 'executed';
  } catch (err) {
    executionResult = { error: err instanceof McpError || err instanceof CloudflareApiError ? err.message : 'Execution failed' };
  }
  const finished = db.update(approvalRequests).set({ status, executionResultJson: JSON.stringify(executionResult) })
    .where(eq(approvalRequests.id, approval.id)).returning().get();
  publish('approvals');
  return finished;
}

export async function decideApproval(
  approvalId: string, decision: 'approved' | 'rejected', deciderUserId: string, via: Via, background = false,
) {
  const decider = await loadPrincipal(deciderUserId);
  const approval = db.select().from(approvalRequests).where(eq(approvalRequests.id, approvalId)).get();
  if (!approval) throw new McpError(404, 'Approval not found');
  if (!decider || !canDecideApproval(decider, approval)) throw new McpError(403, 'Missing approval permission in scope');
  const now = Date.now();
  const claimed = db.update(approvalRequests).set({ status: decision, decidedBy: deciderUserId, decidedVia: via, decidedAt: now })
    .where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.status, 'pending'), gt(approvalRequests.expiresAt, now)))
    .returning().get();
  if (!claimed) {
    expireApprovals();
    if (approval.status === 'expired' || (approval.status === 'pending' && approval.expiresAt <= now)) {
      throw new McpError(410, 'Approval has expired');
    }
    throw new McpError(409, 'Approval has already been decided');
  }
  publish('approvals');
  await recordAudit({ actorUserId: deciderUserId, actorMcpTokenId: approval.mcpTokenId,
    action: `mcp.approval_${decision}`, targetScope: targetScope(approval), summary: `${approvalId} via ${via}`, status: 'ok' });
  if (decision === 'rejected') return serializeApproval(claimed);
  const execution = executeApproval(claimed, deciderUserId);
  if (background) {
    void execution.catch(() => log.error('approval finalization failed', approvalId));
    return serializeApproval(claimed);
  }
  return serializeApproval(await execution);
}
