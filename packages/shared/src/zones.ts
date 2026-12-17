import { z } from 'zod';
import type { OnOff, ZoneRef } from './core-api';
import type { ApplyTargetResult } from './tweaks';
import type { PlanTier } from './zone-settings';

/**
 * A zone itself: its lifecycle (`/api/accounts/:accountId/zones`, `/api/zones/:zoneId`, `/details`), its settings
 * (`/settings`) and its basic cache settings (`/cache/settings`). The SSL and cache writes answer per field.
 */

/** One field of an SSL or cache settings write; a field Cloudflare refused carries its error. */
export interface ZoneFieldResult {
  field: string;
  ok: boolean;
  changed?: boolean;
  snapshotId?: string | null;
  before?: unknown;
  after?: unknown;
  error?: string;
}

// ---- Lifecycle --------------------------------------------------------------------------------

const ZONE_NAME = /^(?=.{1,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i;

export const ZONE_TYPES = ['full', 'partial', 'secondary'] as const;
export type ZoneType = (typeof ZONE_TYPES)[number];

export const CreateZoneSchema = z.object({
  name: z.string().trim().toLowerCase().regex(ZONE_NAME, 'Enter a domain name such as example.com'),
  type: z.enum(ZONE_TYPES).default('full'),
});
export type CreateZoneInput = z.input<typeof CreateZoneSchema>;

export const EditZoneSchema = z.object({ paused: z.boolean() });

/** Live zone details from Cloudflare (name servers, activation, plan). */
export interface ZoneDetails {
  cfZoneId: string;
  name: string;
  status: string;
  paused: boolean;
  type: string;
  nameServers: string[];
  originalNameServers: string[];
  originalRegistrar: string | null;
  originalDnsHost: string | null;
  activatedOn: string | null;
  createdOn: string | null;
  developmentMode: number;
  verificationKey: string | null;
  plan: { id: string | null; name: string | null };
  account: { id: string | null; name: string | null };
}

// ---- Zone settings (`/api/zones/:zoneId/settings`) ------------------------------------------------

export const ZoneSettingPatchSchema = z.object({
  value: z.union([z.string(), z.boolean(), z.number(), z.record(z.string(), z.unknown())]),
  /** Apply even when the catalogue says the zone's plan lacks the setting. */
  force: z.boolean().optional(),
});
export type ZoneSettingPatch = z.input<typeof ZoneSettingPatchSchema>;

export interface ZoneSettingState {
  id: string;
  value: unknown;
  available: boolean;
  error?: string;
}

export interface ZoneSettingsList {
  plan: PlanTier;
  settings: ZoneSettingState[];
}

/** The same answer as a Power Tweak or blueprint target write. */
export type ZoneSettingApplyResult = ApplyTargetResult;

// ---- Cache settings (`/api/zones/:zoneId/cache/settings`) -----------------------------------------

const OnOffSchema = z.enum(['on', 'off']);

export const CacheSettingsPatchSchema = z
  .object({
    developmentMode: OnOffSchema.optional(),
    browserCacheTtl: z.number().int().min(0).max(31536000).optional(),
    tieredCache: OnOffSchema.optional(),
    smartTieredCache: OnOffSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type CacheSettingsPatch = z.input<typeof CacheSettingsPatchSchema>;

export interface CacheSettings {
  zone: ZoneRef;
  developmentMode: { value: OnOff | null; timeRemaining: number };
  browserCacheTtl: number | null;
  cacheLevel: string | null;
  tieredCache: OnOff | string;
  smartTieredCache: OnOff | string | null;
}
