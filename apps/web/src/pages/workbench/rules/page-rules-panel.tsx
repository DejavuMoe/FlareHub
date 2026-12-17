import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { convertPageRule, type ConvertedPhase, type PageRuleAction } from '@flarehub/shared';
import { ArrowsClockwiseIcon, ArrowSquareOutIcon, MagicWandIcon, TrashIcon, WarningIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useCan } from '../../../components/access';
import { EmptyState, ListItem, Panel, RowActions, SkeletonRows, Toolbar } from '../../../components/layout';
import { QuotaBar, QuotaCount } from '../../../components/rules-ui';
import { ErrorNotice, Modal } from '../../../components/ui';
import { pageRuleKeys, pageRulesApi, type PageRule, type PageRulesOverview } from '../../../lib/api-page-rules';
import type { RulesetRule } from '../../../lib/api-rules';
import { optimistic } from '../../../lib/optimistic';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { explainAction, langOf } from '../../../lib/wirefilter';
import { phaseLabel } from './phases';

export function usePageRules(zoneId: string) {
  return useQuery({ queryKey: pageRuleKeys.overview(zoneId), queryFn: ({ signal }) => pageRulesApi.overview(zoneId, signal) });
}

/** The rule types list entry: only while the zone has Page Rules (or the view is open). */
export function PageRulesListItem({ zoneId, selected, onSelect }: { zoneId: string; selected: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  const query = usePageRules(zoneId);
  const data = query.data;
  if (!selected && !data?.rules.length) return null;
  return <ListItem selected={selected} onSelect={onSelect} title={t('pr_title')}
    trailing={<><Badge variant="outline">{t('pr_legacy')}</Badge><QuotaCount used={data ? data.rules.length : null} limit={data?.limit ?? 0} /></>}
    meta={data && <span className="mt-1 block pr-1"><QuotaBar used={data.rules.length} limit={data.limit} label={t('pr_quota')} /></span>} />;
}

/** A duration in the largest whole unit (30 days, 2 hours …). */
function duration(seconds: number, language: string | undefined) {
  const [unit, size] = ([['day', 86_400], ['hour', 3_600], ['minute', 60]] as const).find(([, step]) => seconds >= step && seconds % step === 0) ?? ['second', 1];
  return new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'long' }).format(seconds / size);
}

/** How one Page Rule setting reads: its name and value. */
export function settingText(t: TFunction, action: PageRuleAction, language: string | undefined): string {
  const name = t('pr_set_' + action.id, { defaultValue: action.id });
  const { value } = action;
  if (value === undefined || value === null) return name;
  if (value === 'on' || value === 'off') return `${name}: ${t(value === 'on' ? 'pr_on' : 'pr_off')}`;
  if (action.id === 'forwarding_url' && typeof value === 'object') {
    const target = value as { url?: string; status_code?: number };
    return `${name}: ${target.status_code ?? 301} → ${target.url ?? ''}`;
  }
  if (action.id === 'cache_level' && typeof value === 'string') return `${name}: ${t('pr_cacheLevel_' + value, { defaultValue: value })}`;
  // The configuration rule editor's labels for the same values.
  if (['security_level', 'ssl', 'polish'].includes(action.id) && typeof value === 'string') return `${name}: ${t(`rul_cfgv_${action.id}_${value}`, { defaultValue: value })}`;
  if (typeof value === 'number' && /ttl/.test(action.id)) {
    return `${name}: ${value === 0 && action.id === 'browser_cache_ttl' ? t('pr_respectHeaders') : duration(value, language)}`;
  }
  if (typeof value === 'object') return `${name}: ${JSON.stringify(value)}`;
  return `${name}: ${String(value)}`;
}

/**
 * Page Rules of a zone, in evaluation order: turn one on or off, delete it, or convert it into drafts of modern rules
 * that open in the rule editor (`onDraft`). `onSettings` opens the rules settings, for Managed Transforms.
 */
export function PageRulesPanel({ zoneId, onDraft, onSettings }: {
  zoneId: string;
  onDraft: (phase: ConvertedPhase, rule: RulesetRule) => void;
  onSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const key = pageRuleKeys.overview(zoneId);
  const query = usePageRules(zoneId);
  const [converting, setConverting] = useState<PageRule | null>(null);

  const toggle = useMutation(optimistic(key, (data: PageRulesOverview, { rule, status }: { rule: PageRule; status: PageRule['status'] }) => ({
    ...data, rules: data.rules.map((item) => item.id === rule.id ? { ...item, status } : item),
  }), {
    mutationFn: ({ rule, status }) => pageRulesApi.update(zoneId, rule.id, { status }),
    failed: t('pr_toggleFailed'),
    onSuccess: (_, { rule, status }) => notifyWithUndo(t(status === 'active' ? 'pr_enabled' : 'pr_disabled', { pattern: rule.pattern }),
      () => toggle.mutate({ rule, status: status === 'active' ? 'disabled' : 'active' })),
  }));

  const remove = (rule: PageRule) => deleteWithUndo<PageRulesOverview>({
    queryKey: key,
    hide: (data) => ({ ...data, rules: data.rules.filter((item) => item.id !== rule.id) }),
    commit: () => pageRulesApi.remove(zoneId, rule.id),
    message: t('pr_deleted', { pattern: rule.pattern }),
  });

  const data = query.data;
  return <Panel title={t('pr_title')} description={t('pr_description')}
    actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
      loading={query.isFetching} onClick={() => void query.refetch()} />}>
    {query.isPending ? <SkeletonRows rows={4} columns={5} />
      : query.isError ? <div className="p-4"><ErrorNotice error={query.error} retry={() => void query.refetch()} /></div>
        : !data?.rules.length ? <EmptyState icon={MagicWandIcon} title={t('pr_emptyTitle')} description={t('pr_emptyDescription')} />
          : <>
            <Toolbar end={<span className="inline-flex items-center gap-2">
              <span className="text-xs text-kumo-subtle">{t('pr_quota')}</span>
              <span className="w-24"><QuotaBar used={data.rules.length} limit={data.limit} label={t('pr_quota')} /></span>
              <QuotaCount used={data.rules.length} limit={data.limit} />
            </span>}>
              <span className="text-xs text-kumo-subtle">{t('pr_orderHint')}</span>
            </Toolbar>
            <div className="overflow-x-auto">
              <Table layout="fixed" className="data-table min-w-[44rem] text-sm" aria-label={t('pr_title')}>
                <colgroup>
                  <col className="w-12" />
                  <col className="w-[34%]" />
                  <col />
                  <col className="w-20" />
                  <col className="w-14" />
                </colgroup>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>#</Table.Head>
                    <Table.Head>{t('pr_colPattern')}</Table.Head>
                    <Table.Head>{t('pr_colSettings')}</Table.Head>
                    <Table.Head>{t('pr_colEnabled')}</Table.Head>
                    <Table.Head><span className="sr-only">{t('moreActions')}</span></Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {data.rules.map((rule, index) => <Table.Row key={rule.id}>
                    <Table.Cell className="tabular-nums text-kumo-subtle">{index + 1}</Table.Cell>
                    <Table.Cell><code className="block truncate font-mono text-xs" title={rule.pattern}>{rule.pattern}</code></Table.Cell>
                    <Table.Cell>
                      <ul className="grid gap-0.5 text-xs">
                        {rule.actions.map((action) => {
                          const line = settingText(t, action, i18n.resolvedLanguage);
                          return <li key={action.id} className="truncate" title={line}>{line}</li>;
                        })}
                      </ul>
                    </Table.Cell>
                    <Table.Cell>
                      <Switch aria-label={t('pr_toggle', { pattern: rule.pattern })} checked={rule.status === 'active'} disabled={!canWrite}
                        onCheckedChange={(active) => toggle.mutate({ rule, status: active ? 'active' : 'disabled' })} />
                    </Table.Cell>
                    <Table.Cell className="text-right">
                      <RowActions label={t('pr_actions', { pattern: rule.pattern })} actions={[
                        { label: t('pr_convert'), icon: MagicWandIcon, onSelect: () => setConverting(rule) },
                        canWrite && { label: t('pr_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
                      ]} />
                    </Table.Cell>
                  </Table.Row>)}
                </Table.Body>
              </Table>
            </div>
          </>}
    {converting && <ConvertDialog rule={converting} canWrite={canWrite} onClose={() => setConverting(null)}
      onDraft={(phase, rule) => { setConverting(null); onDraft(phase, rule); }}
      onSettings={() => { setConverting(null); onSettings(); }} />}
  </Panel>;
}

/** The drafts a Page Rule converts into, each opening in the rule editor; then what has to happen elsewhere. */
function ConvertDialog({ rule, canWrite, onClose, onDraft, onSettings }: {
  rule: PageRule;
  canWrite: boolean;
  onClose: () => void;
  onDraft: (phase: ConvertedPhase, rule: RulesetRule) => void;
  onSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  const out = convertPageRule(rule, t('pr_draftDescription', { pattern: rule.pattern }));
  const settingName = (id: string) => t('pr_set_' + id, { defaultValue: id });
  const names = (ids: string[]) => new Intl.ListFormat(i18n.resolvedLanguage, { type: 'conjunction' }).format(ids.map(settingName));
  const nothing = !out.rules.length && !out.transforms.length;

  return <Modal size="xl" title={t('pr_convertTitle', { pattern: rule.pattern })} description={t('pr_convertDescription')} onClose={onClose}>
    <div className="grid gap-4">
      {nothing && <Banner variant="alert" size="sm" description={t('pr_convertNothing')} />}
      {out.rules.map((draft, index) => <section key={index} className="grid gap-2 rounded-lg border border-kumo-line p-3" aria-label={phaseLabel(t, draft.phase)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-sm font-medium">{phaseLabel(t, draft.phase)} · {explainAction(draft.rule.action, draft.rule.action_parameters, lang)}</div>
            <div className="text-xs text-kumo-subtle">{t('pr_takesOver', { settings: names(draft.from) })}</div>
          </div>
          {canWrite && <Button size="sm" variant={index === 0 ? 'primary' : 'secondary'} icon={ArrowSquareOutIcon}
            onClick={() => onDraft(draft.phase, draft.rule as RulesetRule)}>{t('pr_openDraft')}</Button>}
        </div>
        <pre className="code-block m-0 max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs">{draft.rule.expression}</pre>
        <pre className="code-block m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs" role="region" tabIndex={0} aria-label={t('pr_parameters')}>
          {JSON.stringify(draft.rule.action_parameters, null, 2)}
        </pre>
      </section>)}
      {out.transforms.length > 0 && <section className="grid gap-2 rounded-lg border border-kumo-line p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('mt_title')}</div>
            <div className="text-xs text-kumo-subtle">{t('pr_transformsHint', {
              names: new Intl.ListFormat(i18n.resolvedLanguage, { type: 'conjunction' }).format(out.transforms.map((item) => t('mt_quoted', { name: t('mt_name_' + item.id) }))),
              settings: new Intl.ListFormat(i18n.resolvedLanguage, { type: 'conjunction' }).format(out.transforms.map((item) => t('mt_quoted', { name: settingName(item.from) }))),
            })}</div>
          </div>
          <Button size="sm" variant="secondary" onClick={onSettings}>{t('pr_openSettings')}</Button>
        </div>
      </section>}
      {out.unconverted.length > 0 && <section className="grid gap-1.5 rounded-lg border border-kumo-line bg-kumo-elevated p-3 text-sm">
        <div className="flex items-center gap-1.5 font-medium"><WarningIcon size={14} className="text-kumo-warning" aria-hidden />{t('pr_unconverted')}</div>
        <ul className="grid list-disc gap-1 pl-5 text-kumo-subtle">
          {out.unconverted.map((item) => <li key={item.id}>
            <span className="text-kumo-default">{settingText(t, rule.actions.find((action) => action.id === item.id) ?? { id: item.id }, i18n.resolvedLanguage)}</span>
            {' — '}{t('pr_reason_' + item.reason)}
          </li>)}
        </ul>
      </section>}
      <ul className="grid list-disc gap-1 pl-5 text-xs text-kumo-subtle">
        {out.notes.map((note) => <li key={note}>{t('pr_note_' + note)}</li>)}
        <li>{t('pr_note_order')}</li>
        <li>{t('pr_note_disable')}</li>
      </ul>
    </div>
  </Modal>;
}
