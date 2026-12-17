import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowSquareOutIcon, CaretDownIcon, IdentificationCardIcon, LockKeyIcon, LockKeyOpenIcon, WarningIcon } from '@phosphor-icons/react';
import {
  daysUntil, registrarReminderStage, REGISTRAR_SOON_DAYS, type Registration, type RegistrationStatus,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { Fragment, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable } from '../components/data-table';
import { EmptyState } from '../components/layout';
import { AccountPage } from '../components/platform-ui';
import { ErrorNotice } from '../components/ui';
import { ApiError, queryClient } from '../lib/api';
import { registrarApi, registrarDashboardUrl, registrarKeys } from '../lib/api-registrar';
import { sortRows, useUrlSort } from '../lib/table-sort';
import { notify } from '../lib/toast';
import { notifyWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/registrar');
/** Auto-renew decides whether a domain is kept, and lets Cloudflare charge for it: zone ownership, not day-to-day operation. */
const MANAGE = 'zone:manage' as const;
type RegistrationList = { registrations: Registration[] };

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: registrarKeys.registrations(accountId) });

/** Writes one cached registration (an optimistic change) and returns the previous list to put back. */
function setRegistration(accountId: string, domain: string, update: (registration: Registration) => Registration) {
  const key = registrarKeys.registrations(accountId);
  const previous = queryClient.getQueryData<RegistrationList>(key);
  if (previous) {
    queryClient.setQueryData<RegistrationList>(key, {
      registrations: previous.registrations.map((item) => (item.domainName === domain ? update(item) : item)),
    });
  }
  return previous;
}

const STATUS_TONES: Record<RegistrationStatus, BadgeVariant> = {
  active: 'success', registration_pending: 'info', transfer_pending: 'info', suspended: 'warning',
  expired: 'error', redemption_period: 'error', pending_delete: 'error',
};

/** Statuses in which the domain is lost or on its way out: they outrank any expiry badge. */
const LAPSED: ReadonlySet<RegistrationStatus> = new Set(['expired', 'redemption_period', 'pending_delete']);

function useFormatters() {
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  return {
    date: (iso: string) => new Date(iso).toLocaleDateString(language, { dateStyle: 'medium' }),
    relative: (iso: string, now: number) => new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(daysUntil(Date.parse(iso), now), 'day'),
  };
}

// =======================================================================================
// Cells
// =======================================================================================

/**
 * When the domain expires, how far off that is, and a badge inside the reminder windows: amber within 30 days,
 * red within 7 when nothing will renew it. With auto-renew on the badge stays amber: Cloudflare renews by itself.
 */
function ExpiryCell({ registration, now }: { registration: Registration; now: number }) {
  const { t } = useTranslation();
  const format = useFormatters();
  if (!registration.expiresAt) return <span className="text-kumo-subtle">{t('reg_noExpiry')}</span>;
  const expiresAt = Date.parse(registration.expiresAt);
  const stage = LAPSED.has(registration.status) ? null : registrarReminderStage(expiresAt, now);
  const urgent = stage !== null && stage < REGISTRAR_SOON_DAYS && !registration.autoRenew;
  return <div className="grid min-w-0 gap-0.5">
    <span className="flex min-w-0 items-center gap-1.5">
      <time dateTime={registration.expiresAt} className="truncate tabular-nums">{format.date(registration.expiresAt)}</time>
      {stage !== null && <Badge variant={urgent ? 'error' : 'warning'}>{registration.autoRenew ? t('reg_renewsSoon') : t('reg_expiresSoon')}</Badge>}
    </span>
    <span className={'text-xs ' + (urgent ? 'text-kumo-danger' : 'text-kumo-subtle')}>{format.relative(registration.expiresAt, now)}</span>
  </div>;
}

function LockBadge({ locked }: { locked: boolean }) {
  const { t } = useTranslation();
  return locked
    ? <Badge variant="neutral"><span className="inline-flex items-center gap-1"><LockKeyIcon size={12} aria-hidden />{t('reg_locked')}</span></Badge>
    : <Badge variant="warning"><span className="inline-flex items-center gap-1"><LockKeyOpenIcon size={12} aria-hidden />{t('reg_unlocked')}</span></Badge>;
}

// =======================================================================================
// Details of one domain
// =======================================================================================

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="grid content-start gap-1.5">
    <h3 className="text-sm font-medium">{title}</h3>
    <div className="grid gap-1.5 text-sm text-kumo-subtle">{children}</div>
  </section>;
}

function DashboardLink({ accountId, children }: { accountId: string; children: ReactNode }) {
  return <a href={registrarDashboardUrl(accountId)} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-kumo-link hover:underline">
    {children}<ArrowSquareOutIcon size={13} aria-hidden />
  </a>;
}

function RegistrationDetail({ accountId, registration, now }: { accountId: string; registration: Registration; now: number }) {
  const { t } = useTranslation();
  const format = useFormatters();
  const { expiresAt, zone } = registration;
  const stage = expiresAt && !LAPSED.has(registration.status) ? registrarReminderStage(Date.parse(expiresAt), now) : null;
  return <div className="grid gap-5 px-4 py-4 sm:grid-cols-2 xl:grid-cols-4">
    <Section title={t('reg_renewal')}>
      {expiresAt && <p className="text-kumo-default">{t('reg_expiresOn', { date: format.date(expiresAt), relative: format.relative(expiresAt, now) })}</p>}
      <p>{registration.autoRenew ? t('reg_autoRenewOnHint') : t('reg_autoRenewOffHint')}</p>
      {stage !== null && <p>{t('reg_reminderHint', { days: stage })}</p>}
      {registration.createdAt && <p>{t('reg_registeredOn', { date: format.date(registration.createdAt) })}</p>}
    </Section>
    <Section title={t('reg_transferLock')}>
      <span><LockBadge locked={registration.locked} /></span>
      {registration.locked
        ? <p>{t('reg_lockedHint')}</p>
        : <p className="flex gap-1.5 text-kumo-default"><WarningIcon size={15} className="mt-0.5 flex-none text-kumo-warning" aria-hidden />{t('reg_unlockedHint')}</p>}
      <p>{t('reg_lockReadOnly')} <DashboardLink accountId={accountId}>{t('reg_openDashboard')}</DashboardLink></p>
    </Section>
    <Section title={t('reg_privacy')}>
      <p className="text-kumo-default">{t('reg_privacy_' + registration.privacyMode)}</p>
      <p>{t('reg_privacyHint_' + registration.privacyMode)}</p>
    </Section>
    <Section title={t('reg_nameServers')}>
      {zone
        ? <>
          {zone.nameServers.length
            ? <ul className="grid gap-0.5">{zone.nameServers.map((ns) => <li key={ns}><code className="font-mono text-xs text-kumo-default">{ns}</code></li>)}</ul>
            : <p>{t('reg_noNameServers')}</p>}
          <p>{t('reg_nameServersHint')}</p>
          <Link to="/zones/$zoneId" params={{ zoneId: zone.cfZoneId }} search={{ tab: 'dns' }} className="inline-flex items-center gap-1 text-kumo-link hover:underline">
            {t('reg_openZone')}
          </Link>
        </>
        : <p>{t('reg_noZoneHint')}</p>}
    </Section>
    <div className="sm:col-span-2 xl:col-span-4 border-t border-kumo-hairline pt-3 text-sm text-kumo-subtle">
      <span className="font-medium text-kumo-default">{t('reg_contact')}</span>{' · '}{t('reg_contactHint')}{' '}
      <DashboardLink accountId={accountId}>{t('reg_openDashboard')}</DashboardLink>
    </div>
  </div>;
}

// =======================================================================================
// Page
// =======================================================================================

function RegistrarConsole({ accountId }: { accountId: string }) {
  const { t, i18n } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canManage = useCan(MANAGE);
  const [sort, toggleSort] = useUrlSort();
  const list = useQuery({ queryKey: registrarKeys.registrations(accountId), queryFn: ({ signal }) => registrarApi.list(accountId, signal) });
  // One clock per render of the list, so every row measures "days left" from the same moment.
  const now = list.dataUpdatedAt || Date.now();
  const registrations = useMemo(() => sortRows(list.data?.registrations ?? [], sort, {
    name: (item) => item.domainName,
    expires: (item) => (item.expiresAt ? Date.parse(item.expiresAt) : null),
    status: (item) => t('reg_status_' + item.status),
    autoRenew: (item) => item.autoRenew,
  }, i18n.resolvedLanguage), [list.data, sort, t, i18n.resolvedLanguage]);
  const expanded = search.item;
  const toggle = (domain: string) =>
    void navigate({ search: (prev) => ({ ...prev, item: prev.item === domain ? undefined : domain }), replace: true });

  const autoRenew = useMutation({
    mutationFn: ({ registration, on }: { registration: Registration; on: boolean }) => registrarApi.setAutoRenew(accountId, registration.domainName, on),
    onMutate: ({ registration, on }) => ({ previous: setRegistration(accountId, registration.domainName, (item) => ({ ...item, autoRenew: on })) }),
    onSuccess: (result, { registration, on }) => {
      const name = registration.domainName;
      const date = registration.expiresAt ? new Date(registration.expiresAt).toLocaleDateString(i18n.resolvedLanguage, { dateStyle: 'medium' }) : '';
      notifyWithUndo(on ? t('reg_autoRenewOnToast', { name }) : t('reg_autoRenewOffToast', { name, date }),
        () => autoRenew.mutate({ registration: { ...registration, autoRenew: on }, on: !on }));
      if (result.pending) {
        notify.info(t('reg_pending'), name);
        // The registry confirms on its own time; look again in a little while.
        window.setTimeout(() => void refresh(accountId), 15_000);
      }
    },
    onError: (error, _, context) => {
      if (context?.previous) queryClient.setQueryData(registrarKeys.registrations(accountId), context.previous);
      notify.error(t('reg_saveFailed'), error instanceof ApiError ? error.detail : error instanceof Error ? error.message : undefined);
    },
    onSettled: () => refresh(accountId),
  });

  if (list.isError) {
    const refused = list.error instanceof ApiError && (list.error.details.cfStatus === 403 || list.error.details.cfStatus === 401);
    return <div className="grid gap-3">
      <ErrorNotice error={list.error} retry={() => void list.refetch()} />
      {refused && <p className="text-sm text-kumo-subtle">{t('reg_permissionHint')}</p>}
    </div>;
  }

  const items = list.data?.registrations ?? [];
  // Domains that will be lost unless someone acts, soonest first.
  const atRisk = items.filter((item) => !item.autoRenew && !LAPSED.has(item.status) && item.expiresAt
    && registrarReminderStage(Date.parse(item.expiresAt), now) !== null)
    .sort((a, b) => Date.parse(a.expiresAt!) - Date.parse(b.expiresAt!));
  const columns = [
    { header: t('reg_domain'), sortKey: 'name' },
    { header: t('reg_status'), width: '9.5rem', sortKey: 'status' },
    { header: t('reg_expires'), width: '13.5rem', sortKey: 'expires' },
    { header: t('reg_autoRenew'), width: '7.5rem', sortKey: 'autoRenew' },
    { header: t('reg_transferLock'), width: '8rem' },
    { header: t('reg_privacy'), width: '8rem' },
    { header: <span className="sr-only">{t('reg_details')}</span>, width: '3.5rem' },
  ];

  return <>
    {atRisk.length > 0 && <Banner variant={atRisk.some((item) => registrarReminderStage(Date.parse(item.expiresAt!), now)! < REGISTRAR_SOON_DAYS) ? 'error' : 'alert'}
      title={t('reg_atRiskTitle', { count: atRisk.length })}
      description={atRisk.map((item) => t('reg_atRiskItem', { name: item.domainName, relative: new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' }).format(daysUntil(Date.parse(item.expiresAt!), now), 'day') })).join(' · ')
        + (canManage ? '' : ' ' + t('reg_atRiskReadOnly'))} />}
    <div className="panel overflow-clip">
      <DataTable label={t('nav_registrar')} columns={columns} loading={list.isPending} sort={sort} onSort={toggleSort} minWidth="64rem"
        empty={!list.isPending && !items.length && <EmptyState primary icon={IdentificationCardIcon} title={t('reg_none')} description={t('reg_noneHint')}
          action={<DashboardLink accountId={accountId}>{t('reg_openDashboard')}</DashboardLink>} />}>
        {registrations.map((registration) => {
          const open = expanded === registration.domainName;
          const detailId = `registration-${registration.domainName}`;
          const busy = autoRenew.isPending && autoRenew.variables?.registration.domainName === registration.domainName;
          return <Fragment key={registration.domainName}>
            <Table.Row data-selected={open || undefined}>
              <Table.Cell>
                <div className="grid min-w-0 gap-0.5">
                  <button type="button" className="min-w-0 cursor-pointer truncate text-left font-medium hover:underline" title={registration.domainName}
                    aria-expanded={open} aria-controls={detailId} onClick={() => toggle(registration.domainName)}>{registration.domainName}</button>
                  {registration.zone
                    ? <Link to="/zones/$zoneId" params={{ zoneId: registration.zone.cfZoneId }} className="w-fit text-xs text-kumo-link hover:underline"
                      aria-label={t('reg_openZoneOf', { name: registration.domainName })}>{t('reg_zone')}</Link>
                    : <span className="text-xs text-kumo-subtle">{t('reg_noZone')}</span>}
                </div>
              </Table.Cell>
              <Table.Cell><Badge appearance="dot" variant={STATUS_TONES[registration.status]}>{t('reg_status_' + registration.status)}</Badge></Table.Cell>
              <Table.Cell><ExpiryCell registration={registration} now={now} /></Table.Cell>
              <Table.Cell>
                <Switch size="sm" aria-label={t('reg_autoRenewFor', { name: registration.domainName })} checked={registration.autoRenew}
                  disabled={!canManage || busy || registration.status === 'pending_delete'}
                  onCheckedChange={(on) => autoRenew.mutate({ registration, on })} />
              </Table.Cell>
              <Table.Cell><LockBadge locked={registration.locked} /></Table.Cell>
              <Table.Cell>
                <span className={registration.privacyMode === 'off' ? 'text-kumo-default' : 'text-kumo-subtle'}>{t('reg_privacy_' + registration.privacyMode)}</span>
              </Table.Cell>
              <Table.Cell className="text-right">
                <button type="button" className="rounded-md p-1.5 text-kumo-subtle hover:bg-kumo-tint" aria-expanded={open} aria-controls={detailId}
                  aria-label={t(open ? 'reg_hideDetails' : 'reg_showDetails', { name: registration.domainName })} onClick={() => toggle(registration.domainName)}>
                  <CaretDownIcon size={14} aria-hidden className={'transition-transform ' + (open ? 'rotate-180' : '')} />
                </button>
              </Table.Cell>
            </Table.Row>
            {open && <Table.Row id={detailId}>
              <Table.Cell colSpan={columns.length} className="bg-kumo-tint p-0">
                <RegistrationDetail accountId={accountId} registration={registration} now={now} />
              </Table.Cell>
            </Table.Row>}
          </Fragment>;
        })}
      </DataTable>
      {items.length > 0 && <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">
        {t('reg_count', { count: items.length })}
      </div>}
    </div>
  </>;
}

export function RegistrarPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  return <AccountPage title={t('nav_registrar')} description={t('reg_pageDescription')} account={search.account} needs={[MANAGE]}>
    {(accountId) => <RegistrarConsole accountId={accountId} />}
  </AccountPage>;
}
