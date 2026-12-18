import { Hono } from 'hono';
import { count, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CreateCredentialSchema, UpdateCredentialSchema, type CfAuthType, type CredentialView, type EgressIpView } from '@flarehub/shared';
import { db, sqlite } from '../db';
import { cfAccounts, cfCredentials, cfZones } from '../db/schema';
import { recordAudit } from '../audit/logger';
import { requireAuth, requireCapability } from '../auth/session';
import { rateLimitKeyFor, verifyCredential, type CfAuth, type VerifyResult } from '../cloudflare/client';
import {
  credentialToAuth,
  encryptCredentialSecret,
  getCredentialRow,
  type CfCredentialRow,
} from '../cloudflare/credential-store';
import { detectServerEgressIp } from '../cloudflare/egress-ip';
import {
  cfRateLimiter,
  getCredentialRateLimitStatus,
  rateLimitKeyForCredentialRow,
  RateLimitExceededError,
} from '../cloudflare/rate-limiter';
import { purgeCredentialAssets, purgeOrphanedAssets, syncCredentialAssets, type SyncResult } from '../cloudflare/sync';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { clientIp, jsonBody, queryParams, type AppEnv } from '../lib/http';
import { deleteUploadTokensOfCredential } from '../services/r2-upload-token';

/** Error text safe to persist / return: upstream secrets masked, length capped. */
function safeError(err: unknown, secret?: string): string {
  return sanitizeUpstreamMessage(err, secret ? [secret] : []);
}

/** Resets a limiter bucket only when it is private to this credential (never a shared identity). */
function resetPrivateBucket(key: string | null): void {
  if (key?.startsWith('cred:')) cfRateLimiter.reset(key);
}

const SECURITY_WARNINGS: Record<string, string> = {
  global_key:
    'Global API Key grants Super Admin access to every account of this Cloudflare user, cannot be IP-restricted and never expires. Prefer a scoped API Token.',
};

function credentialAssetCounts() {
  const accounts = new Map(
    db
      .select({ id: cfAccounts.credentialId, n: count() })
      .from(cfAccounts)
      .groupBy(cfAccounts.credentialId)
      .all()
      .map((r) => [r.id, r.n])
  );
  const zones = new Map(
    db
      .select({ id: cfZones.credentialId, n: count() })
      .from(cfZones)
      .groupBy(cfZones.credentialId)
      .all()
      .map((r) => [r.id, r.n])
  );
  return { accounts, zones };
}

function serializeCredential(row: CfCredentialRow, accountCount = 0, zoneCount = 0): CredentialView {
  return {
    id: row.id,
    name: row.name,
    authType: row.authType as CfAuthType,
    accountIdHint: row.accountIdHint,
    emailHint: row.emailHint,
    expiresAt: row.expiresAt,
    status: row.status,
    lastVerifiedAt: row.lastVerifiedAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    accountCount,
    zoneCount,
    securityWarning: SECURITY_WARNINGS[row.authType] ?? null,
    rateLimit: getCredentialRateLimitStatus(row),
  };
}

function serializeOne(row: CfCredentialRow) {
  const accounts = db.select({ n: count() }).from(cfAccounts).where(eq(cfAccounts.credentialId, row.id)).get();
  const zones = db.select({ n: count() }).from(cfZones).where(eq(cfZones.credentialId, row.id)).get();
  return serializeCredential(row, accounts?.n ?? 0, zones?.n ?? 0);
}

function parseExpiry(explicit: string | null | undefined, fromCloudflare: string | null | undefined): number | null {
  const raw = explicit ?? fromCloudflare;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function statusFromVerification(v: VerifyResult): string {
  if (v.valid) return 'active';
  return v.status === 'expired' ? 'expired' : 'invalid';
}

function syncErrorStatus(err: unknown): 429 | 502 {
  return err instanceof RateLimitExceededError ? 429 : 502;
}

const CreateQuerySchema = z.object({
  skipVerify: z.enum(['true', 'false']).optional(),
});
const EgressQuerySchema = z.object({ force: z.enum(['true', 'false']).optional() });

export const credentialRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('credential:manage'))

  .get('/egress-ip', queryParams(EgressQuerySchema), async (c) => {
    const result = await detectServerEgressIp({ force: c.req.valid('query').force === 'true' });
    return c.json({
      ...result,
      hint: 'Add these addresses to the "Client IP Address Filtering" section of your Cloudflare API Token.',
    } satisfies EgressIpView);
  })

  .get('/', (c) => {
    const counts = credentialAssetCounts();
    const rows = db.select().from(cfCredentials).orderBy(cfCredentials.createdAt).all();
    return c.json({
      credentials: rows.map((r) => serializeCredential(r, counts.accounts.get(r.id) ?? 0, counts.zones.get(r.id) ?? 0)),
    });
  })

  .post('/', queryParams(CreateQuerySchema), jsonBody(CreateCredentialSchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    const skipVerify = c.req.valid('query').skipVerify === 'true';
    const secret = body.secret.trim();
    const accountIdHint = body.accountIdHint?.trim() || null;
    const emailHint = body.emailHint?.trim() || null;

    // Allocate the id up front so the verification call is counted against this credential's
    // rate-limit identity.
    const id = randomUUID();
    const auth: CfAuth = {
      credentialId: id,
      authType: body.authType,
      secret,
      accountId: accountIdHint,
      email: emailHint,
    };
    const originalRateLimitKey = rateLimitKeyFor(auth);
    let verification: VerifyResult | null = null;
    if (!skipVerify) {
      verification = await verifyCredential(auth);
      if (!verification.valid) {
        resetPrivateBucket(originalRateLimitKey);
        const reason = safeError(verification.error ?? 'invalid', secret);
        await recordAudit({
          actorUserId: principal.userId,
          action: 'credential.create',
          targetScope: 'global',
          summary: `Credential '${body.name}' (${body.authType}) rejected by Cloudflare: ${reason}`,
          status: 'error',
          cfStatusCode: verification.httpStatus ?? null,
          ip: clientIp(c),
        });
        return c.json(
          { error: `Cloudflare rejected the credential: ${reason}`, verification: { ...verification, error: reason } },
          400
        );
      }
    }

    const now = Date.now();
    const authType = verification?.authType ?? body.authType;
    const accountId = verification?.accountId ?? accountIdHint;
    await db.insert(cfCredentials).values({
      id,
      name: body.name.trim(),
      authType,
      encryptedSecret: encryptCredentialSecret(id, secret),
      accountIdHint: accountId,
      emailHint,
      cfUserId: verification?.userId ?? null,
      expiresAt: parseExpiry(body.expiresAt, verification?.expiresOn),
      status: verification ? 'active' : 'unverified',
      lastVerifiedAt: verification ? now : null,
      lastError: null,
      createdBy: principal.userId,
      createdAt: now,
      updatedAt: now,
    });
    if (originalRateLimitKey !== rateLimitKeyFor({ ...auth, authType, accountId })) {
      resetPrivateBucket(originalRateLimitKey);
    }

    // Initial sync of accounts & zones (only for verified credentials).
    let sync: SyncResult | null = null;
    let syncError: string | null = null;
    if (verification) {
      try {
        sync = await syncCredentialAssets(id);
      } catch (err) {
        syncError = safeError(err, secret);
      }
    }

    await recordAudit({
      actorUserId: principal.userId,
      action: 'credential.create',
      targetScope: 'global',
      summary: `Credential '${body.name}' (${authType}) added${skipVerify ? ' without verification' : ''}${
        sync ? `; synced ${sync.accounts} account(s), ${sync.zones} zone(s)` : ''
      }${syncError ? `; initial sync failed: ${syncError}` : ''}`,
      status: 'ok',
      ip: clientIp(c),
    });

    const row = await getCredentialRow(id);
    return c.json({ credential: row ? serializeOne(row) : null, verification, sync, syncError }, 201);
  })

  .patch('/:id', jsonBody(UpdateCredentialSchema), async (c) => {
    const principal = c.get('principal');
    const row = await getCredentialRow(c.req.param('id'));
    if (!row) return c.json({ error: 'Credential not found' }, 404);
    const body = c.req.valid('json');
    const now = Date.now();
    const changes: Partial<typeof cfCredentials.$inferInsert> = { updatedAt: now };
    const parts: string[] = [];
    if (body.name !== undefined && body.name !== row.name) {
      changes.name = body.name;
      parts.push(`renamed to '${body.name}'`);
    }
    if (body.secret !== undefined) {
      const auth: CfAuth = { ...credentialToAuth(row), secret: body.secret };
      const verification = await verifyCredential(auth);
      if (!verification.valid) {
        const reason = safeError(verification.error ?? 'invalid', body.secret);
        await recordAudit({
          actorUserId: principal.userId,
          action: 'credential.update',
          targetScope: 'global',
          summary: `Credential '${row.name}': replacement secret rejected by Cloudflare: ${reason}`,
          status: 'error',
          cfStatusCode: verification.httpStatus ?? null,
          ip: clientIp(c),
        });
        return c.json({ error: `Cloudflare rejected the new secret: ${reason}`, verification: { ...verification, error: reason } }, 400);
      }
      Object.assign(changes, {
        encryptedSecret: encryptCredentialSecret(row.id, body.secret),
        authType: verification.authType,
        accountIdHint: verification.accountId ?? row.accountIdHint,
        // A new secret may belong to someone else: never keep the previous owner.
        cfUserId: verification.userId ?? null,
        status: 'active',
        lastVerifiedAt: now,
        lastError: null,
        expiresAt: parseExpiry(null, verification.expiresOn),
      });
      parts.push('secret replaced');
    }
    if (parts.length) {
      await db.update(cfCredentials).set(changes).where(eq(cfCredentials.id, row.id));
      const updated = await getCredentialRow(row.id);
      const originalRateLimitKey = rateLimitKeyForCredentialRow(row);
      if (updated && originalRateLimitKey !== rateLimitKeyForCredentialRow(updated)) resetPrivateBucket(originalRateLimitKey);
      await recordAudit({
        actorUserId: principal.userId,
        action: 'credential.update',
        targetScope: 'global',
        summary: `Credential '${row.name}' ${parts.join(', ')}`,
        status: 'ok',
        ip: clientIp(c),
      });
    }
    const updated = await getCredentialRow(row.id);
    return c.json({ credential: updated ? serializeOne(updated) : null });
  })

  .post('/:id/verify', async (c) => {
    const principal = c.get('principal');
    const row = await getCredentialRow(c.req.param('id'));
    if (!row) return c.json({ error: 'Credential not found' }, 404);

    const started = Date.now();
    const auth = credentialToAuth(row);
    const result = await verifyCredential(auth);
    const verification = result.error ? { ...result, error: safeError(result.error, auth.secret) } : result;
    const now = Date.now();
    await db
      .update(cfCredentials)
      .set({
        authType: verification.authType,
        accountIdHint: verification.accountId,
        cfUserId: verification.userId ?? row.cfUserId,
        status: statusFromVerification(verification),
        lastVerifiedAt: now,
        lastError: verification.valid ? null : (verification.error ?? 'Verification failed'),
        expiresAt: row.expiresAt ?? parseExpiry(null, verification.expiresOn),
        updatedAt: now,
      })
      .where(eq(cfCredentials.id, row.id));

    await recordAudit({
      actorUserId: principal.userId,
      action: 'credential.verify',
      targetScope: 'global',
      summary: `Credential '${row.name}' verification: ${verification.valid ? 'valid' : (verification.error ?? 'invalid')}`,
      status: verification.valid ? 'ok' : 'error',
      cfStatusCode: verification.httpStatus ?? null,
      durationMs: now - started,
      ip: clientIp(c),
    });

    const updated = await getCredentialRow(row.id);
    const originalRateLimitKey = rateLimitKeyForCredentialRow(row);
    if (updated && originalRateLimitKey !== rateLimitKeyForCredentialRow(updated)) {
      resetPrivateBucket(originalRateLimitKey);
    }
    return c.json({ verification, credential: updated ? serializeOne(updated) : null });
  })

  .post('/:id/sync', async (c) => {
    const principal = c.get('principal');
    const row = await getCredentialRow(c.req.param('id'));
    if (!row) return c.json({ error: 'Credential not found' }, 404);

    const started = Date.now();
    try {
      const sync = await syncCredentialAssets(row.id);
      await recordAudit({
        actorUserId: principal.userId,
        action: 'credential.sync',
        targetScope: 'global',
        summary: `Credential '${row.name}' synced ${sync.accounts} account(s), ${sync.zones} zone(s)`,
        status: 'ok',
        durationMs: Date.now() - started,
        ip: clientIp(c),
      });
      return c.json({ sync, rateLimit: getCredentialRateLimitStatus(row) });
    } catch (err) {
      const message = safeError(err);
      await recordAudit({
        actorUserId: principal.userId,
        action: 'credential.sync',
        targetScope: 'global',
        summary: `Credential '${row.name}' sync failed: ${message}`,
        status: 'error',
        durationMs: Date.now() - started,
        ip: clientIp(c),
      });
      return c.json({ error: `Sync failed: ${message}` }, syncErrorStatus(err));
    }
  })

  .delete('/:id', async (c) => {
    const principal = c.get('principal');
    const row = await getCredentialRow(c.req.param('id'));
    if (!row) return c.json({ error: 'Credential not found' }, 404);

    // The dedicated R2 upload tokens a Global API Key created go with it, at Cloudflare too (best effort).
    let tokensLeft: string[] = [];
    if (row.authType === 'global_key') {
      try {
        tokensLeft = await deleteUploadTokensOfCredential(credentialToAuth(row));
      } catch {
        tokensLeft = ['(unknown)'];
      }
    }

    sqlite.transaction(() => {
      purgeCredentialAssets(row.id);
      db.delete(cfCredentials).where(eq(cfCredentials.id, row.id)).run();
      purgeOrphanedAssets();
    })();
    resetPrivateBucket(rateLimitKeyForCredentialRow(row));

    await recordAudit({
      actorUserId: principal.userId,
      action: 'credential.delete',
      targetScope: 'global',
      summary: `Credential '${row.name}' (${row.authType}) deleted with its cached assets${tokensLeft.length ? `; R2 upload token(s) left at Cloudflare: ${tokensLeft.join(', ')}` : ''}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true });
  });
