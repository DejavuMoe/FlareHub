import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowSquareOutIcon, ArrowsDownUpIcon, CalendarCheckIcon, ChartBarIcon, CurrencyDollarIcon, GlobeSimpleIcon, LockSimpleIcon, ReceiptIcon,
} from '@phosphor-icons/react';
import { ZONE_PLANS, type ZonePlan } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../components/data-table';
import { EmptyState, Panel, RowActions, SkeletonBlock, Stat } from '../components/layout';
import { AccountPage } from '../components/platform-ui';
import { ErrorNotice } from '../components/ui';
import { PlanBadge } from '../components/workbench-ui';
import { ChangePlanDialog, useMoney, usePriceLabel } from '../components/zone-plan';
import { billingApi, billingDashboardUrl, billingKeys, type AccountSubscription, type BillingOverview, type ZonePlanSummary } from '../lib/api-billing';
import { can } from '../lib/permissions';
import { usePrincipal } from './auth';

const route = getRouteApi('/_app/billing');
const DAY = 86_400_000;
/** Renewals this close count as upcoming. */
const UPCOMING_DAYS = 14;

const stateVariants: Record<string, BadgeVariant> = {
  Paid: 'success', Trial: 'info', Provisioned: 'info', AwaitingPayment: 'warning', Failed: 'error', Cancelled: 'neutral', Expired: 'neutral',
};

function StateBadge({ value }: { value: string | null }) {
  const { t } = useTranslation();
  if (!value) return <span className="text-kumo-subtle">—</span>;
  return <Badge appearance="dot" variant={stateVariants[value] ?? 'neutral'}>{t('bill_state_' + value, { defaultValue: value })}</Badge>;
}

const daysUntil = (iso: string | null) => (iso ? Math.ceil((new Date(iso).getTime() - Date.now()) / DAY) : null);

/** A renewal date with how far away it is. */
function Renewal({ value, muted }: { value: string | null; muted?: boolean }) {
  const { t, i18n } = useTranslation();
  const days = daysUntil(value);
  if (!value || days === null) return <span className="text-kumo-subtle">—</span>;
  const date = new Date(value);
  return <span className="grid">
    <time dateTime={date.toISOString()} className="whitespace-nowrap">{date.toLocaleDateString(i18n.resolvedLanguage, { dateStyle: 'medium' })}</time>
    {!muted && days >= 0 && <span className={'text-xs ' + (days <= UPCOMING_DAYS ? 'text-kumo-warning' : 'text-kumo-subtle')}>{t('bill_inDays', { count: days })}</span>}
  </span>;
}

const isUpcoming = (iso: string | null) => {
  const days = daysUntil(iso);
  return days !== null && days >= 0 && days <= UPCOMING_DAYS;
};

// =======================================================================================
// Overview tiles
// =======================================================================================

function Overview({ data, usageTotal, usagePeriod }: { data: BillingOverview; usageTotal: string; usagePeriod: string }) {
  const { t, i18n } = useTranslation();
  const money = useMoney();
  const byPlan = ZONE_PLANS.map((plan) => [plan, data.zones.filter((zone) => zone.planId === plan).length] as const).filter(([, count]) => count > 0);
  // What renews soon: subscriptions when billing is readable (zone plans included), zones' own dates otherwise.
  const renewals = (data.billingReadable
    ? data.subscriptions.filter((item) => item.state !== 'Cancelled' && item.state !== 'Expired').map((item) => ({ name: item.zone?.name ?? item.product, end: item.currentPeriodEnd }))
    : data.zones.map((zone) => ({ name: zone.name, end: zone.currentPeriodEnd })))
    .filter((item) => isUpcoming(item.end))
    .sort((a, b) => (a.end ?? '').localeCompare(b.end ?? ''));
  const next = renewals[0];
  return <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
    <Stat label={t('bill_monthlyTotal')} icon={CurrencyDollarIcon} value={<span className="tabular-nums">{money(data.totals.monthly, data.totals.currency)}</span>}
      hint={data.totals.contracts ? t('bill_contractsExcluded', { count: data.totals.contracts }) : t('bill_monthlyHint')} />
    <Stat label={t('bill_zonesByPlan')} icon={GlobeSimpleIcon} value={<span className="tabular-nums">{data.zones.length}</span>}
      hint={byPlan.length ? byPlan.map(([plan, count]) => `${count} ${t(plan)}`).join(' · ') : t('bill_noZones')} />
    <Stat label={t('bill_upcoming', { days: UPCOMING_DAYS })} icon={CalendarCheckIcon} value={<span className="tabular-nums">{data.billingReadable || renewals.length ? renewals.length : '—'}</span>}
      hint={next?.end ? t('bill_nextRenewal', { name: next.name, date: new Date(next.end).toLocaleDateString(i18n.resolvedLanguage, { month: 'short', day: 'numeric' }) })
        : data.billingReadable ? t('bill_noUpcoming', { days: UPCOMING_DAYS }) : t('bill_needsBillingRead')} />
    <Stat label={t('bill_usageCost')} icon={ChartBarIcon} value={<span className="tabular-nums">{usageTotal}</span>} hint={usagePeriod} />
  </div>;
}

// =======================================================================================
// Account subscriptions
// =======================================================================================

function Subscriptions({ items }: { items: AccountSubscription[] }) {
  const { t } = useTranslation();
  const price = usePriceLabel();
  const columns = [
    { header: t('bill_product') },
    { header: t('bill_price'), width: '11rem' },
    { header: t('bill_state'), width: '9rem' },
    { header: t('bill_periodEnd'), width: '10rem' },
  ];
  return <Panel title={t('bill_subscriptions')} description={t('bill_subscriptionsHint')}>
    {!items.length
      ? <EmptyState compact icon={ReceiptIcon} title={t('bill_noSubscriptions')} description={t('bill_noSubscriptionsHint')} />
      : <DataTable label={t('bill_subscriptions')} columns={columns} minWidth="40rem">
        {items.map((item) => {
          const ended = item.state === 'Cancelled' || item.state === 'Expired';
          return <Table.Row key={item.id} data-disabled={ended || undefined}>
            <Table.Cell>
              <span className="grid min-w-0">
                <span className="truncate font-medium" title={item.product}>{item.product}</span>
                <span className="truncate text-xs text-kumo-subtle">{item.zone?.name ?? t('bill_scopeAccount')}</span>
              </span>
            </Table.Cell>
            <Table.Cell className="tabular-nums">
              {item.contract ? <span className="text-kumo-subtle">{t('bill_contract')}</span> : price(item.price, item.currency, item.frequency)}
            </Table.Cell>
            <Table.Cell><StateBadge value={item.state} /></Table.Cell>
            <Table.Cell><Renewal value={item.currentPeriodEnd} muted={ended} /></Table.Cell>
          </Table.Row>;
        })}
      </DataTable>}
  </Panel>;
}

// =======================================================================================
// Zone plans
// =======================================================================================

function ZonePlans({ accountId, data }: { accountId: string; data: BillingOverview }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const money = useMoney();
  const price = usePriceLabel();
  const [changing, setChanging] = useState<ZonePlanSummary | null>(null);
  const columns = [
    { header: t('zone') },
    { header: t('bill_plan'), width: '8rem' },
    { header: t('bill_price'), width: '11rem' },
    { header: t('bill_monthly'), width: '7.5rem' },
    { header: t('bill_renews'), width: '10rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  const billed = data.zones.filter((zone) => !zone.contract);
  const total = billed.reduce((sum, zone) => sum + (zone.monthlyPrice ?? 0), 0);
  const rank = (plan: ZonePlan) => ZONE_PLANS.indexOf(plan);
  const sorted = [...data.zones].sort((a, b) => rank(b.planId) - rank(a.planId) || a.name.localeCompare(b.name));
  return <Panel title={t('bill_zonePlans')} description={t('bill_zonePlansHint')}>
    {!sorted.length
      ? <EmptyState compact icon={GlobeSimpleIcon} title={t('bill_noZones')} description={t('bill_noZonesHint')} />
      : <DataTable label={t('bill_zonePlans')} columns={columns} minWidth="46rem">
        {sorted.map((zone) => {
          const canManage = can(user, 'zone:manage', { accountId, zoneId: zone.cfZoneId });
          return <Table.Row key={zone.cfZoneId}>
            <Table.Cell>
              <Link to="/zones/$zoneId" params={{ zoneId: zone.cfZoneId }} search={{ tab: 'dns' }} className="block truncate font-medium hover:underline" title={zone.name}>{zone.name}</Link>
            </Table.Cell>
            <Table.Cell><PlanBadge id={zone.planId} name={zone.planName} /></Table.Cell>
            <Table.Cell className="tabular-nums">{zone.contract ? <span className="text-kumo-subtle">{t('bill_contract')}</span> : price(zone.price, zone.currency, zone.frequency)}</Table.Cell>
            <Table.Cell className="tabular-nums">{zone.contract ? '—' : money(zone.monthlyPrice, zone.currency)}</Table.Cell>
            <Table.Cell>{zone.planId === 'free' ? <span className="text-kumo-subtle">—</span> : <Renewal value={zone.currentPeriodEnd} />}</Table.Cell>
            <Table.Cell>
              <RowActions actions={[canManage && !zone.contract && { label: t('bill_changePlan'), icon: ArrowsDownUpIcon, onSelect: () => setChanging(zone) }]} />
            </Table.Cell>
          </Table.Row>;
        })}
        <Table.Row>
          <Table.Cell><span className="font-medium">{t('bill_zonesTotal', { count: billed.length })}</span></Table.Cell>
          <Table.Cell />
          <Table.Cell />
          <Table.Cell className="font-medium tabular-nums">{money(total, data.totals.currency)}</Table.Cell>
          <Table.Cell />
          <Table.Cell />
        </Table.Row>
      </DataTable>}
    {changing && <ChangePlanDialog zone={{ cfZoneId: changing.cfZoneId, name: changing.name, cfAccountId: accountId }} onClose={() => setChanging(null)} />}
  </Panel>;
}

// =======================================================================================
// Billable usage
// =======================================================================================

function Usage({ accountId }: { accountId: string }) {
  const { t, i18n } = useTranslation();
  const money = useMoney();
  const usage = useQuery({ queryKey: billingKeys.usage(accountId), queryFn: ({ signal }) => billingApi.usage(accountId, signal) });
  const data = usage.data?.usage;
  const number = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 2 });
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(i18n.resolvedLanguage, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const columns = [
    { header: t('bill_service') },
    { header: t('bill_quantity'), width: '14rem' },
    { header: t('bill_cost'), width: '8rem' },
  ];
  const description = data?.available && data.from && data.to ? t('bill_usagePeriod', { from: day(data.from), to: day(data.to) }) : t('bill_usageHint');
  return <Panel title={t('bill_usage')} description={description}>
    {usage.isPending ? <DataTable label={t('bill_usage')} columns={columns} loading />
      : usage.isError ? <div className="p-4"><ErrorNotice error={usage.error} retry={() => void usage.refetch()} /></div>
        : !data?.available ? <EmptyState compact icon={ChartBarIcon} title={t(data?.reason === 'permission' ? 'bill_usageNoAccess' : 'bill_usageUnavailable')}
          description={data?.reason === 'permission' ? t('bill_usageNoAccessHint') : data?.message ?? undefined} />
          : !data.lines.length ? <EmptyState compact icon={ChartBarIcon} title={t('bill_noUsage')} description={t('bill_noUsageHint')} />
            : <DataTable label={t('bill_usage')} columns={columns} minWidth="36rem">
              {data.lines.map((line) => <Table.Row key={line.service + line.unit}>
                <Table.Cell>
                  <span className="grid min-w-0">
                    <span className="truncate font-medium" title={line.service}>{line.service}</span>
                    {line.family && <span className="truncate text-xs text-kumo-subtle">{line.family}</span>}
                  </span>
                </Table.Cell>
                <Table.Cell className="tabular-nums">{number.format(line.quantity)} <span className="text-kumo-subtle">{line.unit}</span></Table.Cell>
                <Table.Cell className="tabular-nums">{line.cost ? money(line.cost, data.currency) : <span className="text-kumo-subtle">{t('bill_included')}</span>}</Table.Cell>
              </Table.Row>)}
              <Table.Row>
                <Table.Cell><span className="font-medium">{t('bill_usageTotal')}</span></Table.Cell>
                <Table.Cell />
                <Table.Cell className="font-medium tabular-nums">{money(data.total, data.currency)}</Table.Cell>
              </Table.Row>
            </DataTable>}
  </Panel>;
}

// =======================================================================================
// Page
// =======================================================================================

function BillingConsole({ accountId }: { accountId: string }) {
  const { t, i18n } = useTranslation();
  const money = useMoney();
  const overview = useQuery({ queryKey: billingKeys.overview(accountId), queryFn: ({ signal }) => billingApi.overview(accountId, signal) });
  // Shares the cache with the usage panel: one request.
  const usage = useQuery({ queryKey: billingKeys.usage(accountId), queryFn: ({ signal }) => billingApi.usage(accountId, signal) });
  const usageData = usage.data?.usage;
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(i18n.resolvedLanguage, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const usageTotal = usageData?.available ? money(usageData.total, usageData.currency) : '—';
  const usagePeriod = usage.isPending ? t('loading')
    : !usageData?.available ? t('bill_usageUnavailableShort')
      : usageData.from && usageData.to ? t('bill_usagePeriodShort', { from: day(usageData.from), to: day(usageData.to) }) : t('bill_noUsage');

  return <>
    <p className="flex items-start gap-2 text-sm text-kumo-subtle">
      <LockSimpleIcon size={15} className="mt-0.5 flex-none" aria-hidden />
      <span><Badge variant="outline">{t('bill_readOnly')}</Badge> {t('bill_readOnlyHint')}</span>
    </p>
    {overview.isPending ? <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[0, 1, 2, 3].map((index) => <SkeletonBlock key={index} className="h-24 rounded-xl" />)}</div>
      <SkeletonBlock className="h-56 rounded-xl" />
      <SkeletonBlock className="h-72 rounded-xl" />
    </> : overview.isError ? <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />
      : <>
        <Overview data={overview.data} usageTotal={usageTotal} usagePeriod={usagePeriod} />
        {!overview.data.billingReadable && <Banner variant="alert" title={t('bill_noBillingRead')} description={t('bill_noBillingReadHint')} />}
        {overview.data.billingReadable && <Subscriptions items={overview.data.subscriptions} />}
        <ZonePlans accountId={accountId} data={overview.data} />
      </>}
    <Usage accountId={accountId} />
  </>;
}

export function BillingPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  return <AccountPage title={t('nav_billing')} description={t('bill_pageDescription')} account={search.account} needs={[]}
    actions={(accountId) => <Button icon={ArrowSquareOutIcon} onClick={() => window.open(billingDashboardUrl(accountId), '_blank', 'noopener,noreferrer')}>
      {t('bill_manageInCloudflare')}
    </Button>}>
    {(accountId) => <BillingConsole accountId={accountId} />}
  </AccountPage>;
}
