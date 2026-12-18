import { z } from 'zod';
import type { AccessTokenIdentity } from './access-tokens';
import type { CfAuthType } from './index';
import type { Capability, ScopeType } from './rbac';
import type { SsoErrorCode, SsoIdentityView, SsoProvider, SsoStatusView } from './sso';
import type { ApplyTargetResult } from './tweaks';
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

/** `/api/auth/status`: whether the installation is set up and who is signed in. */
export interface AuthStatusView {
  needsBootstrap: boolean;
  /** First-run setup asks for `FLAREHUB_SETUP_TOKEN`. */
  setupTokenRequired: boolean;
  authenticated: boolean;
  user?: PrincipalView;
  /** Single sign-on methods the server offers. */
  sso: SsoStatusView;
  /** Why a Cloudflare Access assertion did not sign this visitor in. */
  ssoError?: SsoErrorCode;
}

/** `POST /api/auth/password`: the password changed, and how many of the user's tokens it revoked. */
export interface ChangePasswordResult {
  ok: true;
  revokedAccessTokens: number;
  revokedMcpTokens: number;
}

/**
 * `/api/auth/logout`. `accessLogout` is where to end the Cloudflare Access session too; `oidcLogout` is the OIDC
 * provider's end-session URL (RP-initiated logout), present when the session was opened through OIDC.
 */
export interface LogoutResult {
  ok: true;
  accessLogout?: string;
  oidcLogout?: string;
}

/** `/api/auth/totp/setup`: the secret to add to an authenticator app, shown before it is confirmed. */
export interface TotpSetupView {
  secret: string;
  otpauthUrl: string;
}

export interface PasskeyView {
  id: string;
  name: string;
  transports: string[];
  createdAt: number;
}

// ---- Users and roles (`/api/rbac`) ------------------------------------------------------------

export const UpdateUserStatusSchema = z.object({ status: z.enum(['active', 'disabled']) });
export type UserStatus = z.output<typeof UpdateUserStatusSchema>['status'];

export interface RoleView {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  capabilities: Capability[];
  userCount: number;
  createdAt: number;
}

export interface UserBindingView {
  id: string;
  roleId: string;
  roleName: string;
  scopeType: ScopeType;
  scopeId: string | null;
  /**
   * Set on the global binding single sign-on keeps in step with the provider (`*_SYNC_ROLES`): every sign-in through
   * that provider replaces its role. Absent on bindings granted by hand.
   */
  managedBy?: SsoProvider;
}

export interface UserView {
  id: string;
  email: string;
  displayName: string;
  status: UserStatus;
  isOwner: boolean;
  totpEnabled: boolean;
  createdAt: number;
  updatedAt: number;
  bindings: UserBindingView[];
  /** Single sign-on identities linked to the user. */
  ssoIdentities: SsoIdentityView[];
}

// ---- Cloudflare credentials (`/api/credentials`) ----------------------------------------------

/** Cloudflare's request budget as FlareHub tracks it, shared by every credential of one identity. */
export interface CredentialRateLimit {
  used: number;
  limit: number;
  windowSeconds: number;
  remaining: number;
  warning: boolean;
  /** Epoch ms until which the identity is blocked (set after Cloudflare answered 429). */
  blockedUntil: number | null;
  identity: string;
}

/** A stored credential; its secret never leaves the server. */
export interface CredentialView {
  id: string;
  name: string;
  authType: CfAuthType;
  accountIdHint: string | null;
  emailHint: string | null;
  expiresAt: number | null;
  /** active | invalid | expired */
  status: string;
  lastVerifiedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  accountCount: number;
  zoneCount: number;
  securityWarning: string | null;
  rateLimit: CredentialRateLimit;
}

/** The addresses FlareHub calls Cloudflare from, to allow in a token's IP filter (`/api/credentials/egress-ip`). */
export interface EgressIpView {
  ipv4: string | null;
  ipv6: string | null;
  checkedAt: number;
  cached: boolean;
  hint: string;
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

export const ASSET_SEARCH_TYPES = ['zone', 'account', 'dns'] as const;
export type AssetSearchType = (typeof ASSET_SEARCH_TYPES)[number];

export const AssetSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  type: z.enum(ASSET_SEARCH_TYPES).optional(),
});

/** A hit of the command palette's search (`/api/assets/search`). */
export interface AssetSearchHit {
  type: AssetSearchType;
  id: string;
  cfAccountId: string | null;
  cfZoneId: string | null;
  title: string;
  subtitle: string;
  score: number;
}

export interface AssetSearchResponse {
  query: string;
  results: AssetSearchHit[];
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

export const BULK_JOB_STATUSES = ['queued', 'running', 'completed', 'completed_with_errors', 'failed', 'interrupted'] as const;
export type BulkJobStatus = (typeof BULK_JOB_STATUSES)[number];
export const BULK_ITEM_STATUSES = ['pending', 'ok', 'unchanged', 'skipped', 'failed'] as const;
export type BulkItemStatus = (typeof BULK_ITEM_STATUSES)[number];

export const BulkJobListQuerySchema = z.object({
  status: z.enum(['active', 'finished']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export interface BulkJobView {
  id: string;
  kind: string;
  blueprintId: string | null;
  status: BulkJobStatus;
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
  status: BulkItemStatus;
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

/** A snapshot with what a rollback needs: the permission that changes this kind of resource. */
export interface SnapshotWithRollback extends SnapshotView {
  rollbackCapability: Capability;
}

export interface SnapshotList {
  zone: { cfZoneId: string; name: string };
  snapshots: SnapshotWithRollback[];
}

export interface SnapshotDiffEntry {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before: unknown;
  after: unknown;
}

/** A snapshot compared with the live state or with another snapshot of the same resource. */
export interface SnapshotDiff {
  snapshot: SnapshotView;
  against: { type: 'current' } | { type: 'snapshot'; id: string; createdAt: number };
  changes: SnapshotDiffEntry[];
}

export interface RollbackResult {
  rolledBackTo: string;
  changed: boolean;
  newSnapshotId: string | null;
  details: unknown;
}

// ---- Drift monitors (`/api/drift/monitors`) ---------------------------------------------------

const DriftMonitorFields = z.object({
  name: z.string().trim().min(1).max(100),
  blueprintId: z.string().trim().min(1).max(100),
  intervalMinutes: z.number().int().positive().max(525_600),
  enabled: z.boolean(),
  alertOnDrift: z.boolean(),
}).strict();

export const CreateDriftMonitorSchema = DriftMonitorFields.extend({
  cfZoneId: z.string().trim().min(1).max(100),
  intervalMinutes: DriftMonitorFields.shape.intervalMinutes.default(60),
  enabled: DriftMonitorFields.shape.enabled.default(true),
  alertOnDrift: DriftMonitorFields.shape.alertOnDrift.default(true),
});
export type CreateDriftMonitorInput = z.input<typeof CreateDriftMonitorSchema>;

export const UpdateDriftMonitorSchema = DriftMonitorFields.partial().refine((change) => Object.keys(change).length > 0, 'Specify a field to update');
export type UpdateDriftMonitorInput = z.input<typeof UpdateDriftMonitorSchema>;

export type DriftRunStatus = 'clean' | 'drifted' | 'error';
export type DriftStatus = DriftRunStatus | 'never';

export interface DriftDiffEntry {
  target: string;
  expected: unknown;
  actual: unknown;
}

export interface DriftMonitorView {
  id: string;
  name: string;
  blueprintId: string;
  cfZoneId: string;
  intervalMinutes: number;
  enabled: boolean;
  alertOnDrift: boolean;
  lastCheckedAt: number | null;
  lastStatus: DriftStatus;
  lastDriftCount: number;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DriftRunView {
  id: string;
  monitorId: string;
  cfZoneId: string;
  status: DriftRunStatus;
  driftCount: number;
  diff: DriftDiffEntry[];
  errorMessage: string | null;
  notified: boolean;
  createdAt: number;
}

/** `POST /api/drift/monitors/:id/reconcile`: what was written back to the blueprint's values. */
export interface DriftReconcileResult {
  applied: ApplyTargetResult[];
  errors: Array<{ target: string; error: string }>;
  run: DriftRunView;
}

// ---- Terraform export (`/api/zones/:zoneId/terraform`) -----------------------------------------

export const TERRAFORM_SECTIONS = ['dns', 'settings', 'bot_management', 'rulesets'] as const;
export type TerraformSection = (typeof TERRAFORM_SECTIONS)[number];

export interface TerraformExport {
  hcl: string;
  resourceCount: number;
  sections: TerraformSection[];
  generatedAt: number;
}
