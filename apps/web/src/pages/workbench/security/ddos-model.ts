import type { TFunction } from 'i18next';
import type { DdosAction, DdosLevels, DdosOverrides, DdosSensitivity, ManagedRule } from '../../../lib/api-security';
import { actionLabel } from './managed-model';

export const emptyDdosOverrides = (): DdosOverrides => ({ categories: [], rules: [] });
export const isAllRequests = (expression: string) => expression.trim() === 'true';

/** `undefined` follows the level above it; Cloudflare's own default is high. */
export const sensitivityLabel = (t: TFunction, level: DdosSensitivity | undefined) => t('ddos_sens_' + (level ?? 'default'));
export const ddosActionLabel = (t: TFunction, action: string | undefined) =>
  action === 'ddos_dynamic' ? t('ddos_actDynamic') : actionLabel(t, action);

/** `null` clears a level, `undefined` keeps it. */
export interface LevelPatch {
  action?: DdosAction | null;
  sensitivity_level?: DdosSensitivity | null;
}

function merge<T extends DdosLevels>(current: T, patch: LevelPatch): T {
  const next = { ...current };
  if (patch.action !== undefined) {
    if (patch.action) next.action = patch.action;
    else delete next.action;
  }
  if (patch.sensitivity_level !== undefined) {
    if (patch.sensitivity_level) next.sensitivity_level = patch.sensitivity_level;
    else delete next.sensitivity_level;
  }
  return next;
}

const changesSomething = (entry: DdosLevels) => Boolean(entry.action || entry.sensitivity_level);

/** Entries keep their place in the list; one left with nothing to change is dropped. */
function upsert<T extends DdosLevels>(entries: T[], index: number, fresh: T, patch: LevelPatch): T[] {
  const next = merge(index >= 0 ? entries[index]! : fresh, patch);
  if (!changesSomething(next)) return entries.filter((_, i) => i !== index);
  return index < 0 ? [...entries, next] : entries.map((entry, i) => (i === index ? next : entry));
}

export function setDdosCategory(overrides: DdosOverrides, category: string, patch: LevelPatch): DdosOverrides {
  const index = overrides.categories.findIndex((entry) => entry.category === category);
  return { ...overrides, categories: upsert(overrides.categories, index, { category }, patch) };
}

export function setDdosRule(overrides: DdosOverrides, id: string, patch: LevelPatch): DdosOverrides {
  const index = overrides.rules.findIndex((entry) => entry.id === id);
  return { ...overrides, rules: upsert(overrides.rules, index, { id }, patch) };
}

export type LevelSource = 'default' | 'ruleset' | 'tag' | 'rule';

export interface DdosEffective {
  sensitivity: DdosSensitivity;
  sensitivitySource: LevelSource;
  action: string;
  actionSource: LevelSource;
}

/** How a rule will act: its own override wins over its tags', a tag's over the whole ruleset's. */
export function effectiveDdosRule(rule: ManagedRule, overrides: DdosOverrides): DdosEffective {
  const result: DdosEffective = { sensitivity: 'default', sensitivitySource: 'default', action: rule.action, actionSource: 'default' };
  const apply = (levels: DdosLevels | undefined, source: LevelSource) => {
    if (levels?.sensitivity_level) Object.assign(result, { sensitivity: levels.sensitivity_level, sensitivitySource: source });
    if (levels?.action) Object.assign(result, { action: levels.action, actionSource: source });
  };
  apply(overrides, 'ruleset');
  for (const entry of overrides.categories) if (rule.categories.includes(entry.category)) apply(entry, 'tag');
  apply(overrides.rules.find((entry) => entry.id === rule.id), 'rule');
  return result;
}

/** One line about what an override changes from Cloudflare's defaults. */
export function ddosSummary(t: TFunction, overrides: DdosOverrides): string {
  const parts = [
    overrides.sensitivity_level && t('ddos_sumSensitivity', { level: sensitivityLabel(t, overrides.sensitivity_level) }),
    overrides.action && t('ddos_sumAction', { action: ddosActionLabel(t, overrides.action) }),
    overrides.categories.length > 0 && t('waf_sumTags', { count: overrides.categories.length }),
    overrides.rules.length > 0 && t('waf_sumRules', { count: overrides.rules.length }),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('waf_sumDefaults');
}

/** Whether the override uses the Log action anywhere (Enterprise with Advanced DDoS Protection only). */
export const usesLog = (overrides: DdosOverrides) =>
  [overrides, ...overrides.categories, ...overrides.rules].some((entry) => entry.action === 'log');
