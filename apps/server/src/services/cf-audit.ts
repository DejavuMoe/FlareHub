import { createHash } from 'node:crypto';
import { and, eq, gte, inArray, lte, ne, notLike } from 'drizzle-orm';
import {
  CF_AUDIT_EXPORT_LIMIT, CF_AUDIT_MATCH_WINDOW_MS, type AuditStatus, type CfAuditEntry, type CfAuditIdentity, type CfAuditMatch, type CfAuditPage,
  type CfAuditQuery,
} from '@flarehub/shared';
import { cfFetch, verifyCredential } from '../cloudflare/client';
import type { AuthPrincipal } from '../auth/rbac';
import { db } from '../db';
import { auditLogs, cfCredentials, users } from '../db/schema';
import { ApiError } from '../lib/errors';
import { auditVisibilityFilter, csvField } from '../routes/audit';
import { accountPath, type AccountContext } from './dev-platform';

/**
 * Cloudflare's audit log of an account (`GET /accounts/{account_id}/logs/audit`, version 2), read through the
 * account's credential and set beside FlareHub's own log.
 *
 * Version 2 is used rather than `/audit_logs` (version 1): it filters on the API token id, the action result and
 * the zone, pages with a cursor, and is the version Cloudflare develops. Version 1 offers nothing this view needs.
 *
 * Two comparisons, both labelled as heuristics in the UI:
 * - `viaFlareHub`: the entry was made with the credential FlareHub holds for the account — an API token by its id
 *   (read from the token verify endpoint), a Global API Key by its email in the `api_key` context. Anyone else
 *   using the same token or key is indistinguishable from FlareHub.
 * - `match`: for such an entry, the FlareHub audit entry on the same zone (or the account) closest in time within
 *   `CF_AUDIT_MATCH_WINDOW_MS`, among the entries the caller may see.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {});

// =======================================================================================
// Which Cloudflare actor FlareHub is
// =======================================================================================

interface Identity {
  kind: 'api_token' | 'api_key';
  tokenId: string | null;
  email: string | null;
}

const IDENTITY_TTL_MS = 10 * 60_000;
const UNKNOWN_TTL_MS = 60_000;
const identities = new Map<string, { identity: Identity; expires: number }>();

/** Forgets cached token ids (tests). */
export function forgetCfAuditIdentities(): void {
  identities.clear();
}

/** The actor Cloudflare records for the account's credential; cached per credential and secret. */
async function credentialIdentity(ctx: AccountContext): Promise<Identity> {
  const { auth } = ctx;
  if (auth.authType === 'global_key') return { kind: 'api_key', tokenId: null, email: auth.email?.trim().toLowerCase() || null };
  const key = `${auth.credentialId}:${createHash('sha256').update(auth.secret).digest('hex').slice(0, 16)}`;
  const cached = identities.get(key);
  if (cached && cached.expires > Date.now()) return cached.identity;
  const verified = await verifyCredential({ ...auth, accountId: auth.accountId ?? ctx.cfAccountId });
  const identity: Identity = { kind: 'api_token', tokenId: verified.valid ? verified.tokenId ?? null : null, email: null };
  identities.set(key, { identity, expires: Date.now() + (identity.tokenId ? IDENTITY_TTL_MS : UNKNOWN_TTL_MS) });
  return identity;
}

const known = (identity: Identity) => Boolean(identity.kind === 'api_token' ? identity.tokenId : identity.email);

function isFlareHub(identity: Identity, actor: CfAuditEntry['actor']): boolean {
  if (identity.kind === 'api_token') return Boolean(identity.tokenId && actor.tokenId === identity.tokenId);
  return Boolean(identity.email && actor.context === 'api_key' && actor.email?.toLowerCase() === identity.email);
}

// =======================================================================================
// Entries
// =======================================================================================

export function serializeCfAuditEntry(raw: unknown, identity: Identity): CfAuditEntry | null {
  const r = obj(raw);
  const id = str(r.id);
  const action = obj(r.action);
  const time = str(action.time);
  if (!id || !time) return null;
  const actor = obj(r.actor);
  const resource = obj(r.resource);
  const zone = obj(r.zone);
  const rawRequest = obj(r.raw);
  const entry: CfAuditEntry = {
    id,
    time,
    action: { type: str(action.type) ?? 'unknown', description: str(action.description), result: str(action.result) },
    actor: {
      type: str(actor.type), context: str(actor.context), email: str(actor.email), id: str(actor.id),
      ipAddress: str(actor.ip_address), tokenId: str(actor.token_id), tokenName: str(actor.token_name),
    },
    // The request and response bodies Cloudflare may attach are left out: they can carry secrets.
    resource: { id: str(resource.id), product: str(resource.product), type: str(resource.type), scope: str(resource.scope) },
    zone: str(zone.id) || str(zone.name) ? { id: str(zone.id), name: str(zone.name) } : null,
    raw: {
      method: str(rawRequest.method), uri: str(rawRequest.uri),
      statusCode: typeof rawRequest.status_code === 'number' ? rawRequest.status_code : null,
      cfRayId: str(rawRequest.cf_ray_id), userAgent: str(rawRequest.user_agent),
    },
    viaFlareHub: false,
    match: null,
  };
  entry.viaFlareHub = isFlareHub(identity, entry.actor);
  return entry;
}

/** Pairs entries made via FlareHub with the FlareHub audit entry closest in time on the same zone or account. */
function attachMatches(ctx: AccountContext, principal: AuthPrincipal, entries: CfAuditEntry[]): void {
  const ours = entries.filter((entry) => entry.viaFlareHub && entry.action.type !== 'view' && Number.isFinite(Date.parse(entry.time)));
  if (!ours.length) return;
  const times = ours.map((entry) => Date.parse(entry.time));
  const accountScope = `account:${ctx.cfAccountId}`;
  const scopes = new Set([accountScope, ...ours.flatMap((entry) => (entry.zone?.id ? [`zone:${entry.zone.id}`] : []))]);
  const visibility = auditVisibilityFilter(principal);
  const rows = db
    .select({
      id: auditLogs.id, action: auditLogs.action, summary: auditLogs.summary, status: auditLogs.status,
      createdAt: auditLogs.createdAt, targetScope: auditLogs.targetScope, actorEmail: users.email,
    })
    .from(auditLogs)
    .leftJoin(users, eq(auditLogs.actorUserId, users.id))
    .where(and(
      gte(auditLogs.createdAt, Math.min(...times) - CF_AUDIT_MATCH_WINDOW_MS),
      lte(auditLogs.createdAt, Math.max(...times) + CF_AUDIT_MATCH_WINDOW_MS),
      inArray(auditLogs.targetScope, [...scopes]),
      // A refused request never reached Cloudflare; reading audit logs is not a change.
      ne(auditLogs.status, 'denied'),
      notLike(auditLogs.action, 'audit.%'),
      notLike(auditLogs.action, 'cf-audit.%'),
      visibility.all ? undefined : visibility.where,
    ))
    .limit(2_000)
    .all();
  if (!rows.length) return;
  for (const entry of ours) {
    const at = Date.parse(entry.time);
    const zoneScope = entry.zone?.id ? `zone:${entry.zone.id}` : null;
    let best: (typeof rows)[number] | null = null;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (row.targetScope !== accountScope && row.targetScope !== zoneScope) continue;
      const distance = Math.abs(row.createdAt - at);
      if (distance > CF_AUDIT_MATCH_WINDOW_MS) continue;
      // The entry on the entry's own zone wins over an account-wide one at a similar time.
      const rank = distance + (row.targetScope === zoneScope ? 0 : CF_AUDIT_MATCH_WINDOW_MS);
      if (rank < bestRank) {
        best = row;
        bestRank = rank;
      }
    }
    if (best) {
      const match: CfAuditMatch = {
        id: best.id, action: best.action, summary: best.summary, status: best.status as AuditStatus,
        createdAt: best.createdAt, actorEmail: best.actorEmail ?? null, deltaMs: best.createdAt - at,
      };
      entry.match = match;
    }
  }
}

type Filters = Omit<CfAuditQuery, 'cursor' | 'limit'>;

function upstreamQuery(filters: Filters, identity: Identity, limit: number, cursor?: string) {
  const query: Record<string, string | number | undefined> = {
    since: filters.since, before: filters.before, direction: 'desc', limit, cursor,
    action_type: filters.actionType, action_result: filters.result, actor_email: filters.actorEmail, zone_name: filters.zoneName,
  };
  if (filters.via === 'flarehub') {
    if (!known(identity)) {
      throw new ApiError(422, 'FlareHub cannot tell its own credential apart in this account\'s audit log (the token id could not be read)');
    }
    if (identity.kind === 'api_token') query.actor_token_id = identity.tokenId!;
    else {
      // An email filter of the caller's wins only when it names the same actor; otherwise nothing can match.
      if (filters.actorEmail && filters.actorEmail !== identity.email) return null;
      query.actor_email = identity.email!;
      query.actor_context = 'api_key';
    }
  }
  return query;
}

function publicIdentity(ctx: AccountContext, identity: Identity): CfAuditIdentity {
  const row = ctx.auth.credentialId
    ? db.select({ name: cfCredentials.name }).from(cfCredentials).where(eq(cfCredentials.id, ctx.auth.credentialId)).get()
    : undefined;
  return { credentialName: row?.name ?? ctx.name, kind: identity.kind, known: known(identity) };
}

async function fetchPage(ctx: AccountContext, query: Record<string, string | number | undefined>, identity: Identity) {
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/logs/audit'), { priority: ctx.priority, query });
  const batch = Array.isArray(res.result) ? res.result : [];
  const entries = batch.map((raw) => serializeCfAuditEntry(raw, identity)).filter((entry): entry is CfAuditEntry => entry !== null);
  const next = str(obj(res.result_info).cursor);
  return { entries, cursor: next && batch.length >= Number(query.limit) ? next : null };
}

export async function listCfAudit(ctx: AccountContext, principal: AuthPrincipal, q: CfAuditQuery): Promise<CfAuditPage> {
  const identity = await credentialIdentity(ctx);
  const { cursor, limit, ...filters } = q;
  const query = upstreamQuery(filters, identity, limit, cursor);
  const page = query ? await fetchPage(ctx, query, identity) : { entries: [], cursor: null };
  attachMatches(ctx, principal, page.entries);
  return { ...page, identity: publicIdentity(ctx, identity) };
}

/** Every entry the filters select, newest first, up to `CF_AUDIT_EXPORT_LIMIT`. */
export async function exportCfAudit(ctx: AccountContext, principal: AuthPrincipal, filters: Filters) {
  const identity = await credentialIdentity(ctx);
  const entries: CfAuditEntry[] = [];
  let cursor: string | undefined;
  let truncated = false;
  const per = 1_000;
  for (;;) {
    const query = upstreamQuery(filters, identity, per, cursor);
    if (!query) break;
    const page = await fetchPage(ctx, query, identity);
    entries.push(...page.entries);
    if (!page.cursor) break;
    if (entries.length >= CF_AUDIT_EXPORT_LIMIT) {
      truncated = true;
      break;
    }
    cursor = page.cursor;
  }
  if (entries.length > CF_AUDIT_EXPORT_LIMIT) {
    entries.length = CF_AUDIT_EXPORT_LIMIT;
    truncated = true;
  }
  attachMatches(ctx, principal, entries);
  return { entries, truncated };
}

const CSV_COLUMNS = [
  'time', 'actor', 'actorContext', 'actorIp', 'tokenName', 'action', 'description', 'result', 'product', 'resourceType', 'resourceId',
  'zone', 'viaFlareHub', 'flarehubEntry', 'method', 'uri', 'statusCode', 'rayId', 'id',
] as const;

export function cfAuditCsv(entries: CfAuditEntry[]): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const entry of entries) {
    const values: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      time: entry.time, actor: entry.actor.email ?? entry.actor.tokenName ?? entry.actor.id, actorContext: entry.actor.context,
      actorIp: entry.actor.ipAddress, tokenName: entry.actor.tokenName, action: entry.action.type, description: entry.action.description,
      result: entry.action.result, product: entry.resource.product, resourceType: entry.resource.type, resourceId: entry.resource.id,
      zone: entry.zone?.name ?? entry.zone?.id, viaFlareHub: entry.viaFlareHub, flarehubEntry: entry.match?.id, method: entry.raw.method,
      uri: entry.raw.uri, statusCode: entry.raw.statusCode, rayId: entry.raw.cfRayId, id: entry.id,
    };
    lines.push(CSV_COLUMNS.map((column) => csvField(values[column])).join(','));
  }
  // A BOM so spreadsheet apps read the UTF-8 correctly.
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
