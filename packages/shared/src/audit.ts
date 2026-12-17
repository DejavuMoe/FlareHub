import { z } from 'zod';

/** FlareHub's own audit log: filters shared by the list, the actor picker and the export. */

export const AUDIT_STATUSES = ['ok', 'error', 'denied'] as const;
export type AuditStatus = (typeof AUDIT_STATUSES)[number];

/** Preset windows of the audit page; the API takes any `from` / `to`. */
export const AUDIT_RANGES = ['24h', '7d', '30d'] as const;
export type AuditRange = (typeof AUDIT_RANGES)[number];
export const AUDIT_RANGE_MS: Record<AuditRange, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };

/** Rows one export may hold; narrower filters cover the rest. */
export const AUDIT_EXPORT_LIMIT = 10_000;

/**
 * Who acted: `user:<id>`, `mcp:<tokenId>` or `system` (scheduled jobs, no actor).
 */
const Actor = z.string().trim().regex(/^(user:[\w-]{1,64}|mcp:[\w-]{1,64}|system)$/, 'Expected user:<id>, mcp:<id> or system');

export const AuditFilterSchema = z.object({
  action: z.string().trim().min(1).max(100).optional(),
  status: z.enum(AUDIT_STATUSES).optional(),
  /** Legacy filter, kept for links made before `actor`. */
  actorUserId: z.string().trim().min(1).optional(),
  actor: Actor.optional(),
  /** Start of the window, epoch milliseconds (inclusive). */
  from: z.coerce.number().int().min(0).optional(),
  /** End of the window, epoch milliseconds (exclusive). */
  to: z.coerce.number().int().min(0).optional(),
}).refine((value) => value.from === undefined || value.to === undefined || value.from < value.to, { message: 'from must be before to', path: ['from'] });

export const AuditQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).and(AuditFilterSchema);

export const AuditExportQuerySchema = z.object({ format: z.enum(['csv', 'json']).default('csv') }).and(AuditFilterSchema);

export interface AuditEntry {
  id: string;
  actorUserId: string | null;
  actorEmail: string | null;
  actorMcpTokenId: string | null;
  actorMcpTokenName: string | null;
  /** The personal access token the user acted with (the CLI, a script); null in the web UI. */
  actorAccessTokenId: string | null;
  actorAccessTokenName: string | null;
  action: string;
  targetScope: string;
  summary: string;
  status: AuditStatus;
  cfStatusCode: number | null;
  durationMs: number | null;
  ip: string | null;
  createdAt: number;
}

export interface AuditPage {
  entries: AuditEntry[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  scope: 'all' | 'scoped';
}

/** An actor the caller can filter by: someone with entries they can see. */
export interface AuditActor {
  id: string;
  kind: 'user' | 'mcp' | 'system';
  label: string;
  count: number;
}
