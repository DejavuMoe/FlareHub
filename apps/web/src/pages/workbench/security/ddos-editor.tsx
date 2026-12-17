import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowCounterClockwiseIcon, FloppyDiskIcon, MagnifyingGlassIcon, PlusIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ClampedCode, EmptyState, PanelError, SearchField, Section, SkeletonRows } from '../../../components/layout';
import { ActionBadge } from '../../../components/rules-ui';
import { ErrorNotice, Modal, Select, type SelectOption } from '../../../components/ui';
import { Segmented } from '../../../components/workbench-ui';
import {
  DDOS_ACTIONS, DDOS_SENSITIVITIES, ddosApi, ddosRulesKey,
  type DdosAction, type DdosOverride, type DdosOverrides, type DdosOverview, type DdosSensitivity, type DdosWriteResult, type ManagedRule,
} from '../../../lib/api-security';
import { ExpressionField } from '../rules/expression-field';
import { usesRegex } from '../rules/rule-model';
import {
  ddosActionLabel, effectiveDdosRule, emptyDdosOverrides, isAllRequests, sensitivityLabel, setDdosCategory, setDdosRule, usesLog,
  type LevelPatch,
} from './ddos-model';

/** Rules listed at once; a search narrows down the rest. */
const RULE_PAGE = 100;

const SENSITIVITY_VARIANT: Record<DdosSensitivity, BadgeVariant> = { default: 'info', medium: 'secondary', low: 'warning', eoff: 'neutral' };

/** Explicit "high" for the whole ruleset is Cloudflare's default: the editor shows both as the default. */
function initialOverrides(override: DdosOverride | null): DdosOverrides {
  if (!override) return emptyDdosOverrides();
  const { sensitivity_level, ...rest } = override.overrides;
  return sensitivity_level && sensitivity_level !== 'default' ? { ...rest, sensitivity_level } : rest;
}

function useLevelOptions(withLog: boolean) {
  const { t } = useTranslation();
  const levels = DDOS_SENSITIVITIES.map((value) => ({ value, label: sensitivityLabel(t, value) }));
  const actions = DDOS_ACTIONS.filter((value) => value !== 'log' || withLog).map((value) => ({ value, label: ddosActionLabel(t, value) }));
  return {
    rulesetLevels: [{ value: '', label: t('ddos_sensDefaultOption') }, ...levels.filter((option) => option.value !== 'default')] as SelectOption[],
    rulesetActions: [{ value: '', label: t('waf_defaultAction') }, ...actions] as SelectOption[],
    levels: [{ value: '', label: t('ddos_inherit') }, ...levels] as SelectOption[],
    actions: [{ value: '', label: t('ddos_inherit') }, ...actions] as SelectOption[],
  };
}
type LevelOptions = ReturnType<typeof useLevelOptions>;

/**
 * Adds or changes an HTTP DDoS override: which requests it applies to (Enterprise with Advanced DDoS Protection), and
 * the sensitivity and action for the whole ruleset, for tags and for single rules. A rule's own setting wins over its
 * tags', a tag's over the whole ruleset's; what stays inherited keeps following Cloudflare.
 */
export function DdosEditor({ zoneId, override, overview, canWrite, onClose, onSaved }: {
  zoneId: string;
  override: DdosOverride | null;
  overview: DdosOverview;
  canWrite: boolean;
  onClose: () => void;
  onSaved: (result: DdosWriteResult, created: boolean, description: string) => void;
}) {
  const { t } = useTranslation();
  const { advanced, regexAllowed } = overview;
  const readOnly = !canWrite;
  const scopedBefore = Boolean(override && !isAllRequests(override.expression));
  const [description, setDescription] = useState(override?.description ?? '');
  const [enabled, setEnabled] = useState(override?.enabled ?? true);
  // Without Advanced DDoS Protection a new override applies to all requests; a scope set earlier stays as it is.
  const [scope, setScope] = useState<'all' | 'custom'>(scopedBefore ? 'custom' : 'all');
  const [expression, setExpression] = useState(scopedBefore ? override!.expression : '');
  const [overrides, setOverrides] = useState<DdosOverrides>(() => initialOverrides(override));
  const [attempted, setAttempted] = useState(false);
  const options = useLevelOptions(advanced || usesLog(override?.overrides ?? emptyDdosOverrides()));
  const listing = useQuery({ queryKey: ddosRulesKey(zoneId), queryFn: ({ signal }) => ddosApi.rules(zoneId, signal) });

  const changed = Boolean(overrides.sensitivity_level || overrides.action || overrides.categories.length || overrides.rules.length);
  const input = { description: description.trim(), expression: scope === 'all' ? 'true' : expression.trim(), enabled, overrides };
  const [pristine] = useState(() => JSON.stringify(input));
  const dirty = JSON.stringify(input) !== pristine;
  const errors = {
    expression: scope === 'all' ? null : !expression.trim() ? t('waf_expressionRequired')
      : !regexAllowed && usesRegex(expression) ? t('rul_regexNotAllowed') : null,
    log: !advanced && usesLog(overrides) ? t('ddos_logNeedsAdvanced') : null,
    nothing: changed ? null : t('ddos_nothingToChange'),
  };
  const valid = !errors.expression && !errors.log && !errors.nothing;

  const save = useMutation({
    mutationFn: () => override ? ddosApi.update(zoneId, override.ruleId, input) : ddosApi.create(zoneId, input),
    onSuccess: (result) => onSaved(result, !override, input.description),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (readOnly || !valid || save.isPending) return;
    save.mutate();
  }

  const title = t(readOnly ? 'ddos_viewTitle' : override ? 'ddos_editTitle' : 'ddos_newTitle');
  return <Modal size="full" title={title} description={t('ddos_editorIntro')} busy={save.isPending} dirty={dirty} onClose={onClose}>
    <form className="grid gap-6" onSubmit={submit} noValidate>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="grid min-w-0 content-start gap-7">
          <Section title={t('ddos_secOverride')}>
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
              <Input label={t('waf_exceptionName')} value={description} maxLength={500} disabled={readOnly}
                placeholder={t('ddos_namePlaceholder')} onChange={(event) => setDescription(event.target.value)} />
              <div className="grid gap-1.5 sm:pt-0.5">
                <span className="text-sm font-medium">{t('waf_enabled')}</span>
                <Switch aria-label={t('waf_enabled')} checked={enabled} disabled={readOnly} onCheckedChange={setEnabled} />
              </div>
            </div>
            {!enabled && <p className="m-0 text-xs text-kumo-subtle">{t('ddos_disabledHelp')}</p>}
          </Section>

          <Section title={t('ddos_secScope')}>
            {advanced ? <>
              <Segmented label={t('waf_scope')} value={scope} disabled={readOnly} onChange={setScope}
                options={[{ value: 'all', label: t('waf_scopeAll') }, { value: 'custom', label: t('waf_scopeCustom') }]} />
              {scope === 'all'
                ? <p className="m-0 text-xs text-kumo-subtle">{t('ddos_scopeAllHelp')}</p>
                : <>
                  <ExpressionField zoneId={zoneId} value={expression} regexAllowed={regexAllowed} label={t('ddos_scopeExpression')}
                    error={attempted ? errors.expression : null} onChange={setExpression} />
                  {!override && <p className="m-0 text-xs text-kumo-subtle">{t('ddos_scopedFirst')}</p>}
                </>}
            </> : scopedBefore ? <>
              <ClampedCode text={override!.expression} lines={3} />
              <Banner variant="default" size="sm" description={t('ddos_scopeLocked')} />
            </> : <>
              <p className="m-0 text-sm">{t('waf_scopeAll')}</p>
              <p className="m-0 text-xs text-kumo-subtle">{t('ddos_scopeNeedsAdvanced')}</p>
            </>}
          </Section>

          <Section title={t('waf_secRuleset')} description={t('ddos_secRulesetHint')}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Select label={t('ddos_sensitivity')} value={overrides.sensitivity_level ?? ''} disabled={readOnly} options={options.rulesetLevels}
                description={t('ddos_sensitivityHelp')}
                onChange={(value) => setOverrides({ ...overrides, sensitivity_level: (value || undefined) as DdosSensitivity | undefined })} />
              <Select label={t('waf_owaspAction')} value={overrides.action ?? ''} disabled={readOnly} options={options.rulesetActions}
                description={t(advanced ? 'ddos_actionHelp' : 'ddos_actionHelpBasic')}
                onChange={(value) => setOverrides({ ...overrides, action: (value || undefined) as DdosAction | undefined })} />
            </div>
          </Section>

          {listing.isPending ? <SkeletonRows rows={6} columns={3} />
            : listing.isError ? <PanelError error={listing.error} retry={() => void listing.refetch()} />
              : <>
                <TagLevels categories={listing.data.categories} overrides={overrides} onChange={setOverrides} disabled={readOnly} options={options} />
                <RuleLevels rules={listing.data.rules} overrides={overrides} onChange={setOverrides} disabled={readOnly} options={options} />
              </>}
        </div>

        <aside className="grid min-w-0 content-start gap-4 lg:sticky lg:top-0 lg:self-start">
          <Summary rules={listing.data?.rules ?? null} overrides={overrides} enabled={enabled} scope={scope} rulesetName={overview.managed.name} />
        </aside>
      </div>

      <ErrorNotice error={save.error} />
      {errors.log && <p role="alert" className="m-0 text-xs text-kumo-danger">{errors.log}</p>}
      {attempted && errors.nothing && <p role="alert" className="m-0 text-xs text-kumo-danger">{errors.nothing}</p>}
      {attempted && errors.expression && <p role="alert" className="m-0 text-xs text-kumo-danger">{t('rul_fixErrors')}</p>}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-hairline pt-4">
        {!readOnly && changed
          ? <Button type="button" variant="ghost" icon={ArrowCounterClockwiseIcon} onClick={() => setOverrides(emptyDdosOverrides())}>{t('waf_resetOverrides')}</Button>
          : <span />}
        <div className="flex gap-2">
          <Button type="button" onClick={onClose} disabled={save.isPending}>{t(readOnly ? 'close' : 'cancel')}</Button>
          {!readOnly && <Button type="submit" variant="primary" icon={override ? FloppyDiskIcon : PlusIcon} loading={save.isPending}
            disabled={Boolean(override) && !dirty}>
            {t(override ? 'save' : 'ddos_add')}
          </Button>}
        </div>
      </div>
    </form>
  </Modal>;
}

function LevelSelects({ label, sensitivity, action, options, disabled, onChange }: {
  label: string;
  sensitivity: DdosSensitivity | undefined;
  action: string | undefined;
  options: LevelOptions;
  disabled: boolean;
  onChange: (patch: LevelPatch) => void;
}) {
  const { t } = useTranslation();
  return <>
    <Select size="sm" aria-label={t('ddos_sensitivityOf', { name: label })} className="w-36" value={sensitivity ?? ''} disabled={disabled}
      options={options.levels} onChange={(value) => onChange({ sensitivity_level: (value || null) as DdosSensitivity | null })} />
    <Select size="sm" aria-label={t('waf_ruleActionOf', { rule: label })} className="w-44" value={action ?? ''} disabled={disabled}
      options={options.actions} onChange={(value) => onChange({ action: (value || null) as DdosAction | null })} />
  </>;
}

function TagLevels({ categories, overrides, onChange, disabled, options }: {
  categories: Array<{ name: string; count: number }>;
  overrides: DdosOverrides;
  onChange: (next: DdosOverrides) => void;
  disabled: boolean;
  options: LevelOptions;
}) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState('');
  // Tags changed when the dialog opened come first; the order then stays put while editing.
  const [first] = useState(() => new Set(overrides.categories.map((entry) => entry.category)));
  const needle = filter.trim().toLowerCase();
  const shown = categories.filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
    .sort((a, b) => Number(first.has(b.name)) - Number(first.has(a.name)));
  if (!categories.length) return null;
  return <Section title={t('waf_secTags')} description={t('ddos_secTagsHint')}
    actions={overrides.categories.length > 0 ? <Badge variant="info">{t('waf_overriddenCount', { count: overrides.categories.length })}</Badge> : undefined}>
    {categories.length > 8 && <SearchField value={filter} onChange={setFilter} placeholder={t('waf_filterTags')} />}
    <div className="max-h-80 overflow-y-auto rounded-lg border border-kumo-hairline">
      {shown.length === 0 ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} />
        : <ul className="m-0 grid list-none p-0">
          <li aria-hidden className="sticky top-0 z-10 hidden items-center gap-2 border-b border-kumo-hairline bg-kumo-base px-3 py-1.5 text-xs text-kumo-subtle sm:flex">
            <span className="flex-1">{t('waf_colTag')}</span>
            <span className="w-20">{t('waf_colRules')}</span>
            <span className="w-36">{t('ddos_colSensitivity')}</span>
            <span className="w-44">{t('waf_colAction')}</span>
          </li>
          {shown.map((entry) => {
            const current = overrides.categories.find((item) => item.category === entry.name);
            return <li key={entry.name} className={'flex flex-wrap items-center gap-2 border-b border-kumo-hairline px-3 py-2 last:border-b-0' + (current ? ' bg-kumo-elevated' : '')}>
              <span className="fh-mono min-w-0 flex-1 basis-40 truncate text-sm" title={entry.name}>{entry.name}</span>
              <span className="w-20 text-xs tabular-nums text-kumo-subtle">{t('waf_ruleCount', { count: entry.count })}</span>
              <LevelSelects label={entry.name} sensitivity={current?.sensitivity_level} action={current?.action} options={options} disabled={disabled}
                onChange={(patch) => onChange(setDdosCategory(overrides, entry.name, patch))} />
            </li>;
          })}
        </ul>}
    </div>
  </Section>;
}

function RuleLevels({ rules, overrides, onChange, disabled, options }: {
  rules: ManagedRule[];
  overrides: DdosOverrides;
  onChange: (next: DdosOverrides) => void;
  disabled: boolean;
  options: LevelOptions;
}) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [first] = useState(() => new Set(overrides.rules.map((entry) => entry.id)));
  const changedIds = new Set(overrides.rules.map((entry) => entry.id));
  const needle = filter.trim().toLowerCase();
  const matching = rules.filter((rule) => (!onlyChanged || changedIds.has(rule.id)) && (!needle
    || rule.description.toLowerCase().includes(needle) || rule.id.startsWith(needle) || rule.categories.some((tag) => tag.toLowerCase().includes(needle))))
    .sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id)));
  const shown = matching.slice(0, RULE_PAGE);

  return <Section title={t('waf_secRules')} description={t('ddos_secRulesHint')}
    actions={changedIds.size > 0 ? <Badge variant="info">{t('waf_overriddenCount', { count: changedIds.size })}</Badge> : undefined}>
    <div className="flex flex-wrap items-center gap-3">
      <SearchField value={filter} onChange={setFilter} placeholder={t('waf_filterRules')} />
      <Checkbox label={t('waf_onlyOverridden')} checked={onlyChanged} onCheckedChange={(value) => setOnlyChanged(value === true)} />
    </div>
    <div className="max-h-[28rem] overflow-y-auto rounded-lg border border-kumo-hairline">
      {shown.length === 0
        ? <EmptyState compact icon={MagnifyingGlassIcon} title={t(onlyChanged && !needle ? 'waf_noRuleOverrides' : 'noMatches')} />
        : <ul className="m-0 grid list-none p-0">
          <li aria-hidden className="sticky top-0 z-10 hidden items-center gap-2 border-b border-kumo-hairline bg-kumo-base px-3 py-1.5 text-xs text-kumo-subtle sm:flex">
            <span className="flex-1">{t('waf_colRule')}</span>
            <span className="w-44 text-right">{t('waf_colResult')}</span>
            <span className="w-36">{t('ddos_colSensitivity')}</span>
            <span className="w-44">{t('waf_colAction')}</span>
          </li>
          {shown.map((rule) => {
            const own = overrides.rules.find((entry) => entry.id === rule.id);
            const result = effectiveDdosRule(rule, overrides);
            const name = rule.description || rule.id;
            const source = [
              t('ddos_sourceSensitivity', { source: t('waf_source_' + result.sensitivitySource) }),
              t('ddos_sourceAction', { source: t('waf_source_' + result.actionSource) }),
            ].join('\n');
            return <li key={rule.id} className={'grid gap-2 border-b border-kumo-hairline px-3 py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center' + (own ? ' bg-kumo-elevated' : '')}>
              <div className="grid min-w-0 gap-1">
                <span className="truncate text-sm" title={rule.description}>{name}</span>
                <span className="flex flex-wrap items-center gap-1.5 text-xs text-kumo-subtle">
                  <span className="fh-mono">{rule.id.slice(0, 8)}</span>
                  {rule.categories.slice(0, 4).map((tag) => <Badge key={tag} variant="outline">{tag}</Badge>)}
                  {rule.categories.length > 4 && <span>+{rule.categories.length - 4}</span>}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex w-44 flex-wrap items-center justify-end gap-1" title={source}>
                  <Badge variant={SENSITIVITY_VARIANT[result.sensitivity]}>{sensitivityLabel(t, result.sensitivity)}</Badge>
                  <ActionBadge action={result.action} label={ddosActionLabel(t, result.action)} />
                </span>
                <LevelSelects label={name} sensitivity={own?.sensitivity_level} action={own?.action} options={options} disabled={disabled}
                  onChange={(patch) => onChange(setDdosRule(overrides, rule.id, patch))} />
              </div>
            </li>;
          })}
        </ul>}
    </div>
    {matching.length > RULE_PAGE && <p className="m-0 text-xs text-kumo-subtle">{t('waf_rulesTruncated', { shown: RULE_PAGE, total: matching.length })}</p>}
  </Section>;
}

/** What the override will do, counted over the ruleset's rules. */
function Summary({ rules, overrides, enabled, scope, rulesetName }: {
  rules: ManagedRule[] | null;
  overrides: DdosOverrides;
  enabled: boolean;
  scope: 'all' | 'custom';
  rulesetName: string;
}) {
  const { t } = useTranslation();
  const counts = useMemo(() => {
    if (!rules) return null;
    const bySensitivity = new Map<DdosSensitivity, number>();
    let actions = 0;
    for (const rule of rules) {
      const result = effectiveDdosRule(rule, overrides);
      bySensitivity.set(result.sensitivity, (bySensitivity.get(result.sensitivity) ?? 0) + 1);
      if (result.actionSource !== 'default') actions++;
    }
    return { bySensitivity: DDOS_SENSITIVITIES.filter((level) => bySensitivity.has(level)).map((level) => [level, bySensitivity.get(level)!] as const), actions };
  }, [rules, overrides]);

  return <Section title={t('waf_summary')}>
    <div className="grid gap-3 rounded-lg border border-kumo-hairline p-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="truncate text-sm font-medium" title={rulesetName}>{rulesetName}</span>
        <Badge variant={enabled ? 'success' : 'neutral'}>{t(enabled ? 'enabled' : 'disabled')}</Badge>
      </div>
      <p className="m-0 text-xs text-kumo-subtle">{t(scope === 'all' ? 'waf_scopeAllShort' : 'waf_scopeCustomShort')}</p>
      {counts ? <ul className="m-0 grid list-none gap-1.5 p-0 text-sm">
        {counts.bySensitivity.map(([level, count]) => <li key={level} className="flex items-center justify-between gap-2">
          <Badge variant={SENSITIVITY_VARIANT[level]}>{sensitivityLabel(t, level)}</Badge>
          <span className="tabular-nums text-kumo-subtle">{t('waf_ruleCount', { count })}</span>
        </li>)}
        {counts.actions > 0 && <li className="flex items-center justify-between gap-2 border-t border-kumo-hairline pt-1.5">
          <span className="text-xs text-kumo-subtle">{t('ddos_actionChanged')}</span>
          <span className="tabular-nums text-kumo-subtle">{t('waf_ruleCount', { count: counts.actions })}</span>
        </li>}
      </ul> : <SkeletonRows rows={3} columns={2} />}
      <p className="m-0 text-xs text-kumo-subtle">{t('ddos_summaryNote')}</p>
    </div>
    {!enabled && <Banner variant="alert" size="sm" description={t('ddos_disabledNote')} />}
  </Section>;
}
