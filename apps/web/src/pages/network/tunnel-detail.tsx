import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowLeftIcon, ArrowsClockwiseIcon, BroomIcon, CopyIcon, DownloadSimpleIcon, GlobeIcon, HardDrivesIcon, PencilSimpleIcon,
  PlugsConnectedIcon, ShareNetworkIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, Panel, PanelError, RowActions, SkeletonBlock, Stat } from '../../components/layout';
import {
  BadgeSlot, DotBadge, IdWithCopy, NetDetailHeader, NetTable, Truncated, useNetworkWrite,
} from '../../components/network-ui';
import { IsoDate } from '../../components/platform-ui';
import { Confirm, ErrorNotice } from '../../components/ui';
import { ApiError, queryClient } from '../../lib/api';
import { isLocallyManaged, netApi, netKeys, tunnelTarget, type Tunnel, type TunnelConnector } from '../../lib/api-network';
import { notify } from '../../lib/toast';
import { PublicHostnamesTab } from './tunnel-hostnames';
import { PrivateNetworksTab } from './tunnel-routes';

export const TUNNEL_VIEWS = ['overview', 'hostnames', 'routes', 'connectors'] as const;
export type TunnelView = (typeof TUNNEL_VIEWS)[number];

const statusVariants = { healthy: 'success', degraded: 'warning', down: 'error', inactive: 'neutral' } as const;

export function TunnelStatusBadge({ status }: { status: string | null }) {
  const { t } = useTranslation();
  if (!status) return <span className="text-kumo-subtle">—</span>;
  const key = status.toLowerCase();
  const variant = statusVariants[key as keyof typeof statusVariants] ?? 'neutral';
  return <span title={t(`net_statusHint_${key}`, { defaultValue: '' }) || undefined}>
    <DotBadge variant={variant}>{t(`net_status_${key}`, { defaultValue: status })}</DotBadge>
  </span>;
}

/** Remotely managed (dashboard / API) or locally managed (config.yml) tunnel. */
export function ConfigSourceBadge({ tunnel }: { tunnel: Tunnel }) {
  const { t } = useTranslation();
  const remote = tunnel.configSrc === 'cloudflare' || (tunnel.configSrc == null && tunnel.remoteConfig === true);
  const local = tunnel.configSrc === 'local' || (tunnel.configSrc == null && tunnel.remoteConfig === false);
  if (!remote && !local) return <span className="text-kumo-subtle">—</span>;
  return <Badge variant={remote ? 'secondary' : 'outline'}>{t(remote ? 'net_configRemote' : 'net_configLocal')}</Badge>;
}

export function TunnelDetail({ accountId, tunnelId, view, onView, onInstall, onRename, onDelete }: {
  accountId: string;
  tunnelId: string;
  view: TunnelView;
  onView: (view: TunnelView) => void;
  onInstall: (tunnel: Tunnel) => void;
  onRename: (tunnel: Tunnel) => void;
  onDelete: (tunnel: Tunnel) => void;
}) {
  const { t } = useTranslation();
  const canWrite = useNetworkWrite();
  const tunnel = useQuery({
    queryKey: netKeys.tunnel(accountId, tunnelId),
    queryFn: ({ signal }) => netApi.tunnel(accountId, tunnelId, signal),
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
  const back = <Link to="/tunnels" search={{ account: accountId }} className="fh-back-link">
    <ArrowLeftIcon size={13} aria-hidden />{t('net_allTunnels')}
  </Link>;

  if (tunnel.isError) {
    const missing = tunnel.error instanceof ApiError && tunnel.error.status === 404;
    return <div className="grid gap-4">
      {back}
      <div className="panel">{missing
        ? <EmptyState icon={PlugsConnectedIcon} title={t('net_tunnelNotFound')} description={t('net_tunnelNotFoundHint')} />
        : <PanelError error={tunnel.error} retry={() => void tunnel.refetch()} />}</div>
    </div>;
  }

  const data = tunnel.data?.tunnel;
  const deleted = Boolean(data?.deletedAt);
  const writable = canWrite && !deleted;

  return <div className="grid min-w-0 gap-4">
    <NetDetailHeader back={back}
      title={data ? data.name : <span className="fh-skeleton inline-block h-6 w-48 align-middle" />}
      meta={data && <>
        {deleted ? <Badge variant="neutral">{t('net_deleted')}</Badge> : <TunnelStatusBadge status={data.status} />}
        <ConfigSourceBadge tunnel={data} />
      </>}
      description={<span className="fh-mono text-xs">{tunnelId}</span>}
      actions={data && <>
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={tunnel.isFetching} onClick={() => {
          void queryClient.invalidateQueries({ queryKey: netKeys.tunnel(accountId, tunnelId) });
        }}>{t('refresh')}</Button>
        {writable && <Button size="sm" variant="primary" icon={DownloadSimpleIcon} onClick={() => onInstall(data)}>{t('net_installConnector')}</Button>}
        <RowActions label={t('net_tunnelActions', { name: data.name })} actions={[
          { label: t('net_copyTunnelId'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(data.id) },
          writable && { label: t('net_rename'), icon: PencilSimpleIcon, onSelect: () => onRename(data) },
          writable && { label: t('net_deleteTunnel'), icon: TrashIcon, danger: true, separated: true, onSelect: () => onDelete(data) },
        ]} />
      </>} />

    <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as TunnelView)} tabs={[
      { value: 'overview', label: t('net_tabOverview') },
      { value: 'hostnames', label: t('net_tabHostnames') },
      { value: 'routes', label: t('net_tabRoutes') },
      { value: 'connectors', label: t('net_tabConnectors') },
    ]} />

    {!data ? <SkeletonBlock className="h-64 rounded-xl" />
      : view === 'overview' ? <TunnelOverview accountId={accountId} tunnel={data} canWrite={writable} onInstall={() => onInstall(data)} onView={onView} />
        : view === 'hostnames' ? <PublicHostnamesTab accountId={accountId} tunnel={data} canWrite={writable} />
          : view === 'routes' ? <PrivateNetworksTab accountId={accountId} tunnel={data} canWrite={writable} />
            : <ConnectorsTab accountId={accountId} tunnel={data} canWrite={writable} />}
  </div>;
}

// =======================================================================================
// Overview
// =======================================================================================

function StatValue({ loading, children }: { loading: boolean; children: ReactNode }) {
  return loading ? <span className="fh-skeleton inline-block h-6 w-10 align-middle" /> : <>{children}</>;
}

function TunnelOverview({ accountId, tunnel, canWrite, onInstall, onView }: {
  accountId: string;
  tunnel: Tunnel;
  canWrite: boolean;
  onInstall: () => void;
  onView: (view: TunnelView) => void;
}) {
  const { t } = useTranslation();
  const local = isLocallyManaged(tunnel);
  const connectors = useQuery({ queryKey: netKeys.connectors(accountId, tunnel.id), queryFn: ({ signal }) => netApi.connectors(accountId, tunnel.id, signal) });
  const config = useQuery({
    queryKey: netKeys.config(accountId, tunnel.id),
    queryFn: ({ signal }) => netApi.tunnelConfig(accountId, tunnel.id, signal),
    enabled: !local,
  });
  const routes = useQuery({ queryKey: netKeys.routes(accountId, tunnel.id), queryFn: ({ signal }) => netApi.routes(accountId, tunnel.id, signal) });
  const connectorList = connectors.data?.connectors ?? [];
  const connectionCount = connectorList.reduce((sum, connector) => sum + connector.connections.length, 0);
  const colos = [...new Set(connectorList.flatMap((connector) => connector.connections.map((conn) => conn.coloName).filter(Boolean)))];
  const ingress = config.data?.config.ingress ?? [];
  const hostnames = ingress.filter((rule) => rule.hostname && rule.hostname !== '*').length;
  const deleted = Boolean(tunnel.deletedAt);
  const idle = !deleted && connectors.isSuccess && connectorList.length === 0;

  return <div className="grid gap-4">
    {idle && <Banner variant="default" title={t('net_noConnectorsTitle')} description={t('net_noConnectorsHint')}
      action={canWrite && <Button size="sm" variant="primary" icon={DownloadSimpleIcon} onClick={onInstall}>{t('net_installConnector')}</Button>} />}
    {local && <Banner variant="alert" size="sm" description={t('net_locallyManagedHint')} />}

    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Stat label={t('net_connectors')} icon={HardDrivesIcon}
        value={<StatValue loading={connectors.isPending}>{connectorList.length}</StatValue>}
        hint={connectors.isSuccess ? t('net_connectionsHint', { count: connectionCount }) : undefined} />
      <Stat label={t('net_edgeLocations')} icon={ShareNetworkIcon}
        value={<StatValue loading={connectors.isPending}>{colos.length}</StatValue>}
        hint={colos.length ? <span className="block truncate" title={colos.join(', ')}>{colos.join(', ')}</span> : undefined} />
      <Stat label={t('net_publicHostnames')} icon={GlobeIcon}
        value={local ? '—' : <StatValue loading={config.isPending}>{hostnames}</StatValue>}
        hint={!local && <button type="button" className="cursor-pointer text-kumo-link hover:underline" onClick={() => onView('hostnames')}>{t('net_manage')}</button>} />
      <Stat label={t('net_privateNetworks')} icon={PlugsConnectedIcon}
        value={<StatValue loading={routes.isPending}>{routes.data?.routes.length ?? 0}</StatValue>}
        hint={<button type="button" className="cursor-pointer text-kumo-link hover:underline" onClick={() => onView('routes')}>{t('net_manage')}</button>} />
    </div>

    <Panel title={t('net_tunnelDetails')}>
      <div className="p-4">
        <DetailList items={[
          [t('net_tunnelId'), <IdWithCopy value={tunnel.id} />],
          [t('name'), tunnel.name],
          [t('status'), deleted ? <Badge variant="neutral">{t('net_deleted')}</Badge> : <TunnelStatusBadge status={tunnel.status} />],
          [t('net_configSource'), <span className="flex flex-wrap items-center gap-2"><ConfigSourceBadge tunnel={tunnel} />
            <span className="text-xs text-kumo-subtle">{t(local ? 'net_configLocalHint' : 'net_configRemoteHint')}</span></span>],
          tunnel.tunType ? [t('net_tunnelType'), <span className="fh-mono">{tunnel.tunType}</span>] : null,
          [t('net_cnameTarget'), <IdWithCopy value={tunnelTarget(tunnel.id)} />],
          [t('created'), <IsoDate value={tunnel.createdAt} />],
          [t('net_connsActiveAt'), <IsoDate value={tunnel.connsActiveAt} />],
          tunnel.connsInactiveAt ? [t('net_connsInactiveAt'), <IsoDate value={tunnel.connsInactiveAt} />] : null,
          deleted ? [t('net_deletedAt'), <IsoDate value={tunnel.deletedAt} />] : null,
        ]} />
      </div>
    </Panel>
  </div>;
}

// =======================================================================================
// Connectors
// =======================================================================================

function ConnectorsTab({ accountId, tunnel, canWrite }: { accountId: string; tunnel: Tunnel; canWrite: boolean }) {
  const { t } = useTranslation();
  const connectors = useQuery({ queryKey: netKeys.connectors(accountId, tunnel.id), queryFn: ({ signal }) => netApi.connectors(accountId, tunnel.id, signal) });
  const [cleanup, setCleanup] = useState<{ connector?: TunnelConnector } | null>(null);
  const list = connectors.data?.connectors ?? [];
  const connections = list.flatMap((connector) => connector.connections.map((conn) => ({ ...conn, connector })));

  const clean = useMutation({
    mutationFn: (clientId?: string) => netApi.cleanupConnections(accountId, tunnel.id, clientId),
    onSuccess: () => {
      notify.success(t('net_connectionsCleaned'));
      void queryClient.invalidateQueries({ queryKey: netKeys.connectors(accountId, tunnel.id) });
      void queryClient.invalidateQueries({ queryKey: netKeys.tunnel(accountId, tunnel.id) });
      setCleanup(null);
    },
  });

  const connectorColumns = [
    { header: t('net_connectorId'), width: '30%' },
    { header: t('net_version'), width: '9rem' },
    { header: t('net_arch'), width: '9rem' },
    { header: t('net_edgeLocations'), width: '22%' },
    { header: t('net_runningSince'), width: '12rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  const connectionColumns = [
    { header: t('net_edgeLocation'), width: '9rem' },
    { header: t('net_originIp'), width: '12rem' },
    { header: t('net_connector'), width: '30%' },
    { header: t('net_version'), width: '9rem' },
    { header: t('net_openedAt'), width: '12rem' },
    { header: t('status'), width: '9rem' },
  ];

  return <div className="grid gap-4">
    <Panel title={t('net_connectors')} description={t('net_connectorsDescription')}
      actions={<>
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={connectors.isFetching} onClick={() => void connectors.refetch()}>{t('refresh')}</Button>
        {canWrite && <Button size="sm" icon={BroomIcon} disabled={!list.length} onClick={() => setCleanup({})}>{t('net_cleanupAll')}</Button>}
      </>}>
      {connectors.isError ? <PanelError error={connectors.error} retry={() => void connectors.refetch()} />
        : <NetTable label={t('net_connectors')} columns={connectorColumns} loading={connectors.isPending}
          empty={!list.length ? <EmptyState compact icon={HardDrivesIcon} title={t('net_noConnectors')} description={t('net_noConnectorsHint')} /> : undefined}>
          {list.map((connector) => {
            const colos = [...new Set(connector.connections.map((conn) => conn.coloName).filter(Boolean))].join(', ');
            return <Table.Row key={connector.id}>
              <Table.Cell><IdWithCopy value={connector.id} /></Table.Cell>
              <Table.Cell><Truncated text={connector.version} mono /></Table.Cell>
              <Table.Cell><Truncated text={connector.arch} mono /></Table.Cell>
              <Table.Cell><Truncated text={colos ? t('net_colosWithCount', { colos, count: connector.connections.length }) : null} /></Table.Cell>
              <Table.Cell><IsoDate value={connector.runAt} /></Table.Cell>
              <Table.Cell className="text-right">
                <RowActions label={t('net_connectorActions')} actions={[
                  { label: t('net_copyConnectorId'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(connector.id) },
                  canWrite && { label: t('net_cleanupConnector'), icon: BroomIcon, danger: true, separated: true, onSelect: () => setCleanup({ connector }) },
                ]} />
              </Table.Cell>
            </Table.Row>;
          })}
        </NetTable>}
    </Panel>

    <Panel title={t('net_connections')} description={t('net_connectionsDescription')}>
      {connectors.isError ? <ErrorNotice error={connectors.error} />
        : <NetTable label={t('net_connections')} columns={connectionColumns} loading={connectors.isPending}
          empty={!connections.length ? <EmptyState compact title={t('net_noConnections')} /> : undefined}>
          {connections.map((conn) => <Table.Row key={conn.id}>
            <Table.Cell><span className="fh-mono">{conn.coloName ?? '—'}</span></Table.Cell>
            <Table.Cell><Truncated text={conn.originIp} mono /></Table.Cell>
            <Table.Cell><Truncated text={conn.connector.id} mono className="text-kumo-subtle" /></Table.Cell>
            <Table.Cell><Truncated text={conn.clientVersion ?? conn.connector.version} mono /></Table.Cell>
            <Table.Cell><IsoDate value={conn.openedAt} /></Table.Cell>
            <Table.Cell><BadgeSlot>{conn.isPendingReconnect
              ? <DotBadge variant="warning">{t('net_pendingReconnect')}</DotBadge>
              : <DotBadge variant="success">{t('net_connected')}</DotBadge>}</BadgeSlot></Table.Cell>
          </Table.Row>)}
        </NetTable>}
    </Panel>

    {cleanup && <Confirm variant="destructive" busy={clean.isPending} error={clean.error} onClose={() => setCleanup(null)}
      title={cleanup.connector ? t('net_cleanupConnectorTitle') : t('net_cleanupAllTitle')}
      description={cleanup.connector ? t('net_cleanupConnectorPrompt', { id: cleanup.connector.id }) : t('net_cleanupAllPrompt', { name: tunnel.name })}
      action={t('net_cleanup')} onConfirm={() => clean.mutate(cleanup.connector?.id)} />}
  </div>;
}
