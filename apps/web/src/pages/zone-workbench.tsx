import { Banner } from '@cloudflare/kumo/components/banner';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowSquareOutIcon, CopyIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Suspense, lazy, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader, SkeletonBlock } from '../components/layout';
import { ErrorNotice, StatusBadge } from '../components/ui';
import { CopyButton, PlanBadge } from '../components/workbench-ui';
import { PendingZoneBanner, dashboardUrl, useZoneActions } from '../components/zone-actions';
import { findZoneByCfId, hasCapability, zonesQuery } from '../lib/api';
import { trackRecentZone, useCommands } from '../lib/commands';
import { notify } from '../lib/toast';
import { usePrincipal } from './auth';
import { WORKBENCH_TABS, WORKBENCH_TAB_ICONS, zoneTransitionName, type WorkbenchTab } from '../lib/navigation';

const route = getRouteApi('/_app/zones/$zoneId');

const panels: Record<WorkbenchTab, React.LazyExoticComponent<(props: { zoneId: string }) => React.ReactNode>> = {
  dns: lazy(() => import('./workbench/dns-tab').then((m) => ({ default: m.DnsTab }))),
  ssl: lazy(() => import('./workbench/ssl-cache-tab').then((m) => ({ default: m.SslCacheTab }))),
  settings: lazy(() => import('./workbench/settings-tab').then((m) => ({ default: m.SettingsTab }))),
  rulesets: lazy(() => import('./workbench/rulesets-tab').then((m) => ({ default: m.RulesetsTab }))),
  tweaks: lazy(() => import('./workbench/tweaks-tab').then((m) => ({ default: m.TweaksTab }))),
  analytics: lazy(() => import('./workbench/analytics-tab').then((m) => ({ default: m.AnalyticsTab }))),
  snapshots: lazy(() => import('./workbench/snapshots-tab').then((m) => ({ default: m.SnapshotsTab }))),
  terraform: lazy(() => import('./workbench/terraform-tab').then((m) => ({ default: m.TerraformTab }))),
};

export function ZoneWorkbenchPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const { zoneId } = route.useParams();
  const { tab = 'dns' } = route.useSearch();
  const navigate = useNavigate();
  const zones = useQuery(zonesQuery);
  const zone = findZoneByCfId(zones.data?.zones, zoneId);
  const canManage = hasCapability(user, 'zone:manage');
  const { menu, dialogs } = useZoneActions({ canManage, onDeleted: () => void navigate({ to: '/', search: {} }) });
  const Panel = panels[tab];
  const zoneName = zone?.name;

  // Feeds "recently opened" on the zones page and in the command palette.
  useEffect(() => {
    if (zoneName) trackRecentZone(zoneId, zoneName);
  }, [zoneId, zoneName]);

  useCommands([
    ...WORKBENCH_TABS.filter((item) => item !== tab).map((item) => ({
      id: 'zone.tab.' + item, title: t('ux_openTab', { tab: t('tab_' + item) }), icon: WORKBENCH_TAB_ICONS[item],
      shortcut: String(WORKBENCH_TABS.indexOf(item) + 1), keywords: item,
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: item }, replace: true }),
    })),
    { id: 'zone.copyId', title: t('ux_copyZoneId'), icon: CopyIcon, keywords: 'copy id zone 复制',
      run: () => void navigator.clipboard.writeText(zoneId).then(() => notify.success(t('ux_copied', { name: zoneId }))) },
    zone && { id: 'zone.dashboard', title: t('openInCloudflare'), icon: ArrowSquareOutIcon, keywords: 'dashboard cloudflare 官方',
      run: () => window.open(dashboardUrl(zone), '_blank', 'noopener,noreferrer') },
  ]);

  return <>
    <PageHeader
      back={{ label: t('backToZones'), to: '/', search: {} }}
      title={<span className="inline-block" style={{ viewTransitionName: zoneTransitionName(zoneId) }}>{zone?.name ?? zoneId}</span>}
      meta={zone && <>
        <PlanBadge id={zone.planId} name={zone.planName} />
        <StatusBadge kind="zone" value={zone.paused ? 'paused' : zone.status} />
      </>}
      description={<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        {zone && <span>{zone.accountName ?? zone.cfAccountId}</span>}
        {zone && <span aria-hidden className="text-kumo-inactive">·</span>}
        <code className="font-mono text-xs">{zoneId}</code>
        <CopyButton text={zoneId} size="xs" />
      </span>}
      actions={zone && <>
        <Button icon={ArrowSquareOutIcon} onClick={() => window.open(dashboardUrl(zone), '_blank', 'noopener,noreferrer')}>
          {t('openInCloudflare')}
        </Button>
        {menu(zone, 'base')}
      </>}
    />
    {zones.isError && <ErrorNotice error={zones.error} retry={() => void zones.refetch()} />}
    {zones.isSuccess && !zone && <Banner variant="alert" size="sm" description={t('zoneNotCached')} />}
    {zone && <PendingZoneBanner zone={zone} canManage={canManage} />}
    <Tabs
      variant="underline"
      value={tab}
      onValueChange={(value) => {
        const next = WORKBENCH_TABS.find((item) => item === value);
        if (next) void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: next }, replace: true });
      }}
      tabs={WORKBENCH_TABS.map((value) => ({ value, label: t('tab_' + value) }))}
    />
    <div role="tabpanel" aria-label={t('tab_' + tab)} className="grid min-h-[60dvh] content-start gap-4">
      <Suspense fallback={<SkeletonBlock className="h-96" />}>
        <Panel key={zoneId} zoneId={zoneId} />
      </Suspense>
    </div>
    {dialogs}
  </>;
}
