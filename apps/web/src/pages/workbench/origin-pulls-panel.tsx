import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowSquareOutIcon, HandshakeIcon, LinkIcon, PlusIcon, ShieldCheckeredIcon, TrashIcon, UploadSimpleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../components/data-table';
import { EmptyState, PanelError, RowActions } from '../../components/layout';
import { Confirm, ErrorNotice, FormActions, Loading, Modal, Select } from '../../components/ui';
import { Panel, SettingRow } from '../../components/workbench-ui';
import {
  hasCapability, originPullsApi, queryClient,
  type CertificatePair, type ClientAuthCertificate, type OriginPullHostname, type OriginPullHostnameChange, type OriginPullsState,
} from '../../lib/api';
import { notify } from '../../lib/toast';
import { usePrincipal } from '../auth';
import { Expiry, HOSTNAME } from './certificates-panel';
import { PemField, usePemChecks, useServerFieldErrors, type PemErrors } from './custom-certificates-panel';

const route = getRouteApi('/_app/zones/$zoneId');
export const originPullsKey = (zoneId: string) => ['zone', zoneId, 'origin-pulls'] as const;
const ZONE_UPLOAD = 'aop-zone-new';
const HOST_UPLOAD = 'aop-host-new';
const ADD_HOSTNAME = 'aop-hostname-new';
/** Items of this panel, for the SSL tab to know which section a link points at. */
export const ORIGIN_PULL_ITEMS = [ZONE_UPLOAD, HOST_UPLOAD, ADD_HOSTNAME];
/** Cloudflare warns 30 and 14 days ahead; the list starts at the first of those. */
const RENEW_WARNING_DAYS = 30;

function statusOf(status: string | null): { key: string; variant: BadgeVariant } {
  if (!status || status === 'active') return { key: 'crt_status_active', variant: 'success' };
  if (/timed_out/.test(status)) return { key: 'crt_status_failed', variant: 'error' };
  if (/delet/.test(status)) return { key: 'crt_status_removing', variant: 'neutral' };
  return { key: 'crt_status_deploying', variant: 'warning' };
}

function StatusBadge({ status }: { status: string | null }) {
  const { t } = useTranslation();
  const state = statusOf(status);
  return <span title={status ?? undefined}><Badge appearance="dot" variant={state.variant}>{t(state.key)}</Badge></span>;
}

/** Issuer and serial: the two things that tell certificates of the same CA apart. */
function CertificateName({ certificate }: { certificate: ClientAuthCertificate }) {
  return <div className="grid min-w-0 leading-tight">
    <span className="truncate" title={certificate.issuer ?? undefined}>{certificate.issuer ?? '—'}</span>
    {certificate.serialNumber && <span className="truncate font-mono text-xs text-kumo-subtle" title={certificate.serialNumber}>{certificate.serialNumber}</span>}
  </div>;
}

function UploadDialog({ zoneId, level, onClose }: { zoneId: string; level: 'zone' | 'hostname'; onClose: () => void }) {
  const { t } = useTranslation();
  const check = usePemChecks();
  const serverErrors = useServerFieldErrors();
  const [certificate, setCertificate] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [touched, setTouched] = useState(false);
  const upload = useMutation({
    mutationFn: (pair: CertificatePair) => level === 'zone'
      ? originPullsApi.uploadZoneCertificate(zoneId, pair) : originPullsApi.uploadHostnameCertificate(zoneId, pair),
    onSuccess: () => {
      notify.success(t('aop_uploaded'));
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: originPullsKey(zoneId) }),
  });
  const local = check(certificate, privateKey);
  const fromServer = serverErrors(upload.error);
  const errors: PemErrors = touched ? { certificate: local.certificate ?? fromServer?.certificate, privateKey: local.privateKey ?? fromServer?.privateKey } : {};

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!local.certificate && !local.privateKey) upload.mutate({ certificate, privateKey });
  }

  return <Modal size="xl" title={t(level === 'zone' ? 'aop_uploadZoneTitle' : 'aop_uploadHostTitle')}
    description={t(level === 'zone' ? 'aop_uploadZoneDescription' : 'aop_uploadHostDescription')} busy={upload.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <Banner size="sm" description={t('aop_trustHint')} />
      <div className="grid gap-4 lg:grid-cols-2">
        <PemField label={t('cc_certificate')} value={certificate} onChange={(value) => { setCertificate(value); upload.reset(); }}
          error={errors.certificate} description={t('aop_certificateHelp')} accept=".pem,.crt,.cer,.txt"
          placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'} />
        <PemField label={t('cc_privateKey')} value={privateKey} onChange={(value) => { setPrivateKey(value); upload.reset(); }}
          error={errors.privateKey} description={t('cc_privateKeyHelp')} accept=".pem,.key,.txt"
          placeholder={'-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----'} />
      </div>
      <p className="m-0 text-xs text-kumo-subtle">{t('cc_keyNotStored')}</p>
      {!fromServer && <ErrorNotice error={upload.error} />}
      <FormActions submit={t('cc_uploadSubmit')} onClose={onClose} busy={upload.isPending} />
    </form>
  </Modal>;
}

function AddHostnameDialog({ zoneId, data, onClose }: { zoneId: string; data: OriginPullsState; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const usable = data.hostnameCertificates.filter((certificate) => !/delet/.test(certificate.status));
  const [hostname, setHostname] = useState('');
  const [certificateId, setCertificateId] = useState(usable[0]?.id ?? '');
  const [touched, setTouched] = useState(false);
  const save = useMutation({
    mutationFn: (change: OriginPullHostnameChange) => originPullsApi.setHostnames(zoneId, [change]),
    onSuccess: () => {
      notify.success(t('aop_hostnameAdded'));
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: originPullsKey(zoneId) }),
  });
  const zone = data.zone.name;
  const name = hostname.trim().toLowerCase().replace(/\.$/, '');
  const taken = data.associations.find((association) => association.hostname === name);
  const hostnameError = !name ? t('aop_errHostnameEmpty')
    : name.startsWith('*.') ? t('aop_errWildcard')
    : !HOSTNAME.test(name) ? t('crt_errInvalid', { hosts: name })
    : name !== zone && !name.endsWith('.' + zone) ? t('crt_errForeign', { zone, hosts: name })
    : taken ? t('aop_errTaken') : null;
  const label = (certificate: ClientAuthCertificate) => [
    certificate.issuer ?? certificate.id,
    certificate.serialNumber && `#${certificate.serialNumber}`,
    certificate.expiresOn && t('aop_until', { date: new Date(certificate.expiresOn).toLocaleDateString(i18n.resolvedLanguage, { dateStyle: 'medium' }) }),
  ].filter(Boolean).join(' · ');

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!hostnameError && certificateId) save.mutate({ hostname: name, certificateId, enabled: true });
  }

  return <Modal title={t('aop_addHostnameTitle')} description={t('aop_addHostnameDescription')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <Input label={t('aop_hostname')} className="w-full font-mono" value={hostname} placeholder={`api.${zone}`} autoComplete="off" spellCheck={false}
        onChange={(event) => { setHostname(event.target.value); save.reset(); }} error={touched ? hostnameError ?? undefined : undefined}
        description={t('aop_hostnameHelp', { zone })} />
      <Select label={t('aop_certificate')} value={certificateId} onChange={setCertificateId}
        options={usable.map((certificate) => ({ value: certificate.id, label: label(certificate) }))} />
      <ErrorNotice error={save.error} />
      <FormActions submit={t('aop_addHostnameSubmit')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

type Pending =
  | { kind: 'zone-off' }
  | { kind: 'hostname-off' | 'hostname-remove'; association: OriginPullHostname }
  | { kind: 'zone-certificate' | 'hostname-certificate'; certificate: ClientAuthCertificate };

/**
 * Authenticated Origin Pulls with the zone's own client certificates: zone-level (every request) and per hostname,
 * which wins over the zone level. Cloudflare's own certificate (global) is switched in the Settings section.
 * `item=aop-zone-new` / `aop-host-new` open the uploads, `item=aop-hostname-new` adds a hostname.
 */
export function OriginPullsPanel({ zoneId, onOpenSettings }: { zoneId: string; onOpenSettings: () => void }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'ssl:write');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const [pending, setPending] = useState<Pending | null>(null);
  const state = useQuery({ queryKey: originPullsKey(zoneId), queryFn: ({ signal }) => originPullsApi.get(zoneId, signal) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: originPullsKey(zoneId) });
  const setItem = (next: string | undefined, replace = true) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, item: next }), replace,
  });
  const done = (message: string) => () => {
    setPending(null);
    notify.success(t(message));
  };
  const zoneLevel = useMutation({
    mutationFn: (enabled: boolean) => originPullsApi.setZoneLevel(zoneId, enabled),
    onSuccess: done('saved'),
    onSettled: refresh,
  });
  const hostnames = useMutation({
    mutationFn: (change: OriginPullHostnameChange) => originPullsApi.setHostnames(zoneId, [change]),
    onSuccess: done('saved'),
    onSettled: refresh,
  });
  const removeCertificate = useMutation({
    mutationFn: (target: Extract<Pending, { certificate: ClientAuthCertificate }>) => target.kind === 'zone-certificate'
      ? originPullsApi.removeZoneCertificate(zoneId, target.certificate.id)
      : originPullsApi.removeHostnameCertificate(zoneId, target.certificate.id),
    onSuccess: done('aop_certificateDeleted'),
    onSettled: refresh,
  });

  const panelTitle = (icon: typeof HandshakeIcon, title: string) => {
    const Icon = icon;
    return <span className="inline-flex items-center gap-2"><Icon size={16} aria-hidden />{title}</span>;
  };
  if (state.isPending) return <Panel title={panelTitle(HandshakeIcon, t('aop_title'))}><Loading /></Panel>;
  if (state.isError) return <Panel title={panelTitle(HandshakeIcon, t('aop_title'))}><PanelError error={state.error} retry={() => void state.refetch()} /></Panel>;

  const data = state.data;
  const certificateById = new Map(data.hostnameCertificates.map((certificate) => [certificate.id, certificate]));
  const usage = (certificate: ClientAuthCertificate) => data.associations.filter((association) => association.certificateId === certificate.id);
  const activeZoneCertificate = data.zoneCertificates.some((certificate) => certificate.status === 'active');
  const busy = zoneLevel.isPending || hostnames.isPending;
  const certificateColumns: TableColumn[] = [
    { header: t('cc_issuer') },
    { header: t('status'), width: '8rem' },
    { header: t('crt_expires'), width: '9rem' },
    { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
  ];
  const zoneUpload = canWrite ? <Button size="sm" icon={UploadSimpleIcon} onClick={() => setItem(ZONE_UPLOAD, false)}>{t('aop_upload')}</Button> : null;
  const hostUpload = canWrite ? <Button size="sm" icon={UploadSimpleIcon} onClick={() => setItem(HOST_UPLOAD, false)}>{t('aop_upload')}</Button> : null;
  const addHostname = canWrite && data.hostnameCertificates.length > 0
    ? <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setItem(ADD_HOSTNAME, false)}>{t('aop_addHostname')}</Button> : null;

  function setEnabled(association: OriginPullHostname, enabled: boolean) {
    if (!association.certificateId) return;
    if (enabled) hostnames.mutate({ hostname: association.hostname, certificateId: association.certificateId, enabled: true });
    else { hostnames.reset(); setPending({ kind: 'hostname-off', association }); }
  }

  const confirm = pending && (() => {
    switch (pending.kind) {
      case 'zone-off': return {
        title: t('aop_zoneOffTitle'), description: t('aop_zoneOffPrompt'), action: t('aop_turnOff'), mutation: zoneLevel,
        run: () => zoneLevel.mutate(false),
      };
      case 'hostname-off': return {
        title: t('aop_hostnameOffTitle'), description: t('aop_hostnameOffPrompt', { hostname: pending.association.hostname }), action: t('aop_turnOff'),
        mutation: hostnames, run: () => hostnames.mutate({ hostname: pending.association.hostname, certificateId: pending.association.certificateId!, enabled: false }),
      };
      case 'hostname-remove': return {
        title: t('aop_hostnameRemoveTitle'), description: t('aop_hostnameRemovePrompt', { hostname: pending.association.hostname }), action: t('aop_remove'),
        mutation: hostnames, run: () => hostnames.mutate({ hostname: pending.association.hostname, certificateId: pending.association.certificateId!, enabled: null }),
      };
      default: return {
        title: t('aop_deleteCertificate'),
        description: t(pending.kind === 'zone-certificate' ? 'aop_deleteZonePrompt' : 'aop_deleteHostPrompt', { issuer: pending.certificate.issuer ?? pending.certificate.id }),
        action: t('delete'), mutation: removeCertificate, run: () => removeCertificate.mutate(pending),
      };
    }
  })();

  return <>
    <Panel title={panelTitle(HandshakeIcon, t('aop_title'))} description={t('aop_description')}>
      <SettingRow label={t('aop_global')} description={t('aop_globalDescription')}>
        <span className="text-sm text-kumo-subtle">{data.global === 'on' ? t('enabled') : data.global === 'off' ? t('disabled') : '—'}</span>
        <Button size="sm" variant="ghost" icon={ArrowSquareOutIcon} onClick={onOpenSettings}>{t('aop_changeInSettings')}</Button>
      </SettingRow>
      <SettingRow label={t('aop_zoneLevel')} description={t('aop_zoneLevelDescription')}
        warning={data.zoneLevel.enabled && !activeZoneCertificate ? t('aop_zoneLevelNoCertificate') : undefined}>
        {data.zoneLevel.enabled === null ? <span className="text-sm text-kumo-subtle">—</span>
          : <Switch aria-label={t('aop_zoneLevel')} checked={data.zoneLevel.enabled} disabled={!canWrite || busy}
            onCheckedChange={(value) => { zoneLevel.reset(); if (value) zoneLevel.mutate(true); else setPending({ kind: 'zone-off' }); }} />}
      </SettingRow>
      {!pending && <div className="empty:hidden px-4 py-2"><ErrorNotice error={zoneLevel.error} /></div>}
      <div className="flex items-center justify-between gap-2 border-t border-kumo-hairline px-4 pt-3 pb-1">
        <h3 className="m-0 text-sm font-semibold">{t('aop_zoneCertificates')}</h3>
        {data.zoneCertificates.length > 0 && zoneUpload}
      </div>
      <DataTable label={t('aop_zoneCertificates')} columns={certificateColumns} minWidth="32rem"
        empty={data.zoneCertificates.length === 0 && <EmptyState compact icon={ShieldCheckeredIcon} title={t('aop_zoneEmpty')} description={t('aop_zoneEmptyDescription')} action={zoneUpload} />}>
        {data.zoneCertificates.map((certificate) => <Table.Row key={certificate.id}>
          <Table.Cell><CertificateName certificate={certificate} /></Table.Cell>
          <Table.Cell><StatusBadge status={certificate.status} /></Table.Cell>
          <Table.Cell><Expiry pack={certificate} warnDays={RENEW_WARNING_DAYS} /></Table.Cell>
          <Table.Cell><RowActions actions={[
            canWrite && { label: t('delete'), icon: TrashIcon, danger: true, onSelect: () => { removeCertificate.reset(); setPending({ kind: 'zone-certificate', certificate }); } },
          ]} /></Table.Cell>
        </Table.Row>)}
      </DataTable>
    </Panel>

    <Panel title={panelTitle(LinkIcon, t('aop_perHostname'))} description={t('aop_perHostnameDescription')} actions={data.associations.length > 0 ? addHostname : null}>
      {!pending && <div className="empty:hidden px-4 pt-3"><ErrorNotice error={hostnames.error} /></div>}
      <DataTable label={t('aop_perHostname')} minWidth="40rem" columns={[
        { header: t('aop_hostname') },
        { header: t('aop_certificate'), width: '14rem' },
        { header: t('status'), width: '8rem' },
        { header: t('aop_presented'), width: '7rem' },
        { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
      ]} empty={data.associations.length === 0 && <EmptyState compact icon={LinkIcon} title={t('aop_hostnamesEmpty')}
        description={t(data.hostnameCertificates.length ? 'aop_hostnamesEmptyDescription' : 'aop_hostnamesNeedCertificate')} action={addHostname} />}>
        {data.associations.map((association) => {
          const certificate = association.certificateId ? certificateById.get(association.certificateId) : undefined;
          return <Table.Row key={association.hostname}>
            <Table.Cell><span className="font-mono text-xs">{association.hostname}</span></Table.Cell>
            <Table.Cell>{certificate ? <CertificateName certificate={certificate} /> : <span className="font-mono text-xs text-kumo-subtle">{association.certificateId ?? '—'}</span>}</Table.Cell>
            <Table.Cell><StatusBadge status={association.status} /></Table.Cell>
            <Table.Cell><Switch aria-label={t('aop_presentedFor', { hostname: association.hostname })} checked={association.enabled === true}
              disabled={!canWrite || busy || !association.certificateId} onCheckedChange={(value) => setEnabled(association, value)} /></Table.Cell>
            <Table.Cell><RowActions actions={[
              canWrite && Boolean(association.certificateId) && { label: t('aop_remove'), icon: TrashIcon, danger: true,
                onSelect: () => { hostnames.reset(); setPending({ kind: 'hostname-remove', association }); } },
            ]} /></Table.Cell>
          </Table.Row>;
        })}
      </DataTable>
      <div className="flex items-center justify-between gap-2 border-t border-kumo-hairline px-4 pt-3 pb-1">
        <h3 className="m-0 text-sm font-semibold">{t('aop_hostCertificates')}</h3>
        {data.hostnameCertificates.length > 0 && hostUpload}
      </div>
      <DataTable label={t('aop_hostCertificates')} minWidth="36rem" columns={[
        certificateColumns[0]!, { header: t('aop_usedBy'), width: '9rem' }, ...certificateColumns.slice(1),
      ]} empty={data.hostnameCertificates.length === 0 && <EmptyState compact icon={ShieldCheckeredIcon} title={t('aop_hostEmpty')}
        description={t('aop_hostEmptyDescription')} action={hostUpload} />}>
        {data.hostnameCertificates.map((certificate) => {
          const users = usage(certificate);
          return <Table.Row key={certificate.id}>
            <Table.Cell><CertificateName certificate={certificate} /></Table.Cell>
            <Table.Cell><span className="text-sm" title={users.map((association) => association.hostname).join('\n') || undefined}>
              {users.length ? t('aop_hostnameCount', { count: users.length }) : <span className="text-kumo-subtle">{t('aop_unused')}</span>}
            </span></Table.Cell>
            <Table.Cell><StatusBadge status={certificate.status} /></Table.Cell>
            <Table.Cell><Expiry pack={certificate} warnDays={RENEW_WARNING_DAYS} /></Table.Cell>
            <Table.Cell><RowActions actions={[
              canWrite && { label: users.length ? t('aop_deleteInUse') : t('delete'), icon: TrashIcon, danger: true, disabled: users.length > 0,
                onSelect: () => { removeCertificate.reset(); setPending({ kind: 'hostname-certificate', certificate }); } },
            ]} /></Table.Cell>
          </Table.Row>;
        })}
      </DataTable>
    </Panel>

    {item === ZONE_UPLOAD && canWrite && <UploadDialog zoneId={zoneId} level="zone" onClose={() => setItem(undefined)} />}
    {item === HOST_UPLOAD && canWrite && <UploadDialog zoneId={zoneId} level="hostname" onClose={() => setItem(undefined)} />}
    {item === ADD_HOSTNAME && canWrite && data.hostnameCertificates.length > 0 && <AddHostnameDialog zoneId={zoneId} data={data} onClose={() => setItem(undefined)} />}
    {confirm && <Confirm
      title={confirm.title}
      description={confirm.description}
      action={confirm.action}
      busy={confirm.mutation.isPending}
      error={confirm.mutation.error}
      onClose={() => setPending(null)}
      onConfirm={confirm.run}
    />}
  </>;
}
