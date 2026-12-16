import type { TFunction } from 'i18next';
import {
  OWASP_DEFAULT_THRESHOLD, OWASP_ID, OWASP_SCORE_RULE, OWASP_THRESHOLDS,
  type CategoryOverride, type ManagedDeployment, type ManagedOverrides, type ManagedRule, type ManagedRulesetInfo,
  type OwaspSettings, type RuleOverride, type SkipTarget,
} from '../../../lib/api-security';

/** An override's on/off state: Cloudflare's default, or forced on or off. */
export type Tri = 'default' | 'on' | 'off';
export const triOf = (enabled: boolean | undefined): Tri => (enabled === undefined ? 'default' : enabled ? 'on' : 'off');
const enabledOf = (tri: Tri) => (tri === 'default' ? undefined : tri === 'on');

export const PARANOIA_TAG = /^paranoia-level-[1-4]$/;
export const isOwasp = (rulesetId: string) => rulesetId === OWASP_ID;

export const emptyOverrides = (): ManagedOverrides => ({ categories: [], rules: [] });

/** Overrides with one tag's override changed; an override left with nothing to change is dropped. */
export function setCategory(overrides: ManagedOverrides, category: string, patch: { action?: string | null; enabled?: Tri }): ManagedOverrides {
  const current = overrides.categories.find((entry) => entry.category === category) ?? { category };
  const next: CategoryOverride = { category };
  const action = patch.action === undefined ? current.action : patch.action ?? undefined;
  const enabled = patch.enabled === undefined ? current.enabled : enabledOf(patch.enabled);
  if (action) next.action = action;
  if (enabled !== undefined) next.enabled = enabled;
  const others = overrides.categories.filter((entry) => entry.category !== category);
  const keep = next.action !== undefined || next.enabled !== undefined;
  // Keep its place in the list: with several matching tags, the later override wins.
  const index = overrides.categories.findIndex((entry) => entry.category === category);
  const categories = !keep ? others : index < 0 ? [...others, next] : overrides.categories.map((entry) => entry.category === category ? next : entry);
  return { ...overrides, categories };
}

/** Overrides with one rule's override changed; extra fields (a score threshold) are kept. */
export function setRule(overrides: ManagedOverrides, id: string, patch: { action?: string | null; enabled?: Tri }): ManagedOverrides {
  const current = overrides.rules.find((entry) => entry.id === id) ?? { id };
  const { action: _action, enabled: _enabled, ...rest } = current;
  const next: RuleOverride = { ...rest };
  const action = patch.action === undefined ? current.action : patch.action ?? undefined;
  const enabled = patch.enabled === undefined ? current.enabled : enabledOf(patch.enabled);
  if (action) next.action = action;
  if (enabled !== undefined) next.enabled = enabled;
  const keep = Object.keys(next).length > 1;
  const index = overrides.rules.findIndex((entry) => entry.id === id);
  const rules = !keep ? overrides.rules.filter((entry) => entry.id !== id)
    : index < 0 ? [...overrides.rules, next] : overrides.rules.map((entry) => entry.id === id ? next : entry);
  return { ...overrides, rules };
}

export interface Effective {
  enabled: boolean;
  action: string;
  /** Where the outcome comes from: the rule itself, one of its tags, the whole ruleset, or Cloudflare's default. */
  source: 'rule' | 'tag' | 'ruleset' | 'default';
}

/** What a rule does with the overrides applied: rule overrides beat tag overrides, which beat the ruleset's. */
export function effectiveRule(rule: ManagedRule, overrides: ManagedOverrides): Effective {
  let enabled: boolean | undefined;
  let action: string | undefined;
  let source: Effective['source'] = 'default';
  if (overrides.enabled !== undefined) { enabled = overrides.enabled; source = 'ruleset'; }
  if (overrides.action) { action = overrides.action; source = 'ruleset'; }
  for (const entry of overrides.categories) {
    if (!rule.categories.includes(entry.category)) continue;
    if (entry.enabled !== undefined) { enabled = entry.enabled; source = 'tag'; }
    if (entry.action) { action = entry.action; source = 'tag'; }
  }
  const own = overrides.rules.find((entry) => entry.id === rule.id);
  if (own?.enabled !== undefined) { enabled = own.enabled; source = 'rule'; }
  if (own?.action) { action = own.action; source = 'rule'; }
  return { enabled: enabled ?? rule.enabled, action: action ?? rule.action, source };
}

export function owaspOf(deployment: Pick<ManagedDeployment, 'owasp'> | null): OwaspSettings {
  return deployment?.owasp ?? { paranoiaLevel: 1, scoreThreshold: null, action: null };
}

export type Sensitivity = keyof typeof OWASP_THRESHOLDS | 'custom';
export function sensitivityOf(threshold: number | null): Sensitivity {
  const value = threshold ?? OWASP_DEFAULT_THRESHOLD;
  return (Object.entries(OWASP_THRESHOLDS).find(([, limit]) => limit === value)?.[0] as Sensitivity | undefined) ?? 'custom';
}

export const actionLabel = (t: TFunction, action: string | null | undefined) =>
  action ? t('rul_act_' + action, { defaultValue: action }) : t('waf_defaultAction');

export function owaspSummary(t: TFunction, settings: OwaspSettings) {
  const sensitivity = sensitivityOf(settings.scoreThreshold);
  return [
    t('waf_plShort', { level: settings.paranoiaLevel }),
    sensitivity === 'custom' ? t('waf_thresholdShort', { value: settings.scoreThreshold }) : t('waf_sens_' + sensitivity),
    actionLabel(t, settings.action ?? 'block'),
  ].join(' · ');
}

/** One line about what a deployment changes from Cloudflare's defaults. */
export function overridesSummary(t: TFunction, deployment: ManagedDeployment) {
  if (deployment.owasp) {
    const extraTags = deployment.overrides.categories.filter((entry) => !PARANOIA_TAG.test(entry.category)).length;
    const extraRules = deployment.overrides.rules.filter((entry) => entry.id !== OWASP_SCORE_RULE).length;
    return [owaspSummary(t, deployment.owasp),
      extraTags && t('waf_sumTags', { count: extraTags }), extraRules && t('waf_sumRules', { count: extraRules })].filter(Boolean).join(' · ');
  }
  const { action, enabled, categories, rules } = deployment.overrides;
  const parts = [
    action && t('waf_sumAction', { action: actionLabel(t, action) }),
    enabled !== undefined && t(enabled ? 'waf_sumAllOn' : 'waf_sumAllOff'),
    categories.length && t('waf_sumTags', { count: categories.length }),
    rules.length && t('waf_sumRules', { count: rules.length }),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('waf_sumDefaults');
}

/** Name of a managed ruleset, by what FlareHub knows of it. */
export function rulesetName(rulesets: ManagedRulesetInfo[], id: string) {
  return rulesets.find((ruleset) => ruleset.id === id)?.name ?? id;
}

export function skipSummary(t: TFunction, skip: SkipTarget | null, rulesets: ManagedRulesetInfo[]) {
  if (!skip) return t('waf_skipUnknown');
  switch (skip.kind) {
    case 'all': return t('waf_skipAllSummary');
    case 'rulesets': return t('waf_skipRulesetsSummary', { names: skip.rulesetIds.map((id) => rulesetName(rulesets, id)).join(', ') });
    case 'rules': {
      const entries = Object.entries(skip.rules);
      const count = entries.reduce((sum, [, ids]) => sum + ids.length, 0);
      return t('waf_skipRulesSummary', { count, names: entries.map(([id]) => rulesetName(rulesets, id)).join(', ') });
    }
  }
}

/** Deployments first in the order they run, then what can still be deployed, then what the plan does not include. */
export function orderedRulesets(rulesets: ManagedRulesetInfo[], deployments: ManagedDeployment[]) {
  const deployed = new Map(deployments.map((deployment) => [deployment.rulesetId, deployment]));
  const rank = (ruleset: ManagedRulesetInfo) => {
    const deployment = deployed.get(ruleset.id);
    if (deployment) return deployment.position;
    return 1000 + (ruleset.available ? 0 : 100) + (ruleset.deprecated ? 50 : 0);
  };
  return [...rulesets].sort((a, b) => rank(a) - rank(b));
}
