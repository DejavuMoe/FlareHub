import { and, desc, eq, isNull } from 'drizzle-orm';
import { CapabilitySchema, ScopeTypeSchema, type Capability } from '@flarehub/shared';
import { z } from 'zod';
import { hasCapability, loadPrincipal, type AuthPrincipal, type ResolvedBinding } from '../auth/rbac';
import { db } from '../db';
import { mcpTokens, riskLevels } from '../db/mcp-tables';
import { cfZones } from '../db/schema';
import { generateRandomToken, sha256Hex } from '../crypto/vault';

export class McpError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 502, message: string) {
    super(message);
  }
}

export type RiskLevel = (typeof riskLevels)[number];
export type ScopeTarget = { cfAccountId: string; cfZoneId?: string };
export const resourceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const tokenCapabilities = [
  'asset:read', 'openapi:read', 'dns:write', 'cache:purge', 'ssl:write',
  'rulesets:write', 'tweaks:write', 'openapi:execute_write',
] as const satisfies readonly Capability[];
const readCapabilities: readonly Capability[] = ['asset:read', 'openapi:read'];
const scopeSchema = z.discriminatedUnion('scopeType', [
  z.object({ scopeType: ScopeTypeSchema.extract(['global']), scopeId: z.null().optional() }),
  z.object({ scopeType: ScopeTypeSchema.extract(['account']), scopeId: resourceId }),
  z.object({ scopeType: ScopeTypeSchema.extract(['zone']), scopeId: resourceId }),
]);

export const createMcpTokenSchema = z.object({
  name: z.string().trim().min(1).max(100),
  maxRiskLevel: z.enum(riskLevels).default('L0'),
  scopes: z.array(scopeSchema).min(1).max(100).optional(),
  capabilities: z.array(CapabilitySchema).min(1).max(tokenCapabilities.length).optional(),
  allowRawOpenapi: z.boolean().default(false),
  autoApproveL1: z.boolean().default(false),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();

type Scope = Pick<ResolvedBinding, 'scopeType' | 'scopeId'>;
type TokenGrant = Scope & { capabilities: Capability[] };
type TokenPolicy = { grants: TokenGrant[]; autoApproveL1: boolean };
type TokenRow = typeof mcpTokens.$inferSelect;
export type McpIdentity = { token: TokenRow; principal: AuthPrincipal; policy: TokenPolicy };

function zoneAccount(zoneId: string | null): string | null {
  if (!zoneId) return null;
  const rows = db.selectDistinct({ id: cfZones.cfAccountId }).from(cfZones).where(eq(cfZones.cfZoneId, zoneId)).all();
  return rows.length === 1 ? rows[0]!.id : null;
}

function intersect(a: Scope, b: Scope): Scope | null {
  if (a.scopeType === 'global') return b;
  if (b.scopeType === 'global') return a;
  if (a.scopeType === b.scopeType) return a.scopeId === b.scopeId ? a : null;
  const [zone, account] = a.scopeType === 'zone' ? [a, b] : [b, a];
  return account.scopeId && zoneAccount(zone.scopeId) === account.scopeId ? zone : null;
}

function liveBindings(principal: AuthPrincipal): ResolvedBinding[] {
  if (!principal.isOwner) return principal.bindings;
  return [{
    roleId: 'role_owner', roleName: 'Owner', scopeType: 'global', scopeId: null,
    capabilities: new Set<Capability>([...tokenCapabilities, 'mcp:token_manage']),
  }];
}

function covers(principal: AuthPrincipal, scope: Scope, capability: Capability): boolean {
  const target = scope.scopeType === 'global' ? {} : scope.scopeType === 'account'
    ? { cfAccountId: scope.scopeId! }
    : { cfZoneId: scope.scopeId!, cfAccountId: zoneAccount(scope.scopeId) ?? undefined };
  return hasCapability(principal, capability, target);
}

export function serializeToken({ tokenHash: _hash, scopeJson, ...row }: TokenRow) {
  return { ...row, ...(JSON.parse(scopeJson) as TokenPolicy) };
}

export function createMcpToken(principal: AuthPrincipal, input: z.output<typeof createMcpTokenSchema>) {
  const now = Date.now();
  const expiresAt = input.expiresAt ? Date.parse(input.expiresAt) : null;
  if (expiresAt !== null && expiresAt <= now) throw new McpError(400, 'Token expiration must be in the future');
  const eligible = tokenCapabilities.filter((cap) =>
    (input.maxRiskLevel !== 'L0' || readCapabilities.includes(cap)) &&
    (input.allowRawOpenapi || cap !== 'openapi:execute_write'));
  const requested = input.capabilities ? new Set(input.capabilities) : null;
  if (requested && [...requested].some((cap) => !eligible.some((allowed) => allowed === cap))) {
    throw new McpError(403, 'Requested capabilities exceed the token policy');
  }

  const managerScopes = liveBindings(principal)
    .filter((binding) => binding.capabilities.has('mcp:token_manage'))
    .map(({ scopeType, scopeId }) => ({ scopeType, scopeId }));
  const scopes = input.scopes ?? (managerScopes.some((scope) => scope.scopeType === 'global')
    ? [{ scopeType: 'global', scopeId: null }] as const : managerScopes);
  const grants: TokenGrant[] = [];
  for (const { scopeType, scopeId = null } of scopes) {
    const scope = { scopeType, scopeId };
    if (!covers(principal, scope, 'mcp:token_manage')) throw new McpError(403, 'Scope exceeds your permissions');
    const capabilities = eligible.filter((cap) => (!requested || requested.has(cap)) && covers(principal, scope, cap));
    if (!capabilities.length || (requested && capabilities.length !== requested.size) ||
      (input.allowRawOpenapi && !capabilities.includes('openapi:read'))) {
      throw new McpError(403, 'Requested capabilities exceed your permissions in scope');
    }
    grants.push({ ...scope, capabilities });
  }
  if (!grants.length || (input.maxRiskLevel !== 'L0' &&
    !grants.some((grant) => grant.capabilities.some((cap) => !readCapabilities.includes(cap))))) {
    throw new McpError(403, 'Write tokens require Cloudflare write permissions');
  }

  const token = generateRandomToken('fhmcp_');
  const row = db.insert(mcpTokens).values({
    id: crypto.randomUUID(), userId: principal.userId, name: input.name,
    tokenHash: sha256Hex(token), tokenPrefix: token.slice(0, 13), maxRiskLevel: input.maxRiskLevel,
    scopeJson: JSON.stringify({ grants, autoApproveL1: input.autoApproveL1 }),
    allowRawOpenapi: input.allowRawOpenapi, expiresAt, createdAt: now,
  }).returning().get();
  return { ...serializeToken(row), token };
}

export function listMcpTokens(userId: string) {
  return db.select().from(mcpTokens).where(eq(mcpTokens.userId, userId))
    .orderBy(desc(mcpTokens.createdAt)).all().map(serializeToken);
}

export function revokeMcpToken(userId: string, id: string) {
  return !!db.update(mcpTokens).set({ revokedAt: Date.now() })
    .where(and(eq(mcpTokens.userId, userId), eq(mcpTokens.id, id), isNull(mcpTokens.revokedAt)))
    .returning({ id: mcpTokens.id }).get();
}

export async function loadMcpIdentity(token: TokenRow | undefined): Promise<McpIdentity | null> {
  if (!token || token.revokedAt !== null || (token.expiresAt !== null && token.expiresAt <= Date.now())) return null;
  const owner = await loadPrincipal(token.userId);
  if (!owner) return null;
  const policy = JSON.parse(token.scopeJson) as TokenPolicy;
  const live = liveBindings(owner);
  const managers = live.filter((binding) => binding.capabilities.has('mcp:token_manage'));
  const bindings: ResolvedBinding[] = [];
  for (const grant of policy.grants) {
    for (const binding of live) {
      const scope = intersect(grant, binding);
      if (!scope) continue;
      const capabilities = new Set(grant.capabilities.filter((cap) => binding.capabilities.has(cap)));
      if (!capabilities.size) continue;
      for (const manager of managers) {
        const managedScope = intersect(scope, manager);
        if (managedScope) bindings.push({ ...binding, ...managedScope, capabilities });
      }
    }
  }
  if (!bindings.length) return null;
  return { token, policy, principal: { ...owner, isOwner: false, bindings } };
}

export function refreshMcpIdentity(tokenId: string) {
  return loadMcpIdentity(db.select().from(mcpTokens).where(eq(mcpTokens.id, tokenId)).get());
}

export async function authenticateMcp(authorization: string | undefined) {
  const bearer = /^Bearer (fhmcp_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1];
  if (!bearer) return null;
  const token = db.select().from(mcpTokens).where(eq(mcpTokens.tokenHash, sha256Hex(bearer))).get();
  const identity = await loadMcpIdentity(token);
  if (identity) db.update(mcpTokens).set({ lastUsedAt: Date.now() }).where(eq(mcpTokens.id, identity.token.id)).run();
  return identity;
}
