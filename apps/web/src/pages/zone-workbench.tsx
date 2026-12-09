import { Banner } from '@cloudflare/kumo/components/banner';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ArrowLeftIcon, ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Suspense, lazy } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice, Loading, StatusBadge } from '../components/ui';
import { PlanBadge } from '../components/workbench-ui';
import { findZoneByCfId, zonesQuery } from '../lib/api';
import { WORKBENCH_TABS, type WorkbenchTab } from '../lib/navigation';

const route = getRouteApi('/_app/zones/$zoneId');

const panels: Record<WorkbenchTab, React.LazyExoticComponent<(props: { zoneId: string }) => React.JSX.Element>> = {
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
  const { zoneId } = route.useParams();
  const { tab = 'dns' } = route.useSearch();
  const navigate = useNavigate();
  const zones = useQuery(zonesQuery);
  const zone = findZoneByCfId(zones.data?.zones, zoneId);
  const Panel = panels[tab];

  return <>
    <header className="grid gap-3">
      <Link to="/" search={{}} className="inline-flex w-fit items-center gap-1.5 text-sm text-kumo-link">
        <ArrowLeftIcon size={14} aria-hidden />{t('backToZones')}
      </Link>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[1.75rem] leading-tight font-semibold tracking-tight break-all">{zone?.name ?? zoneId}</h1>
        {zone && <>
          <PlanBadge id={zone.planId} name={zone.planName} />
          <StatusBadge value={zone.paused ? 'paused' : zone.status} />
        </>}
        <a className="ml-auto inline-flex items-center gap-1 text-sm text-kumo-link"
          href={`https://dash.cloudflare.com/${zone?.cfAccountId ?? ''}/${zone?.name ?? ''}`}
          target="_blank" rel="noreferrer">
          {t('openInCloudflare')}<ArrowSquareOutIcon size={14} aria-hidden />
        </a>
      </div>
      <p className="text-sm text-kumo-subtle">
        {zone ? <>{zone.accountName ?? zone.cfAccountId} · <code className="text-xs">{zoneId}</code></> : <code className="text-xs">{zoneId}</code>}
      </p>
      {zones.isError && <ErrorNotice error={zones.error} retry={() => void zones.refetch()} />}
      {zones.isSuccess && !zone && <Banner variant="alert" size="sm" description={t('zoneNotCached')} />}
    </header>
    <Tabs
      variant="underline"
      value={tab}
      onValueChange={(value) => {
        const next = WORKBENCH_TABS.find((item) => item === value);
        if (next) void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: next }, replace: true });
      }}
      tabs={WORKBENCH_TABS.map((value) => ({ value, label: t('tab_' + value) }))}
    />
    <div role="tabpanel" aria-label={t('tab_' + tab)} className="grid gap-4">
      <Suspense fallback={<Loading />}>
        <Panel key={zoneId} zoneId={zoneId} />
      </Suspense>
    </div>
  </>;
}
