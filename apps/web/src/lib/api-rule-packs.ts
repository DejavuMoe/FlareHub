/**
 * Rule packs API client (/api/rule-packs, /api/zones/:zoneId/rule-packs): built-in and imported bundles of settings,
 * Power Tweaks and ruleset rules, previewed and applied per zone or rolled out to many zones as a bulk job.
 */
import type {
  ImportRulePackInput, RulePack, RulePackApplyResult, RulePackDetail, RulePackPreview, RulePackPreviewItem,
  RulePackRemoveResult, RulePackSummary,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { RulePack, RulePackApplyResult, RulePackDetail, RulePackPreview, RulePackPreviewItem, RulePackSummary };

const base = '/rule-packs';
const zoneBase = (zoneId: string, packId: string) => endpoint(endpoint('/zones', zoneId) + '/rule-packs', packId);

export const rulePackKeys = {
  list: ['rule-packs'] as const,
  detail: (packId: string) => ['rule-packs', packId] as const,
  preview: (zoneId: string, packId: string) => ['zone', zoneId, 'rule-packs', packId] as const,
};

export interface RulePackZoneDryRun {
  cfZoneId: string;
  zoneName: string;
  plan: string;
  changes: number;
  unchanged: number;
  blocked: number;
  items: Array<Pick<RulePackPreviewItem, 'id' | 'title' | 'status' | 'reason' | 'blockedBy'>>;
}

export interface RulePackDryRun {
  pack: { id: string; name: string; version: string };
  zones: Array<RulePackZoneDryRun | { cfZoneId: string; error: string }>;
}

export const rulePacksApi = {
  list: (signal?: AbortSignal) => api<{ packs: RulePackSummary[] }>(base, { signal }),
  get: (packId: string, signal?: AbortSignal) => api<{ pack: RulePackDetail }>(endpoint(base, packId), { signal }),
  import: (input: ImportRulePackInput) =>
    api<{ pack: RulePackDetail; replaced: string | null }>(base, { method: 'POST', body: input }),
  remove: (packId: string) => api<void>(endpoint(base, packId), { method: 'DELETE' }),
  preview: (zoneId: string, packId: string, signal?: AbortSignal) =>
    api<RulePackPreview>(zoneBase(zoneId, packId) + '/preview', { signal }),
  apply: (zoneId: string, packId: string, items: string[]) =>
    api<RulePackApplyResult>(zoneBase(zoneId, packId) + '/apply', { method: 'POST', body: { items } }),
  removeRules: (zoneId: string, packId: string, items?: string[]) =>
    api<RulePackRemoveResult>(zoneBase(zoneId, packId) + '/rules', { method: 'DELETE', body: items ? { items } : {} }),
  dryRun: (packId: string, zoneIds: string[], items: string[]) =>
    api<RulePackDryRun>(endpoint(base, packId) + '/dry-run', { method: 'POST', body: { zoneIds, items } }),
  rollOut: (packId: string, zoneIds: string[], items: string[]) =>
    api<{ jobId: string; status: 'queued' }>(endpoint(base, packId) + '/apply', { method: 'POST', body: { zoneIds, items } }),
};

/** The pack as a file: the same JSON an import takes. */
export function packFile(pack: RulePack): string {
  return JSON.stringify(pack, null, 2) + '\n';
}
