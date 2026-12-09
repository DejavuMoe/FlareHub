import { randomUUID } from 'node:crypto';
import { db } from '../db';
import { auditLogs } from '../db/schema';

export interface AuditEntry {
  actorUserId?: string | null;
  actorMcpTokenId?: string | null;
  action: string;
  targetScope: string;
  summary: string;
  status: 'ok' | 'error' | 'denied';
  cfStatusCode?: number | null;
  durationMs?: number | null;
  ip?: string | null;
}

export async function recordAudit(entry: AuditEntry): Promise<void> {
  await db.insert(auditLogs).values({
    id: randomUUID(),
    actorUserId: entry.actorUserId ?? null,
    actorMcpTokenId: entry.actorMcpTokenId ?? null,
    action: entry.action,
    targetScope: entry.targetScope,
    summary: entry.summary,
    status: entry.status,
    cfStatusCode: entry.cfStatusCode ?? null,
    durationMs: entry.durationMs ?? null,
    ip: entry.ip ?? null,
    createdAt: Date.now(),
  });
}
