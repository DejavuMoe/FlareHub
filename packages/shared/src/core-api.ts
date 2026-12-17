import { z } from 'zod';
import type { AccessTokenIdentity } from './access-tokens';
import type { Capability, ScopeType } from './rbac';
import type { PlanTier } from './zone-settings';

/**
 * Requests and answers of FlareHub's core routes (synced accounts and zones, cache purge, bulk jobs, snapshots,
 * drift monitors). The server builds its answers against these types and the `flarehub` CLI reads them.
 */

// ---- Shared pieces of zone answers -------------------------------------------------------------

/** The zone a zone page's answer is about. */
export interface ZoneRef {
  cfZoneId: string;
  name: string;
  plan: PlanTier;
}

export type OnOff = 'on' | 'off';

// ---- The signed-in user (`/api/auth/me`) -------------------------------------------------------

export interface PrincipalView {
  userId: string;
  email: string;
  displayName: string;
  isOwner: boolean;
  totpEnabled: boolean;
  bindings: Array<{ roleId: string; roleName: string; scopeType: ScopeType; scopeId: string | null; capabilities: Capability[] }>;
}

export interface MeResponse {
  user: PrincipalView;
  /** Present when the request was made with a personal access token. */
  accessToken?: AccessTokenIdentity;
}

// ---- Accounts and zones (`/api/assets`) -------------------------------------------------------

export const ZonesQuerySchema = z.object({
  /** Cloudflare account id. */
  accountId: z.string().trim().min(1).optional(),
  /** Part of the zone name. */
  q: z.string().trim().optional(),
});

export interface AccountView {
  id: string;
  cfAccountId: string;
  name: string;
  credentialId: string;
  zoneCount: number;
  syncedAt: number;
}

export interface ZoneView {
  id: string;
  cfZoneId: string;
  cfAccountId: string;
  accountName: string | null;
  name: string;
  status: string;
  paused: boolean;
  planId: string;
  planName: string;
  nameServers: string[];
  credentialId: string;
  syncedAt: number;
}

// ---- Cache purge (`/api/zones/:zoneId/cache/purge`) -------------------------------------------

/** Exactly one way to purge, as Cloudflare's `purge_cache` takes it. */
export const PurgeCacheSchema = z
  .object({
    purge_everything: z.literal(true).optional(),
    files: z
      .array(z.union([z.string().url(), z.object({ url: z.string().url(), headers: z.record(z.string(), z.string()).optional() })]))
      .min(1)
      .max(500)
      .optional(),
    tags: z.array(z.string().min(1).max(1024)).min(1).max(100).optional(),
    hosts: z.array(z.string().min(1).max(255)).min(1).max(100).optional(),
    prefixes: z.array(z.string().min(1).max(1024)).min(1).max(100).optional(),
  })
  .refine((v) => Object.values(v).filter((x) => x !== undefined).length === 1, {
    message: 'Specify exactly one of purge_everything, files, tags, hosts or prefixes',
  });

export type PurgeCacheInput = z.input<typeof PurgeCacheSchema>;

export interface PurgeCacheResult {
  purged: 'purge_everything' | 'files' | 'tags' | 'hosts' | 'prefixes';
  count: number | null;
  id: string | null;
}

// ---- Bulk jobs (`/api/bulk-jobs`) -------------------------------------------------------------

export const BulkJobListQuerySchema = z.object({
  status: z.enum(['active', 'finished']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export interface BulkJobView {
  id: string;
  kind: string;
  blueprintId: string | null;
  /** queued | running | completed | completed_with_errors | failed | interrupted */
  status: string;
  totalItems: number;
  okItems: number;
  failedItems: number;
  skippedItems: number;
  params: Record<string, unknown>;
  createdBy: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface BulkJobSummary extends BulkJobView {
  createdByName: string | null;
}

export interface BulkJobItemView {
  id: string;
  cfZoneId: string;
  zoneName: string;
  target: string;
  /** pending | ok | unchanged | skipped | failed */
  status: string;
  before: unknown;
  after: unknown;
  error: string | null;
  snapshotId: string | null;
  updatedAt: number;
}

export interface BulkJobDetail {
  job: BulkJobView;
  items: BulkJobItemView[];
}

// ---- Snapshots (`/api/zones/:zoneId/snapshots`, `/api/snapshots`) -----------------------------

export interface SnapshotView {
  id: string;
  cfZoneId: string;
  resourceType: string;
  resourceKey: string | null;
  summary: string;
  triggerAuditId: string | null;
  createdBy: string | null;
  createdAt: number;
  /** The saved state; only on a single snapshot. */
  state?: unknown;
}

// ---- Drift monitors (`/api/drift/monitors`) ---------------------------------------------------

export interface DriftMonitorView {
  id: string;
  name: string;
  blueprintId: string;
  cfZoneId: string;
  intervalMinutes: number;
  enabled: boolean;
  alertOnDrift: boolean;
  lastCheckedAt: number | null;
  lastStatus: 'clean' | 'drifted' | 'error' | 'never';
  lastDriftCount: number;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DriftRunView {
  id: string;
  monitorId: string;
  cfZoneId: string;
  status: 'clean' | 'drifted' | 'error';
  driftCount: number;
  diff: Array<{ target: string; expected: unknown; actual: unknown }>;
  errorMessage: string | null;
  notified: boolean;
  createdAt: number;
}
