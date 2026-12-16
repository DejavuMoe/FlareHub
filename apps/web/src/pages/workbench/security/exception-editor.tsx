import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { FloppyDiskIcon, MagnifyingGlassIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { FieldMessage } from '../../../components/rules-ui';
import { EmptyState, PanelError, SearchField, Section, SkeletonRows } from '../../../components/layout';
import { ErrorNotice, Modal, Select } from '../../../components/ui';
import { Segmented } from '../../../components/workbench-ui';
import {
  managedRulesetKey, wafApi,
  type ManagedDeployment, type ManagedRulesetInfo, type SkipTarget, type WafException, type WafWriteResult,
} from '../../../lib/api-security';
import { ExpressionField } from '../rules/expression-field';
import { usesRegex } from '../rules/rule-model';
import { rulesetName, skipSummary } from './managed-model';

type SkipKind = SkipTarget['kind'];
const RULE_PAGE = 100;

/**
 * Adds or changes an exception: requests matching its expression skip all managed rules, whole rulesets, or single
 * rules. A new exception goes in front of every deployment, so it applies to all of them.
 */
export function ExceptionEditor({ zoneId, exception, rulesets, deployments, regexAllowed, canWrite, onClose, onSaved }: {
  zoneId: string;
  exception: WafException | null;
  rulesets: ManagedRulesetInfo[];
  deployments: ManagedDeployment[];
  regexAllowed: boolean;
  canWrite: boolean;
  onClose: () => void;
  onSaved: (result: WafWriteResult, created: boolean) => void;
}) {
  const { t } = useTranslation();
  const known = exception?.skip ?? (exception ? null : { kind: 'all' as const });
  const [description, setDescription] = useState(exception?.description ?? '');
  const [expression, setExpression] = useState(exception?.expression ?? '');
  const [enabled, setEnabled] = useState(exception?.enabled ?? true);
  const [logging, setLogging] = useState(exception?.logging ?? true);
  const [kind, setKind] = useState<SkipKind>(known?.kind ?? 'all');
  const [rulesetIds, setRulesetIds] = useState<string[]>(known?.kind === 'rulesets' ? known.rulesetIds : []);
  const [rules, setRules] = useState<Record<string, string[]>>(known?.kind === 'rules' ? known.rules : {});
  const [attempted, setAttempted] = useState(false);
  const deployed = new Set(deployments.map((deployment) => deployment.rulesetId));
  // Deployed rulesets first: those are the ones an exception can act on.
  const choices = [...rulesets].sort((a, b) => Number(deployed.has(b.id)) - Number(deployed.has(a.id)));

  const skip: SkipTarget | null = !known ? null
    : kind === 'all' ? { kind: 'all' }
      : kind === 'rulesets' ? { kind: 'rulesets', rulesetIds }
        : { kind: 'rules', rules: Object.fromEntries(Object.entries(rules).filter(([, ids]) => ids.length)) };
  const input = { description: description.trim(), expression: expression.trim(), enabled, logging, ...(skip ? { skip } : {}) };
  const [pristine] = useState(() => JSON.stringify(input));
  const dirty = JSON.stringify(input) !== pristine;

  const errors = {
    expression: !expression.trim() ? t('waf_expressionRequired') : !regexAllowed && usesRegex(expression) ? t('rul_regexNotAllowed') : null,
    skip: skip?.kind === 'rulesets' && !skip.rulesetIds.length ? t('waf_skipPickRuleset')
      : skip?.kind === 'rules' && !Object.keys(skip.rules).length ? t('waf_skipPickRule') : null,
  };
  const valid = !errors.expression && !errors.skip;
  const skipsUndeployed = skip?.kind === 'rulesets' ? skip.rulesetIds.filter((id) => !deployed.has(id))
    : skip?.kind === 'rules' ? Object.keys(skip.rules).filter((id) => !deployed.has(id)) : [];

  const save = useMutation({
    mutationFn: () => exception
      ? wafApi.updateException(zoneId, exception.ruleId, input)
      : wafApi.createException(zoneId, { ...input, skip: skip ?? { kind: 'all' } }),
    onSuccess: (result) => onSaved(result, !exception),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (!canWrite || !valid || save.isPending) return;
    save.mutate();
  }

  return <Modal size="xl" title={t(!canWrite ? 'waf_exceptionView' : exception ? 'waf_exceptionEdit' : 'waf_exceptionNew')}
    description={t('waf_exceptionIntro')} busy={save.isPending} dirty={dirty} onClose={onClose}>
    <form className="grid gap-6" onSubmit={submit} noValidate>
      <Section title={t('waf_secException')}>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-start">
          <Input label={t('waf_exceptionName')} value={description} maxLength={500} disabled={!canWrite}
            placeholder={t('waf_exceptionNamePlaceholder')} onChange={(event) => setDescription(event.target.value)} />
          <div className="grid gap-1.5 sm:pt-0.5">
            <span className="text-sm font-medium">{t('waf_enabled')}</span>
            <Switch aria-label={t('waf_enabled')} checked={enabled} disabled={!canWrite} onCheckedChange={setEnabled} />
          </div>
          <div className="grid gap-1.5 sm:pt-0.5">
            <span className="text-sm font-medium" title={t('waf_loggingHelp')}>{t('waf_logging')}</span>
            <Switch aria-label={t('waf_logging')} checked={logging} disabled={!canWrite} onCheckedChange={setLogging} />
          </div>
        </div>
      </Section>

      <Section title={t('waf_secWhen')} description={t('waf_secWhenHint')}>
        {canWrite
          ? <ExpressionField zoneId={zoneId} value={expression} regexAllowed={regexAllowed} error={attempted ? errors.expression : null} onChange={setExpression} />
          : <pre className="code-block m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words">{expression}</pre>}
      </Section>

      <Section title={t('waf_secSkip')} description={t('waf_secSkipHint')}>
        {!known ? <Banner variant="default" size="sm" description={t('waf_skipUnknownEdit')} /> : <>
          <Segmented label={t('waf_secSkip')} value={kind} disabled={!canWrite} onChange={setKind} options={[
            { value: 'all', label: t('waf_skipAll') }, { value: 'rulesets', label: t('waf_skipRulesets') }, { value: 'rules', label: t('waf_skipRules') },
          ]} />
          {kind === 'all' && <p className="m-0 text-xs text-kumo-subtle">{t('waf_skipAllHelp')}</p>}
          {kind === 'rulesets' && <div className="grid gap-2 rounded-lg border border-kumo-hairline p-3">
            {choices.map((ruleset) => <div key={ruleset.id} className="flex flex-wrap items-center gap-2">
              <Checkbox label={ruleset.name} checked={rulesetIds.includes(ruleset.id)} disabled={!canWrite}
                onCheckedChange={(value) => setRulesetIds((current) => value === true ? [...current, ruleset.id] : current.filter((id) => id !== ruleset.id))} />
              {!deployed.has(ruleset.id) && <Badge variant="neutral">{t('waf_notDeployed')}</Badge>}
            </div>)}
          </div>}
          {kind === 'rules' && <RulePicker zoneId={zoneId} rulesets={choices.filter((ruleset) => deployed.has(ruleset.id) || rules[ruleset.id])}
            all={rulesets} value={rules} onChange={setRules} disabled={!canWrite} />}
          <FieldMessage error={attempted ? errors.skip : null} />
          {skipsUndeployed.length > 0 && <Banner variant="alert" size="sm"
            description={t('waf_skipUndeployed', { names: skipsUndeployed.map((id) => rulesetName(rulesets, id)).join(', ') })} />}
        </>}
        {skip && skip.kind !== 'all' && !errors.skip && <p className="m-0 text-xs text-kumo-subtle">{t('waf_skipReads', { summary: skipSummary(t, skip, rulesets) })}</p>}
      </Section>

      {!exception && deployments.length > 0 && <p className="m-0 text-xs text-kumo-subtle">{t('waf_exceptionFirst')}</p>}
      <ErrorNotice error={save.error} />
      {attempted && !valid && <p role="alert" className="m-0 text-xs text-kumo-danger">{t('rul_fixErrors')}</p>}
      <div className="flex justify-end gap-2 border-t border-kumo-hairline pt-4">
        <Button type="button" onClick={onClose} disabled={save.isPending}>{t(canWrite ? 'cancel' : 'close')}</Button>
        {canWrite && <Button type="submit" variant="primary" icon={exception ? FloppyDiskIcon : PlusIcon} loading={save.isPending}
          disabled={Boolean(exception) && !dirty}>{t(exception ? 'save' : 'waf_addException')}</Button>}
      </div>
    </form>
  </Modal>;
}

/** Picks single rules of one ruleset at a time; what is picked in others stays listed above. */
function RulePicker({ zoneId, rulesets, all, value, onChange, disabled }: {
  zoneId: string;
  rulesets: ManagedRulesetInfo[];
  all: ManagedRulesetInfo[];
  value: Record<string, string[]>;
  onChange: (next: Record<string, string[]>) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [from, setFrom] = useState(() => Object.keys(value)[0] ?? rulesets[0]?.id ?? '');
  const [filter, setFilter] = useState('');
  const detail = useQuery({
    queryKey: managedRulesetKey(zoneId, from), queryFn: ({ signal }) => wafApi.ruleset(zoneId, from, signal), enabled: Boolean(from),
  });
  const picked = new Set(value[from] ?? []);
  const toggle = (id: string, on: boolean) => {
    const next = on ? [...picked, id] : [...picked].filter((other) => other !== id);
    const { [from]: _current, ...others } = value;
    onChange(next.length ? { ...others, [from]: next } : others);
  };
  const needle = filter.trim().toLowerCase();
  const matching = (detail.data?.rules ?? []).filter((rule) => !needle || rule.description.toLowerCase().includes(needle)
    || rule.id.startsWith(needle) || rule.categories.some((tag) => tag.toLowerCase().includes(needle)));
  const ordered = [...matching.filter((rule) => picked.has(rule.id)), ...matching.filter((rule) => !picked.has(rule.id))];
  const descriptions = new Map((detail.data?.rules ?? []).map((rule) => [rule.id, rule.description]));

  if (!rulesets.length) return <EmptyState compact title={t('waf_rulesNothingDeployed')} description={t('waf_rulesNothingDeployedHint')} />;
  return <div className="grid gap-3">
    {Object.keys(value).length > 0 && <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0" aria-label={t('waf_pickedRules')}>
      {Object.entries(value).flatMap(([rulesetId, ids]) => ids.map((id) => <li key={rulesetId + id}>
        <Badge variant="info" className="inline-flex max-w-72 items-center gap-1">
          <span className="truncate" title={`${rulesetName(all, rulesetId)} · ${id}`}>
            {rulesetId === from ? descriptions.get(id) || id.slice(0, 8) : `${rulesetName(all, rulesetId)} · ${id.slice(0, 8)}`}
          </span>
          {!disabled && <button type="button" className="-mr-0.5 inline-flex rounded p-0.5 hover:bg-kumo-tint" aria-label={t('waf_unpick', { rule: id })}
            onClick={() => {
              const rest = ids.filter((other) => other !== id);
              const { [rulesetId]: _current, ...others } = value;
              onChange(rest.length ? { ...others, [rulesetId]: rest } : others);
            }}><XIcon size={12} aria-hidden /></button>}
        </Badge>
      </li>))}
    </ul>}
    <div className="flex flex-wrap items-end gap-3">
      <div className="w-72 max-w-full">
        <Select label={t('waf_rulesFrom')} value={from} onChange={(next) => { setFrom(next); setFilter(''); }}
          options={rulesets.map((ruleset) => ({ value: ruleset.id, label: ruleset.name }))} />
      </div>
      <SearchField value={filter} onChange={setFilter} placeholder={t('waf_filterRules')} />
    </div>
    <div className="max-h-72 overflow-y-auto rounded-lg border border-kumo-hairline">
      {detail.isPending ? <SkeletonRows rows={4} columns={2} />
        : detail.isError ? <PanelError error={detail.error} retry={() => void detail.refetch()} />
          : ordered.length === 0 ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} />
            : <ul className="m-0 grid list-none p-0">
              {ordered.slice(0, RULE_PAGE).map((rule) => <li key={rule.id} className="flex items-center gap-2 border-b border-kumo-hairline px-3 py-2 last:border-b-0">
                <Checkbox label={<span className="text-sm">{rule.description || rule.id}</span>} checked={picked.has(rule.id)} disabled={disabled}
                  onCheckedChange={(on) => toggle(rule.id, on === true)} />
                <span className="ml-auto shrink-0 fh-mono text-xs text-kumo-subtle">{rule.id.slice(0, 8)}</span>
              </li>)}
            </ul>}
    </div>
    {ordered.length > RULE_PAGE && <p className="m-0 text-xs text-kumo-subtle">{t('waf_rulesTruncated', { shown: RULE_PAGE, total: ordered.length })}</p>}
  </div>;
}
