import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CertificateIcon, ListChecksIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../components/data-table';
import { EmptyState, PanelError, RowActions } from '../../components/layout';
import { CodeArea } from '../../components/rules-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton, Panel, Segmented } from '../../components/workbench-ui';
import {
  certificatesApi, hasCapability, queryClient,
  type CertificateAuthority, type CertificateOrder, type CertificatePack, type CertificateValidationMethod,
} from '../../lib/api';
import { notify } from '../../lib/toast';
import { usePrincipal } from '../auth';

const route = getRouteApi('/_app/zones/$zoneId');
const certificatesKey = (zoneId: string) => ['zone', zoneId, 'certificates'] as const;
const AUTHORITIES: CertificateAuthority[] = ['google', 'lets_encrypt', 'ssl_com'];
const METHODS: CertificateValidationMethod[] = ['txt', 'http', 'email'];
const VALIDITIES = [14, 30, 90, 365] as const;
export const HOSTNAME = /^(\*\.)?(?=.{1,253}$)(?!-)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z]{2,63}$/;
const DAY = 86_400_000;
/** Renewal normally happens a month ahead, so a certificate this close to its end is one that failed to renew. */
const EXPIRY_WARNING_DAYS = 14;

/** Cloudflare has two dozen pack states; people need to know which of six situations they are in. */
function statusOf(status: string): { key: string; variant: BadgeVariant } {
  if (status === 'active') return { key: 'crt_status_active', variant: 'success' };
  if (/timed_out|error|failed|expired|inactive/.test(status)) return { key: 'crt_status_failed', variant: 'error' };
  if (/delet|cleanup/.test(status)) return { key: 'crt_status_removing', variant: 'neutral' };
  if (/validation|initializing|holding/.test(status)) return { key: 'crt_status_pending', variant: 'warning' };
  if (/issuance/.test(status)) return { key: 'crt_status_issuing', variant: 'warning' };
  return { key: 'crt_status_deploying', variant: 'warning' };
}

export function Expiry({ pack, warnDays = EXPIRY_WARNING_DAYS }: { pack: { expiresOn: string | null }; warnDays?: number }) {
  const { t, i18n } = useTranslation();
  if (!pack.expiresOn) return <span className="text-kumo-subtle">{t('crt_notIssued')}</span>;
  const date = new Date(pack.expiresOn);
  const days = Math.floor((date.getTime() - Date.now()) / DAY);
  const tone = days < 0 ? 'text-kumo-danger' : days <= warnDays ? 'text-kumo-warning' : 'text-kumo-subtle';
  return <div className="grid leading-tight">
    <time dateTime={date.toISOString()} className="whitespace-nowrap">{date.toLocaleDateString(i18n.resolvedLanguage, { dateStyle: 'medium' })}</time>
    <span className={'text-xs ' + tone + (days <= warnDays ? ' font-medium' : '')}>
      {days < 0 ? t('crt_expired') : t('crt_inDays', { count: days })}
    </span>
  </div>;
}

export function Hosts({ hosts }: { hosts: string[] }) {
  const { t } = useTranslation();
  const shown = hosts.slice(0, 2);
  return <div className="flex min-w-0 items-center gap-2" title={hosts.join('\n')}>
    <span className="truncate font-mono text-xs">{shown.join(', ')}</span>
    {hosts.length > shown.length && <span className="shrink-0 text-xs text-kumo-subtle">{t('crt_moreHosts', { count: hosts.length - shown.length })}</span>}
  </div>;
}

function ValidationDialog({ pack, onClose }: { pack: CertificatePack; onClose: () => void }) {
  const { t } = useTranslation();
  const rows = pack.validationRecords.flatMap((record): Array<[string, string]> => [
    ...(record.txtName ? [[t('crt_txtName'), record.txtName] as [string, string]] : []),
    ...(record.txtValue ? [[t('crt_txtValue'), record.txtValue] as [string, string]] : []),
    ...(record.httpUrl ? [[t('crt_httpUrl'), record.httpUrl] as [string, string]] : []),
    ...(record.httpBody ? [[t('crt_httpBody'), record.httpBody] as [string, string]] : []),
    ...(record.emails.length ? [[t('crt_emails'), record.emails.join(', ')] as [string, string]] : []),
  ]);
  return <Modal size="xl" title={t('crt_validation')} description={t('crt_validationDescription')} onClose={onClose}>
    <div className="grid gap-4">
      <p className="m-0 font-mono text-xs break-all text-kumo-subtle">{pack.hosts.join(', ')}</p>
      {pack.validationErrors.length > 0 && <Banner variant="error" size="sm" description={pack.validationErrors.join(' ')} />}
      {rows.length ? <dl className="grid gap-2">
        {rows.map(([label, value], index) => <div key={index} className="grid gap-1 rounded-md border border-kumo-line p-2 sm:grid-cols-[8rem_1fr_auto] sm:items-center sm:gap-3">
          <dt className="text-xs text-kumo-subtle">{label}</dt>
          <dd className="m-0 font-mono text-xs break-all">{value}</dd>
          <CopyButton text={value} size="xs" />
        </div>)}
      </dl> : <p className="m-0 text-sm text-kumo-subtle">{t('crt_validationNone')}</p>}
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}

function OrderDialog({ zoneId, zoneName, quota, onClose, onOrdered }: {
  zoneId: string; zoneName: string; quota: { allocated: number; used: number } | null; onClose: () => void; onOrdered: (pack: CertificatePack) => void;
}) {
  const { t } = useTranslation();
  const [hostsText, setHostsText] = useState(`${zoneName}\n*.${zoneName}`);
  const [authority, setAuthority] = useState<CertificateAuthority>('google');
  const [method, setMethod] = useState<CertificateValidationMethod>('txt');
  const [validity, setValidity] = useState<CertificateOrder['validityDays']>(90);
  const [touched, setTouched] = useState(false);
  const letsEncrypt = authority === 'lets_encrypt';
  const hosts = [...new Set(hostsText.split(/[\s,]+/).map((host) => host.trim().toLowerCase()).filter(Boolean))];
  const invalid = hosts.filter((host) => !HOSTNAME.test(host));
  const foreign = hosts.filter((host) => {
    const bare = host.replace(/^\*\./, '');
    return !invalid.includes(host) && bare !== zoneName && !bare.endsWith('.' + zoneName);
  });
  const hostsError = !hosts.length ? t('crt_errNoHosts')
    : hosts.length > 50 ? t('crt_errTooMany')
    : invalid.length ? t('crt_errInvalid', { hosts: invalid.join(', ') })
    : foreign.length ? t('crt_errForeign', { zone: zoneName, hosts: foreign.join(', ') })
    : !hosts.includes(zoneName) ? t('crt_errApex', { zone: zoneName }) : null;
  const order = useMutation({
    mutationFn: (input: CertificateOrder) => certificatesApi.order(zoneId, input),
    onSuccess: ({ pack }) => {
      notify.success(t('crt_ordered'));
      onOrdered(pack);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: certificatesKey(zoneId) }),
  });

  function chooseAuthority(value: CertificateAuthority) {
    setAuthority(value);
    if (value === 'lets_encrypt') {
      setValidity(90);
      if (method === 'email') setMethod('txt');
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (hostsError) return;
    order.mutate({ hosts, certificateAuthority: authority, validationMethod: method, validityDays: validity });
  }

  return <Modal title={t('crt_orderTitle')} description={t('crt_orderDescription')} busy={order.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      {/* Say what will happen before the order is sent; without a readable quota, say what it depends on. */}
      {!quota ? <Banner size="sm" description={t('crt_acmHint')} />
        : quota.allocated === 0 ? <Banner size="sm" variant="alert" description={t('crt_quotaNone')} />
        : quota.used >= quota.allocated ? <Banner size="sm" variant="alert" description={t('crt_quotaFull', { allocated: quota.allocated })} /> : null}
      <CodeArea label={t('crt_hostsLabel')} rows={4} value={hostsText} onChange={setHostsText}
        description={t('crt_hostsHelp', { zone: zoneName })} error={touched ? hostsError : null} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('crt_authority')} value={authority} onChange={(value) => chooseAuthority(value as CertificateAuthority)}
          options={AUTHORITIES.map((value) => ({ value, label: t('crt_ca_' + value) }))} />
        <Select label={t('crt_validity')} value={String(validity)} disabled={letsEncrypt}
          onChange={(value) => setValidity(Number(value) as CertificateOrder['validityDays'])}
          options={VALIDITIES.map((days) => ({ value: String(days), label: days === 365 ? t('crt_validityYear') : t('crt_validityDays', { count: days }) }))} />
      </div>
      <div className="grid content-start gap-1.5">
        <span className="text-sm font-medium">{t('crt_validationMethod')}</span>
        <Segmented label={t('crt_validationMethod')} value={method} onChange={setMethod} fullWidth size="base"
          options={METHODS.filter((value) => !(letsEncrypt && value === 'email')).map((value) => ({ value, label: t('crt_method_' + value) }))} />
      </div>
      {letsEncrypt && <p className="m-0 text-xs text-kumo-subtle">{t('crt_letsEncryptLimits')}</p>}
      <ErrorNotice error={order.error} />
      <FormActions submit={t('crt_submit')} onClose={onClose} busy={order.isPending} />
    </form>
  </Modal>;
}

/**
 * Edge certificates of the zone: every pack with its state and expiry, ordering an advanced certificate,
 * restarting a stuck validation and deleting an ordered pack. `item=new` opens the order form, `item=<pack id>`
 * the validation details of that pack.
 */
export function CertificatesPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'ssl:write');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<CertificatePack | null>(null);
  const list = useQuery({ queryKey: certificatesKey(zoneId), queryFn: ({ signal }) => certificatesApi.list(zoneId, signal) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: certificatesKey(zoneId) });
  const setItem = (next: string | undefined, replace = true) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, item: next }), replace,
  });
  const revalidate = useMutation({
    mutationFn: (pack: CertificatePack) => certificatesApi.revalidate(zoneId, pack.id),
    onSuccess: () => notify.success(t('crt_revalidated')),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (pack: CertificatePack) => certificatesApi.remove(zoneId, pack.id),
    onSuccess: () => {
      setDeleting(null);
      notify.success(t('crt_deleted'));
    },
    onSettled: refresh,
  });

  const packs = list.data?.packs ?? [];
  const quota = list.data?.quota;
  const inspected = item && item !== 'new' ? packs.find((pack) => pack.id === item) : undefined;
  const orderButton = canWrite && list.data
    ? <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setItem('new', false)}>{t('crt_order')}</Button> : null;
  const columns: TableColumn[] = [
    { header: t('crt_hosts') },
    { header: t('crt_type'), width: '7rem' },
    { header: t('crt_authority'), width: '11rem' },
    { header: t('status'), width: '9.5rem' },
    { header: t('crt_expires'), width: '9rem' },
    { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={<span className="inline-flex items-center gap-2"><CertificateIcon size={16} aria-hidden />{t('crt_title')}</span>}
    description={t('crt_description')} actions={<>
      {quota && quota.allocated > 0 && <span className="text-xs tabular-nums text-kumo-subtle">{t('crt_quota', quota)}</span>}
      {packs.length > 0 ? orderButton : null}
    </>}>
    {!deleting && <ErrorNotice error={revalidate.error} />}
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} /> : <DataTable
      label={t('crt_title')} columns={columns} loading={list.isPending} minWidth="52rem"
      empty={!list.isPending && packs.length === 0 && <EmptyState compact icon={CertificateIcon} title={t('crt_empty')} description={t('crt_emptyDescription')} action={orderButton} />}>
      {packs.map((pack) => {
        const status = statusOf(pack.status);
        const pending = pack.status !== 'active';
        return <Table.Row key={pack.id}>
          <Table.Cell><Hosts hosts={pack.hosts} /></Table.Cell>
          <Table.Cell>{t('crt_type_' + pack.type, { defaultValue: pack.type })}</Table.Cell>
          <Table.Cell><span className="block truncate" title={pack.issuer ?? undefined}>
            {pack.certificateAuthority ? t('crt_ca_' + pack.certificateAuthority, { defaultValue: pack.certificateAuthority }) : pack.issuer ?? '—'}
          </span></Table.Cell>
          <Table.Cell><span title={pack.status}><Badge appearance="dot" variant={status.variant}>{t(status.key)}</Badge></span></Table.Cell>
          <Table.Cell><Expiry pack={pack} /></Table.Cell>
          <Table.Cell><RowActions actions={[
            pending && { label: t('crt_validation'), icon: ListChecksIcon, onSelect: () => setItem(pack.id, false) },
            pending && canWrite && { label: t('crt_revalidate'), icon: ArrowsClockwiseIcon, disabled: revalidate.isPending, onSelect: () => revalidate.mutate(pack) },
            pack.deletable && canWrite && { label: t('crt_delete'), icon: TrashIcon, danger: true, separated: true,
              onSelect: () => { remove.reset(); setDeleting(pack); } },
          ]} /></Table.Cell>
        </Table.Row>;
      })}
    </DataTable>}
    {item === 'new' && canWrite && list.data && <OrderDialog zoneId={zoneId} zoneName={list.data.zone.name} quota={list.data.quota}
      onClose={() => setItem(undefined)} onOrdered={(pack) => setItem(pack.id)} />}
    {inspected && <ValidationDialog pack={inspected} onClose={() => setItem(undefined)} />}
    {deleting && <Confirm
      title={t('crt_delete')}
      description={t('crt_deletePrompt', { hosts: deleting.hosts.join('\n') })}
      action={t('delete')}
      busy={remove.isPending}
      error={remove.error}
      onClose={() => setDeleting(null)}
      onConfirm={() => remove.mutate(deleting)}
    />}
  </Panel>;
}
