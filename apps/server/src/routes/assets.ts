import { Hono } from 'hono';
import { z } from 'zod';
import { db, sqlite } from '../db';
import { inArray } from 'drizzle-orm';
import { cfAccounts, cfZones } from '../db/schema';
import type { AuthPrincipal } from '../auth/rbac';
import { canAccessAccount, canAccessZone, resolveScopeFilter } from '../auth/scope';
import { requireAuth, requireCapability } from '../auth/session';
import { queryParams, type AppEnv } from '../lib/http';

type ZoneRow = typeof cfZones.$inferSelect;

function serializeZone(z: ZoneRow, accountName: string | undefined) {
  return {
    id: z.id,
    cfZoneId: z.cfZoneId,
    cfAccountId: z.cfAccountId,
    accountName: accountName ?? null,
    name: z.name,
    status: z.status,
    paused: z.paused,
    planId: z.planId,
    planName: z.planName,
    nameServers: JSON.parse(z.nameServersJson) as string[],
    credentialId: z.credentialId,
    syncedAt: z.syncedAt,
  };
}

/** Deduplicates rows mirrored by several credentials, keeping the most recently synced copy. */
function latestBy<T extends { syncedAt: number }>(rows: T[], key: (row: T) => string): T[] {
  const map = new Map<string, T>();
  for (const r of rows) {
    const k = key(r);
    const prev = map.get(k);
    if (!prev || r.syncedAt > prev.syncedAt) map.set(k, r);
  }
  return [...map.values()];
}

function accountNames(): Map<string, string> {
  const rows = latestBy(db.select().from(cfAccounts).all(), (a) => a.cfAccountId);
  return new Map(rows.map((a) => [a.cfAccountId, a.name]));
}

function visibleZones(principal: AuthPrincipal): ZoneRow[] {
  return latestBy(db.select().from(cfZones).all(), (z) => z.cfZoneId).filter((z) => canAccessZone(principal, z));
}

function parentAccountsOf(zoneIds: string[]): string[] {
  if (!zoneIds.length) return [];
  return db
    .selectDistinct({ cfAccountId: cfZones.cfAccountId })
    .from(cfZones)
    .where(inArray(cfZones.cfZoneId, zoneIds))
    .all()
    .map((r) => r.cfAccountId);
}

/**
 * Turns free text into a safe FTS5 query: every word becomes a quoted prefix term and all
 * terms must match (implicit AND). Returns null when the input has no searchable tokens.
 */
export function buildFtsQuery(input: string): string | null {
  const tokens = input.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (!tokens?.length) return null;
  return tokens
    .slice(0, 12)
    .map((t) => `"${t}"*`)
    .join(' ');
}

interface FtsRow {
  asset_type: string;
  asset_id: string;
  cf_account_id: string | null;
  cf_zone_id: string | null;
  title: string;
  subtitle: string;
  rank: number;
}

const ZonesQuerySchema = z.object({
  accountId: z.string().trim().min(1).optional(),
  q: z.string().trim().optional(),
});

const SearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  type: z.enum(['zone', 'account', 'dns']).optional(),
});

export const assetRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('asset:read'))

  .get('/accounts', (c) => {
    const principal = c.get('principal');
    const zones = visibleZones(principal);
    const zoneAccountIds = new Set(zones.map((z) => z.cfAccountId));
    const zoneCount = new Map<string, number>();
    for (const z of zones) zoneCount.set(z.cfAccountId, (zoneCount.get(z.cfAccountId) ?? 0) + 1);

    const accounts = latestBy(db.select().from(cfAccounts).all(), (a) => a.cfAccountId)
      .filter((a) => canAccessAccount(principal, a.cfAccountId, zoneAccountIds))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({
        id: a.id,
        cfAccountId: a.cfAccountId,
        name: a.name,
        credentialId: a.credentialId,
        zoneCount: zoneCount.get(a.cfAccountId) ?? 0,
        syncedAt: a.syncedAt,
      }));
    return c.json({ accounts });
  })

  .get('/zones', queryParams(ZonesQuerySchema), (c) => {
    const principal = c.get('principal');
    const { accountId, q } = c.req.valid('query');
    const names = accountNames();
    const needle = q?.toLowerCase();
    const zones = visibleZones(principal)
      .filter((z) => !accountId || z.cfAccountId === accountId)
      .filter((z) => !needle || z.name.includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((z) => serializeZone(z, names.get(z.cfAccountId)));
    return c.json({ zones });
  })

  .get('/search', queryParams(SearchQuerySchema), (c) => {
    const principal = c.get('principal');
    const { q, limit, type } = c.req.valid('query');
    const match = buildFtsQuery(q);
    if (!match) return c.json({ query: q, results: [] });

    // RBAC scope is applied inside SQL, before ranking/LIMIT, so hits from other accounts can
    // never crowd a scoped user's results out of the top N.
    const scope = resolveScopeFilter(principal, 'asset:read');
    const grantedAccounts = scope.all ? [] : scope.accountIds;
    const grantedZones = scope.all ? [] : scope.zoneIds;
    // Accounts visible as search hits: granted accounts plus parents of granted zones.
    const visibleAccounts = scope.all ? [] : [...new Set([...grantedAccounts, ...parentAccountsOf(grantedZones)])];

    const rows = sqlite
      .query<FtsRow, [string, string | null, number, string, string, string, number]>(
        `WITH hits AS MATERIALIZED (
           -- materialized so bm25() is evaluated in the FTS query, not in the aggregate below
           SELECT asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle,
                  bm25(cf_assets_fts) AS rank
             FROM cf_assets_fts
            WHERE cf_assets_fts MATCH ?1
              AND (?2 IS NULL OR asset_type = ?2)
              AND (
                ?3 = 1
                OR (asset_type = 'account'
                    AND cf_account_id IN (SELECT value FROM json_each(?5)))
                OR (asset_type <> 'account'
                    AND (cf_zone_id IN (SELECT value FROM json_each(?6))
                         OR cf_account_id IN (SELECT value FROM json_each(?4))))
              )
         )
         SELECT asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, MIN(rank) AS rank
           FROM hits
          -- the same asset mirrored by several credentials is returned once
          GROUP BY asset_type,
                   CASE asset_type WHEN 'account' THEN cf_account_id WHEN 'zone' THEN cf_zone_id ELSE asset_id END
          ORDER BY rank
          LIMIT ?7`
      )
      .all(
        match,
        type ?? null,
        scope.all ? 1 : 0,
        JSON.stringify(grantedAccounts),
        JSON.stringify(visibleAccounts),
        JSON.stringify(grantedZones),
        limit
      );

    const results = rows.map((r) => ({
      type: r.asset_type,
      id: r.asset_id,
      cfAccountId: r.cf_account_id,
      cfZoneId: r.cf_zone_id,
      title: r.title,
      subtitle: r.subtitle,
      score: -r.rank,
    }));
    return c.json({ query: q, results });
  });
