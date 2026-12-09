import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, BuildingsIcon, CheckCircleIcon, GlobeHemisphereWestIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, DateValue, ErrorNotice, Loading, PageHeading, StatusBadge } from '../components/ui';
import {
  accountsQuery, api, ApiError, credentialsQuery, endpoint, hasCapability, queryClient, refreshAssets, zonesQuery,
} from '../lib/api';
import { usePrincipal } from './auth';

const overview = getRouteApi('/_app/');
const planStyles: Record<string, BadgeVariant> = {
  free: 'neutral', pro: 'blue', business: 'purple', enterprise: 'orange',
};

function PlanBadge({ id, name }: { id: string; name: string }) {
  const { t } = useTranslation();
  const plan = /\b(free|pro|business|enterprise)\b/i.exec(id + ' ' + name)?.[1]?.toLowerCase();
  return <Badge variant={plan ? planStyles[plan] : 'neutral'}>{plan ? t(plan) : name || id}</Badge>;
}

export function ZonesPage() {
  const { zone, account } = overview.useSearch();
  return <ZonesOverview key={zone ?? account ?? ''} selectedZone={zone} selectedAccount={account} />;
}

function ZonesOverview({ selectedZone, selectedAccount }: { selectedZone?: string; selectedAccount?: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [account, setAccount] = useState(selectedAccount ?? '');
  const zones = useQuery(zonesQuery);
  const accounts = useQuery(accountsQuery);
  const canSync = hasCapability(user, 'credential:manage');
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
  const filtered = assets.filter((asset) => (
    (!selectedZone || selectedZone === asset.cfZoneId) &&
    (!account || account === asset.cfAccountId) &&
    asset.name.toLowerCase().includes(search.trim().toLowerCase())
  ));
  const metrics = [
    { label: 'zones', count: assets.length, Icon: GlobeHemisphereWestIcon },
    { label: 'accounts', count: accountNames.size, Icon: BuildingsIcon },
    { label: 'active', count: assets.filter((asset) => asset.status === 'active' && !asset.paused).length, Icon: CheckCircleIcon },
  ];

  return <>
    <PageHeading title={t('zones')} description={t('zonesDescription')} actions={<>
      <Button icon={ArrowsClockwiseIcon} loading={zones.isFetching || accounts.isFetching}
        onClick={() => void refreshAssets()}>{t('refresh')}</Button>
      {canSync && <Button variant="primary" loading={sync.isPending} onClick={() => sync.mutate()}>{t('syncCredentials')}</Button>}
    </>} />
    <ErrorNotice error={sync.error} />
    {sync.isSuccess && <p role="status" className="text-sm text-kumo-success">{t('synced')}</p>}
    {zones.data && <div className="grid grid-cols-3 gap-2 sm:gap-4">
      {metrics.map(({ label, count, Icon }) => <div className="panel p-3 sm:p-4" key={label}>
        <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-kumo-subtle sm:text-sm">
          <Icon size={16} aria-hidden />{t(label)}
        </div>
        <p className="mt-2 text-2xl leading-none font-semibold tabular-nums">{count.toLocaleString()}</p>
      </div>)}
    </div>}
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b border-kumo-line p-3 sm:p-4">
        <div className="min-w-36 flex-1 sm:max-w-72">
          <Input
            className="w-full" type="search" aria-label={t('searchZones')} placeholder={t('searchZones')} value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <select className="native-select max-w-52" aria-label={t('account')} value={account}
          onChange={(event) => setAccount(event.target.value)}>
          <option value="">{t('allAccounts')}</option>
          {[...accountNames].map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
        {(selectedZone || selectedAccount) && <Link
          to="/" search={{}} className="text-sm text-kumo-link underline"
          onClick={() => { setAccount(''); setSearch(''); }}
        >{t('clearFilter')}</Link>}
        {zones.data && <span className="ml-auto text-sm text-kumo-subtle">{t('zoneCount', { count: filtered.length })}</span>}
      </div>
      {accounts.isError && <div className="p-4"><ErrorNotice error={accounts.error} retry={() => void accounts.refetch()} /></div>}
      {zones.isPending ? <Loading /> : zones.isError ? <div className="p-4">
        <ErrorNotice error={zones.error} retry={() => void zones.refetch()} />
      </div> : <DataTable
        title={t('zones')}
        headers={[t('zone'), t('account'), t('plan'), t('status'), t('lastSynced')]}
        empty={filtered.length ? undefined : t(assets.length || selectedZone ? 'noMatches' : canSync ? 'zonesEmpty' : 'zonesEmptyViewer')}
      >
        {filtered.map((asset) => <Table.Row key={asset.id} className="cursor-pointer hover:bg-kumo-tint"
          onClick={(event) => {
            if ((event.target as HTMLElement).closest('a')) return;
            void navigate({ to: '/zones/$zoneId', params: { zoneId: asset.cfZoneId }, search: { tab: 'dns' } });
          }}>
          <Table.Cell className="font-medium">
            <Link to="/zones/$zoneId" params={{ zoneId: asset.cfZoneId }} search={{ tab: 'dns' }} className="text-kumo-link hover:underline">
              {asset.name}
            </Link>
          </Table.Cell>
          <Table.Cell>{accountNames.get(asset.cfAccountId)}</Table.Cell>
          <Table.Cell><PlanBadge id={asset.planId} name={asset.planName} /></Table.Cell>
          <Table.Cell><StatusBadge value={asset.paused ? 'paused' : asset.status} /></Table.Cell>
          <Table.Cell><DateValue value={asset.syncedAt} /></Table.Cell>
        </Table.Row>)}
      </DataTable>}
    </section>
  </>;
}
