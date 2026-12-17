import { z } from 'zod';
import type { ZoneRef } from './core-api';
import type { PlanTier } from './zone-settings';

/**
 * Power Tweaks (`/api/zones/:zoneId/tweaks`) and blueprints (`/api/blueprints`): curated zone settings checked against
 * a recommendation, and named sets of targets rolled out to many zones as a bulk job.
 */

/** Plan Matrix badge: whether the zone's plan can change a target. */
export type TweakAvailability = 'available' | 'api_only' | 'pro_required' | 'enterprise_required';
export type TweakValue = string | boolean;

export interface TweakAudit {
  id: string;
  title: string;
  description: string;
  category: string;
  api: string;
  availability: TweakAvailability;
  current: unknown;
  recommended: TweakValue | null;
  compliant: boolean | null;
  purgeRecommended: boolean;
  error?: string;
}

export interface TweaksResponse {
  zone: ZoneRef;
  tweaks: TweakAudit[];
  summary: { total: number; compliant: number; actionable: number };
}

export const ApplyTweakSchema = z.object({
  value: z.union([z.string(), z.boolean()]).optional(),
  /** Apply even when the Plan Matrix says the plan lacks the feature. */
  force: z.boolean().optional(),
});
export type ApplyTweakInput = z.input<typeof ApplyTweakSchema>;

/** One target written to a zone (a tweak, a blueprint item, a drift reconcile). */
export interface ApplyTargetResult {
  target: string;
  changed: boolean;
  before: unknown;
  after: unknown;
  snapshotId: string | null;
  purgeRecommended: boolean;
  /** Raw request body sent to Cloudflare (null when nothing was written). */
  request: unknown;
}

export interface ApplyTweakResult extends ApplyTargetResult {
  tweak: string;
  api: string;
  purgeHint: string | null;
}

// ---- Blueprints -------------------------------------------------------------------------------

const BlueprintItemSchema = z.object({
  target: z.string().trim().min(1).max(100),
  value: z.union([z.string(), z.boolean(), z.number(), z.record(z.string(), z.unknown())]),
});

export const CreateBlueprintSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().max(500).optional(),
  items: z.array(BlueprintItemSchema).min(1).max(50),
});
export type BlueprintInput = z.input<typeof CreateBlueprintSchema>;
export type BlueprintValue = z.output<typeof BlueprintItemSchema>['value'];

export interface Blueprint {
  id: string;
  name: string;
  description: string;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  items: Array<{ target: string; value: BlueprintValue; title: string; api: string | null }>;
}

/** A Power Tweak a blueprint can target (raw zone settings come from `ZONE_SETTINGS`). */
export interface BlueprintTweakTarget {
  id: string;
  title: string;
  description: string;
  category: string;
  api: string;
  values: TweakValue[] | 'any';
  recommended: TweakValue | null;
  plans: Record<PlanTier, TweakAvailability>;
}

export interface BlueprintDryRunItem {
  target: string;
  title: string;
  api: string;
  availability: TweakAvailability;
  before: unknown;
  after: unknown;
  action: 'change' | 'unchanged' | 'skip' | 'error';
  reason?: string;
}

export interface BlueprintZoneDryRun {
  cfZoneId: string;
  zoneName: string;
  cfAccountId: string;
  plan: PlanTier;
  items: BlueprintDryRunItem[];
  changes: number;
}

export interface BlueprintDryRun {
  dryRun: true;
  blueprint: { id: string; name: string };
  zones: Array<BlueprintZoneDryRun | { cfZoneId: string; error: string }>;
  summary: { zones: number; accounts: number; changes: number; errors: number };
}

/** `POST /api/blueprints/:id/apply` without `?wait=true`: the bulk job started. */
export interface BlueprintApplyQueued {
  jobId: string;
  status: 'queued';
}
