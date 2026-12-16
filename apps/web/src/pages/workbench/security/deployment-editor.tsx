import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowCounterClockwiseIcon, FloppyDiskIcon, MagnifyingGlassIcon, RocketLaunchIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PanelError, SearchField, Section, SkeletonRows } from '../../../components/layout';
import { ActionBadge } from '../../../components/rules-ui';
import { ErrorNotice, Modal, Select, type SelectOption } from '../../../components/ui';
import { Segmented } from '../../../components/workbench-ui';
import {
  MANAGED_ACTIONS, OWASP_SCORE_RULE, OWASP_THRESHOLDS, managedRulesetKey, wafApi,
  type ManagedDeployment, type ManagedOverrides, type ManagedRule, type ManagedRulesetInfo, type OwaspSettings, type WafWriteResult,
} from '../../../lib/api-security';
import { ExpressionField } from '../rules/expression-field';
import { usesRegex } from '../rules/rule-model';
import {
  PARANOIA_TAG, actionLabel, effectiveRule, emptyOverrides, isOwasp, owaspOf, owaspSummary, sensitivityOf, setCategory, setRule, triOf,
  type Tri,
} from './managed-model';

/** Rules listed at once; a search narrows down the rest. */
const RULE_PAGE = 100;

function useOptions() {
  const { t } = useTranslation();
  const tri: SelectOption[] = [
    { value: 'default', label: t('waf_triDefault') }, { value: 'on', label: t('waf_triOn') }, { value: 'off', label: t('waf_triOff') },
  ];
  const actions: SelectOption[] = [{ value: '', label: t('waf_triDefault') }, ...MANAGED_ACTIONS.map((value) => ({ value, label: actionLabel(t, value) }))];
  return { tri, actions };
}

/**
 * Deploys a managed ruleset or changes its deployment: where it runs, and how it acts. OWASP is tuned by paranoia level,
 * sensitivity (the anomaly score threshold) and action; every ruleset takes overrides for the whole ruleset, for tags and
 * for single rules, with the rule winning over its tags and the tags over the ruleset, as Cloudflare applies them.
 */
export function DeploymentEditor({ zoneId, ruleset, deployment, regexAllowed, canWrite, onClose, onSaved }: {
  zoneId: string;
  ruleset: ManagedRulesetInfo;
  deployment: ManagedDeployment | null;
  regexAllowed: boolean;
  canWrite: boolean;
  onClose: () => void;
  onSaved: (result: WafWriteResult, deployed: boolean) => void;
}) {
  const { t } = useTranslation();
  const owaspRuleset = isOwasp(ruleset.id);
  // A ruleset the plan does not include, or one Cloudflare retired, can be looked at but not newly deployed.
  const readOnly = !canWrite || (!deployment && (!ruleset.available || ruleset.deprecated));
  const [enabled, setEnabled] = useState(deployment?.enabled ?? true);
  const [scope, setScope] = useState<'all' | 'custom'>(deployment && deployment.expression.trim() !== 'true' ? 'custom' : 'all');
  const [expression, setExpression] = useState(deployment && deployment.expression.trim() !== 'true' ? deployment.expression : '');
  const [overrides, setOverrides] = useState<ManagedOverrides>(() => deployment?.overrides ?? emptyOverrides());
  const [owasp, setOwasp] = useState<OwaspSettings>(() => owaspOf(deployment));
  const [attempted, setAttempted] = useState(false);
  const detail = useQuery({ queryKey: managedRulesetKey(zoneId, ruleset.id), queryFn: ({ signal }) => wafApi.ruleset(zoneId, ruleset.id, signal) });

  const input = { enabled, expression: scope === 'all' ? 'true' : expression.trim(), overrides, ...(owaspRuleset ? { owasp } : {}) };
  const [pristine] = useState(() => JSON.stringify(input));
  const dirty = JSON.stringify(input) !== pristine;
  const expressionError = scope === 'custom' && !expression.trim() ? t('waf_expressionRequired')
    : scope === 'custom' && !regexAllowed && usesRegex(expression) ? t('rul_regexNotAllowed') : null;

  const save = useMutation({
    mutationFn: () => wafApi.deploy(zoneId, ruleset.id, input),
    onSuccess: (result) => onSaved(result, !deployment),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (readOnly || expressionError || save.isPending) return;
    save.mutate();
  }

  const title = t(readOnly ? 'waf_viewTitle' : deployment ? 'waf_configureTitle' : 'waf_deployTitle', { name: ruleset.name });
  return <Modal size="full" title={title} description={t('waf_editorIntro')} busy={save.isPending} dirty={dirty} onClose={onClose}>
    <form className="grid gap-6" onSubmit={submit} noValidate>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="grid min-w-0 content-start gap-7">
          <Section title={t('waf_secDeployment')}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Segmented label={t('waf_scope')} value={scope} disabled={readOnly} onChange={setScope}
                options={[{ value: 'all', label: t('waf_scopeAll') }, { value: 'custom', label: t('waf_scopeCustom') }]} />
              <label className="inline-flex items-center gap-2 text-sm">
                <Switch aria-label={t('waf_enabled')} checked={enabled} disabled={readOnly} onCheckedChange={setEnabled} />
                {t('waf_enabled')}
              </label>
            </div>
            {scope === 'all'
              ? <p className="m-0 text-xs text-kumo-subtle">{t('waf_scopeAllHelp')}</p>
              : <ExpressionField zoneId={zoneId} value={expression} regexAllowed={regexAllowed} label={t('waf_scopeExpression')}
                error={attempted ? expressionError : null} onChange={setExpression} />}
          </Section>

          {owaspRuleset
            ? <OwaspSection settings={owasp} onChange={setOwasp} disabled={readOnly} />
            : <RulesetSection overrides={overrides} onChange={setOverrides} disabled={readOnly} />}

          {detail.isPending ? <SkeletonRows rows={6} columns={3} />
            : detail.isError ? <PanelError error={detail.error} retry={() => void detail.refetch()} />
              : <>
                <TagOverrides categories={detail.data.categories.filter((entry) => !owaspRuleset || !PARANOIA_TAG.test(entry.name))}
                  overrides={overrides} onChange={setOverrides} disabled={readOnly} actions={!owaspRuleset} />
                <RuleOverrides rules={detail.data.rules.filter((rule) => rule.id !== OWASP_SCORE_RULE)}
                  overrides={overrides} onChange={setOverrides} disabled={readOnly} actions={!owaspRuleset}
                  preview={owaspRuleset ? withParanoia(overrides, owasp.paranoiaLevel) : overrides} />
              </>}
        </div>

        <aside className="grid min-w-0 content-start gap-4 lg:sticky lg:top-0 lg:self-start">
          <Summary ruleset={ruleset} rules={detail.data?.rules ?? null} overrides={overrides} owasp={owaspRuleset ? owasp : null}
            enabled={enabled} scope={scope} />
        </aside>
      </div>

      <ErrorNotice error={save.error} />
      {attempted && expressionError && <p role="alert" className="m-0 text-xs text-kumo-danger">{t('rul_fixErrors')}</p>}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-hairline pt-4">
        {!readOnly && (overrides.categories.length > 0 || overrides.rules.length > 0 || overrides.action || overrides.enabled !== undefined)
          ? <Button type="button" variant="ghost" icon={ArrowCounterClockwiseIcon}
            onClick={() => { setOverrides(emptyOverrides()); if (owaspRuleset) setOwasp(owaspOf(null)); }}>{t('waf_resetOverrides')}</Button>
          : <span />}
        <div className="flex gap-2">
          <Button type="button" onClick={onClose} disabled={save.isPending}>{t(readOnly ? 'close' : 'cancel')}</Button>
          {!readOnly && <Button type="submit" variant="primary" icon={deployment ? FloppyDiskIcon : RocketLaunchIcon} loading={save.isPending}
            disabled={Boolean(deployment) && !dirty}>
            {t(deployment ? 'save' : 'waf_deploy')}
          </Button>}
        </div>
      </div>
    </form>
  </Modal>;
}

function OwaspSection({ settings, onChange, disabled }: { settings: OwaspSettings; onChange: (next: OwaspSettings) => void; disabled: boolean }) {
  const { t } = useTranslation();
  const sensitivity = sensitivityOf(settings.scoreThreshold);
  const thresholds: SelectOption[] = [
    ...(['high', 'medium', 'low'] as const).map((key) => ({ value: key, label: t('waf_sensOption_' + key, { value: OWASP_THRESHOLDS[key] }) })),
    ...(sensitivity === 'custom' ? [{ value: 'custom', label: t('waf_thresholdShort', { value: settings.scoreThreshold }) }] : []),
  ];
  return <Section title={t('waf_secOwasp')} description={t('waf_secOwaspHint')}>
    <div className="grid gap-4 sm:grid-cols-3">
      <Select label={t('waf_paranoia')} value={String(settings.paranoiaLevel)} disabled={disabled}
        description={t('waf_paranoiaHelp_' + settings.paranoiaLevel)}
        onChange={(value) => onChange({ ...settings, paranoiaLevel: Number(value) })}
        options={[1, 2, 3, 4].map((level) => ({ value: String(level), label: t('waf_plOption', { level }) }))} />
      <Select label={t('waf_sensitivity')} value={sensitivity} disabled={disabled} description={t('waf_sensitivityHelp')}
        onChange={(value) => value !== 'custom' && onChange({
          ...settings, scoreThreshold: value === 'medium' ? null : OWASP_THRESHOLDS[value as keyof typeof OWASP_THRESHOLDS],
        })}
        options={thresholds} />
      <Select label={t('waf_owaspAction')} value={settings.action ?? 'block'} disabled={disabled} description={t('waf_owaspActionHelp')}
        onChange={(value) => onChange({ ...settings, action: value === 'block' ? null : value })}
        options={MANAGED_ACTIONS.map((value) => ({ value, label: actionLabel(t, value) }))} />
    </div>
  </Section>;
}

function RulesetSection({ overrides, onChange, disabled }: { overrides: ManagedOverrides; onChange: (next: ManagedOverrides) => void; disabled: boolean }) {
  const { t } = useTranslation();
  const { tri, actions } = useOptions();
  return <Section title={t('waf_secRuleset')} description={t('waf_secRulesetHint')}>
    <div className="grid gap-4 sm:grid-cols-2">
      <Select label={t('waf_rulesetAction')} value={overrides.action ?? ''} disabled={disabled} options={actions}
        description={t('waf_rulesetActionHelp')}
        onChange={(value) => onChange({ ...overrides, action: value || undefined })} />
      <Select label={t('waf_rulesetStatus')} value={triOf(overrides.enabled)} disabled={disabled} options={tri}
        description={t('waf_rulesetStatusHelp')}
        onChange={(value) => onChange({ ...overrides, enabled: value === 'default' ? undefined : value === 'on' })} />
    </div>
  </Section>;
}

function TagOverrides({ categories, overrides, onChange, disabled, actions: withActions }: {
  categories: Array<{ name: string; count: number }>;
  overrides: ManagedOverrides;
  onChange: (next: ManagedOverrides) => void;
  disabled: boolean;
  actions: boolean;
}) {
  const { t } = useTranslation();
  const { tri, actions } = useOptions();
  const [filter, setFilter] = useState('');
  // Tags changed when the dialog opened come first; the order then stays put while editing.
  const [first] = useState(() => new Set(overrides.categories.map((entry) => entry.category)));
  const needle = filter.trim().toLowerCase();
  const shown = categories.filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
    .sort((a, b) => Number(first.has(b.name)) - Number(first.has(a.name)));
  const overridden = overrides.categories.filter((entry) => !PARANOIA_TAG.test(entry.category)).length;
  if (!categories.length) return null;
  return <Section title={t('waf_secTags')} description={t('waf_secTagsHint')}
    actions={overridden > 0 ? <Badge variant="info">{t('waf_overriddenCount', { count: overridden })}</Badge> : undefined}>
    {categories.length > 8 && <SearchField value={filter} onChange={setFilter} placeholder={t('waf_filterTags')} />}
    <div className="max-h-80 overflow-y-auto rounded-lg border border-kumo-hairline">
      {shown.length === 0 ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} />
        : <ul className="m-0 grid list-none p-0">
          <li aria-hidden className="sticky top-0 z-10 flex items-center gap-2 border-b border-kumo-hairline bg-kumo-base px-3 py-1.5 text-xs text-kumo-subtle">
            <span className="flex-1">{t('waf_colTag')}</span>
            <span className="w-20">{t('waf_colRules')}</span>
            <span className="w-32">{t('waf_colStatus')}</span>
            {withActions && <span className="w-44">{t('waf_colAction')}</span>}
          </li>
          {shown.map((entry) => {
            const current = overrides.categories.find((item) => item.category === entry.name);
            return <li key={entry.name} className={'flex flex-wrap items-center gap-2 border-b border-kumo-hairline px-3 py-2 last:border-b-0' + (current ? ' bg-kumo-elevated' : '')}>
              <span className="fh-mono min-w-0 flex-1 basis-40 truncate text-sm" title={entry.name}>{entry.name}</span>
              <span className="w-20 text-xs tabular-nums text-kumo-subtle">{t('waf_ruleCount', { count: entry.count })}</span>
              <Select size="sm" aria-label={t('waf_tagStatusOf', { tag: entry.name })} className="w-32" value={triOf(current?.enabled)} disabled={disabled}
                options={tri} onChange={(value) => onChange(setCategory(overrides, entry.name, { enabled: value as Tri }))} />
              {withActions && <Select size="sm" aria-label={t('waf_tagActionOf', { tag: entry.name })} className="w-44" value={current?.action ?? ''}
                disabled={disabled} options={actions} onChange={(value) => onChange(setCategory(overrides, entry.name, { action: value || null }))} />}
            </li>;
          })}
        </ul>}
    </div>
  </Section>;
}

function RuleOverrides({ rules, overrides, preview, onChange, disabled, actions: withActions }: {
  rules: ManagedRule[];
  overrides: ManagedOverrides;
  /** The overrides as they will apply (OWASP: with the paranoia level chosen above). */
  preview: ManagedOverrides;
  onChange: (next: ManagedOverrides) => void;
  disabled: boolean;
  actions: boolean;
}) {
  const { t } = useTranslation();
  const { tri, actions } = useOptions();
  const [filter, setFilter] = useState('');
  const [onlyOverridden, setOnlyOverridden] = useState(false);
  const [first] = useState(() => new Set(overrides.rules.map((entry) => entry.id)));
  const overriddenIds = new Set(overrides.rules.filter((entry) => entry.id !== OWASP_SCORE_RULE).map((entry) => entry.id));
  const needle = filter.trim().toLowerCase();
  const matching = rules.filter((rule) => (!onlyOverridden || overriddenIds.has(rule.id)) && (!needle
    || rule.description.toLowerCase().includes(needle) || rule.id.startsWith(needle) || rule.categories.some((tag) => tag.toLowerCase().includes(needle))))
    .sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id)));
  const shown = matching.slice(0, RULE_PAGE);

  return <Section title={t('waf_secRules')} description={t('waf_secRulesHint')}
    actions={overriddenIds.size > 0 ? <Badge variant="info">{t('waf_overriddenCount', { count: overriddenIds.size })}</Badge> : undefined}>
    <div className="flex flex-wrap items-center gap-3">
      <SearchField value={filter} onChange={setFilter} placeholder={t('waf_filterRules')} />
      <Checkbox label={t('waf_onlyOverridden')} checked={onlyOverridden} onCheckedChange={(value) => setOnlyOverridden(value === true)} />
    </div>
    <div className="max-h-[28rem] overflow-y-auto rounded-lg border border-kumo-hairline">
      {shown.length === 0
        ? <EmptyState compact icon={MagnifyingGlassIcon} title={t(onlyOverridden && !needle ? 'waf_noRuleOverrides' : 'noMatches')} />
        : <ul className="m-0 grid list-none p-0">
          <li aria-hidden className="sticky top-0 z-10 hidden items-center gap-2 border-b border-kumo-hairline bg-kumo-base px-3 py-1.5 text-xs text-kumo-subtle sm:flex">
            <span className="flex-1">{t('waf_colRule')}</span>
            <span className="w-32 text-right">{t('waf_colResult')}</span>
            <span className="w-28">{t('waf_colStatus')}</span>
            {withActions && <span className="w-44">{t('waf_colAction')}</span>}
          </li>
          {shown.map((rule) => {
            const own = overrides.rules.find((entry) => entry.id === rule.id);
            const result = effectiveRule(rule, preview);
            return <li key={rule.id} className={'grid gap-2 border-b border-kumo-hairline px-3 py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center' + (own ? ' bg-kumo-elevated' : '')}>
              <div className="grid min-w-0 gap-1">
                <span className="truncate text-sm" title={rule.description}>{rule.description || rule.id}</span>
                <span className="flex flex-wrap items-center gap-1.5 text-xs text-kumo-subtle">
                  <span className="fh-mono">{rule.id.slice(0, 8)}</span>
                  {rule.categories.slice(0, 4).map((tag) => <Badge key={tag} variant="outline">{tag}</Badge>)}
                  {rule.categories.length > 4 && <span>+{rule.categories.length - 4}</span>}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex w-32 items-center justify-end gap-1.5" title={t('waf_source_' + result.source)}>
                  {!result.enabled ? <Badge variant="neutral">{t('waf_triOff')}</Badge>
                    : withActions ? <ActionBadge action={result.action} label={actionLabel(t, result.action)} />
                      : <Badge variant="success">{t('waf_triOn')}</Badge>}
                  {result.source !== 'default' && result.source !== 'rule' && <span className="text-[0.7rem] text-kumo-subtle">{t('waf_via_' + result.source)}</span>}
                </span>
                <Select size="sm" aria-label={t('waf_ruleStatusOf', { rule: rule.description || rule.id })} className="w-28" value={triOf(own?.enabled)}
                  disabled={disabled} options={tri} onChange={(value) => onChange(setRule(overrides, rule.id, { enabled: value as Tri }))} />
                {withActions && <Select size="sm" aria-label={t('waf_ruleActionOf', { rule: rule.description || rule.id })} className="w-44"
                  value={own?.action ?? ''} disabled={disabled} options={actions}
                  onChange={(value) => onChange(setRule(overrides, rule.id, { action: value || null }))} />}
              </div>
            </li>;
          })}
        </ul>}
    </div>
    {matching.length > RULE_PAGE && <p className="m-0 text-xs text-kumo-subtle">{t('waf_rulesTruncated', { shown: RULE_PAGE, total: matching.length })}</p>}
  </Section>;
}

/** What the deployment will do, counted over the ruleset's rules. */
function Summary({ ruleset, rules, overrides, owasp, enabled, scope }: {
  ruleset: ManagedRulesetInfo;
  rules: ManagedRule[] | null;
  overrides: ManagedOverrides;
  owasp: OwaspSettings | null;
  enabled: boolean;
  scope: 'all' | 'custom';
}) {
  const { t } = useTranslation();
  const counts = useMemo(() => {
    if (!rules) return null;
    const byAction = new Map<string, number>();
    let off = 0;
    for (const rule of rules) {
      if (rule.id === OWASP_SCORE_RULE) continue;
      // OWASP rules above the paranoia level are switched off by their tag.
      const result = effectiveRule(rule, owasp ? withParanoia(overrides, owasp.paranoiaLevel) : overrides);
      if (!result.enabled) off++;
      else byAction.set(owasp ? 'score' : result.action, (byAction.get(owasp ? 'score' : result.action) ?? 0) + 1);
    }
    return { off, byAction: [...byAction].sort((a, b) => b[1] - a[1]) };
  }, [rules, overrides, owasp]);

  return <Section title={t('waf_summary')}>
    <div className="grid gap-3 rounded-lg border border-kumo-hairline p-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="truncate text-sm font-medium" title={ruleset.name}>{ruleset.name}</span>
        <Badge variant={enabled ? 'success' : 'neutral'}>{t(enabled ? 'enabled' : 'disabled')}</Badge>
      </div>
      <p className="m-0 text-xs text-kumo-subtle">{t(scope === 'all' ? 'waf_scopeAllShort' : 'waf_scopeCustomShort')}</p>
      {owasp && <p className="m-0 text-sm">{owaspSummary(t, owasp)}</p>}
      {counts ? <ul className="m-0 grid list-none gap-1.5 p-0 text-sm">
        {counts.byAction.map(([action, count]) => <li key={action} className="flex items-center justify-between gap-2">
          {action === 'score' ? <Badge variant="success">{t('waf_scoring')}</Badge> : <ActionBadge action={action} label={actionLabel(t, action)} />}
          <span className="tabular-nums text-kumo-subtle">{t('waf_ruleCount', { count })}</span>
        </li>)}
        {counts.off > 0 && <li className="flex items-center justify-between gap-2">
          <Badge variant="neutral">{t('waf_triOff')}</Badge>
          <span className="tabular-nums text-kumo-subtle">{t('waf_ruleCount', { count: counts.off })}</span>
        </li>}
      </ul> : <SkeletonRows rows={3} columns={2} />}
      {owasp && <p className="m-0 text-xs text-kumo-subtle">{t('waf_owaspScoreNote')}</p>}
    </div>
    {!enabled && <Banner variant="alert" size="sm" description={t('waf_disabledNote')} />}
  </Section>;
}

/** The paranoia tags as the server sets them for a level (levels above it off). */
function withParanoia(overrides: ManagedOverrides, level: number): ManagedOverrides {
  const categories = overrides.categories.filter((entry) => !PARANOIA_TAG.test(entry.category));
  for (let next = level + 1; next <= 4; next++) categories.push({ category: `paranoia-level-${next}`, enabled: false });
  return { ...overrides, categories };
}
