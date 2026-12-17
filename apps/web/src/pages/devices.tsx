import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  AndroidLogoIcon, AppleLogoIcon, ArrowCounterClockwiseIcon, ArrowLeftIcon, ArrowSquareOutIcon, ArrowsClockwiseIcon, CopyIcon, DesktopIcon,
  DeviceMobileIcon, DevicesIcon, GoogleChromeLogoIcon, LinuxLogoIcon, ProhibitIcon, ShieldSlashIcon, UserListIcon, WindowsLogoIcon, type Icon,
} from '@phosphor-icons/react';
import {
  DEVICE_BATCH_MAX, DEVICE_PAGE_SIZE, DEVICE_STATUS_FILTERS,
  type DeviceProfile, type DeviceProfileToggle, type DeviceSort, type DeviceStatusFilter, type EnrollmentRule, type WarpDevice, type WarpRegistration,
} from '@flarehub/shared';
import { keepPreviousData, useInfiniteQuery, useQuery, type InfiniteData } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable, LoadMore } from '../components/data-table';
import { DetailList, EmptyState, Panel, PanelError, RowActions, SearchField, SkeletonBlock, SkeletonRows, Toolbar, TypedConfirm } from '../components/layout';
import { NetDetailHeader, notifyError, Truncated } from '../components/network-ui';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { useDebounced } from '../components/storage-ui';
import { ErrorNotice } from '../components/ui';
import { Segmented, SettingRow } from '../components/workbench-ui';
import { ApiError, queryClient } from '../lib/api';
import { accessApi, accessKeys } from '../lib/api-access';
import { ztApi, ztKeys, type DevicePage } from '../lib/api-zero-trust';
import { useUrlSort } from '../lib/table-sort';
import { notify } from '../lib/toast';
import { notifyWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/devices');
/** Revoking devices and changing the device profile is account administration (see routes/zero-trust.ts). */
const WRITE = 'zone:manage' as const;
const DAY = 86_400_000;
/** Not seen for this long: flagged, it may be lost or no longer used. */
const STALE_DAYS = 30;

const dashboardUrl = (accountId: string) => `https://one.dash.cloudflare.com/${encodeURIComponent(accountId)}`;

const OS_ICONS: Record<string, Icon> = {
  windows: WindowsLogoIcon, mac: AppleLogoIcon, ios: AppleLogoIcon, linux: LinuxLogoIcon, android: AndroidLogoIcon, chromeos: GoogleChromeLogoIcon,
};
const osIcon = (type: string | null) => (type && OS_ICONS[type]) || (type === 'ios' || type === 'android' ? DeviceMobileIcon : DesktopIcon);

/** "3 hours ago" in the reader's language. */
function useAgo() {
  const { i18n } = useTranslation();
  const format = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' });
  return (iso: string | null) => {
    const at = iso ? Date.parse(iso) : Number.NaN;
    if (!Number.isFinite(at)) return null;
    const minutes = Math.round((at - Date.now()) / 60_000);
    if (Math.abs(minutes) < 60) return format.format(minutes, 'minute');
    if (Math.abs(minutes) < 48 * 60) return format.format(Math.round(minutes / 60), 'hour');
    return format.format(Math.round(minutes / 1440), 'day');
  };
}

const isStale = (device: WarpDevice) => Boolean(device.lastSeenAt) && Date.now() - Date.parse(device.lastSeenAt!) > STALE_DAYS * DAY;

function LastSeen({ device }: { device: WarpDevice }) {
  const { t } = useTranslation();
  const ago = useAgo();
  const text = ago(device.lastSeenAt);
  if (!text) return <span className="text-kumo-subtle">{t('zt_neverSeen')}</span>;
  return <span className="flex min-w-0 flex-col">
    <time dateTime={device.lastSeenAt!} title={new Date(device.lastSeenAt!).toLocaleString()} className="truncate">{text}</time>
    {isStale(device) && !device.revoked && <span className="text-xs text-kumo-warning">{t('zt_stale', { days: STALE_DAYS })}</span>}
  </span>;
}

function StatusBadge({ device }: { device: WarpDevice }) {
  const { t } = useTranslation();
  return device.revoked ? <Badge appearance="dot" variant="error">{t('zt_revoked')}</Badge> : <Badge appearance="dot" variant="success">{t('zt_active')}</Badge>;
}

function OsLabel({ device }: { device: WarpDevice }) {
  const { t } = useTranslation();
  const OsIcon = osIcon(device.deviceType);
  return <span className="flex min-w-0 items-center gap-2">
    <OsIcon size={16} className="flex-none text-kumo-subtle" aria-hidden />
    <span className="min-w-0 truncate">{t('zt_os_' + (device.deviceType ?? 'unknown'), { defaultValue: device.deviceType ?? '—' })}
      {device.osVersion && <span className="text-kumo-subtle"> {device.osVersion}</span>}</span>
  </span>;
}

// =======================================================================================
// Revoke / unrevoke
// =======================================================================================

/** Marks devices revoked or not in every cached page, so the table reflects a change before the refetch. */
function patchDevices(accountId: string, ids: Set<string>, revoked: boolean) {
  const patch = (device: WarpDevice) => ({ ...device, revoked, activeRegistrations: revoked ? 0 : Math.max(1, device.activeRegistrations) });
  for (const id of ids) {
    queryClient.setQueryData<{ device: WarpDevice; registrations: WarpRegistration[] }>(ztKeys.device(accountId, id), (data) => data && { ...data, device: patch(data.device) });
  }
  queryClient.setQueriesData<InfiniteData<DevicePage>>({ queryKey: [...ztKeys.account(accountId), 'devices'] }, (data) => data && {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      devices: page.devices.map((device) => (ids.has(device.id) ? patch(device) : device)),
    })),
  });
}

function refreshDevices(accountId: string) {
  return queryClient.invalidateQueries({ queryKey: ztKeys.account(accountId) });
}

function useDeviceActions(accountId: string) {
  const { t } = useTranslation();
  const failedNames = (failed: Array<{ id: string; name: string | null }>) => failed.map((item) => item.name ?? item.id).join(', ');

  /** Restoring access is low-risk: sent at once, shown at once, rolled back when refused; undo revokes again. */
  const unrevoke = (devices: WarpDevice[], quiet = false) => {
    const ids = devices.map((device) => device.id);
    patchDevices(accountId, new Set(ids), false);
    ztApi.unrevoke(accountId, ids).then((result) => {
      if (result.failed.length) {
        patchDevices(accountId, new Set(result.failed.map((item) => item.id)), true);
        notify.error(t('zt_unrevokeSomeFailed', { count: result.failed.length }), failedNames(result.failed));
      }
      const done = devices.filter((device) => result.unrevoked.includes(device.id));
      if (!quiet && done.length) {
        notifyWithUndo(done.length === 1 ? t('zt_unrevokedOne', { name: done[0]!.name }) : t('zt_unrevokedMany', { count: done.length }), () => {
          patchDevices(accountId, new Set(done.map((device) => device.id)), true);
          void ztApi.revoke(accountId, done.map((device) => device.id)).catch((error) => notifyError(t('zt_revokeFailed'), error))
            .finally(() => void refreshDevices(accountId));
        });
      }
    }, (error) => {
      patchDevices(accountId, new Set(ids), true);
      notifyError(t('zt_unrevokeFailed'), error);
    }).finally(() => void refreshDevices(accountId));
  };

  return { unrevoke, failedNames };
}

/**
 * Revoking disconnects WARP on the device at once and cuts its user off the private network, so it asks for the
 * device name (or the number of devices) to be typed. Unrevoking is offered as undo afterwards.
 */
function RevokeDialog({ accountId, devices, onClose, onRevoked }: { accountId: string; devices: WarpDevice[]; onClose: () => void; onRevoked: () => void }) {
  const { t } = useTranslation();
  const { unrevoke, failedNames } = useDeviceActions(accountId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const one = devices.length === 1 ? devices[0]! : null;
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await ztApi.revoke(accountId, devices.map((device) => device.id));
      patchDevices(accountId, new Set(result.revoked), true);
      if (result.failed.length) notify.error(t('zt_revokeSomeFailed', { count: result.failed.length }), failedNames(result.failed));
      const done = devices.filter((device) => result.revoked.includes(device.id));
      if (done.length) {
        notifyWithUndo(done.length === 1 ? t('zt_revokedOne', { name: done[0]!.name }) : t('zt_revokedMany', { count: done.length }), () => unrevoke(done, true));
      }
      void refreshDevices(accountId);
      onRevoked();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return <TypedConfirm busy={busy} error={error} onClose={onClose} onConfirm={() => void confirm()}
    title={one ? t('zt_revokeTitleOne', { name: one.name }) : t('zt_revokeTitleMany', { count: devices.length })}
    name={one ? one.name : String(devices.length)}
    action={one ? t('zt_revoke') : t('zt_revokeMany', { count: devices.length })}
    description={<div className="grid gap-2">
      <p>{one ? t('zt_revokeHintOne', { user: one.userEmail ?? t('zt_unknownUser') }) : t('zt_revokeHintMany', { count: devices.length })}</p>
      {!one && <p className="text-kumo-subtle">{devices.slice(0, 8).map((device) => device.name).join(', ')}{devices.length > 8 ? ' …' : ''}</p>}
      <p className="text-kumo-subtle">{t('zt_revokeUndoHint')}</p>
    </div>} />;
}

// =======================================================================================
// Device list
// =======================================================================================

const SORT_KEYS: readonly DeviceSort[] = ['name', 'email', 'lastSeen', 'clientVersion', 'created'];

function DeviceList({ accountId, query, onQuery, onOpen }: {
  accountId: string;
  query: string;
  onQuery: (q: string) => void;
  onOpen: (device: WarpDevice) => void;
}) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan(WRITE);
  const [sort, toggleSort] = useUrlSort();
  const [status, setStatus] = useState<DeviceStatusFilter>('all');
  const [selected, setSelected] = useState<Map<string, WarpDevice>>(new Map());
  const [revoking, setRevoking] = useState<WarpDevice[] | null>(null);
  const { unrevoke } = useDeviceActions(accountId);
  const search = useDebounced(query.trim(), 350);
  const sortKey = sort && (SORT_KEYS as readonly string[]).includes(sort.key) ? sort.key as DeviceSort : undefined;
  const params = { search: search || undefined, status, sort: sortKey ?? 'lastSeen', order: sortKey ? sort!.dir : 'desc' as const, perPage: DEVICE_PAGE_SIZE };

  const devices = useInfiniteQuery({
    queryKey: ztKeys.devices(accountId, params),
    queryFn: ({ pageParam, signal }) => ztApi.devices(accountId, { ...params, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
    placeholderData: keepPreviousData,
  });
  const list = devices.data?.pages.flatMap((page) => page.devices) ?? [];
  const total = devices.data?.pages[0]?.totalCount ?? null;
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const filtered = Boolean(search) || status !== 'all';

  const toggle = (device: WarpDevice, on: boolean) => setSelected((current) => {
    const next = new Map(current);
    if (on) next.set(device.id, device); else next.delete(device.id);
    return next;
  });
  const chosen = [...selected.values()];
  const toRevoke = chosen.filter((device) => !device.revoked);
  const toRestore = chosen.filter((device) => device.revoked);
  const pageIds = list.slice(0, DEVICE_BATCH_MAX);

  const columns = [
    { header: canWrite ? <Checkbox aria-label={t('selectAll')} checked={list.length > 0 && selected.size === pageIds.length}
      indeterminate={selected.size > 0 && selected.size < pageIds.length} disabled={!list.length}
      onCheckedChange={(on) => setSelected(on ? new Map(pageIds.map((device) => [device.id, device])) : new Map())} /> : null, width: '2.75rem' },
    { header: t('zt_device'), width: '22%', sortKey: 'name' },
    { header: t('zt_user'), width: '22%', sortKey: 'email' },
    { header: t('zt_os'), width: '16%' },
    { header: t('zt_warpVersion'), width: '10rem', sortKey: 'clientVersion' },
    { header: t('zt_lastSeen'), width: '10rem', sortKey: 'lastSeen' },
    { header: t('status'), width: '7rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel>
    <Toolbar end={<>
      {canWrite && selected.size > 0 && <>
        <span className="text-sm text-kumo-subtle">{t('selectedCount', { count: selected.size })}</span>
        {toRevoke.length > 0 && <Button size="sm" variant="secondary-destructive" icon={ProhibitIcon} onClick={() => setRevoking(toRevoke)}>
          {t('zt_revokeMany', { count: toRevoke.length })}</Button>}
        {toRestore.length > 0 && <Button size="sm" icon={ArrowCounterClockwiseIcon} onClick={() => { unrevoke(toRestore); setSelected(new Map()); }}>
          {t('zt_unrevokeMany', { count: toRestore.length })}</Button>}
        <Button size="sm" variant="ghost" onClick={() => setSelected(new Map())}>{t('clearSelection')}</Button>
      </>}
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')}
        loading={devices.isFetching && !devices.isFetchingNextPage} onClick={() => void devices.refetch()} />
    </>}>
      <SearchField value={query} onChange={onQuery} placeholder={t('zt_searchDevices')} className="w-full sm:w-72" />
      <Segmented label={t('status')} value={status} onChange={(next) => { setStatus(next); setSelected(new Map()); }}
        options={DEVICE_STATUS_FILTERS.map((value) => ({ value, label: t('zt_filter_' + value) }))} />
    </Toolbar>
    {devices.isPending ? <SkeletonRows rows={8} columns={6} />
      : devices.isError ? <PanelError error={devices.error} retry={() => void devices.refetch()} />
        : <DataTable label={t('nav_devices')} columns={columns} minWidth="60rem" sort={sortKey ? sort : undefined} onSort={toggleSort}
          empty={!list.length ? (filtered
            ? <EmptyState compact title={t('zt_noDeviceMatch')} description={t('zt_noDeviceMatchHint')}
              action={<Button size="sm" onClick={() => { onQuery(''); setStatus('all'); }}>{t('ux_clearFilters')}</Button>} />
            : <EmptyState icon={DevicesIcon} title={t('zt_noDevices')} description={t('zt_noDevicesHint')}
              action={<Button icon={ArrowSquareOutIcon} onClick={() => window.open(dashboardUrl(accountId), '_blank', 'noopener')}>{t('zt_openDashboard')}</Button>} />) : undefined}>
          {list.map((device) => <Table.Row key={device.id} className={'cursor-pointer' + (device.revoked ? ' opacity-70' : '')}
            data-selected={selected.has(device.id) || undefined} onClick={() => onOpen(device)}>
            <Table.Cell onClick={(event) => event.stopPropagation()}>{canWrite && <Checkbox aria-label={t('zt_selectDevice', { name: device.name })}
              checked={selected.has(device.id)} disabled={!selected.has(device.id) && selected.size >= DEVICE_BATCH_MAX}
              onCheckedChange={(on) => toggle(device, Boolean(on))} />}</Table.Cell>
            <Table.Cell>
              <span className="flex min-w-0 flex-col">
                <Link to="/devices" search={{ account: accountId, item: device.id }} className="truncate font-medium text-kumo-default hover:underline"
                  title={device.name} onClick={(event) => event.stopPropagation()}>{device.name}</Link>
                <span className="truncate text-xs text-kumo-subtle" title={device.model ?? undefined}>{device.model ?? '—'}</span>
              </span>
            </Table.Cell>
            <Table.Cell>
              <span className="flex min-w-0 flex-col">
                <Truncated text={device.userEmail} />
                {device.multiuser && <span className="text-xs text-kumo-subtle">{t('zt_multiuser')}</span>}
              </span>
            </Table.Cell>
            <Table.Cell><OsLabel device={device} /></Table.Cell>
            <Table.Cell><Truncated text={device.clientVersion} mono /></Table.Cell>
            <Table.Cell><LastSeen device={device} /></Table.Cell>
            <Table.Cell><StatusBadge device={device} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('zt_deviceActions', { name: device.name })} actions={[
                { label: t('zt_details'), icon: DevicesIcon, onSelect: () => onOpen(device) },
                { label: t('zt_copyId'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(device.id) },
                canWrite && !device.revoked && { label: t('zt_revoke'), icon: ProhibitIcon, danger: true, separated: true, onSelect: () => setRevoking([device]) },
                canWrite && device.revoked && { label: t('zt_unrevoke'), icon: ArrowCounterClockwiseIcon, separated: true, onSelect: () => unrevoke([device]) },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {!devices.isPending && !devices.isError && <LoadMore hasMore={Boolean(devices.hasNextPage)} loading={devices.isFetchingNextPage}
      onLoad={() => void devices.fetchNextPage()}
      summary={list.length ? (total !== null ? t('zt_shownOf', { shown: fmt(list.length), total: fmt(total), count: total }) : t('zt_shown', { count: list.length, n: fmt(list.length) })) : undefined} />}
    {revoking && <RevokeDialog accountId={accountId} devices={revoking} onClose={() => setRevoking(null)}
      onRevoked={() => { setRevoking(null); setSelected(new Map()); }} />}
  </Panel>;
}

// =======================================================================================
// Device detail
// =======================================================================================

function DeviceDetail({ accountId, deviceId }: { accountId: string; deviceId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan(WRITE);
  const ago = useAgo();
  const [revoking, setRevoking] = useState(false);
  const { unrevoke } = useDeviceActions(accountId);
  const detail = useQuery({
    queryKey: ztKeys.device(accountId, deviceId),
    queryFn: ({ signal }) => ztApi.device(accountId, deviceId, signal),
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
  const back = <Link to="/devices" search={{ account: accountId }} className="fh-back-link"><ArrowLeftIcon size={13} aria-hidden />{t('zt_allDevices')}</Link>;
  if (detail.isError) {
    const missing = detail.error instanceof ApiError && detail.error.status === 404;
    return <div className="grid gap-4">{back}<div className="panel">{missing
      ? <EmptyState icon={DevicesIcon} title={t('zt_deviceNotFound')} description={t('zt_deviceNotFoundHint')} />
      : <PanelError error={detail.error} retry={() => void detail.refetch()} />}</div></div>;
  }
  const device = detail.data?.device;
  const registrations = detail.data?.registrations ?? [];
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ztKeys.device(accountId, deviceId) });
  const os = device && [t('zt_os_' + (device.deviceType ?? 'unknown'), { defaultValue: device.deviceType ?? '' }), device.osVersion, device.osVersionExtra].filter(Boolean).join(' ');

  return <div className="grid min-w-0 gap-4">
    <NetDetailHeader back={back}
      title={device ? device.name : <span className="fh-skeleton inline-block h-6 w-48 align-middle" />}
      meta={device && <StatusBadge device={device} />}
      description={<span className="fh-mono text-xs">{deviceId}</span>}
      actions={device && <>
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={detail.isFetching} onClick={refresh}>{t('refresh')}</Button>
        {canWrite && (device.revoked
          ? <Button size="sm" icon={ArrowCounterClockwiseIcon} onClick={() => unrevoke([device])}>{t('zt_unrevoke')}</Button>
          : <Button size="sm" variant="secondary-destructive" icon={ProhibitIcon} onClick={() => setRevoking(true)}>{t('zt_revoke')}</Button>)}
      </>} />

    {!device ? <SkeletonBlock className="h-64 rounded-xl" /> : <>
      {device.revoked && <div className="panel flex gap-2 px-4 py-3 text-sm">
        <ShieldSlashIcon size={16} className="mt-0.5 flex-none text-kumo-danger" aria-hidden />{t('zt_revokedNote')}
      </div>}
      <Panel title={t('zt_deviceInfo')}>
        <div className="px-4 py-3">
          <DetailList items={[
            [t('zt_user'), device.userEmail ? <>{device.userEmail}{device.userName && <span className="text-kumo-subtle"> · {device.userName}</span>}</> : null],
            [t('zt_os'), os || null],
            [t('zt_model'), [device.manufacturer, device.model].filter(Boolean).join(' ') || null],
            [t('zt_serial'), device.serialNumber && <span className="fh-mono">{device.serialNumber}</span>],
            [t('zt_publicIp'), device.publicIp && <span className="fh-mono">{device.publicIp}</span>],
            [t('zt_mac'), device.macAddress && <span className="fh-mono">{device.macAddress}</span>],
            [t('zt_warpVersion'), device.clientVersion && <span className="fh-mono">{device.clientVersion}</span>],
            [t('zt_profile'), device.profileName],
            [t('zt_lastSeen'), device.lastSeenAt ? <>{ago(device.lastSeenAt)} · <IsoDate value={device.lastSeenAt} /></> : t('zt_neverSeen')],
            [t('zt_enrolled'), <IsoDate value={device.createdAt} />],
            device.multiuser && [t('zt_multiuserLabel'), t('zt_multiuserHint')],
          ]} />
        </div>
      </Panel>
      <Panel title={t('zt_registrations')} description={t('zt_registrationsHint')}>
        <DataTable label={t('zt_registrations')} minWidth="52rem" columns={[
          { header: t('zt_user'), width: '26%' }, { header: t('zt_virtualIp'), width: '22%' }, { header: t('zt_tunnelType'), width: '9rem' },
          { header: t('zt_profile'), width: '9rem' }, { header: t('zt_lastSeen'), width: '9rem' }, { header: t('status'), width: '9rem' },
        ]} empty={!registrations.length ? <EmptyState compact icon={UserListIcon} title={t('zt_noRegistrations')} /> : undefined}>
          {registrations.map((registration) => <Table.Row key={registration.id}>
            <Table.Cell><Truncated text={registration.userEmail} /></Table.Cell>
            <Table.Cell>
              <span className="flex min-w-0 flex-col">
                <Truncated text={registration.virtualIpv4} mono />
                {registration.virtualIpv6 && <Truncated text={registration.virtualIpv6} mono className="text-xs text-kumo-subtle" />}
              </span>
            </Table.Cell>
            <Table.Cell>{registration.tunnelType ? t('zt_tunnel_' + registration.tunnelType, { defaultValue: registration.tunnelType }) : '—'}</Table.Cell>
            <Table.Cell><Truncated text={registration.profileName} /></Table.Cell>
            <Table.Cell>{ago(registration.lastSeenAt) ?? '—'}</Table.Cell>
            <Table.Cell>{registration.revokedAt
              ? <span className="flex flex-col"><Badge appearance="dot" variant="error">{t('zt_revoked')}</Badge>
                <span className="text-xs text-kumo-subtle">{ago(registration.revokedAt)}</span></span>
              : <Badge appearance="dot" variant="success">{t('zt_active')}</Badge>}</Table.Cell>
          </Table.Row>)}
        </DataTable>
      </Panel>
      {revoking && <RevokeDialog accountId={accountId} devices={[device]} onClose={() => setRevoking(false)}
        onRevoked={() => { setRevoking(false); refresh(); }} />}
    </>}
  </div>;
}

// =======================================================================================
// Enrollment permissions and the default device profile
// =======================================================================================

function RuleList({ label, rules, nameOf }: { label: string; rules: EnrollmentRule[]; nameOf: (rule: EnrollmentRule) => string | undefined }) {
  const { t } = useTranslation();
  if (!rules.length) return null;
  return <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 text-sm">
    <span className="text-kumo-subtle">{label}</span>
    <span className="flex flex-wrap gap-1.5">
      {rules.map((rule, index) => <span key={index} className="inline-flex max-w-full items-center gap-1 rounded-md bg-kumo-tint px-2 py-0.5 text-xs">
        <span className="text-kumo-subtle">{t('zt_rule_' + rule.kind.replace(/-/g, '_'), { defaultValue: rule.kind })}</span>
        {rule.value && (nameOf(rule)
          ? <span className="truncate" title={rule.value}>{nameOf(rule)}</span>
          : <span className="truncate font-mono" title={rule.value}>{rule.value}</span>)}
      </span>)}
    </span>
  </div>;
}

function EnrollmentPanel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const enrollment = useQuery({ queryKey: ztKeys.enrollment(accountId), queryFn: ({ signal }) => ztApi.enrollment(accountId, signal) });
  const data = enrollment.data?.enrollment;
  // Rules name identity providers and Access groups by id; show their names, as the Access page does.
  const named = Boolean(data?.policies.length);
  const idps = useQuery({ queryKey: accessKeys.idps(accountId), queryFn: ({ signal }) => accessApi.idps(accountId, signal), enabled: named });
  const groups = useQuery({ queryKey: accessKeys.groups(accountId), queryFn: ({ signal }) => accessApi.groups(accountId, signal), enabled: named });
  const nameOf = (rule: EnrollmentRule) => rule.kind === 'login_method' ? idps.data?.identityProviders.find((idp) => idp.id === rule.value)?.name
    : rule.kind === 'group' ? groups.data?.groups.find((group) => group.id === rule.value)?.name : undefined;
  const open = <Button size="sm" icon={ArrowSquareOutIcon} onClick={() => window.open(dashboardUrl(accountId), '_blank', 'noopener')}>{t('zt_editInDashboard')}</Button>;
  return <Panel title={t('zt_enrollmentTitle')} description={t('zt_enrollmentDescription')} actions={open}>
    {enrollment.isPending ? <SkeletonRows rows={2} columns={3} />
      : enrollment.isError ? <PanelError error={enrollment.error} retry={() => void enrollment.refetch()} />
        : !data?.appId ? <EmptyState compact icon={UserListIcon} title={t('zt_enrollmentNone')} description={t('zt_enrollmentNoneHint')} />
          : !data.policies.length ? <EmptyState compact icon={UserListIcon} title={t('zt_enrollmentNoPolicies')} description={t('zt_enrollmentNoPoliciesHint')} />
            : <ol className="grid">
              {data.policies.map((policy, index) => <li key={policy.id} className="grid gap-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="tabular text-xs text-kumo-subtle">{index + 1}</span>
                  <span className="truncate font-medium">{policy.name}</span>
                  <Badge variant={policy.decision === 'allow' ? 'success' : policy.decision === 'deny' ? 'error' : 'neutral'}>
                    {t('zt_decision_' + policy.decision, { defaultValue: policy.decision })}</Badge>
                </div>
                <RuleList label={t('zt_include')} rules={policy.include} nameOf={nameOf} />
                <RuleList label={t('zt_require')} rules={policy.require} nameOf={nameOf} />
                <RuleList label={t('zt_exclude')} rules={policy.exclude} nameOf={nameOf} />
              </li>)}
            </ol>}
    <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
      {data?.sessionDuration ? t('zt_enrollmentSession', { duration: data.sessionDuration }) + ' ' : ''}{t('zt_enrollmentFooter')}
    </p>
  </Panel>;
}

const PROFILE_TOGGLES: readonly DeviceProfileToggle[] = ['switchLocked', 'allowedToLeave', 'allowModeSwitch', 'allowUpdates'];

function ProfilePanel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan(WRITE);
  const key = ztKeys.profile(accountId);
  const profile = useQuery({ queryKey: key, queryFn: ({ signal }) => ztApi.profile(accountId, signal) });
  const data = profile.data?.profile;

  /** Optimistic switch; rolled back when refused, undone from the toast. */
  const set = (toggle: DeviceProfileToggle, value: boolean, quiet = false) => {
    const before = queryClient.getQueryData<{ profile: DeviceProfile }>(key);
    queryClient.setQueryData<{ profile: DeviceProfile }>(key, (current) => current && { profile: { ...current.profile, [toggle]: value } });
    ztApi.updateProfile(accountId, { [toggle]: value }).then(({ profile: next }) => {
      queryClient.setQueryData(key, { profile: next });
      if (!quiet) notifyWithUndo(t('zt_profileChanged', { setting: t('zt_toggle_' + toggle), state: t(value ? 'zt_on' : 'zt_off') }), () => set(toggle, !value, true));
    }, (error) => {
      queryClient.setQueryData(key, before);
      notifyError(t('zt_profileFailed'), error);
    });
  };
  const seconds = (value: number) => (value % 60 === 0 ? t('zt_minutes', { count: value / 60 }) : t('zt_seconds', { count: value }));

  return <Panel title={t('zt_profileTitle')} description={t('zt_profileDescription')}>
    {profile.isPending ? <SkeletonRows rows={4} columns={2} />
      : profile.isError ? <PanelError error={profile.error} retry={() => void profile.refetch()} />
        : data && <>
          {PROFILE_TOGGLES.map((toggle) => <SettingRow key={toggle} label={t('zt_toggle_' + toggle)} description={t('zt_toggleHint_' + toggle)}>
            <Switch size="sm" aria-label={t('zt_toggle_' + toggle)} checked={data[toggle]} disabled={!canWrite} onCheckedChange={(next) => set(toggle, next)} />
          </SettingRow>)}
          <div className="border-t border-kumo-hairline px-4 py-3">
            <DetailList items={[
              [t('zt_autoConnect'), data.autoConnect ? t('zt_autoConnectAfter', { after: seconds(data.autoConnect) }) : t('zt_off')],
              [t('zt_captivePortal'), seconds(data.captivePortal)],
              [t('zt_serviceMode'), data.serviceMode ? t('zt_mode_' + data.serviceMode, { defaultValue: data.serviceMode }) : null],
              [t('zt_tunnelProtocol'), data.tunnelProtocol ? t('zt_tunnel_' + data.tunnelProtocol, { defaultValue: data.tunnelProtocol }) : null],
              [t('zt_splitTunnels'), t(data.splitTunnelMode === 'include' ? 'zt_splitInclude' : 'zt_splitExclude', { count: data.splitTunnelCount })],
              [t('zt_fallbackDomains'), t('zt_entries', { count: data.fallbackDomainCount })],
              [t('zt_supportUrl'), data.supportUrl && <span className="fh-mono break-all">{data.supportUrl}</span>],
            ]} />
          </div>
        </>}
    <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">{t('zt_profileFooter')}</p>
  </Panel>;
}

// =======================================================================================
// Page
// =======================================================================================

function Unavailable({ accountId, reason, message }: { accountId: string; reason: 'not_set_up' | 'no_permission'; message: string }) {
  const { t } = useTranslation();
  return <div className="panel">
    <EmptyState icon={ShieldSlashIcon} title={t(reason === 'not_set_up' ? 'zt_notSetUp' : 'zt_noPermission')}
      description={<>{t(reason === 'not_set_up' ? 'zt_notSetUpHint' : 'zt_noPermissionHint')}
        {reason === 'no_permission' && <span className="mt-1 block text-xs opacity-80">{message}</span>}</>}
      action={<Button variant="primary" icon={ArrowSquareOutIcon} onClick={() => window.open(dashboardUrl(accountId), '_blank', 'noopener')}>
        {t(reason === 'not_set_up' ? 'zt_setUpInDashboard' : 'zt_openDashboard')}</Button>} />
  </div>;
}

function DevicesConsole({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const organization = useQuery({ queryKey: ztKeys.organization(accountId), queryFn: ({ signal }) => ztApi.organization(accountId, signal), staleTime: 5 * 60_000 });
  const go = (next: { item?: string; view?: string; q?: string; sort?: string }, replace = false) =>
    void navigate({ to: '/devices', search: { account: search.account, ...next }, replace });

  if (organization.isPending) return <SkeletonBlock className="h-72 rounded-xl" />;
  if (organization.isError) return <ErrorNotice error={organization.error} retry={() => void organization.refetch()} />;
  const org = organization.data.organization;
  if (!org.available) return <Unavailable accountId={accountId} reason={org.reason} message={org.message} />;
  if (search.item) return <DeviceDetail key={search.item} accountId={accountId} deviceId={search.item} />;

  const view = search.view === 'enrollment' ? 'enrollment' : 'devices';
  return <>
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
      <Tabs variant="underline" value={view} onValueChange={(next) => go({ view: next === 'enrollment' ? 'enrollment' : undefined }, true)} tabs={[
        { value: 'devices', label: t('zt_tabDevices') },
        { value: 'enrollment', label: t('zt_tabEnrollment') },
      ]} />
      <span className="pb-2 text-xs text-kumo-subtle">{t('zt_team', { team: org.teamName, domain: org.authDomain })}</span>
    </div>
    {view === 'devices'
      ? <DeviceList accountId={accountId} query={search.q ?? ''} onQuery={(q) => go({ q: q || undefined, sort: search.sort }, true)}
        onOpen={(device) => go({ item: device.id })} />
      : <><EnrollmentPanel accountId={accountId} /><ProfilePanel accountId={accountId} /></>}
  </>;
}

/** WARP devices of the account's Zero Trust organization, and who may enroll one. */
export function DevicesPage(): ReactNode {
  const { t } = useTranslation();
  const search = route.useSearch();
  return <AccountPage title={t('nav_devices')} description={t('zt_pageDescription')} account={search.account} needs={[WRITE]}>
    {(accountId) => <DevicesConsole key={accountId} accountId={accountId} />}
  </AccountPage>;
}
