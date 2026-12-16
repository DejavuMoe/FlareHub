import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, AtIcon, EnvelopeSimpleIcon, LockOpenIcon, PowerIcon, TrayIcon, WrenchIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Panel, PanelError, RowActions, Stat } from '../../components/layout';
import { BadgeSlot, DotBadge, Truncated, notifyError } from '../../components/network-ui';
import { Confirm } from '../../components/ui';
import { SettingRow } from '../../components/workbench-ui';
import { queryClient, type Zone } from '../../lib/api';
import { netApi, netKeys, type EmailDnsState, type EmailSettings } from '../../lib/api-network';
import { notify } from '../../lib/toast';
import {
  ActionBadge, addressesUnavailable, EmailStatusBadge, isCatchAllRule, useCatchAll, useEmailAddresses, useEmailRouting, type EmailView,
} from './email-shared';
import { DataTable } from '../../components/data-table';

const dnsVariants: Record<EmailDnsState, 'success' | 'warning' | 'error'> = { ok: 'success', mismatch: 'warning', missing: 'error' };

function StatValue({ loading, children }: { loading: boolean; children: ReactNode }) {
  return loading ? <span className="fh-skeleton inline-block h-6 w-10 align-middle" /> : <>{children}</>;
}

/** Writes that return fresh settings: update the cached overview and re-check DNS. */
function applySettings(zoneId: string, settings: EmailSettings) {
  queryClient.setQueryData(netKeys.email(zoneId), (previous: { settings: EmailSettings; rules: unknown[] } | undefined) =>
    previous ? { ...previous, settings } : previous);
  void queryClient.invalidateQueries({ queryKey: netKeys.email(zoneId) });
  void queryClient.invalidateQueries({ queryKey: netKeys.emailDns(zoneId) });
}

type Pending = 'enable' | 'disable' | 'repair' | 'unlock';

export function EmailOverviewTab({ zone, canWrite, onView }: { zone: Zone; canWrite: boolean; onView: (view: EmailView) => void }) {
  const { t } = useTranslation();
  const zoneId = zone.cfZoneId;
  const routing = useEmailRouting(zone);
  const addresses = useEmailAddresses(zone.cfAccountId);
  const catchAll = useCatchAll(zone);
  const dns = useQuery({ queryKey: netKeys.emailDns(zoneId), queryFn: ({ signal }) => netApi.emailDns(zoneId, signal) });
  const [confirm, setConfirm] = useState<Pending | null>(null);
  const settings = routing.data?.settings;
  const enabled = settings?.enabled === true;
  const rules = (routing.data?.rules ?? []).filter((rule) => !isCatchAllRule(rule));
  const addressList = addresses.data?.addresses ?? [];
  const verified = addressList.filter((address) => address.verified).length;
  const records = dns.data?.records ?? [];
  const broken = records.filter((record) => record.state !== 'ok').length;

  const action = useMutation({
    mutationFn: (kind: Pending) => {
      switch (kind) {
        case 'enable': return netApi.enableEmail(zoneId);
        case 'disable': return netApi.disableEmail(zoneId);
        case 'repair': return netApi.repairEmailDns(zoneId);
        default: return netApi.unlockEmailDns(zoneId);
      }
    },
    onSuccess: (result, kind) => {
      applySettings(zoneId, result.settings);
      notify.success(t(`net_email_${kind}Done`, { zone: zone.name }));
      setConfirm(null);
    },
  });
  const subaddress = useMutation({
    mutationFn: (value: boolean) => netApi.updateEmailSettings(zoneId, { supportSubaddress: value }),
    onSuccess: (result) => {
      applySettings(zoneId, result.settings);
      notify.success(t(result.settings.supportSubaddress ? 'net_subaddressOn' : 'net_subaddressOff'));
    },
    onError: (error) => notifyError(t('net_subaddressFailed'), error),
  });

  const dnsColumns = [
    { header: t('net_recordType'), width: '5.5rem' },
    { header: t('net_recordName'), width: '24%' },
    { header: t('net_recordValue'), width: '38%' },
    { header: t('priority'), width: '6rem', className: 'text-right' },
    { header: t('status'), width: '9rem' },
  ];

  return <div className="grid gap-4">
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Stat label={t('status')} icon={PowerIcon} value={<span className="text-base"><EmailStatusBadge settings={settings} /></span>} />
      <Stat label={t('net_customAddresses')} icon={AtIcon} value={<StatValue loading={routing.isPending}>{rules.length}</StatValue>}
        hint={<button type="button" className="cursor-pointer text-kumo-link hover:underline" onClick={() => onView('rules')}>{t('net_manage')}</button>} />
      <Stat label={t('net_destinationAddresses')} icon={EnvelopeSimpleIcon}
        value={addressesUnavailable(addresses) ? '—' : <StatValue loading={addresses.isPending}>{verified}<span className="text-base font-normal text-kumo-subtle"> / {addressList.length} {t('net_verifiedSuffix')}</span></StatValue>}
        hint={<button type="button" className="cursor-pointer text-kumo-link hover:underline" onClick={() => onView('addresses')}>{t('net_manage')}</button>} />
      <Stat label={t('net_catchAllAddress')} icon={TrayIcon}
        value={<StatValue loading={catchAll.isPending}>{catchAll.data?.rule.enabled
          ? <ActionBadge action={catchAll.data.rule.actions[0]} /> : <DotBadge variant="neutral">{t('disabled')}</DotBadge>}</StatValue>}
        hint={<button type="button" className="cursor-pointer text-kumo-link hover:underline" onClick={() => onView('rules')}>{t('net_manage')}</button>} />
    </div>

    <Panel title={t('net_emailSettings')} description={t('net_emailSettingsDescription', { zone: zone.name })}>
      {routing.isError ? <PanelError error={routing.error} retry={() => void routing.refetch()} />
        : <>
          <SettingRow label={t('net_emailRoutingStatus')}
            description={settings ? t(enabled ? 'net_emailEnabledHint' : 'net_emailDisabledHint', { zone: zone.name }) : t('loading')}>
            <BadgeSlot width="w-32"><EmailStatusBadge settings={settings} /></BadgeSlot>
            {canWrite && settings && (enabled
              ? <Button size="sm" variant="destructive" icon={PowerIcon} onClick={() => setConfirm('disable')}>{t('net_disableEmail')}</Button>
              : <Button size="sm" variant="primary" icon={PowerIcon} onClick={() => setConfirm('enable')}>{t('net_enableEmail')}</Button>)}
          </SettingRow>
          <SettingRow label={t('net_subaddressing')} description={t('net_subaddressingHint', { zone: zone.name })}>
            <Switch aria-label={t('net_subaddressing')} checked={settings?.supportSubaddress === true}
              disabled={!canWrite || !settings || subaddress.isPending} onCheckedChange={(value) => subaddress.mutate(value)} />
          </SettingRow>
        </>}
    </Panel>

    <Panel title={t('net_emailDnsRecords')} description={t('net_emailDnsRecordsDescription')}
      actions={<>
        <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('net_recheckDns')} loading={dns.isFetching} onClick={() => void dns.refetch()} />
        {canWrite && <Button size="sm" variant={broken ? 'primary' : 'secondary'} icon={WrenchIcon} disabled={!dns.isSuccess || !broken}
          onClick={() => setConfirm('repair')}>{t(enabled ? 'net_repairRecords' : 'net_addRecords')}</Button>}
        {canWrite && enabled && <RowActions label={t('net_dnsMoreActions')} actions={[
          enabled && { label: t('net_unlockRecords'), icon: LockOpenIcon, onSelect: () => setConfirm('unlock') },
        ]} />}
      </>}>
      {dns.isError ? <PanelError error={dns.error} retry={() => void dns.refetch()} />
        : <DataTable label={t('net_emailDnsRecords')} columns={dnsColumns} loading={dns.isPending} minWidth="44rem">
          {records.map((record, index) => <Table.Row key={`${record.type}-${record.content}-${index}`}>
            <Table.Cell><span className="fh-mono text-xs font-medium">{record.type}</span></Table.Cell>
            <Table.Cell><Truncated text={record.name} mono /></Table.Cell>
            <Table.Cell>
              <Truncated text={record.content} mono />
              {record.state === 'mismatch' && record.current.length > 0 && <span className="block truncate text-xs text-kumo-subtle"
                title={record.current.map((item) => item.content).join(', ')}>{t('net_currentValue', { value: record.current.map((item) => item.content).join(', ') })}</span>}
            </Table.Cell>
            <Table.Cell className="tabular text-right">{record.priority ?? '—'}</Table.Cell>
            <Table.Cell><BadgeSlot><DotBadge variant={dnsVariants[record.state]}>{t(`net_emailDns_${record.state}`)}</DotBadge></BadgeSlot></Table.Cell>
          </Table.Row>)}
          {dns.isSuccess && !records.length && <Table.Row>
            <Table.Cell colSpan={dnsColumns.length} className="text-sm text-kumo-subtle">{t('net_noEmailDns')}</Table.Cell>
          </Table.Row>}
        </DataTable>}
      {dns.isSuccess && (dns.data.extra.length > 0 || dns.data.errors.length > 0) && <div className="grid gap-2 border-t border-kumo-hairline p-4">
        {/* Title above the text: a compact banner sets them on one line, which reads as one run-on sentence. */}
        {dns.data.extra.length > 0 && <Banner variant="alert" size="sm" description={<>
          <strong className="block font-medium">{t('net_extraMxTitle')}</strong>
          {t('net_extraMxHint', { records: dns.data.extra.map((record) => `${record.content}${record.priority != null ? ` (${record.priority})` : ''}`).join(', ') })}
        </>} />}
        {dns.data.errors.length > 0 && <Banner variant="error" size="sm" description={<>
          <strong className="block font-medium">{t('net_emailDnsErrors')}</strong>
          {[...new Set(dns.data.errors.map((error) => error.message ?? error.code))].join(' · ')}
        </>} />}
      </div>}
    </Panel>

    {confirm && <Confirm busy={action.isPending} error={action.error} onClose={() => setConfirm(null)}
      variant={confirm === 'disable' || confirm === 'unlock' ? 'destructive' : 'primary'}
      title={t(`net_email_${confirm}Title`, { zone: zone.name })}
      description={t(`net_email_${confirm}Prompt`, { zone: zone.name })}
      action={t(`net_email_${confirm}Action`)} onConfirm={() => action.mutate(confirm)} />}
  </div>;
}
