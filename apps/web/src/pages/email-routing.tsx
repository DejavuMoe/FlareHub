import { Button } from '@cloudflare/kumo/components/button';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ArrowsClockwiseIcon, EnvelopeSimpleIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { hotkey } from '../lib/hotkeys';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, SkeletonBlock } from '../components/layout';
import { NoAccess, PermissionScope, ReadOnlyHint, useCan } from '../components/access';
import { NetDetailHeader } from '../components/network-ui';
import { can } from '../lib/permissions';
import { usePrincipal } from './auth';
import { ZonePicker } from '../components/platform-ui';
import { ErrorNotice } from '../components/ui';
import { queryClient, zonesQuery, type Zone } from '../lib/api';
import { sendingKeys } from '../lib/api-email-sending';
import { netKeys } from '../lib/api-network';
import { EmailAddressesTab } from './network/email-addresses';
import { EmailOverviewTab } from './network/email-overview';
import { EmailRulesTab } from './network/email-rules';
import { EmailSendingTab } from './network/email-sending';
import { EmailSuppressionsTab } from './network/email-suppressions';
import { EMAIL_VIEWS, EmailStatusBadge, useEmailRouting, type EmailView } from './network/email-shared';

const route = getRouteApi('/_app/email-routing');

/** Email Routing of one zone (`zone` search param); `view` selects the tab. */
export function EmailRoutingPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const search = route.useSearch();
  const zones = useQuery(zonesQuery);
  const zone = zones.data?.zones.find((item) => item.cfZoneId === search.zone);
  const view: EmailView = EMAIL_VIEWS.includes(search.view as EmailView) ? (search.view as EmailView) : 'overview';
  const go = (next: { zone?: string; view?: EmailView }) =>
    void navigate({ to: '/email-routing', search: { zone: next.zone, view: next.view === 'overview' ? undefined : next.view }, replace: true });

  return <>
    <PageHeader title={t('nav_emailRouting')} description={t('emailRoutingPageDescription')}
      actions={<ZonePicker compact value={search.zone} onChange={(next: Zone) => go({ zone: next.cfZoneId, view })} />} />
    {zone ? <EmailRoutingConsole key={zone.cfZoneId} zone={zone} view={view} onView={(next) => go({ zone: zone.cfZoneId, view: next })} />
      : zones.isPending ? <SkeletonBlock className="h-64 rounded-xl" />
        : zones.isError ? <ErrorNotice error={zones.error} retry={() => void zones.refetch()} />
          : zones.data?.zones.length ? <SkeletonBlock className="h-64 rounded-xl" />
            : <div className="panel"><EmptyState icon={EnvelopeSimpleIcon} title={t('net_noZones')} description={t('net_noZonesHint')} /></div>}
  </>;
}

function EmailRoutingConsole(props: { zone: Zone; view: EmailView; onView: (view: EmailView) => void }) {
  return <PermissionScope accountId={props.zone.cfAccountId} zoneId={props.zone.cfZoneId}>
    <EmailRoutingBody {...props} />
  </PermissionScope>;
}

function EmailRoutingBody({ zone, view, onView }: { zone: Zone; view: EmailView; onView: (view: EmailView) => void }) {
  const { t } = useTranslation();
  const canWrite = useCan('dns:write');
  // Destination addresses belong to the account: a binding on this zone alone does not reach them.
  const user = usePrincipal();
  const canReadAddresses = can(user, 'asset:read', { accountId: zone.cfAccountId });
  const canWriteAddresses = can(user, 'dns:write', { accountId: zone.cfAccountId });
  const routing = useEmailRouting(zone);
  const refreshing = routing.isFetching;
  return <div className="grid min-w-0 gap-4">
    <NetDetailHeader back={null} title={zone.name}
      meta={<><EmailStatusBadge settings={routing.data?.settings} /><ReadOnlyHint needs={['dns:write']} /></>}
      description={zone.accountName ?? undefined}
      actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} loading={refreshing} {...hotkey('r')} onClick={() => {
        void queryClient.invalidateQueries({ queryKey: netKeys.email(zone.cfZoneId) });
        void queryClient.invalidateQueries({ queryKey: netKeys.addresses(zone.cfAccountId) });
        void queryClient.invalidateQueries({ queryKey: sendingKeys.overview(zone.cfZoneId) });
        void queryClient.invalidateQueries({ queryKey: sendingKeys.suppressionsAll(zone.cfAccountId) });
      }} />} />
    <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as EmailView)} tabs={[
      { value: 'overview', label: t('net_tabOverview') },
      { value: 'rules', label: t('net_tabRoutingRules') },
      { value: 'addresses', label: t('net_tabAddresses') },
      { value: 'sending', label: t('es_tabSending') },
      { value: 'suppressions', label: t('es_tabSuppressions') },
    ]} />
    {view === 'overview' && <EmailOverviewTab zone={zone} canWrite={canWrite} onView={onView} />}
    {view === 'rules' && <EmailRulesTab zone={zone} canWrite={canWrite} onView={onView} />}
    {view === 'addresses' && (canReadAddresses ? <EmailAddressesTab zone={zone} canWrite={canWriteAddresses} />
      : <PermissionScope accountId={zone.cfAccountId}><NoAccess needs="asset:read" note={t('acc_accountScopeNote')} /></PermissionScope>)}
    {view === 'sending' && <EmailSendingTab zone={zone} canWrite={canWrite} />}
    {view === 'suppressions' && (canReadAddresses ? <EmailSuppressionsTab zone={zone} canWrite={canWriteAddresses} />
      : <PermissionScope accountId={zone.cfAccountId}><NoAccess needs="asset:read" note={t('acc_accountScopeNote')} /></PermissionScope>)}
  </div>;
}
