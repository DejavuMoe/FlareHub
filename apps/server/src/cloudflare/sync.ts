import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, sqlite } from '../db';
import { cfAccounts, cfCredentials, cfZones } from '../db/schema';
import { CloudflareApiError, cfFetch, cfFetchAll, type CfAuth } from './client';
import { credentialToAuth, getCredentialRow } from './credential-store';
import type { RequestPriority } from './rate-limiter';
import { sanitizeUpstreamMessage } from './redact';

interface CfAccountApi {
  id: string;
  name: string;
}

interface CfZoneApi {
  id: string;
  name: string;
  status?: string;
  paused?: boolean;
  name_servers?: string[];
  plan?: { id?: string; name?: string; legacy_id?: string };
  account?: { id?: string; name?: string };
}

export interface SyncResult {
  credentialId: string;
  accounts: number;
  zones: number;
  syncedAt: number;
}

export class CredentialNotFoundError extends Error {
  constructor(id: string) {
    super(`Credential ${id} not found`);
    this.name = 'CredentialNotFoundError';
  }
}

async function fetchAccounts(auth: CfAuth, priority: RequestPriority): Promise<CfAccountApi[]> {
  try {
    if (auth.authType === 'account_token' && auth.accountId) {
      const res = await cfFetch<CfAccountApi>(auth, `/accounts/${encodeURIComponent(auth.accountId)}`, {
        priority,
      });
      return res.result ? [res.result] : [];
    }
    return await cfFetchAll<CfAccountApi>(auth, '/accounts', { priority });
  } catch (err) {
    // Tokens scoped to zones only may lack "Account Settings: Read"; accounts are then
    // derived from the zone listing below.
    if (err instanceof CloudflareApiError && err.status !== 0 && err.status !== 429) return [];
    throw err;
  }
}

async function fetchZones(auth: CfAuth, priority: RequestPriority): Promise<CfZoneApi[]> {
  const query: Record<string, string> = {};
  if (auth.authType === 'account_token' && auth.accountId) query['account.id'] = auth.accountId;
  return cfFetchAll<CfZoneApi>(auth, '/zones', { priority, query });
}

const deleteFtsForCredential = () =>
  sqlite.prepare(
    `DELETE FROM cf_assets_fts WHERE asset_id IN (
       SELECT id FROM cf_zones WHERE credential_id = ?1
       UNION SELECT id FROM cf_accounts WHERE credential_id = ?1
     )`
  );

const insertFts = () =>
  sqlite.prepare(
    `INSERT INTO cf_assets_fts (asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, content)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );

/** Removes FTS rows owned by a credential (call before deleting the credential). */
export function purgeCredentialAssets(credentialId: string): void {
  deleteFtsForCredential().run(credentialId);
}

/**
 * Drops cached data that no remaining zone or account owns: the DNS record cache and the search rows of zones that
 * left `cf_zones`. The DNS cache is keyed by Cloudflare zone id, not by credential, because several credentials can
 * reach one zone; so it is cleaned by what is left rather than by what was removed.
 *
 * Call after any step that deletes rows from `cf_zones` or `cf_accounts`. Scans the search index, so not for hot paths.
 */
export function purgeOrphanedAssets(): void {
  sqlite.transaction(() => {
    sqlite.run(`DELETE FROM cf_dns_records_cache WHERE cf_zone_id NOT IN (SELECT cf_zone_id FROM cf_zones)`);
    sqlite.run(
      `DELETE FROM cf_assets_fts WHERE asset_type = 'dns' AND cf_zone_id NOT IN (SELECT cf_zone_id FROM cf_zones)`
    );
    sqlite.run(`DELETE FROM cf_assets_fts WHERE asset_type = 'zone' AND asset_id NOT IN (SELECT id FROM cf_zones)`);
    sqlite.run(`DELETE FROM cf_assets_fts WHERE asset_type = 'account' AND asset_id NOT IN (SELECT id FROM cf_accounts)`);
  })();
}

/**
 * Writes fetched accounts/zones for one credential into cf_accounts, cf_zones and the
 * cf_assets_fts index in a single transaction; rows no longer returned by Cloudflare are removed.
 */
export function upsertCredentialAssets(
  credentialId: string,
  accountsIn: CfAccountApi[],
  zonesIn: CfZoneApi[],
  syncedAt = Date.now()
): { accounts: number; zones: number } {
  // Merge accounts referenced by zones (tokens without account read permission).
  const accountMap = new Map<string, string>();
  for (const a of accountsIn) if (a?.id) accountMap.set(a.id, a.name || a.id);
  for (const z of zonesIn) {
    const accId = z.account?.id;
    if (accId && !accountMap.has(accId)) accountMap.set(accId, z.account?.name || accId);
  }
  const zones = zonesIn.filter((z) => z?.id && z.name);

  let removed = false;
  sqlite.transaction(() => {
    deleteFtsForCredential().run(credentialId);

    const existingAccounts = db
      .select({ id: cfAccounts.id, cfAccountId: cfAccounts.cfAccountId })
      .from(cfAccounts)
      .where(eq(cfAccounts.credentialId, credentialId))
      .all();
    for (const row of existingAccounts) {
      if (accountMap.has(row.cfAccountId)) continue;
      db.delete(cfAccounts).where(eq(cfAccounts.id, row.id)).run();
      removed = true;
    }
    for (const [cfAccountId, name] of accountMap) {
      db.insert(cfAccounts)
        .values({ id: randomUUID(), credentialId, cfAccountId, name, syncedAt })
        .onConflictDoUpdate({
          target: [cfAccounts.credentialId, cfAccounts.cfAccountId],
          set: { name, syncedAt },
        })
        .run();
    }

    const liveZoneIds = new Set(zones.map((z) => z.id));
    const existingZones = db
      .select({ id: cfZones.id, cfZoneId: cfZones.cfZoneId })
      .from(cfZones)
      .where(eq(cfZones.credentialId, credentialId))
      .all();
    for (const row of existingZones) {
      if (liveZoneIds.has(row.cfZoneId)) continue;
      db.delete(cfZones).where(eq(cfZones.id, row.id)).run();
      removed = true;
    }
    for (const z of zones) {
      const values = {
        cfAccountId: z.account?.id ?? '',
        name: z.name.toLowerCase(),
        status: z.status ?? 'unknown',
        planId: z.plan?.legacy_id ?? 'free',
        planName: z.plan?.name ?? 'Free Website',
        nameServersJson: JSON.stringify(z.name_servers ?? []),
        paused: Boolean(z.paused),
        syncedAt,
      };
      db.insert(cfZones)
        .values({ id: randomUUID(), credentialId, cfZoneId: z.id, ...values })
        .onConflictDoUpdate({ target: [cfZones.credentialId, cfZones.cfZoneId], set: values })
        .run();
    }

    const fts = insertFts();
    const accountRows = db.select().from(cfAccounts).where(eq(cfAccounts.credentialId, credentialId)).all();
    for (const a of accountRows) {
      fts.run('account', a.id, a.cfAccountId, null, a.name, 'Cloudflare account', a.cfAccountId);
    }
    const zoneRows = db.select().from(cfZones).where(eq(cfZones.credentialId, credentialId)).all();
    for (const z of zoneRows) {
      const accountName = accountMap.get(z.cfAccountId) ?? z.cfAccountId;
      const nameServers = (JSON.parse(z.nameServersJson) as string[]).join(' ');
      fts.run(
        'zone',
        z.id,
        z.cfAccountId,
        z.cfZoneId,
        z.name,
        `${z.planName} · ${z.status} · ${accountName}`,
        `${z.name} ${z.cfZoneId} ${z.cfAccountId} ${z.planId} ${nameServers}`
      );
    }
    if (removed) purgeOrphanedAssets();
  })();

  return { accounts: accountMap.size, zones: zones.length };
}

/**
 * Fetches all accounts and zones visible to a stored credential and mirrors them locally.
 * Records the outcome on the credential row (lastError cleared on success).
 */
export async function syncCredentialAssets(
  credentialId: string,
  opts: { priority?: RequestPriority } = {}
): Promise<SyncResult> {
  const row = await getCredentialRow(credentialId);
  if (!row) throw new CredentialNotFoundError(credentialId);

  const auth = credentialToAuth(row);
  const priority = opts.priority ?? 'interactive';

  try {
    const [accounts, zones] = await Promise.all([fetchAccounts(auth, priority), fetchZones(auth, priority)]);
    const syncedAt = Date.now();
    const counts = upsertCredentialAssets(credentialId, accounts, zones, syncedAt);
    await db
      .update(cfCredentials)
      .set({ lastError: null, updatedAt: syncedAt })
      .where(eq(cfCredentials.id, credentialId));
    return { credentialId, ...counts, syncedAt };
  } catch (err) {
    const message = sanitizeUpstreamMessage(err, [auth.secret]);
    await db
      .update(cfCredentials)
      .set({ lastError: `Sync failed: ${message}`, updatedAt: Date.now() })
      .where(eq(cfCredentials.id, credentialId));
    throw err;
  }
}
