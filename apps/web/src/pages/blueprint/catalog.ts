import {
  ZONE_SETTINGS, ZONE_SETTING_CATEGORIES, findZoneSetting, zoneSettingValueError,
  type PlanTier, type ZoneSettingCategory, type ZoneSettingDef, type ZoneSettingValueSpec,
} from '@flarehub/shared';
import type { TFunction } from 'i18next';
import type { BlueprintTweakTarget, BlueprintValue } from '../../lib/api';

/** Value shape of a catalogue entry: a zone-setting spec, or the fixed choices of a Power Tweak. */
export type ValueSpec = ZoneSettingValueSpec | { kind: 'choice'; options: ReadonlyArray<string | boolean> };
export type CatalogGroup = 'tweaks' | ZoneSettingCategory;

export interface CatalogEntry {
  /** Blueprint target: a Power Tweak id or `setting:<id>`. */
  target: string;
  group: CatalogGroup;
  /** Tweak id or zone-setting id, used for labels. */
  id: string;
  isTweak: boolean;
  spec: ValueSpec;
  minPlan: PlanTier;
  apiOnly: boolean;
  defaultValue: BlueprintValue;
  setting?: ZoneSettingDef;
}

export const CATALOG_GROUPS: readonly CatalogGroup[] = ['tweaks', ...ZONE_SETTING_CATEGORIES];

function defaultFor(spec: ZoneSettingValueSpec): BlueprintValue {
  switch (spec.kind) {
    case 'toggle': return 'on';
    case 'enum': return spec.options[0]!;
    case 'integer': return spec.presets?.[0] ?? spec.min;
    case 'string': return '';
    case 'json': return spec.example as BlueprintValue;
  }
}

export function settingEntry(setting: ZoneSettingDef, target = 'setting:' + setting.id): CatalogEntry {
  return {
    target, group: setting.category, id: setting.id, isTweak: false, spec: setting.value, minPlan: setting.minPlan,
    apiOnly: false, defaultValue: defaultFor(setting.value), setting,
  };
}

function tweakEntry(tweak: BlueprintTweakTarget): CatalogEntry {
  const options = tweak.values === 'any' ? [] : tweak.values;
  const free = tweak.plans.free;
  return {
    target: tweak.id, group: 'tweaks', id: tweak.id, isTweak: true,
    spec: options.length ? { kind: 'choice', options } : { kind: 'string' },
    minPlan: free === 'enterprise_required' ? 'enterprise' : free === 'pro_required' ? 'pro' : 'free',
    apiOnly: free === 'api_only',
    defaultValue: tweak.recommended ?? options[0] ?? '',
  };
}

/**
 * Power Tweaks that only flip a plain zone setting (http3, brotli …) are listed once, as the zone setting;
 * the tweak group keeps the switches the dashboard hides (bot JS, ECH, Tiered Cache, leaked credentials).
 */
export function buildCatalog(tweaks: BlueprintTweakTarget[]): CatalogEntry[] {
  const settingIds = new Set(ZONE_SETTINGS.map((setting) => setting.id));
  return [
    ...tweaks.filter((tweak) => !settingIds.has(tweak.id)).map(tweakEntry),
    ...ZONE_SETTINGS.map((setting) => settingEntry(setting)),
  ];
}

/** Catalogue entry for a stored target (also resolves legacy tweak ids that alias a zone setting). */
export function resolveEntry(target: string, catalog: CatalogEntry[]): CatalogEntry | undefined {
  const found = catalog.find((entry) => entry.target === target);
  if (found) return found;
  const setting = findZoneSetting(target.startsWith('setting:') ? target.slice(8) : target);
  return setting ? settingEntry(setting, target) : undefined;
}

export function entryLabel(entry: CatalogEntry | undefined, target: string, t: TFunction): string {
  if (!entry) return target;
  return t((entry.isTweak ? 'tweak_' : 'zs_') + entry.id, { defaultValue: entry.id });
}

export function entryDescription(entry: CatalogEntry, t: TFunction): string {
  return t((entry.isTweak ? 'tweakDesc_' : 'zsd_') + entry.id, { defaultValue: '' });
}

/** Client-side check mirroring the server's validation; `null` when the value is acceptable. */
export function entryValueError(entry: CatalogEntry | undefined, value: BlueprintValue): string | null {
  if (!entry) return null;
  if (entry.setting) return zoneSettingValueError(entry.setting, value);
  if (entry.spec.kind === 'choice') return entry.spec.options.some((option) => option === value) ? null : 'invalid';
  return null;
}

const DURATION_SETTINGS = new Set(['challenge_ttl', 'browser_cache_ttl', 'edge_cache_ttl', 'proxy_read_timeout']);

export function formatDuration(seconds: number, t: TFunction): string {
  const units: Array<[number, string]> = [[31536000, 'years'], [86400, 'days'], [3600, 'hours'], [60, 'minutes']];
  for (const [size, unit] of units) {
    if (seconds >= size && seconds % size === 0) return t('bp_dur_' + unit, { count: seconds / size });
  }
  return t('bp_dur_seconds', { count: seconds });
}

/** Human label of one option / value of a setting. */
export function optionLabel(id: string, value: unknown, t: TFunction, exists: (key: string) => boolean): string {
  const key = `bpv_${id}_${String(value)}`;
  if (exists(key)) return t(key);
  if (value === 'on') return t('bp_on');
  if (value === 'off') return t('bp_off');
  if (typeof value === 'boolean') return t(value ? 'bp_true' : 'bp_false');
  if (id === 'min_tls_version') return `TLS ${String(value)}`;
  if (id === 'origin_max_http_version') return value === '2' ? 'HTTP/2' : 'HTTP/1.1';
  if (DURATION_SETTINGS.has(id) && typeof value === 'number') {
    return value === 0 && id === 'browser_cache_ttl' ? t('bp_respectHeaders') : formatDuration(value, t);
  }
  if (id === 'max_upload') return `${String(value)} MB`;
  return String(value);
}

/** One-line summary of a stored value for tables. */
export function valueSummary(entry: CatalogEntry | undefined, value: unknown, t: TFunction, exists: (key: string) => boolean): string {
  if (entry?.id === 'security_header' && value && typeof value === 'object') {
    const hsts = (value as { strict_transport_security?: { enabled?: boolean; max_age?: number } }).strict_transport_security;
    if (!hsts?.enabled) return t('bp_off');
    return `${t('bp_on')} · ${formatDuration(hsts.max_age ?? 0, t)}`;
  }
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return optionLabel(entry?.id ?? '', value, t, exists);
}
