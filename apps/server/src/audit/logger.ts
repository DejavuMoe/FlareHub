import { randomUUID } from 'node:crypto';
import { db } from '../db';
import { auditLogs } from '../db/schema';
import { requestContext } from '../lib/log';

export interface AuditEntry {
  /** Optional pre-allocated id (e.g. referenced by a pre-write config snapshot). */
  id?: string;
  actorUserId?: string | null;
  actorMcpTokenId?: string | null;
  /** Defaults to the personal access token the current request was authenticated with. */
  actorAccessTokenId?: string | null;
  action: string;
  targetScope: string;
  summary: string;
  status: 'ok' | 'error' | 'denied';
  cfStatusCode?: number | null;
  durationMs?: number | null;
  ip?: string | null;
}

/** Persists an audit entry and returns its id. */
export async function recordAudit(entry: AuditEntry): Promise<string> {
  const id = entry.id ?? randomUUID();
  await db.insert(auditLogs).values({
    id,
    actorUserId: entry.actorUserId ?? null,
    actorMcpTokenId: entry.actorMcpTokenId ?? null,
    actorAccessTokenId: entry.actorAccessTokenId !== undefined ? entry.actorAccessTokenId : (requestContext.getStore()?.accessTokenId ?? null),
    action: entry.action,
    targetScope: entry.targetScope,
    summary: entry.summary,
    status: entry.status,
    cfStatusCode: entry.cfStatusCode ?? null,
    durationMs: entry.durationMs ?? null,
    ip: entry.ip ?? null,
    createdAt: Date.now(),
  });
  return id;
}
