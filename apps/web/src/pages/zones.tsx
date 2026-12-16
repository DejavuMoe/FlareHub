import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, BuildingsIcon, CheckCircleIcon, ClockCounterClockwiseIcon, CloudArrowDownIcon, GlobeSimpleIcon, HourglassIcon,
  ListMagnifyingGlassIcon, MagnifyingGlassIcon, PlusIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useRouter } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, VirtualRows } from '../components/data-table';
import { EmptyState, PageHeader, PanelError, SearchField, SkeletonRows, Stat, Toolbar } from '../components/layout';
import { DateValue, ErrorNotice, Select, StatusBadge } from '../components/ui';
import { PlanBadge, Segmented } from '../components/workbench-ui';
import { AddZoneDialog, useZoneActions } from '../components/zone-actions';
import {
  accountsQuery, api, ApiError, credentialsQuery, endpoint, queryClient, refreshAssets, zonesQuery,
} from '../lib/api';
import { useCommands, useRecentZones } from '../lib/commands';
import { hotkey } from '../lib/hotkeys';
import { isHostname, isIp } from '../lib/intents';
import { zoneTransitionName } from '../lib/navigation';
import { formatSort, sortRows, useUrlSort } from '../lib/table-sort';
import { useSearchState, useSearchText } from '../lib/search-state';
import { rememberAccount } from '../lib/account-context';
import { notify } from '../lib/toast';
import { usePrincipal } from './auth';
import { can } from '../lib/permissions';
import { ReadOnlyHint } from '../components/access';

const STATUS_FILTERS = ['all', 'active', 'pending', 'paused'] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

/**
 * Every zone of every account. The search, the account, the status and the order are in the URL (`q`, `account`,
 * `status`, `sort`), so a filtered list survives a refresh and can be shared; `zone` narrows it to one zone (links
 * from notifications). Choosing an account also makes it the one account pages open in.
 */
export function ZonesPage() {
  const { t, i18n } = useTranslation();
  const user = usePrincipal();
  const navigate = useNavigate();
  const router = useRouter();
  const [sort, toggleSort] = useUrlSort();
  const [search, setSearch] = useSearchText('q');
  const [filters, setFilters] = useSearchState({ account: '', status: 'all', zone: '' });
  const account = filters.account;
  const status: StatusFilter = STATUS_FILTERS.find((value) => value === filters.status) ?? 'all';
  const selectedZone = filters.zone || undefined;
  const setAccount = (next: string) => {
    if (next) rememberAccount(next);
    setFilters({ account: next });
  };
  const setStatus = (next: StatusFilter) => setFilters({ status: next });
  const [adding, setAdding] = useState(false);
  const zones = useQuery(zonesQuery);
  const accounts = useQuery(accountsQuery);
  const canSync = can(user, 'credential:manage');
  const canManage = can(user, 'zone:manage');
  const { menu, dialogs } = useZoneActions();
  const sync = useMutation({
    mutationFn: async () => {
      const { credentials } = await queryClient.fetchQuery(credentialsQuery);
      if (!credentials.length) throw new ApiError(400, 'no_credentials');
      let failed = false;
      for (const credential of credentials) {
        try {
          await api(endpoint('/credentials', credential.id) + '/sync', { method: 'POST' });
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) throw error;
          failed = true;
        }
      }
      if (failed) throw new ApiError(400, 'sync_failed');
    },
    onSuccess: () => notify.success(t('synced')),
    onSettled: () => Promise.all([
      refreshAssets(),
      queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey }),
    ]),
  });
  const assets = zones.data?.zones ?? [];
  const accountNames = new Map(accounts.data?.accounts.map((item) => [item.cfAccountId, item.name]));
  for (const asset of assets) {
    if (!accountNames.has(asset.cfAccountId)) accountNames.set(asset.cfAccountId, asset.accountName ?? asset.cfAccountId);
  }
  const stateOf = (asset: (typeof assets)[number]): StatusFilter => asset.paused ? 'paused' : asset.status === 'active' ? 'active' : 'pending';
  const needle = search.trim().toLowerCase();
  const filtered = assets.filter((asset) => (
    (!selectedZone || selectedZone === asset.cfZoneId)
    && (!account || account === asset.cfAccountId)
    && (status === 'all' || stateOf(asset) === status)
    && asset.name.toLowerCase().includes(needle)
  ));
  const sorted = sortRows(filtered, sort, {
    name: (asset) => asset.name,
    account: (asset) => accountNames.get(asset.cfAccountId),
    plan: (asset) => asset.planName,
    status: (asset) => stateOf(asset),
    synced: (asset) => asset.syncedAt,
  }, i18n.resolvedLanguage);
  const counts = {
    active: assets.filter((asset) => stateOf(asset) === 'active').length,
    pending: assets.filter((asset) => stateOf(asset) === 'pending').length,
  };
  const open = (zoneId: string) => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'dns' } });
  // The whole row opens the zone, so hovering anywhere on it loads the zone page's code, as hovering its link does.
  const preload = (zoneId: string) => void router.preloadRoute({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'dns' } }).catch(() => undefined);
  const term = search.trim();
  const filtering = Boolean(term || account || status !== 'all' || selectedZone);
  // Clears the filters, keeps the order.
  const clearFilters = () => void navigate({ to: '/', search: { sort: formatSort(sort) }, replace: true });
  // A value that is not a zone name (an IP, a hostname inside a zone) is a DNS question: offer the reverse lookup.
  const lookup = term && (isIp(term) || isHostname(term)) ? term : null;
  const recent = useRecentZones().filter((item) => assets.some((asset) => asset.cfZoneId === item.zoneId)).slice(0, 5);

  useCommands([
    canManage && { id: 'zones.add', title: t('zn_add'), icon: PlusIcon, shortcut: 'c', keywords: 'new zone domain 添加 域名', run: () => setAdding(true) },
    canSync && { id: 'zones.sync', title: t('syncCredentials'), icon: CloudArrowDownIcon, keywords: 'sync cloudflare 同步', run: () => sync.mutate() },
    { id: 'zones.refresh', title: t('refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'reload 刷新', run: () => void refreshAssets() },
  ]);

  return <>
    <PageHeader title={t('nav_zones')} description={t('zn_description')} meta={<ReadOnlyHint needs={['zone:manage', 'credential:manage']} />} actions={<>
      <Button variant="ghost" shape="square" icon={ArrowsClockwiseIcon} loading={zones.isFetching || accounts.isFetching}
        aria-label={t('refresh')} {...hotkey('r')} onClick={() => void refreshAssets()} />
      {canSync && <Button icon={CloudArrowDownIcon} loading={sync.isPending} data-tip={t('ux_syncHint')}
        onClick={() => sync.mutate()}>{t('syncCredentials')}</Button>}
      {canManage && assets.length > 0 && <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setAdding(true)}>{t('zn_add')}</Button>}
    </>} />
    <ErrorNotice error={sync.error} />
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat label={t('zones')} icon={GlobeSimpleIcon} value={zones.data ? assets.length.toLocaleString() : '—'} />
      <Stat label={t('accounts')} icon={BuildingsIcon} value={zones.data ? accountNames.size.toLocaleString() : '—'} />
      <Stat label={t('active')} icon={CheckCircleIcon} value={zones.data ? counts.active.toLocaleString() : '—'} />
      <Stat label={t('zn_pending')} icon={HourglassIcon} value={zones.data ? counts.pending.toLocaleString() : '—'} />
    </div>
    {recent.length > 0 && !filtering && <nav aria-label={t('ux_recentZones')} className="fh-recent">
      <span className="fh-recent-label"><ClockCounterClockwiseIcon size={14} aria-hidden />{t('ux_recentZones')}</span>
      {recent.map((item) => <Link key={item.zoneId} to="/zones/$zoneId" params={{ zoneId: item.zoneId }} search={{ tab: 'dns' }}
        className="fh-chip">{item.name}</Link>)}
    </nav>}
    <section className="panel overflow-clip">
      <Toolbar end={zones.data && <span className="text-sm text-kumo-subtle tabular-nums">{t('zoneCount', { count: filtered.length })}</span>}>
        <SearchField value={search} onChange={setSearch} placeholder={t('searchZones')} />
        <Select aria-label={t('account')} size="sm" value={account} onChange={setAccount} className="w-52 max-w-full"
          options={[{ value: '', label: t('allAccounts') }, ...[...accountNames].map(([id, name]) => ({ value: id, label: name }))]} />
        <Segmented label={t('status')} value={status} onChange={setStatus} options={[
          { value: 'all', label: t('zn_all') }, { value: 'active', label: t('active') },
          { value: 'pending', label: t('zn_pending') }, { value: 'paused', label: t('zn_pausedFilter') },
        ]} />
        {filtering && <Button size="sm" variant="ghost" onClick={clearFilters}>{t('ux_clearFilters')}</Button>}
      </Toolbar>
      {accounts.isError && <PanelError error={accounts.error} retry={() => void accounts.refetch()} />}
      {zones.isPending ? <SkeletonRows rows={8} columns={5} />
        : zones.isError ? <PanelError error={zones.error} retry={() => void zones.refetch()} />
          : !filtered.length ? (assets.length || selectedZone
            // Filtered to nothing: name what was searched and offer the way on.
            ? <EmptyState icon={MagnifyingGlassIcon} title={term ? t('ux_noMatchesFor', { query: term }) : t('noMatches')}
              description={lookup ? t('ux_zoneLookupHint') : t('ux_noMatchesHint')}
              // "Clear filters" already sits in the toolbar right above; the empty state only adds the way on.
              action={lookup ? <Button variant="primary" icon={ListMagnifyingGlassIcon}
                onClick={() => void navigate({ to: '/dns/reverse-search', search: { q: lookup } })}>{t('ux_searchAllAccounts', { value: lookup })}</Button> : undefined} />
            : <EmptyState icon={GlobeSimpleIcon} title={t('zn_emptyTitle')} description={t(canSync ? 'zonesEmpty' : 'zonesEmptyViewer')}
              action={canManage ? <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setAdding(true)}>{t('zn_add')}</Button> : undefined} />)
            : <DataTable label={t('nav_zones')} minWidth="46rem" sort={sort} onSort={toggleSort} columns={[
              { header: t('zone'), sortKey: 'name' },
              { header: t('account'), width: '22%', sortKey: 'account' },
              { header: t('plan'), width: '7rem', sortKey: 'plan' },
              { header: t('status'), width: '7rem', sortKey: 'status' },
              { header: t('lastSynced'), width: '10rem', sortKey: 'synced' },
              { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
            ]}>
              <VirtualRows items={sorted} colSpan={6} row={(asset) => <Table.Row key={asset.id} data-clickable
                onPointerEnter={() => preload(asset.cfZoneId)} onClick={(event) => {
                if ((event.target as HTMLElement).closest('a,button,[role="menu"]')) return;
                open(asset.cfZoneId);
              }}>
                <Table.Cell>
                  <Link to="/zones/$zoneId" params={{ zoneId: asset.cfZoneId }} search={{ tab: 'dns' }}
                    className="fh-zone-link" style={{ viewTransitionName: zoneTransitionName(asset.cfZoneId) }}>{asset.name}</Link>
                </Table.Cell>
                <Table.Cell><span className="block truncate text-kumo-strong">{accountNames.get(asset.cfAccountId)}</span></Table.Cell>
                <Table.Cell><PlanBadge id={asset.planId} name={asset.planName} /></Table.Cell>
                <Table.Cell><StatusBadge kind="zone" value={asset.paused ? 'paused' : asset.status} /></Table.Cell>
                <Table.Cell className="text-kumo-subtle"><DateValue value={asset.syncedAt} /></Table.Cell>
                <Table.Cell className="text-right">{menu(asset)}</Table.Cell>
              </Table.Row>} />
            </DataTable>}
    </section>
    {adding && <AddZoneDialog defaultAccount={account || undefined} onClose={() => setAdding(false)} />}
    {dialogs}
  </>;
}
