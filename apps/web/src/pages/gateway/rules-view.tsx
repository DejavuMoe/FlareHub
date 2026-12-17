import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowDownIcon, ArrowLineDownIcon, ArrowLineUpIcon, ArrowUpIcon, FunnelIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import type { GatewayFilter, GatewayRule } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../../components/data-table';
import { EmptyState, Panel, PanelError, RowActions, SearchField, SkeletonRows, Toolbar } from '../../components/layout';
import { Segmented } from '../../components/workbench-ui';
import { gatewayApi, gatewayKeys, type RuleList } from '../../lib/api-gateway';
import { optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { commitPending, deleteWithUndo, notifyWithUndo } from '../../lib/undo';
import { ActionLabel, ExpressionSummary, RULE_VIEWS, VIEW_FILTER, useCatalog, useGatewayLists, useNames, type RuleView } from './common';
import { RuleDialog } from './rule-dialog';

type Move = 'top' | 'up' | 'down' | 'bottom';

/** The ids of one filter's rules after moving one of them. */
function moved(ids: string[], id: string, move: Move): string[] {
  const from = ids.indexOf(id);
  const to = { top: 0, up: from - 1, down: from + 1, bottom: ids.length - 1 }[move];
  if (from < 0 || to < 0 || to >= ids.length || to === from) return ids;
  const next = ids.filter((other) => other !== id);
  next.splice(to, 0, id);
  return next;
}

/** The cached rules with one filter in a new order: its precedence values handed out again, like the server does. */
function reordered(data: RuleList, filter: GatewayFilter, ids: string[]): RuleList {
  const ofFilter = data.rules.filter((rule) => rule.filter === filter);
  const slots = ofFilter.map((rule) => rule.precedence).sort((a, b) => a - b);
  const position = new Map(ids.map((id, index) => [id, index]));
  const rules = data.rules.map((rule) => rule.filter === filter && position.has(rule.id) ? { ...rule, precedence: slots[position.get(rule.id)!] ?? rule.precedence } : rule);
  return { rules: rules.sort((a, b) => a.precedence - b.precedence) };
}

export function RulesView({ accountId, view, canWrite, onView }: {
  accountId: string;
  view: RuleView;
  canWrite: boolean;
  onView: (view: RuleView) => void;
}) {
  const { t } = useTranslation();
  const filter = VIEW_FILTER[view];
  const key = gatewayKeys.rules(accountId);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => gatewayApi.rules(accountId, signal) });
  const catalog = useCatalog(accountId);
  const lists = useGatewayLists(accountId);
  const names = useNames(catalog.data, lists.data?.lists);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<GatewayRule | 'new' | null>(null);

  const all = list.data?.rules ?? [];
  const rules = all.filter((rule) => rule.filter === filter);
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle ? rules.filter((rule) => [rule.name, rule.description, rule.traffic, rule.identity].some((value) => value.toLowerCase().includes(needle))) : rules;
  }, [rules, search]);

  const toggle = useMutation(optimistic(key, (data: RuleList, v: { rule: GatewayRule; enabled: boolean }) => ({
    rules: data.rules.map((rule) => rule.id === v.rule.id ? { ...rule, enabled: v.enabled } : rule),
  }), {
    mutationFn: (v) => gatewayApi.toggleRule(accountId, v.rule.id, v.enabled),
    failed: t('gw_toggleFailed'),
    onSuccess: (_result, v) => notifyWithUndo(t(v.enabled ? 'gw_ruleEnabled' : 'gw_ruleDisabled', { name: v.rule.name }),
      () => toggle.mutate({ rule: v.rule, enabled: !v.enabled })),
  }));

  const move = useMutation(optimistic(key, (data: RuleList, v: { rule: GatewayRule; ids: string[] }) => reordered(data, filter, v.ids), {
    mutationFn: (v) => gatewayApi.reorderRules(accountId, filter, v.ids),
    failed: t('gw_moveFailed'),
    onSuccess: (_result, v) => notify.success(t('gw_ruleMoved', { position: v.ids.indexOf(v.rule.id) + 1 }), v.rule.name),
  }));

  const reorder = (rule: GatewayRule, direction: Move) => {
    // A rule deleted a moment ago is gone first, so the new order lists exactly the rules Cloudflare has.
    void commitPending(key).then(() => {
      const current = (list.data?.rules ?? []).filter((other) => other.filter === filter).map((other) => other.id);
      const ids = moved(current, rule.id, direction);
      if (ids !== current) move.mutate({ rule, ids });
    });
  };

  const remove = (rule: GatewayRule) => deleteWithUndo<RuleList>({
    queryKey: key,
    hide: (data) => ({ rules: data.rules.filter((other) => other.id !== rule.id) }),
    message: t('ux_deleted', { name: rule.name }),
    commit: () => gatewayApi.removeRule(accountId, rule.id),
  });

  const counts = (target: RuleView) => all.filter((rule) => rule.filter === VIEW_FILTER[target]).length;
  const busy = move.isPending ? move.variables?.rule.id : undefined;
  const columns = [
    { header: <span className="sr-only">{t('gw_order')}</span>, width: '3rem' },
    { header: t('gw_rule') },
    { header: t('gw_action'), width: '9.5rem' },
    { header: t('gw_traffic'), width: '38%' },
    { header: t('gw_enabled'), width: '5.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <>
    <Segmented label={t('gw_filters')} value={view} onChange={onView}
      options={RULE_VIEWS.map((value) => ({ value, label: <span>{t('gw_filter_' + VIEW_FILTER[value])}<span className="ml-1.5 tabular-nums text-kumo-subtle">{list.data ? counts(value) : ''}</span></span> }))} />
    <Panel title={t('gw_policies_' + filter)} description={t('gw_policiesHint_' + filter)}
      actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => { void commitPending(key); setEditing('new'); }}>{t('gw_addRule')}</Button>}>
      {rules.length > 0 && <Toolbar>
        <SearchField value={search} onChange={setSearch} placeholder={t('gw_searchRules')} label={t('gw_searchRules')} />
      </Toolbar>}
      {list.isPending ? <SkeletonRows rows={5} columns={5} />
        : list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
          : !rules.length ? <EmptyState icon={FunnelIcon} title={t('gw_noRules_' + filter)} description={t(canWrite ? 'gw_noRulesHint' : 'gw_noRulesReadOnly')} />
            : !shown.length ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} description={t('gw_noRuleMatches', { search })}
              action={<Button size="sm" onClick={() => setSearch('')}>{t('ux_clearFilters')}</Button>} />
              : <DataTable label={t('gw_policies_' + filter)} columns={columns} minWidth="56rem">
                {shown.map((rule) => {
                  const index = rules.indexOf(rule);
                  const locked = rule.readOnly || !canWrite;
                  return <Table.Row key={rule.id} data-selected={busy === rule.id || undefined}>
                    <Table.Cell className="tabular-nums text-kumo-subtle">{index + 1}</Table.Cell>
                    <Table.Cell>
                      <button type="button" className="grid min-w-0 cursor-pointer gap-0.5 text-left" onClick={() => setEditing(rule)}>
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-medium hover:underline">{rule.name}</span>
                          {rule.readOnly && <Badge variant="outline">{t('gw_shared')}</Badge>}
                          {rule.scheduled && <Badge variant="outline">{t('gw_scheduled')}</Badge>}
                        </span>
                        {rule.description && <span className="truncate text-xs text-kumo-subtle">{rule.description}</span>}
                      </button>
                    </Table.Cell>
                    <Table.Cell><ActionLabel action={rule.action} /></Table.Cell>
                    <Table.Cell>
                      <div className="grid min-w-0 gap-1">
                        <ExpressionSummary filter={filter} expression={rule.traffic} names={names} />
                        {(rule.identity || rule.devicePosture) && <span className="flex flex-wrap gap-1">
                          {rule.identity && <Badge variant="secondary">{t('gw_withIdentity')}</Badge>}
                          {rule.devicePosture && <Badge variant="secondary">{t('gw_withPosture')}</Badge>}
                        </span>}
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      <Switch size="sm" aria-label={t('gw_toggleRule', { name: rule.name })} checked={rule.enabled} disabled={locked}
                        onCheckedChange={(enabled) => toggle.mutate({ rule, enabled })} />
                    </Table.Cell>
                    <Table.Cell className="text-right">
                      <RowActions label={t('gw_ruleActions', { name: rule.name })} actions={[
                        { label: t(locked ? 'gw_view' : 'edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(rule) },
                        !locked && !search && index > 0 && { label: t('gw_moveTop'), icon: ArrowLineUpIcon, separated: true, onSelect: () => reorder(rule, 'top') },
                        !locked && !search && index > 0 && { label: t('gw_moveUp'), icon: ArrowUpIcon, onSelect: () => reorder(rule, 'up') },
                        !locked && !search && index < rules.length - 1 && { label: t('gw_moveDown'), icon: ArrowDownIcon, onSelect: () => reorder(rule, 'down') },
                        !locked && !search && index < rules.length - 1 && { label: t('gw_moveBottom'), icon: ArrowLineDownIcon, onSelect: () => reorder(rule, 'bottom') },
                        !locked && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
                      ]} />
                    </Table.Cell>
                  </Table.Row>;
                })}
              </DataTable>}
      {rules.length > 0 && <p className="m-0 border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">{t('gw_orderHint')}</p>}
    </Panel>
    {editing && <RuleDialog key={editing === 'new' ? 'new' : editing.id} accountId={accountId} filter={filter} rule={editing === 'new' ? undefined : editing}
      readOnly={!canWrite || (editing !== 'new' && editing.readOnly)} catalog={catalog.data} lists={lists.data?.lists ?? []} onClose={() => setEditing(null)} />}
  </>;
}
