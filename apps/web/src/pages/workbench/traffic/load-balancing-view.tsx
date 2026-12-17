import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, HeartbeatIcon, PencilSimpleIcon, PlusIcon, StackIcon, TrafficSignalIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PermissionScope, ReadOnlyNote } from '../../../components/access';
import { DetailList, EmptyState, ListItem, Panel, PanelError, RowActions, SkeletonBlock, SkeletonRows, SplitView } from '../../../components/layout';
import { IsoDate } from '../../../components/platform-ui';
import { ApiError, findZoneByCfId, queryClient, zonesQuery } from '../../../lib/api';
import {
  lbApi, lbKeys, type LbAccountOverview, type LbHealthEvent, type LbMonitor, type LbPool, type LoadBalancer, type LoadBalancingOverview,
} from '../../../lib/api-load-balancing';
import { useCommands } from '../../../lib/commands';
import { hotkey } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { can } from '../../../lib/permissions';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { usePrincipal } from '../../auth';
import { LoadBalancerDialog, MonitorDialog, PoolDialog, monitorLabel } from './lb-dialogs';
import { keptSettings, lbHealth, lbPoolOrder, lbsUsingPool } from './lb-model';
import { Ago, HealthBadge, OriginHealthText } from './lb-ui';

const route = getRouteApi('/_app/zones/$zoneId');
const ZONE_WRITE = 'dns:write' as const;
const ACCOUNT_WRITE = 'platform:write' as const;
type ZoneData = Extract<LoadBalancingOverview, { available: true }>;
type AccountData = Extract<LbAccountOverview, { available: true }>;

/**
 * Traffic tab, Load Balancing section. The zone's load balancers (`item` = the open one) with the pools they use in
 * failover order and each pool's and origin's health, then the account's pools and monitors, which load balancers on
 * every zone of the account share. An account without the add-on gets an explanation instead.
 */
export function LoadBalancingView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const zones = useQuery(zonesQuery);
  const zone = findZoneByCfId(zones.data?.zones, zoneId);
  const overview = useQuery({ queryKey: lbKeys.zone(zoneId), queryFn: ({ signal }) => lbApi.zone(zoneId, signal) });
  const data = overview.data;
  const accountId = data?.available ? data.accountId : zone?.cfAccountId;
  // Pools and monitors belong to the account: a binding on this zone alone does not reach them.
  const accountReadable = Boolean(accountId) && can(user, 'asset:read', { accountId });
  const account = useQuery({
    queryKey: lbKeys.account(accountId ?? ''),
    queryFn: ({ signal }) => lbApi.account(accountId!, signal),
    enabled: Boolean(data?.available && accountReadable),
  });

  useCommands([
    { id: 'lb.refresh', title: t('lb_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh load balancing pools health 刷新 负载均衡',
      run: () => { void overview.refetch(); void account.refetch(); void queryClient.invalidateQueries({ queryKey: lbKeys.events(zoneId) }); } },
  ]);

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-56 rounded-xl" />}><SkeletonBlock className="h-72 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (overview.isError) return <Panel title={t('lb_title')}><PanelError error={overview.error} retry={() => void overview.refetch()} /></Panel>;
  if (!data!.available) return <Unavailable zoneName={zone?.name} accountId={accountId} accountName={zone?.accountName} message={data!.message} />;

  const accountData = account.data?.available ? account.data : undefined;
  const canWrite = can(user, ZONE_WRITE, { accountId, zoneId });
  const canWriteAccount = can(user, ACCOUNT_WRITE, { accountId });
  return <>
    <LoadBalancersPanel zoneId={zoneId} zoneName={zone?.name ?? ''} data={data!} account={accountData} canWrite={canWrite} canWriteAccount={canWriteAccount}
      refreshing={overview.isFetching} onRefresh={() => void overview.refetch()} />
    {/* The account's own scope: a binding on this zone does not reach its pools and monitors, as on the server. */}
    <PermissionScope accountId={data!.accountId}>
      <AccountPools accountId={data!.accountId} accountName={zone?.accountName ?? data!.accountId} readable={accountReadable} query={account}
        zoneLbs={data!.loadBalancers} canWrite={canWriteAccount} zoneId={zoneId} />
    </PermissionScope>
  </>;
}

/** Load Balancing is a paid add-on: what Cloudflare said, and where to get it. */
function Unavailable({ zoneName, accountId, accountName, message }: { zoneName?: string; accountId?: string; accountName?: string | null; message: string }) {
  const { t } = useTranslation();
  const dashboard = accountId && zoneName
    ? `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/${encodeURIComponent(zoneName)}/traffic/load-balancing` : undefined;
  return <Panel title={t('lb_title')}>
    <EmptyState icon={TrafficSignalIcon} title={t('lb_unavailable', { account: accountName ?? accountId ?? '' })}
      description={<>{t('lb_unavailableHint')}<span className="mt-2 block text-xs text-kumo-subtle">{t('lb_cloudflareSaid', { message })}</span></>}
      action={dashboard && <Button icon={ArrowSquareOutIcon} onClick={() => window.open(dashboard, '_blank', 'noopener,noreferrer')}>{t('openInCloudflare')}</Button>} />
  </Panel>;
}

// =======================================================================================
// Load balancers of the zone
// =======================================================================================

type LbDialog = { kind: 'create' } | { kind: 'edit'; lb: LoadBalancer };

function LoadBalancersPanel({ zoneId, zoneName, data, account, canWrite, canWriteAccount, refreshing, onRefresh }: {
  zoneId: string;
  zoneName: string;
  data: ZoneData;
  account: AccountData | undefined;
  canWrite: boolean;
  canWriteAccount: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<LbDialog | null>(null);
  const key = lbKeys.zone(zoneId);
  const lbs = data.loadBalancers;
  const selected = lbs.find((lb) => lb.id === item) ?? lbs[0];
  const events = useQuery({ queryKey: lbKeys.events(zoneId), queryFn: ({ signal }) => lbApi.events(zoneId, signal), enabled: lbs.length > 0 });
  // The account's pools when they are in reach (to pick from), else the pools this zone's load balancers use.
  const choices = account?.pools ?? data.pools;
  const healthOf = account ? [...data.pools, ...account.pools.filter((pool) => !data.pools.some((known) => known.id === pool.id))] : data.pools;

  const select = (id: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'traffic' as const, item: id }), replace: true,
  });

  const toggle = useMutation(optimistic(key, (cached: LoadBalancingOverview, v: { lb: LoadBalancer; enabled: boolean }) => (cached.available
    ? { ...cached, loadBalancers: cached.loadBalancers.map((lb) => (lb.id === v.lb.id ? { ...lb, enabled: v.enabled } : lb)) } : cached), {
    mutationFn: (v) => lbApi.setLbEnabled(zoneId, v.lb.id, v.enabled),
    failed: t('lb_toggleFailed'),
    onSuccess: (_, v) => notifyWithUndo(t(v.enabled ? 'lb_lbEnabled' : 'lb_lbDisabled', { name: v.lb.name }), () => toggle.mutate({ lb: v.lb, enabled: !v.enabled })),
  }));

  const remove = (lb: LoadBalancer) => {
    select(lbs.find((other) => other.id !== lb.id)?.id);
    deleteWithUndo<LoadBalancingOverview>({
      queryKey: key,
      hide: (cached) => (cached.available ? { ...cached, loadBalancers: cached.loadBalancers.filter((other) => other.id !== lb.id) } : cached),
      message: t('ux_deleted', { name: lb.name }),
      commit: () => lbApi.removeLb(zoneId, lb.id),
    });
  };

  useCommands([
    canWrite && { id: 'lb.create', title: t('lb_createLb'), icon: PlusIcon, keywords: 'load balancer create new pool origin 负载均衡 新建', run: () => setDialog({ kind: 'create' }) },
  ]);

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'create' })}>{t('lb_createLb')}</Button>;
  return <>
    <Panel title={t('lb_title')} description={t('lb_description_zone', { zone: zoneName })} actions={<>
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} {...hotkey('r')} loading={refreshing} onClick={onRefresh} />
      {lbs.length > 0 && canWrite && <Button size="sm" icon={PlusIcon} onClick={() => setDialog({ kind: 'create' })}>{t('lb_createLb')}</Button>}
    </>}>
      {!canWrite && <ReadOnlyNote needs={ZONE_WRITE} className="border-b border-kumo-hairline px-4 py-2" />}
      {!lbs.length && <EmptyState icon={TrafficSignalIcon} title={t('lb_none', { zone: zoneName })} description={t('lb_noneHint')} action={createButton} />}
    </Panel>
    {selected && <SplitView list={<div className="panel overflow-clip">
      <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
        {lbs.map((lb) => {
          const state = lbHealth(lb, healthOf);
          return <ListItem key={lb.id} selected={lb.id === selected.id} onSelect={() => select(lb.id)} title={lb.name}
            meta={<span className="truncate">{t('lb_steering_' + lb.steeringPolicy)} · {t('lb_poolCount', { count: lbPoolOrder(lb).length })}</span>}
            trailing={lb.enabled ? <HealthBadge state={state} /> : <Badge variant="neutral">{t('lb_off')}</Badge>} />;
        })}
      </div>
      <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('lb_lbCount', { count: lbs.length })}</div>
    </div>}>
      <LbDetail key={selected.id} lb={selected} pools={healthOf} canWrite={canWrite} toggling={toggle.isPending}
        onToggle={(enabled) => toggle.mutate({ lb: selected, enabled })} onEdit={() => setDialog({ kind: 'edit', lb: selected })} onDelete={() => remove(selected)} />
      <EventsPanel lb={selected} query={events} />
    </SplitView>}
    {dialog && canWrite && <LoadBalancerDialog zoneId={zoneId} zoneName={zoneName} accountId={data.accountId} lb={dialog.kind === 'edit' ? dialog.lb : undefined}
      pools={choices} monitors={account?.monitors ?? []} canCreatePool={canWriteAccount && Boolean(account)} onClose={() => setDialog(null)}
      onSaved={(saved) => select(saved.id)} />}
  </>;
}

function LbDetail({ lb, pools, canWrite, toggling, onToggle, onEdit, onDelete }: {
  lb: LoadBalancer;
  pools: LbPool[];
  canWrite: boolean;
  toggling: boolean;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const byId = new Map(pools.map((pool) => [pool.id, pool]));
  const name = (id: string) => byId.get(id)?.name ?? id.slice(0, 8);
  const kept = keptSettings(lb);
  const regionPools = Object.entries(lb.regionPools);
  const attributes = lb.sessionAffinityAttributes;
  return <Panel
    title={<span className="flex min-w-0 items-center gap-2"><span className="truncate font-mono">{lb.name}</span>
      <Badge variant={lb.proxied ? 'orange' : 'neutral'}>{t(lb.proxied ? 'lb_proxiedShort' : 'lb_dnsOnlyShort')}</Badge></span>}
    description={lb.description || t('lb_steeringHint_' + lb.steeringPolicy)}
    actions={<>
      <label className="flex items-center gap-2 text-sm">
        <Switch aria-label={t('lb_enabledOf', { name: lb.name })} checked={lb.enabled} disabled={!canWrite || toggling} onCheckedChange={onToggle} />
        <span>{t(lb.enabled ? 'lb_on' : 'lb_off')}</span>
      </label>
      {canWrite && <RowActions actions={[
        { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: t('lb_deleteLb'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}
    </>}>
    <div className="grid gap-3 p-4">
      <h3 className="fh-section-title">{t('lb_poolsInOrder')}</h3>
      {lbPoolOrder(lb).map(({ id, fallback }, index) => <PoolHealthCard key={id} pool={byId.get(id)} id={id} index={index + 1} fallback={fallback} />)}
    </div>
    <div className="border-t border-kumo-hairline px-4 py-3">
      <DetailList items={[
        [t('lb_steering'), t('lb_steering_' + lb.steeringPolicy)],
        regionPools.length > 0 && [t('lb_regionPools'), <span className="grid gap-0.5">
          {regionPools.map(([region, ids]) => <span key={region}><code className="font-mono text-xs">{region}</code> → {(ids ?? []).map(name).join(' → ')}</span>)}
        </span>],
        [t('lb_sessionAffinity'), lb.sessionAffinity === 'none' ? t('lb_affinity_none')
          : [t('lb_affinity_' + lb.sessionAffinity), lb.sessionAffinityTtl && t('lb_seconds', { count: lb.sessionAffinityTtl }),
            attributes.zeroDowntimeFailover !== 'none' && t('lb_zeroDowntime_' + attributes.zeroDowntimeFailover)].filter(Boolean).join(' · ')],
        !lb.proxied && [t('lb_ttl'), lb.ttl ? t('lb_seconds', { count: lb.ttl }) : t('lb_ttlAuto')],
        [t('lb_failoverAcrossPools'), t(lb.failoverAcrossPools ? 'lb_on' : 'lb_off')],
        Object.keys(lb.countryPools).length > 0 && [t('lb_kept_countryPools'), Object.entries(lb.countryPools).map(([country, ids]) => `${country} → ${ids.map(name).join(' → ')}`).join('; ')],
        Object.keys(lb.popPools).length > 0 && [t('lb_kept_popPools'), Object.entries(lb.popPools).map(([pop, ids]) => `${pop} → ${ids.map(name).join(' → ')}`).join('; ')],
        lb.rules.length > 0 && [t('lb_kept_rules'), <span className="grid gap-1">
          {lb.rules.map((rule, index) => <span key={index} className="grid">
            <span>{rule.name || t('lb_unnamedRule')}{rule.disabled && <Badge variant="neutral" className="ml-2">{t('lb_off')}</Badge>}</span>
            <code className="font-mono text-xs text-kumo-subtle">{rule.condition}</code>
          </span>)}
        </span>],
        lb.poolSets > 0 && [t('lb_kept_poolSets'), String(lb.poolSets)],
        [t('lb_created'), <IsoDate value={lb.createdOn} />],
        Boolean(lb.modifiedOn) && lb.modifiedOn !== lb.createdOn && [t('lb_modified'), <IsoDate value={lb.modifiedOn} />],
      ]} />
      {kept.length > 0 && <p className="mt-3 mb-0 text-xs text-kumo-subtle">{t('lb_keptNote', { settings: kept.map((key) => t('lb_kept_' + key)).join(t('lb_listSeparator')) })}</p>}
    </div>
  </Panel>;
}

/** One pool of a load balancer: its verdict and every origin's. */
function PoolHealthCard({ pool, id, index, fallback }: { pool: LbPool | undefined; id: string; index: number; fallback: boolean }) {
  const { t } = useTranslation();
  if (!pool) {
    return <div className="rounded-lg px-3 py-2.5 text-sm text-kumo-subtle ring ring-kumo-hairline">{t('lb_poolOutOfReach', { id })}</div>;
  }
  const health = pool.health;
  const enabled = pool.origins.filter((origin) => origin.enabled);
  const healthyCount = health ? enabled.filter((origin) => health.origins.find((item) => item.address === origin.address)?.state === 'healthy').length : null;
  return <div className="grid gap-2 rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-5 text-xs text-kumo-subtle tabular-nums">{index}</span>
      <span className="text-sm font-medium">{pool.name}</span>
      {fallback && <Badge variant="outline">{t('lb_fallback')}</Badge>}
      {!pool.enabled ? <Badge variant="neutral">{t('lb_poolDisabled')}</Badge> : <HealthBadge state={health?.state ?? 'unknown'} />}
      <span className="ml-auto text-xs text-kumo-subtle tabular-nums">
        {healthyCount === null ? t('lb_originCount', { count: pool.origins.length }) : t('lb_healthyOf', { healthy: healthyCount, total: enabled.length })}
        {pool.minimumOrigins > 1 && ` · ${t('lb_minimumShort', { count: pool.minimumOrigins })}`}
      </span>
    </div>
    <ul className="m-0 grid list-none gap-1 p-0 pl-7">
      {pool.origins.map((origin) => {
        const originHealth = health?.origins.find((item) => item.address === origin.address);
        return <li key={origin.name + origin.address} className="grid gap-x-3 gap-y-0.5 text-xs sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,1.4fr)] sm:items-baseline">
          <span className="flex min-w-0 items-center gap-1.5">
            {origin.enabled ? <HealthBadge state={originHealth?.state ?? 'unknown'} label={origin.name} /> : <Badge variant="neutral">{origin.name} · {t('lb_off')}</Badge>}
          </span>
          <span className="min-w-0 truncate font-mono" title={origin.address}>{origin.address}{origin.port ? `:${origin.port}` : ''}
            {origin.weight !== 1 && <span className="text-kumo-subtle"> · {t('lb_weightShort', { weight: origin.weight })}</span>}</span>
          {origin.enabled ? <OriginHealthText health={originHealth} /> : <span className="text-kumo-subtle">{t('lb_originOffHint')}</span>}
        </li>;
      })}
    </ul>
  </div>;
}

function EventsPanel({ lb, query }: { lb: LoadBalancer; query: ReturnType<typeof useQuery<Awaited<ReturnType<typeof lbApi.events>>>> }) {
  const { t } = useTranslation();
  const ids = new Set(lbPoolOrder(lb).map((entry) => entry.id));
  const data = query.data;
  const events = data?.available ? data.events.filter((event) => !event.poolId || ids.has(event.poolId)) : [];
  return <Panel title={t('lb_events')} description={t('lb_eventsHint')}>
    {query.isPending ? <SkeletonRows rows={3} columns={3} />
      : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
        : !data?.available ? <p className="m-0 px-4 py-3 text-sm text-kumo-subtle">{t('lb_eventsUnavailable', { message: data?.message ?? '' })}</p>
          : !events.length ? <EmptyState compact icon={HeartbeatIcon} title={t('lb_eventsNone')} description={t('lb_eventsNoneHint')} />
            : <ol className="m-0 list-none divide-y divide-kumo-hairline p-0">{events.map((event) => <EventRow key={event.id} event={event} />)}</ol>}
  </Panel>;
}

function EventRow({ event }: { event: LbHealthEvent }) {
  const { t } = useTranslation();
  const changed = event.origins.filter((origin) => origin.changed);
  const shown = changed.length ? changed : event.origins;
  return <li className="grid gap-1 px-4 py-2.5 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
    <span className="text-xs text-kumo-subtle"><Ago value={event.timestamp} /></span>
    <span className="grid gap-0.5">
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{event.poolName ?? t('lb_unknownPool')}</span>
        {event.poolHealthy !== null && <HealthBadge state={event.poolHealthy ? 'healthy' : 'unhealthy'}
          label={t(event.poolHealthy ? 'lb_eventPoolUp' : 'lb_eventPoolDown')} />}
      </span>
      {shown.map((origin) => <span key={origin.name + origin.address} className="text-xs">
        <span className={origin.healthy ? 'text-kumo-success' : 'text-kumo-danger'}>{t(origin.healthy ? 'lb_eventOriginUp' : 'lb_eventOriginDown', { name: origin.name })}</span>
        <span className="font-mono text-kumo-subtle"> {origin.address}</span>
        {origin.failureReason && <span className="text-kumo-subtle"> · {origin.failureReason}</span>}
      </span>)}
    </span>
  </li>;
}

// =======================================================================================
// Pools and monitors of the account
// =======================================================================================

type AccountDialog = { kind: 'pool'; pool?: LbPool } | { kind: 'monitor'; monitor?: LbMonitor };

function AccountPools({ accountId, accountName, readable, query, zoneLbs, canWrite, zoneId }: {
  accountId: string;
  accountName: string;
  readable: boolean;
  query: ReturnType<typeof useQuery<LbAccountOverview>>;
  zoneLbs: LoadBalancer[];
  canWrite: boolean;
  zoneId: string;
}) {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<AccountDialog | null>(null);
  const key = lbKeys.account(accountId);
  const data = query.data?.available ? query.data : undefined;

  const toggle = useMutation(optimistic(key, (cached: LbAccountOverview, v: { pool: LbPool; enabled: boolean }) => (cached.available
    ? { ...cached, pools: cached.pools.map((pool) => (pool.id === v.pool.id ? { ...pool, enabled: v.enabled } : pool)) } : cached), {
    mutationFn: (v) => lbApi.setPoolEnabled(accountId, v.pool.id, v.enabled),
    invalidate: [lbKeys.zone(zoneId)],
    failed: t('lb_toggleFailed'),
    onSuccess: (_, v) => notifyWithUndo(t(v.enabled ? 'lb_poolEnabledToast' : 'lb_poolDisabledToast', { name: v.pool.name }), () => toggle.mutate({ pool: v.pool, enabled: !v.enabled })),
  }));

  const removePool = (pool: LbPool) => deleteWithUndo<LbAccountOverview>({
    queryKey: key,
    hide: (cached) => (cached.available ? { ...cached, pools: cached.pools.filter((other) => other.id !== pool.id) } : cached),
    message: t('ux_deleted', { name: pool.name }),
    commit: () => lbApi.removePool(accountId, pool.id),
  });
  const removeMonitor = (monitor: LbMonitor) => deleteWithUndo<LbAccountOverview>({
    queryKey: key,
    hide: (cached) => (cached.available ? { ...cached, monitors: cached.monitors.filter((other) => other.id !== monitor.id) } : cached),
    message: t('ux_deleted', { name: monitorLabel(t, monitor) }),
    commit: () => lbApi.removeMonitor(accountId, monitor.id),
  });

  const description = t('lb_accountHint', { account: accountName });
  if (!readable) {
    return <Panel title={t('lb_poolsAndMonitors')} description={description}>
      <p className="m-0 px-4 py-3 text-sm text-kumo-subtle">{t('lb_accountOutOfReach')}</p>
    </Panel>;
  }
  const outOfReach = query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 404);
  return <>
    <Panel title={t('lb_poolsAndMonitors')} description={description} actions={data && canWrite && <>
      <Button size="sm" icon={PlusIcon} onClick={() => setDialog({ kind: 'monitor' })}>{t('lb_newMonitor')}</Button>
      <Button size="sm" icon={PlusIcon} onClick={() => setDialog({ kind: 'pool' })}>{t('lb_newPool')}</Button>
    </>}>
      {query.isPending ? <SkeletonRows rows={4} columns={4} />
        : outOfReach ? <p className="m-0 px-4 py-3 text-sm text-kumo-subtle">{t('lb_accountOutOfReach')}</p>
          : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
            : !data ? <p className="m-0 px-4 py-3 text-sm text-kumo-subtle">{query.data && !query.data.available ? query.data.message : ''}</p>
              : <>
                {!canWrite && <ReadOnlyNote needs={ACCOUNT_WRITE} className="border-b border-kumo-hairline px-4 py-2" />}
                <h3 className="fh-section-title px-4 pt-3">{t('lb_pools')}</h3>
                {!data.pools.length
                  ? <EmptyState compact icon={StackIcon} title={t('lb_poolsNone')} description={t('lb_poolsNoneHint')} />
                  : <ul className="m-0 list-none divide-y divide-kumo-hairline p-0">
                    {data.pools.map((pool) => {
                      const users = lbsUsingPool(zoneLbs, pool.id);
                      const monitor = data.monitors.find((item) => item.id === pool.monitorId);
                      const enabledOrigins = pool.origins.filter((origin) => origin.enabled);
                      const healthy = pool.health ? enabledOrigins.filter((origin) => pool.health!.origins.find((item) => item.address === origin.address)?.state === 'healthy').length : null;
                      return <li key={pool.id} className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.2fr)_auto] sm:items-center">
                        <span className="grid min-w-0">
                          <span className="truncate text-sm font-medium">{pool.name}</span>
                          <span className="truncate text-xs text-kumo-subtle">{pool.description || pool.origins.map((origin) => origin.address).join(', ')}</span>
                        </span>
                        <span className="flex flex-wrap items-center gap-2 text-xs">
                          {pool.enabled ? <HealthBadge state={pool.health?.state ?? 'unknown'} /> : <Badge variant="neutral">{t('lb_poolDisabled')}</Badge>}
                          <span className="text-kumo-subtle tabular-nums">{healthy === null ? t('lb_originCount', { count: pool.origins.length }) : t('lb_healthyOf', { healthy, total: enabledOrigins.length })}</span>
                        </span>
                        <span className="grid min-w-0 text-xs">
                          <span className="truncate">{monitor ? monitorLabel(t, monitor) : <span className="text-kumo-warning">{t('lb_noMonitorShort')}</span>}</span>
                          <span className="truncate text-kumo-subtle">{users.length ? t('lb_usedHere', { names: users.map((lb) => lb.name).join(', ') }) : t('lb_notUsedHere')}</span>
                        </span>
                        <span className="flex items-center gap-2">
                          <Switch aria-label={t('lb_poolEnabledOf', { name: pool.name })} checked={pool.enabled} disabled={!canWrite || toggle.isPending}
                            onCheckedChange={(enabled) => toggle.mutate({ pool, enabled })} />
                          {canWrite && <RowActions actions={[
                            { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'pool', pool }) },
                            { label: users.length ? t('lb_deletePoolInUse') : t('lb_deletePool'), icon: TrashIcon, danger: true, separated: true, disabled: users.length > 0,
                              onSelect: () => removePool(pool) },
                          ]} />}
                        </span>
                      </li>;
                    })}
                  </ul>}
                <h3 className="fh-section-title border-t border-kumo-hairline px-4 pt-3">{t('lb_monitors')}</h3>
                {!data.monitors.length
                  ? <EmptyState compact icon={HeartbeatIcon} title={t('lb_monitorsNone')} description={t('lb_monitorsNoneHint')} />
                  : <ul className="m-0 list-none divide-y divide-kumo-hairline p-0">
                    {data.monitors.map((monitor) => {
                      const users = data.pools.filter((pool) => pool.monitorId === monitor.id);
                      return <li key={monitor.id} className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_auto] sm:items-center">
                        <span className="grid min-w-0">
                          <span className="truncate font-mono text-sm">{monitorLabel(t, monitor)}</span>
                          <span className="truncate text-xs text-kumo-subtle">{monitor.description || t('lb_expects', { codes: monitor.expectedCodes || '—' })}</span>
                        </span>
                        <span className="truncate text-xs text-kumo-subtle">{users.length ? t('lb_checksPools', { names: users.map((pool) => pool.name).join(', ') }) : t('lb_checksNothing')}</span>
                        {canWrite ? <RowActions actions={[
                          { label: t('lb_editOrPreview'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'monitor', monitor }) },
                          { label: users.length ? t('lb_deleteMonitorInUse') : t('lb_deleteMonitor'), icon: TrashIcon, danger: true, separated: true, disabled: users.length > 0,
                            onSelect: () => removeMonitor(monitor) },
                        ]} /> : <span />}
                      </li>;
                    })}
                  </ul>}
              </>}
    </Panel>
    {dialog?.kind === 'pool' && canWrite && data && <PoolDialog accountId={accountId} pool={dialog.pool} monitors={data.monitors} canCreateMonitor={canWrite}
      onClose={() => setDialog(null)} onSaved={() => void queryClient.invalidateQueries({ queryKey: lbKeys.zone(zoneId) })} />}
    {dialog?.kind === 'monitor' && canWrite && <MonitorDialog accountId={accountId} monitor={dialog.monitor} onClose={() => setDialog(null)} />}
  </>;
}
