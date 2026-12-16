import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import {
  ArrowsClockwiseIcon, BooksIcon, BracketsCurlyIcon, GearSixIcon, LockSimpleIcon, MagnifyingGlassIcon, PlusIcon, ShieldCheckIcon, WarningIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, ListItem, Panel, SearchField, SkeletonBlock, SkeletonRows, SplitView, Toolbar } from '../../components/layout';
import { QuotaBar, QuotaCount } from '../../components/rules-ui';
import { ErrorNotice } from '../../components/ui';
import { PlanBadge } from '../../components/workbench-ui';
import { ApiError, queryClient } from '../../lib/api';
import {
  rulesApi, rulesKey, type PhaseState, type RuleOperationResult, type RulesOverview, type RulesetRule, type RulesetSnapshotState,
} from '../../lib/api-rules';
import { optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { commitPending, deleteWithUndo } from '../../lib/undo';
import { ruleFromTemplate, templateRuleFrom } from './rule-templates';
import { RuleTester } from './rules-tools';
import { ErrorAssetsPanel } from './rules/error-assets-panel';
import { ErrorPagesPanel } from './rules/error-pages-panel';
import { ManagedTransformsPanel } from './rules/managed-transforms-panel';
import { PageRulesListItem, PageRulesPanel } from './rules/page-rules-panel';
import { SnippetsListItem, SnippetsPanel } from './rules/snippets-panel';
import { PhaseJsonEditor } from './rules/phase-json-editor';
import { phaseDescription, phaseLabel } from './rules/phases';
import { RuleDetail, RuleEditor } from './rules/rule-editor';
import { UrlNormalizationPanel } from './rules/url-normalization-panel';
import { usesRegex } from './rules/rule-model';
import { RulesTable, type RuleRowAction } from './rules/rules-table';
import { TemplateFormModal, type TemplateFormTarget } from './rules/template-form';
import { TemplatePicker, templateCategories, useTemplates } from './rules/template-picker';
import { useCan } from '../../components/access';

const route = getRouteApi('/_app/zones/$zoneId');

function errorDetail(error: unknown): string | undefined {
  return error instanceof ApiError ? error.detail : error instanceof Error ? error.message : undefined;
}

const ruleName = (rule: RulesetRule, fallback: string) =>
  (typeof rule.description === 'string' && rule.description.trim()) || fallback;

/**
 * Zone "Rules" tab: phase list with quotas, rule-level management (create, edit, enable, reorder,
 * duplicate, delete) through structured forms, user-managed templates, whole-phase JSON as an
 * advanced mode and the rule tester. `view` = phase, `item` = rule id (or `new`); `view=snippets` shows the
 * zone's snippets instead (see `SnippetsPanel`).
 */
export function RulesetsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const { view, item } = route.useSearch();
  const navigate = useNavigate();
  const overview = useQuery({ queryKey: rulesKey(zoneId), queryFn: ({ signal }) => rulesApi.overview(zoneId, signal) });
  const templates = useTemplates();
  const [seed, setSeed] = useState<RulesetRule | undefined>();
  const [filter, setFilter] = useState('');
  const [jsonOpen, setJsonOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [templateForm, setTemplateForm] = useState<TemplateFormTarget | null>(null);

  const data = overview.data;
  const phases = data?.phases ?? [];
  const snippetsView = view === 'snippets';
  // Zone-wide settings of the rules engine: URL normalization and Managed Transforms.
  const settingsView = view === 'settings';
  const pageRulesView = view === 'page-rules';
  const phaseView = !snippetsView && !settingsView && !pageRulesView;
  const current = phases.find((phase) => phase.phase === view) ?? phases[0];
  const label = (phase: PhaseState) => phaseLabel(t, phase.phase, phase.label);

  const setSearch = (next: { view?: string; item?: string }, replace = true) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'rulesets' as const, ...next }), replace,
  });
  // Editors address rules by position or rewrite the whole phase from what is on screen, so a delete still in
  // its undo window is sent before one opens.
  const settlePending = () => void commitPending(rulesKey(zoneId));
  const openRule = (rule: RulesetRule) => { if (rule.id) { settlePending(); setSearch({ view: current?.phase, item: rule.id }, false); } };
  const closeEditor = () => { setSeed(undefined); setSearch({ item: undefined }); };

  function applyRuleset(phase: string, ruleset: RulesetSnapshotState) {
    queryClient.setQueryData<RulesOverview>(rulesKey(zoneId), (cached) => cached && {
      ...cached,
      phases: cached.phases.map((entry) => entry.phase !== phase ? entry : {
        ...entry,
        rulesetId: ruleset.id ?? entry.rulesetId,
        rules: ruleset.rules,
        used: ruleset.rules.length,
        remaining: Math.max(0, entry.limit - ruleset.rules.length),
      }),
    });
    void queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] });
  }

  function applyResult(result: RuleOperationResult) {
    if (result.changed) applyRuleset(result.phase, result.ruleset);
  }

  const failed = (title: string) => (error: unknown) => notify.error(title, errorDetail(error));

  const toggle = useMutation(optimistic(rulesKey(zoneId), (cached: RulesOverview, { phase, rule, enabled }: { phase: string; rule: RulesetRule; enabled: boolean }) => ({
    ...cached,
    phases: cached.phases.map((entry) => entry.phase !== phase ? entry : {
      ...entry, rules: entry.rules.map((other) => other.id === rule.id ? { ...other, enabled } : other),
    }),
  }), {
    mutationFn: ({ phase, rule, enabled }) => rulesApi.updateRule(zoneId, phase, rule.id!, { rule: { enabled } }),
    failed: t('rul_toggleFailed'),
    onSuccess: (result, { rule, enabled }) => {
      applyResult(result);
      notify.success(t(enabled ? 'rul_ruleEnabled' : 'rul_ruleDisabled'), ruleName(rule, t('rul_untitled')));
    },
  }));

  const move = useMutation({
    mutationFn: ({ phase, rule, index }: { phase: string; rule: RulesetRule; index: number }) =>
      rulesApi.updateRule(zoneId, phase, rule.id!, { position: { index } }),
    onSuccess: (result, { rule, index }) => {
      applyResult(result);
      notify.success(t('rul_ruleMoved', { position: index }), ruleName(rule, t('rul_untitled')));
    },
    onError: failed(t('rul_moveFailed')),
  });

  const duplicate = useMutation({
    mutationFn: ({ phase, rule }: { phase: string; rule: RulesetRule }) =>
      rulesApi.duplicateRule(zoneId, phase, rule.id!, { description: t('rul_copyOf', { name: ruleName(rule, t('rul_untitled')) }).slice(0, 500) }),
    onSuccess: (result) => {
      applyResult(result);
      notify.success(t('rul_ruleDuplicated'), t('rul_ruleDuplicatedHint'));
    },
    onError: failed(t('rul_duplicateFailed')),
  });

  const remove = (phase: string, rule: RulesetRule) => deleteWithUndo<RulesOverview>({
    queryKey: rulesKey(zoneId),
    hide: (cached) => ({
      ...cached,
      phases: cached.phases.map((entry) => {
        if (entry.phase !== phase || !entry.rules.some((other) => other.id === rule.id)) return entry;
        const rules = entry.rules.filter((other) => other.id !== rule.id);
        return { ...entry, rules, used: rules.length, remaining: Math.max(0, entry.limit - rules.length) };
      }),
    }),
    commit: () => rulesApi.deleteRule(zoneId, phase, rule.id!),
    message: t('ux_deleted', { name: ruleName(rule, t('rul_untitled')) }),
    invalidate: [['zone', zoneId, 'snapshots']],
  });

  const busyRuleId = [toggle, move, duplicate].find((mutation) => mutation.isPending)?.variables?.rule.id ?? null;

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (current?.rules ?? []).map((rule, index) => ({ rule, index })).filter(({ rule }) => !needle ||
      [rule.description, rule.expression, rule.action, rule.id].some((value) => typeof value === 'string' && value.toLowerCase().includes(needle)));
  }, [current, filter]);

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-96" />}>
      <SkeletonBlock className="h-14" />
      <div className="panel"><SkeletonRows rows={5} columns={5} /></div>
    </SplitView>;
  }
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!current || !data) return null;

  const plan = data.zone.plan;
  const regexAllowed = data.regexAllowed;
  const atQuota = current.used !== null && current.used >= current.limit;
  // A phase the plan does not include (custom error rules on Free): nothing to list or add.
  const unavailable = current.limit === 0 && !current.rules.length;
  const regexRules = regexAllowed ? 0 : current.rules.filter((rule) => typeof rule.expression === 'string' && usesRegex(rule.expression)).length;
  const editing = item && item !== 'new' ? current.rules.findIndex((rule) => rule.id === item) : -1;

  function onAction(action: RuleRowAction, rule: RulesetRule, index: number) {
    const phase = current!.phase;
    const total = current!.rules.length;
    switch (action) {
      case 'edit': return openRule(rule);
      case 'duplicate': return duplicate.mutate({ phase, rule });
      case 'top': return void commitPending(rulesKey(zoneId)).then(() => move.mutate({ phase, rule, index: 1 }));
      case 'up': return void commitPending(rulesKey(zoneId)).then(() => move.mutate({ phase, rule, index: index }));
      case 'down': return void commitPending(rulesKey(zoneId)).then(() => move.mutate({ phase, rule, index: index + 2 }));
      case 'bottom': return void commitPending(rulesKey(zoneId)).then(() => move.mutate({ phase, rule, index: total }));
      case 'template': return setTemplateForm({ kind: 'create', phase, rule: templateRuleFrom(rule) });
      case 'delete': return remove(phase, rule);
    }
  }

  const phaseList = <Panel title={t('rul_phases')} actions={<PlanBadge id={plan} />}>
    <nav className="fh-list" aria-label={t('rul_phases')}>
      {phases.map((phase) => <ListItem key={phase.phase} selected={phaseView && phase.phase === current.phase}
        onSelect={() => { setFilter(''); setSearch({ view: phase.phase, item: undefined }); }}
        title={label(phase)}
        trailing={phase.error
          ? <span className="inline-flex text-kumo-warning" title={phase.error}><WarningIcon size={14} aria-hidden /><span className="sr-only">{t('error')}</span></span>
          : <QuotaCount used={phase.used} limit={phase.limit} />}
        meta={<span className="mt-1 block pr-1"><QuotaBar used={phase.used ?? 0} limit={phase.limit} label={t('rul_quotaOf', { phase: label(phase) })} /></span>} />)}
      <SnippetsListItem zoneId={zoneId} plan={plan} selected={snippetsView}
        onSelect={() => { settlePending(); setSearch({ view: 'snippets', item: undefined }); }} />
      <PageRulesListItem zoneId={zoneId} selected={pageRulesView}
        onSelect={() => { settlePending(); setSearch({ view: 'page-rules', item: undefined }); }} />
      <ListItem selected={settingsView} title={t('rs_title')} trailing={<GearSixIcon size={14} className="text-kumo-subtle" aria-hidden />}
        onSelect={() => { settlePending(); setSearch({ view: 'settings', item: undefined }); }} />
    </nav>
  </Panel>;

  return <div className="grid gap-4">
    <SplitView listWidth="17rem" list={phaseList}>
      {snippetsView ? <SnippetsPanel zoneId={zoneId} plan={plan} regexAllowed={regexAllowed} item={item}
        onItem={(next) => setSearch({ view: 'snippets', item: next }, next !== undefined)} />
      : settingsView ? <><UrlNormalizationPanel zoneId={zoneId} /><ManagedTransformsPanel zoneId={zoneId} /></>
      : pageRulesView ? <PageRulesPanel zoneId={zoneId}
        onDraft={(phase, rule) => { setFilter(''); setSeed(rule); setSearch({ view: phase, item: 'new' }, false); }}
        onSettings={() => setSearch({ view: 'settings', item: undefined }, false)} /> : <>
        <Panel
          title={label(current)}
          description={phaseDescription(t, current.phase)}
          actions={<>
            <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
              loading={overview.isFetching} onClick={() => void overview.refetch()} />
            <Button size="sm" icon={BooksIcon} onClick={() => setLibraryOpen(true)}>{t('rul_templates')}</Button>
            {canWrite && !current.error && !unavailable && <Button size="sm" icon={BracketsCurlyIcon} onClick={() => { settlePending(); setJsonOpen(true); }}>{t('rul_editJson')}</Button>}
            {canWrite && !current.error && !unavailable && <Button size="sm" variant="primary" icon={PlusIcon} disabled={atQuota}
              title={atQuota ? t('rul_quotaReached', { limit: current.limit }) : undefined}
              onClick={() => { settlePending(); setSeed(undefined); setSearch({ view: current.phase, item: 'new' }, false); }}>{t('rul_addRule')}</Button>}
          </>}
        >
          {current.error ? <div className="p-4"><Banner variant="error" size="sm" description={current.error} /></div>
          : unavailable ? <EmptyState icon={LockSimpleIcon} title={t('rul_phaseUnavailable', { phase: label(current) })} description={t('rul_phaseUnavailableHint')} /> : <>
            <Toolbar end={<span className="inline-flex items-center gap-2">
              <span className="text-xs text-kumo-subtle">{t('rul_quota')}</span>
              <span className="w-24"><QuotaBar used={current.used ?? 0} limit={current.limit} label={t('rul_quotaOf', { phase: label(current) })} /></span>
              <QuotaCount used={current.used} limit={current.limit} />
            </span>}>
              <SearchField value={filter} onChange={setFilter} placeholder={t('rul_filterRules')} />
            </Toolbar>
            {regexRules > 0 && <div className="border-b border-kumo-hairline px-4 py-2.5">
              <Banner variant="alert" size="sm" description={t('rul_regexRulesNotice', { count: regexRules })} />
            </div>}
            {current.rules.length === 0
              ? <EmptyState icon={ShieldCheckIcon} title={t('rul_emptyTitle')} description={t(canWrite ? 'rul_emptyDescription' : 'rul_emptyReadOnly')} />
              : rows.length === 0
                ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} description={t('rul_filterEmpty')} />
                : <RulesTable rows={rows} total={current.rules.length} regexAllowed={regexAllowed} canWrite={canWrite} busyRuleId={busyRuleId}
                  onOpen={openRule}
                  onToggle={(rule, enabled) => rule.id && toggle.mutate({ phase: current.phase, rule, enabled })}
                  onAction={onAction} />}
          </>}
        </Panel>
        {current.phase === 'http_custom_errors' && !unavailable && <><ErrorAssetsPanel zoneId={zoneId} /><ErrorPagesPanel zoneId={zoneId} /></>}
        {current.phase === 'http_request_late_transform' && <ManagedTransformsPanel zoneId={zoneId} direction="request" />}
        {current.phase === 'http_response_headers_transform' && <ManagedTransformsPanel zoneId={zoneId} direction="response" />}
        {!unavailable && <RuleTester zoneId={zoneId} zoneName={data.zone.name} phase={current.phase} phaseLabel={label(current)} />}
      </>}
    </SplitView>

    {phaseView && item === 'new' && canWrite && !current.error && <RuleEditor key={'new:' + current.phase} zoneId={zoneId} phase={current} plan={plan}
      regexAllowed={regexAllowed} target={{ kind: 'create', seed }} onClose={closeEditor}
      onSaved={(result) => {
        applyResult(result);
        notify.success(t('rul_ruleCreated'), result.rule ? ruleName(result.rule, t('rul_untitled')) : undefined);
        closeEditor();
      }} />}
    {phaseView && editing >= 0 && (canWrite
      ? <RuleEditor key={'edit:' + item} zoneId={zoneId} phase={current} plan={plan} regexAllowed={regexAllowed}
        target={{ kind: 'edit', rule: current.rules[editing]! }} onClose={closeEditor}
        onSaved={(result) => {
          applyResult(result);
          notify.success(result.changed ? t('rul_ruleSaved') : t('rul_noChanges'), result.rule ? ruleName(result.rule, t('rul_untitled')) : undefined);
          closeEditor();
        }} />
      : <RuleDetail phase={current} rule={current.rules[editing]!} index={editing} onClose={closeEditor} />)}

    {jsonOpen && <PhaseJsonEditor zoneId={zoneId} phase={current} regexAllowed={regexAllowed} onClose={() => setJsonOpen(false)}
      onSaved={(result) => {
        if (result.changed) applyRuleset(result.phase, result.ruleset);
        setJsonOpen(false);
        notify.success(result.changed ? t('rul_phaseSaved') : t('rul_noChanges'), result.snapshotId ? t('rul_snapshotHint') : undefined);
      }} />}
    {libraryOpen && <TemplatePicker currentPhase={current.phase} canWrite={canWrite}
      availablePhases={phases.filter((phase) => !phase.error && phase.limit !== 0).map((phase) => phase.phase)}
      onClose={() => setLibraryOpen(false)}
      onUse={(template) => {
        setLibraryOpen(false);
        setFilter('');
        setSeed(ruleFromTemplate(template));
        setSearch({ view: template.phase, item: 'new' }, false);
      }} />}
    {templateForm && <TemplateFormModal target={templateForm} categories={templateCategories(templates.data)}
      onClose={() => setTemplateForm(null)} />}
  </div>;
}
