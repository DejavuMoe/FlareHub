import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, CopyIcon, DownloadSimpleIcon, GlobeIcon, PencilSimpleIcon, PlugsConnectedIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, Panel, PanelError, RowActions, SearchField, Toolbar } from '../components/layout';
import { BadgeSlot, useNetworkWrite } from '../components/network-ui';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { netApi, netKeys, type Tunnel } from '../lib/api-network';
import { CreateTunnelDialog, DeleteTunnelDialog, InstallConnectorDialog, RenameTunnelDialog } from './network/tunnel-dialogs';
import { ConfigSourceBadge, TUNNEL_VIEWS, TunnelDetail, TunnelStatusBadge, type TunnelView } from './network/tunnel-detail';
import { VirtualNetworksPanel } from './network/virtual-networks';
import { DataTable } from '../components/data-table';
import { sortRows, useUrlSort } from '../lib/table-sort';

const route = getRouteApi('/_app/tunnels');

type Dialog =
  | { kind: 'create' }
  | { kind: 'install'; tunnel: Tunnel }
  | { kind: 'rename'; tunnel: Tunnel }
  | { kind: 'delete'; tunnel: Tunnel };

/** Cloudflare Tunnels: account-level list; `item` opens a tunnel, `view` selects its tab. */
export function TunnelsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const search = route.useSearch();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const go = (next: { account?: string; item?: string; view?: string; q?: string; sort?: string }, replace = false) =>
    void navigate({ to: '/tunnels', search: next, replace });
  const view: TunnelView = TUNNEL_VIEWS.includes(search.view as TunnelView) ? (search.view as TunnelView) : 'overview';
  // Without a tunnel open, `view=networks` shows the account's virtual networks instead of its tunnels.
  const networks = !search.item && search.view === 'networks';
  const [creatingVnet, setCreatingVnet] = useState(false);
  const close = () => setDialog(null);

  return <AccountPage title={t('nav_tunnels')} description={t('tunnelsPageDescription')} account={search.account} needs={['dns:write']}
    actions={(_, canWrite) => !canWrite || search.item ? null
      : networks ? <Button variant="primary" icon={PlusIcon} onClick={() => setCreatingVnet(true)}>{t('zt_vnetCreate')}</Button>
        : <Button variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'create' })}>{t('net_createTunnel')}</Button>}>
    {(accountId) => <>
      {!search.item && <Tabs variant="underline" value={networks ? 'networks' : 'tunnels'} tabs={[
        { value: 'tunnels', label: t('zt_tabTunnels') },
        { value: 'networks', label: t('zt_tabVirtualNetworks') },
      ]} onValueChange={(next) => go({ account: search.account, view: next === 'networks' ? 'networks' : undefined }, true)} />}
      {networks ? <VirtualNetworksPanel key={accountId} accountId={accountId} creating={creatingVnet} onCreating={setCreatingVnet} />
        : search.item
        ? <TunnelDetail key={accountId + ':' + search.item} accountId={accountId} tunnelId={search.item} view={view}
          onView={(next) => go({ account: search.account, item: search.item, view: next === 'overview' ? undefined : next }, true)}
          onInstall={(tunnel) => setDialog({ kind: 'install', tunnel })}
          onRename={(tunnel) => setDialog({ kind: 'rename', tunnel })}
          onDelete={(tunnel) => setDialog({ kind: 'delete', tunnel })} />
        : <TunnelList key={accountId} accountId={accountId} query={search.q ?? ''}
          onQuery={(q) => go({ account: search.account, q: q || undefined, sort: search.sort }, true)}
          onCreate={() => setDialog({ kind: 'create' })}
          onDialog={setDialog} />}

      {dialog?.kind === 'create' && <CreateTunnelDialog accountId={accountId} onClose={close} onCreated={(tunnel) => {
        go({ account: search.account, item: tunnel.id });
        setDialog({ kind: 'install', tunnel });
      }} />}
      {dialog?.kind === 'install' && <InstallConnectorDialog accountId={accountId} tunnel={dialog.tunnel} onClose={close} />}
      {dialog?.kind === 'rename' && <RenameTunnelDialog accountId={accountId} tunnel={dialog.tunnel} onClose={close} />}
      {dialog?.kind === 'delete' && <DeleteTunnelDialog accountId={accountId} tunnel={dialog.tunnel} onClose={close}
        onDeleted={() => { close(); if (search.item) go({ account: search.account }); }} />}
    </>}
  </AccountPage>;
}

function TunnelList({ accountId, query, onQuery, onCreate, onDialog }: {
  accountId: string;
  query: string;
  onQuery: (q: string) => void;
  onCreate: () => void;
  onDialog: (dialog: Dialog) => void;
}) {
  const canWrite = useNetworkWrite();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [sort, toggleSort] = useUrlSort();
  const [showDeleted, setShowDeleted] = useState(false);
  const tunnels = useQuery({
    queryKey: netKeys.tunnels(accountId, showDeleted),
    queryFn: ({ signal }) => netApi.tunnels(accountId, showDeleted, signal),
    placeholderData: (previous) => previous,
  });
  const needle = query.trim().toLowerCase();
  const rows = useMemo(() => sortRows((tunnels.data?.tunnels ?? [])
    .filter((tunnel) => !needle || tunnel.name.toLowerCase().includes(needle) || tunnel.id.toLowerCase().includes(needle))
    .sort((a, b) => Number(Boolean(a.deletedAt)) - Number(Boolean(b.deletedAt)) || a.name.localeCompare(b.name)), sort, {
    name: (tunnel) => tunnel.name,
    status: (tunnel) => (tunnel.deletedAt ? 'zz-deleted' : tunnel.status),
    connectors: (tunnel) => (tunnel.deletedAt ? null : tunnel.connectorCount),
    created: (tunnel) => Date.parse(tunnel.deletedAt ?? tunnel.createdAt ?? '') || null,
  }, i18n.resolvedLanguage),
  [tunnels.data, needle, sort, i18n.resolvedLanguage]);
  const open = (tunnel: Tunnel, view?: TunnelView) =>
    void navigate({ to: '/tunnels', search: { account: accountId, item: tunnel.id, view } });
  const total = tunnels.data?.tunnels.length ?? 0;

  const columns = [
    { header: t('name'), width: '34%', sortKey: 'name' },
    { header: t('status'), width: '9rem', sortKey: 'status' },
    { header: t('net_connectors'), width: '7.5rem', sortKey: 'connectors' },
    { header: t('net_configSource'), width: '9rem' },
    { header: t('created'), width: '12rem', sortKey: 'created' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel>
    <Toolbar end={<>
      <Checkbox label={t('net_showDeleted')} checked={showDeleted} onCheckedChange={(checked) => setShowDeleted(Boolean(checked))} />
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={tunnels.isFetching} onClick={() => void tunnels.refetch()}>{t('refresh')}</Button>
    </>}>
      <SearchField value={query} onChange={onQuery} placeholder={t('net_searchTunnels')} />
      {tunnels.isSuccess && <span className="tabular text-xs text-kumo-subtle">
        {needle ? t('net_countFiltered', { shown: rows.length, total }) : t('net_tunnelCount', { count: total })}
      </span>}
    </Toolbar>
    {tunnels.isError ? <PanelError error={tunnels.error} retry={() => void tunnels.refetch()} />
      : <DataTable label={t('nav_tunnels')} columns={columns} loading={tunnels.isPending} sort={sort} onSort={toggleSort}
        empty={!rows.length ? (needle
          ? <EmptyState compact title={t('net_noTunnelMatch', { query })} />
          : <EmptyState primary icon={PlugsConnectedIcon} title={t('net_noTunnels')} description={t('net_noTunnelsHint')}
            action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={onCreate}>{t('net_createTunnel')}</Button>} />) : undefined}>
        {rows.map((tunnel) => {
          const deleted = Boolean(tunnel.deletedAt);
          return <Table.Row key={tunnel.id} className={deleted ? 'opacity-60' : 'cursor-pointer'}
            onClick={deleted ? undefined : () => open(tunnel)}>
            <Table.Cell>
              <span className="flex min-w-0 flex-col">
                {deleted
                  ? <span className="truncate font-medium" title={tunnel.name}>{tunnel.name}</span>
                  : <Link to="/tunnels" search={{ account: accountId, item: tunnel.id }} className="truncate font-medium text-kumo-default hover:underline"
                    title={tunnel.name} onClick={(event) => event.stopPropagation()}>{tunnel.name}</Link>}
                <span className="fh-mono truncate text-xs text-kumo-subtle" title={tunnel.id}>{tunnel.id}</span>
              </span>
            </Table.Cell>
            <Table.Cell>
              <BadgeSlot>{deleted ? <Badge variant="neutral">{t('net_deleted')}</Badge> : <TunnelStatusBadge status={tunnel.status} />}</BadgeSlot>
            </Table.Cell>
            <Table.Cell className="tabular">{deleted ? '—' : tunnel.connectorCount}</Table.Cell>
            <Table.Cell><BadgeSlot><ConfigSourceBadge tunnel={tunnel} /></BadgeSlot></Table.Cell>
            <Table.Cell><IsoDate value={deleted ? tunnel.deletedAt : tunnel.createdAt} /></Table.Cell>
            <Table.Cell className="text-right">
              {deleted ? <span className="inline-block size-8" aria-hidden />
                : <RowActions label={t('net_tunnelActions', { name: tunnel.name })} actions={[
                  { label: t('net_open'), icon: ArrowSquareOutIcon, onSelect: () => open(tunnel) },
                  canWrite && { label: t('net_installConnector'), icon: DownloadSimpleIcon, onSelect: () => onDialog({ kind: 'install', tunnel }) },
                  { label: t('net_publicHostnames'), icon: GlobeIcon, onSelect: () => open(tunnel, 'hostnames') },
                  { label: t('net_copyTunnelId'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(tunnel.id) },
                  canWrite && { label: t('net_rename'), icon: PencilSimpleIcon, separated: true, onSelect: () => onDialog({ kind: 'rename', tunnel }) },
                  canWrite && { label: t('delete'), icon: TrashIcon, danger: true, onSelect: () => onDialog({ kind: 'delete', tunnel }) },
                ]} />}
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>}
  </Panel>;
}
