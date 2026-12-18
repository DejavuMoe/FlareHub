import { Button } from '@cloudflare/kumo/components/button';
import { ArrowSquareOutIcon, GlobeHemisphereWestIcon, LockKeyIcon, MapPinIcon, NetworkIcon, ProhibitInsetIcon, type Icon } from '@phosphor-icons/react';
import type { GatewayFilter, GatewayUnavailable } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { EmptyState, SkeletonBlock } from '../components/layout';
import { AccountPage } from '../components/platform-ui';
import { ErrorNotice } from '../components/ui';
import { Segmented } from '../components/workbench-ui';
import { gatewayApi, gatewayKeys, ZERO_TRUST_PAGES, zeroTrustUrl } from '../lib/api-gateway';
import { GATEWAY_WRITE, RULE_VIEWS, VIEW_FILTER, type RuleView } from './gateway/common';
import { ListsView } from './gateway/lists-view';
import { LocationsView } from './gateway/locations-view';
import { RulesView } from './gateway/rules-view';
import { SettingsView } from './gateway/settings-view';

const route = getRouteApi('/_app/gateway');

const SECTIONS = ['policies', 'lists', 'locations', 'settings'] as const;
type Section = (typeof SECTIONS)[number];
const ICONS: Record<GatewayFilter, Icon> = { dns: GlobeHemisphereWestIcon, l4: NetworkIcon, http: LockKeyIcon };

/** No Zero Trust on the account (or a credential that cannot read it): what it means and where to set it up. */
function Unavailable({ accountId, refusal }: { accountId: string; refusal: GatewayUnavailable }) {
  const { t } = useTranslation();
  const permission = refusal.reason === 'permission';
  return <div className="panel">
    <EmptyState icon={ProhibitInsetIcon} title={t(permission ? 'gw_noPermission' : 'gw_unavailable')}
      description={<span className="grid gap-2">
        <span>{t(permission ? 'gw_noPermissionHint' : 'gw_unavailableHint')}</span>
        <span className="font-mono text-xs text-kumo-subtle">{refusal.message}</span>
      </span>}
      action={!permission && <Button variant="primary" icon={ArrowSquareOutIcon}
        onClick={() => window.open(zeroTrustUrl(accountId), '_blank', 'noopener,noreferrer')}>{t('gw_setUpZeroTrust')}</Button>} />
  </div>;
}

/** Policies per filter and locations at a glance; a policy tile opens its filter. */
function Overview({ accountId, onOpen }: { accountId: string; onOpen: (view: RuleView) => void }) {
  const { t } = useTranslation();
  const rules = useQuery({ queryKey: gatewayKeys.rules(accountId), queryFn: ({ signal }) => gatewayApi.rules(accountId, signal) });
  const locations = useQuery({ queryKey: gatewayKeys.locations(accountId), queryFn: ({ signal }) => gatewayApi.locations(accountId, signal) });
  const tile = (label: string, value: number | undefined, hint: string | null, icon: Icon, onClick?: () => void) => {
    const Glyph = icon;
    const body = <>
      <span className="fh-stat-label"><Glyph size={14} aria-hidden />{label}</span>
      <span className="fh-stat-value tabular-nums">{value ?? <span className="fh-skeleton inline-block h-6 w-8 align-middle" />}</span>
      <span className="text-xs text-kumo-subtle">{hint ?? '\u00a0'}</span>
    </>;
    return onClick
      ? <button type="button" className="panel fh-stat cursor-pointer text-left transition-colors hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand/80 focus-visible:outline-none" onClick={onClick}>{body}</button>
      : <div className="panel fh-stat">{body}</div>;
  };
  return <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
    {RULE_VIEWS.map((view) => {
      const filter = VIEW_FILTER[view];
      const of = rules.data?.rules.filter((rule) => rule.filter === filter);
      const off = of?.filter((rule) => !rule.enabled).length ?? 0;
      return <div key={view} className="contents">
        {tile(t('gw_policies_' + filter), of?.length, of ? (off ? t('gw_disabledCount', { count: off }) : t('gw_allEnabled')) : null, ICONS[filter], () => onOpen(view))}
      </div>;
    })}
    {tile(t('gw_locations'), locations.data?.locations.length, null, MapPinIcon)}
    <div className="panel fh-stat col-span-2 md:col-span-1">
      <span className="fh-stat-label"><ArrowSquareOutIcon size={14} aria-hidden />{t('gw_analytics')}</span>
      <span className="flex flex-wrap gap-x-3 text-sm">
        <a className="text-kumo-link hover:underline" href={zeroTrustUrl(accountId, ZERO_TRUST_PAGES.gatewayLogs)} target="_blank" rel="noreferrer noopener">{t('gw_activityLog')}</a>
        <a className="text-kumo-link hover:underline" href={zeroTrustUrl(accountId, ZERO_TRUST_PAGES.analytics)} target="_blank" rel="noreferrer noopener">{t('gw_analyticsDashboards')}</a>
      </span>
      <span className="text-xs text-kumo-subtle">{t('gw_analyticsHint')}</span>
    </div>
  </div>;
}

function GatewayConsole({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(GATEWAY_WRITE);
  const status = useQuery({ queryKey: gatewayKeys.status(accountId), queryFn: ({ signal }) => gatewayApi.status(accountId, signal) });

  const ruleView = RULE_VIEWS.find((view) => view === search.view);
  const section: Section = ruleView || !search.view ? 'policies' : (SECTIONS.find((value) => value === search.view) ?? 'policies');
  // Each section keeps its own place: the open item and the filter of another section do not carry over.
  const go = (view: string | undefined, push = false) =>
    void navigate({ search: (prev) => ({ account: prev.account, view: view === 'dns' ? undefined : view }), replace: !push });
  const select = (item: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item }), replace: true });

  if (status.isPending) {
    return <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">{Array.from({ length: 5 }, (_, index) => <SkeletonBlock key={index} className="h-24 rounded-xl" />)}</div>
      <SkeletonBlock className="h-80 rounded-xl" />
    </>;
  }
  if (status.isError) return <ErrorNotice error={status.error} retry={() => void status.refetch()} />;
  if (!status.data.available) return <Unavailable accountId={accountId} refusal={status.data} />;

  return <>
    <Overview accountId={accountId} onOpen={(view) => go(view, true)} />
    <Segmented label={t('gw_sections')} value={section} size="base" className="justify-self-start"
      onChange={(next) => go(next === 'policies' ? undefined : next, true)}
      options={SECTIONS.map((value) => ({ value, label: t('gw_section_' + value) }))} />
    {section === 'policies' ? <RulesView accountId={accountId} view={ruleView ?? 'dns'} canWrite={canWrite} onView={(view) => go(view)} />
      : section === 'lists' ? <ListsView accountId={accountId} canWrite={canWrite} item={search.item} onItem={select} />
        : section === 'locations' ? <LocationsView accountId={accountId} canWrite={canWrite} item={search.item} onItem={select} />
          : <SettingsView accountId={accountId} canWrite={canWrite} />}
  </>;
}

export function GatewayPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  return <AccountPage title={t('nav_gateway')} description={t('gw_pageDescription')} account={search.account} needs={[GATEWAY_WRITE]}>
    {(accountId) => <GatewayConsole accountId={accountId} />}
  </AccountPage>;
}
