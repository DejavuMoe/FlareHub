import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, BooksIcon, PencilSimpleIcon, SlidersIcon, WarningIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, ErrorNotice, Loading, Modal } from '../../components/ui';
import { Panel, PlanBadge, SuccessNote } from '../../components/workbench-ui';
import { ApiError, hasCapability, queryClient, rulesetsApi, type RulesetPhase, type RulesetRule } from '../../lib/api';
import { usePrincipal } from '../auth';
import { LOCAL_RULE_TEMPLATES, templateTitle } from './rule-templates';
import { AccessRulesPanel, ConditionBuilder, RuleSummary, RuleTester, TemplatesModal } from './rules-tools';
import { langOf } from '../../lib/wirefilter';

const rulesetsKey = (zoneId: string) => ['zone', zoneId, 'rulesets'] as const;

/** Mirrors the server: regex operators outside string literals. */
export function usesRegex(expression: string) {
  const stripped = expression.replace(/r#*"(?:[^"\\]|\\.)*"#*|"(?:[^"\\]|\\.)*"/g, '""');
  return /\bmatches\b|\s~\s|\bregex_replace\s*\(/.test(stripped);
}

function RuleEditor({ zoneId, phase, regexAllowed, append = [], onClose, onSaved }: {
  zoneId: string;
  phase: RulesetPhase;
  regexAllowed: boolean;
  /** Rules to append to the current list when the editor opens (template insert). */
  append?: RulesetRule[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [text, setText] = useState(() => JSON.stringify([
    ...phase.rules.map(({ id: _id, version: _v, last_updated: _l, ref: _r, ...rule }) => rule),
    ...append,
  ], null, 2));
  const [description, setDescription] = useState('');
  let parsed: RulesetRule[] | null = null;
  let parseError = '';
  try {
    const value = JSON.parse(text) as unknown;
    if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) parseError = t('rulesMustBeArray');
    else parsed = value as RulesetRule[];
  } catch (error) {
    parseError = (error as Error).message;
  }
  const quickTemplates = LOCAL_RULE_TEMPLATES.filter((template) => template.phase === phase.phase && template.rule).slice(0, 3);
  const regexRules = (parsed ?? []).filter((rule) => typeof rule.expression === 'string' && usesRegex(rule.expression));
  const overQuota = parsed !== null && parsed.length > phase.limit;
  const save = useMutation({
    mutationFn: () => rulesetsApi.put(zoneId, phase.phase, { rules: parsed ?? [], ...(description.trim() ? { description: description.trim() } : {}) }),
    onSuccess: (result) => onSaved((result.changed ? t('saved') : t('noChange')) +
      (result.snapshotId ? ' · ' + t('snapshotRef', { id: result.snapshotId }) : '')),
  });
  const issues = save.error instanceof ApiError && Array.isArray(save.error.details.issues)
    ? save.error.details.issues as Array<{ code: string; message: string; ruleIndex?: number }> : [];

  return <Modal title={t('editRules', { phase: t('phase_' + phase.phase, { defaultValue: phase.label }) })} wide busy={save.isPending} onClose={onClose}>
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" icon={SlidersIcon} aria-expanded={builderOpen} onClick={() => setBuilderOpen(!builderOpen)}>
          {t(builderOpen ? 'hideConditionBuilder' : 'conditionBuilder')}
        </Button>
        {quickTemplates.length > 0 && <span className="ml-1 text-xs text-kumo-subtle">{t('templates')}:</span>}
        {quickTemplates.map((template) => <Button key={template.id} size="sm" variant="ghost" disabled={!parsed}
          onClick={() => parsed && setText(JSON.stringify([...parsed, template.rule!], null, 2))}>+ {templateTitle(template, lang)}</Button>)}
      </div>
      {builderOpen && <ConditionBuilder phase={phase.phase} regexAllowed={regexAllowed}
        onAppend={(rule) => parsed && setText(JSON.stringify([...parsed, rule], null, 2))} />}
      <textarea className="code-input min-h-80" aria-label={t('rulesJson')} spellCheck={false} value={text}
        onChange={(event) => { setText(event.target.value); save.reset(); }} />
      <Input size="sm" className="w-full" aria-label={t('rulesetDescription')} placeholder={t('rulesetDescription')} maxLength={500}
        value={description} onChange={(event) => setDescription(event.target.value)} />
      {parseError && <p className="text-xs text-kumo-danger">{t('invalidJson')}: {parseError}</p>}
      {overQuota && <Banner variant="error" size="sm" description={t('quotaExceeded', { count: parsed!.length, limit: phase.limit })} />}
      {!regexAllowed && regexRules.length > 0 && <Banner variant="alert" size="sm" description={t('regexWarning', { count: regexRules.length })} />}
      <ErrorNotice error={save.error} />
      {issues.length > 0 && <ul className="list-disc pl-5 text-xs text-kumo-danger">
        {issues.map((issue, index) => <li key={index}>{issue.ruleIndex !== undefined && `#${issue.ruleIndex + 1} `}{issue.message}</li>)}
      </ul>}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button variant="primary" loading={save.isPending} disabled={!parsed || overQuota} onClick={() => save.mutate()}>
          {t('saveRuleset')}
        </Button>
      </div>
    </div>
  </Modal>;
}

export function RulesetsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'rulesets:write');
  const [selected, setSelected] = useState<string>('');
  const [editing, setEditing] = useState<false | { append: RulesetRule[] }>(false);
  const [browsing, setBrowsing] = useState(false);
  const [notice, setNotice] = useState('');
  const rulesets = useQuery({ queryKey: rulesetsKey(zoneId), queryFn: ({ signal }) => rulesetsApi.list(zoneId, undefined, signal) });

  if (rulesets.isPending) return <Loading />;
  if (rulesets.isError) return <ErrorNotice error={rulesets.error} retry={() => void rulesets.refetch()} />;
  const { phases, regexAllowed, zone } = rulesets.data;
  const current = phases.find((phase) => phase.phase === selected) ?? phases[0];
  const label = (phase: RulesetPhase) => t('phase_' + phase.phase, { defaultValue: phase.label });

  return <div className="grid items-start gap-4 lg:grid-cols-[18rem_1fr]">
    <Panel title={t('phases')} actions={<PlanBadge id={zone.plan} />}>
      <ul className="grid gap-1 p-2" role="listbox" aria-label={t('phases')}>
        {phases.map((phase) => {
          const ratio = phase.used === null ? 0 : Math.min(100, (phase.used / Math.max(1, phase.limit)) * 100);
          const active = phase.phase === current?.phase;
          return <li key={phase.phase} role="option" aria-selected={active}>
            <button type="button" onClick={() => { setSelected(phase.phase); setNotice(''); }}
              className={'grid w-full gap-1.5 rounded-lg px-3 py-2 text-left text-sm ' + (active ? 'bg-kumo-info-tint' : 'hover:bg-kumo-tint')}>
              <span className="flex items-center justify-between gap-2">
                <span className={active ? 'font-semibold text-kumo-info' : 'font-medium'}>{label(phase)}</span>
                {phase.error ? <WarningIcon className="text-kumo-warning" aria-label={t('error')} />
                  : <span className="text-xs tabular-nums text-kumo-subtle">{phase.used} / {phase.limit}</span>}
              </span>
              <span className="h-1 overflow-hidden rounded-full bg-kumo-line" aria-hidden>
                <span className={'block h-full ' + (ratio >= 100 ? 'bg-kumo-danger' : ratio >= 80 ? 'bg-kumo-warning' : 'bg-kumo-brand')}
                  style={{ width: ratio + '%' }} />
              </span>
            </button>
          </li>;
        })}
      </ul>
    </Panel>
    {current && <div className="grid gap-4">
      {!regexAllowed && <Banner variant="alert" size="sm" description={t('freeRegexNotice', { plan: t(zone.plan) })} />}
      <Panel
        title={label(current)}
        description={<code className="text-xs">{current.phase}</code>}
        actions={<>
          <Button size="sm" icon={ArrowsClockwiseIcon} loading={rulesets.isFetching} onClick={() => void rulesets.refetch()}>{t('refresh')}</Button>
          {canWrite && <Button size="sm" icon={BooksIcon} onClick={() => setBrowsing(true)}>{t('ruleTemplates')}</Button>}
          {canWrite && !current.error && <Button size="sm" variant="primary" icon={PencilSimpleIcon} onClick={() => setEditing({ append: [] })}>{t('editRulesShort')}</Button>}
        </>}
      >
        <div className="grid gap-3 p-3 sm:px-4">
          <SuccessNote>{notice}</SuccessNote>
          {current.error ? <Banner variant="error" size="sm" description={current.error} /> : <Meter
            label={t('planQuota')}
            value={Math.min(100, ((current.used ?? 0) / Math.max(1, current.limit)) * 100)}
            customValue={t('quotaUsage', { used: current.used ?? 0, limit: current.limit })}
            indicatorClassName={(current.used ?? 0) >= current.limit ? 'bg-kumo-danger' : (current.used ?? 0) / current.limit >= 0.8 ? 'bg-kumo-warning' : undefined}
          />}
        </div>
        {!current.error && <DataTable
          title={label(current)}
          headers={['#', t('ruleDescription'), t('expression'), t('ruleAction'), t('status')]}
          empty={current.rules.length ? undefined : t('rulesEmpty')}
        >
          {current.rules.map((rule, index) => {
            const expression = typeof rule.expression === 'string' ? rule.expression : '';
            return <Table.Row key={String(rule.id ?? index)}>
              <Table.Cell className="text-kumo-subtle tabular-nums">{index + 1}</Table.Cell>
              <Table.Cell className="max-w-56 break-words">{String(rule.description ?? '') || <span className="text-kumo-subtle">—</span>}</Table.Cell>
              <Table.Cell className="max-w-[30rem]">
                <code className="text-xs break-all">{expression}</code>
                <RuleSummary className="mt-1" expression={expression} action={typeof rule.action === 'string' ? rule.action : undefined}
                  parameters={rule.action_parameters} />
                {!regexAllowed && usesRegex(expression) && <div className="mt-1 text-xs font-medium text-kumo-warning">{t('regexRuleWarning')}</div>}
              </Table.Cell>
              <Table.Cell><Badge variant="outline">{String(rule.action ?? '—')}</Badge></Table.Cell>
              <Table.Cell><Badge appearance="dot" variant={rule.enabled === false ? 'neutral' : 'success'}>
                {rule.enabled === false ? t('disabled') : t('enabled')}
              </Badge></Table.Cell>
            </Table.Row>;
          })}
        </DataTable>}
      </Panel>
      <RuleTester zoneId={zoneId} zoneName={zone.name} phase={current.phase} phaseLabel={label(current)} />
    </div>}
    <AccessRulesPanel zoneId={zoneId} />
    {browsing && current && <TemplatesModal
      currentPhase={current.phase}
      availablePhases={phases.filter((phase) => !phase.error).map((phase) => phase.phase)}
      onClose={() => setBrowsing(false)}
      onInsert={(template, rule) => {
        setBrowsing(false);
        setSelected(template.phase);
        setNotice('');
        setEditing({ append: [rule] });
      }}
    />}
    {editing && current && <RuleEditor key={current.phase} zoneId={zoneId} phase={current} regexAllowed={regexAllowed}
      append={editing.append}
      onClose={() => setEditing(false)}
      onSaved={(message) => {
        setEditing(false);
        setNotice(message);
        void queryClient.invalidateQueries({ queryKey: rulesetsKey(zoneId) });
        void queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] });
      }} />}
  </div>;
}
