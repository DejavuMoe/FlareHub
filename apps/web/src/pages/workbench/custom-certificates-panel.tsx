import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowDownIcon, ArrowUpIcon, ArrowsDownUpIcon, ArrowsClockwiseIcon, FileArrowUpIcon, KeyIcon, PlusIcon, SealCheckIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../components/data-table';
import { EmptyState, PanelError, RowActions } from '../../components/layout';
import { FieldMessage } from '../../components/rules-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { Panel, Segmented } from '../../components/workbench-ui';
import { ApiError, customCertificatesApi, queryClient, type BundleMethod, type CustomCertificate, type CustomCertificateList, type CustomCertificateUpload, type GeoRestriction } from '../../lib/api';
import { notify } from '../../lib/toast';
import { Expiry, Hosts } from './certificates-panel';
import { useCan, PlanLocked } from '../../components/access';

const route = getRouteApi('/_app/zones/$zoneId');
const customKey = (zoneId: string) => ['zone', zoneId, 'custom-certificates'] as const;
const UPLOAD_ITEM = 'custom-new';
const ORDER_ITEM = 'custom-order';
const REPLACE_PREFIX = 'custom:';
const BUNDLES: BundleMethod[] = ['ubiquitous', 'optimal', 'force'];
const GEO: GeoRestriction[] = ['us', 'eu', 'highest_security'];
/** Nothing renews an uploaded certificate: a month's notice leaves time to get and upload the next one. */
const RENEW_WARNING_DAYS = 30;
/** Far above any real certificate chain or key; a bigger file is not what the field asks for. */
const MAX_PEM_BYTES = 64 * 1024;
/** Refusals the server ties to one field of the form (see `inspectCertificatePair`). */
const FIELD_CODES = ['certificate_invalid', 'private_key_invalid', 'private_key_encrypted', 'key_mismatch', 'certificate_expired', 'certificate_foreign'];

function statusOf(status: string): { key: string; variant: BadgeVariant } {
  if (status === 'active') return { key: 'crt_status_active', variant: 'success' };
  if (status === 'expired') return { key: 'crt_expired', variant: 'error' };
  if (status === 'deleted') return { key: 'crt_status_removing', variant: 'neutral' };
  return { key: 'crt_status_deploying', variant: 'warning' };
}

export type PemErrors = { certificate?: string | null; privateKey?: string | null };

/** What is wrong with the pasted text, before it is sent: the same checks the server makes first, without the round trip. */
export function usePemChecks() {
  const { t } = useTranslation();
  return (certificate: string, privateKey: string): PemErrors => ({
    certificate: !certificate.trim() ? t('cc_errCertificateEmpty')
      : !/-----BEGIN CERTIFICATE-----/.test(certificate) ? t('cc_err_certificate_invalid') : null,
    privateKey: !privateKey.trim() ? t('cc_errKeyEmpty')
      : /ENCRYPTED/.test(privateKey) ? t('cc_err_private_key_encrypted')
      : !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey) ? t('cc_err_private_key_invalid') : null,
  });
}

/** Server refusals that belong to one field, shown under that field instead of above the buttons. */
export function useServerFieldErrors() {
  const { t, i18n } = useTranslation();
  return (error: unknown): PemErrors | null => {
    if (!(error instanceof ApiError) || !error.code || !FIELD_CODES.includes(error.code)) return null;
    const expiresOn = typeof error.details.expiresOn === 'string' ? new Date(error.details.expiresOn) : null;
    const message = t('cc_err_' + error.code, {
      date: expiresOn ? expiresOn.toLocaleDateString(i18n.resolvedLanguage, { dateStyle: 'medium' }) : '',
      hosts: Array.isArray(error.details.hosts) ? error.details.hosts.join(', ') : '',
    });
    return error.details.field === 'privateKey' ? { privateKey: message } : { certificate: message };
  };
}

/** A PEM text box that can also be filled from a file. */
export function PemField({ label, value, onChange, error, description, placeholder, accept }: {
  label: string; value: string; onChange: (value: string) => void; error?: string | null; description?: string; placeholder: string; accept: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  async function load(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    event.target.value = '';
    if (!chosen) return;
    if (chosen.size > MAX_PEM_BYTES) { setFileError(t('cc_errFileTooBig', { name: chosen.name })); return; }
    setFileError(null);
    onChange((await chosen.text()).trim());
  }

  return <div className="grid content-start gap-1.5">
    <div className="flex items-center justify-between gap-2">
      <label htmlFor={id} className="text-sm font-medium text-kumo-default">{label}</label>
      <Button size="xs" icon={FileArrowUpIcon} onClick={() => file.current?.click()}>{t('cc_fromFile')}</Button>
      <input ref={file} type="file" className="hidden" tabIndex={-1} aria-hidden accept={accept} onChange={(event) => void load(event)} />
    </div>
    <textarea id={id} className="code-input" style={{ minHeight: '7.3rem' }} spellCheck={false} autoComplete="off"
      value={value} placeholder={placeholder} aria-invalid={error || fileError ? true : undefined}
      onChange={(event) => { setFileError(null); onChange(event.target.value); }} />
    {description && <span className="text-xs text-kumo-subtle">{description}</span>}
    <FieldMessage error={fileError ?? error} />
  </div>;
}

function BundleSelect({ value, onChange }: { value: BundleMethod; onChange: (value: BundleMethod) => void }) {
  const { t } = useTranslation();
  return <Select label={t('cc_bundle')} value={value} onChange={(next) => onChange(next as BundleMethod)}
    description={t('cc_bundleHelp_' + value)}
    options={BUNDLES.map((method) => ({ value: method, label: t('cc_bundle_' + method) }))} />;
}

function UploadDialog({ zoneId, data, onClose }: { zoneId: string; data: CustomCertificateList; onClose: () => void }) {
  const { t } = useTranslation();
  const check = usePemChecks();
  const serverErrors = useServerFieldErrors();
  const [certificate, setCertificate] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [bundleMethod, setBundleMethod] = useState<BundleMethod>('ubiquitous');
  const [type, setType] = useState<NonNullable<CustomCertificateUpload['type']>>('sni_custom');
  const [geo, setGeo] = useState<GeoRestriction | ''>('');
  const [touched, setTouched] = useState(false);
  const upload = useMutation({
    mutationFn: (input: CustomCertificateUpload) => customCertificatesApi.upload(zoneId, input),
    onSuccess: () => {
      notify.success(t('cc_uploaded'));
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: customKey(zoneId) }),
  });
  const local = check(certificate, privateKey);
  const fromServer = serverErrors(upload.error);
  const errors: PemErrors = touched ? { certificate: local.certificate ?? fromServer?.certificate, privateKey: local.privateKey ?? fromServer?.privateKey } : {};
  const full = data.quota !== null && data.certificates.length >= data.quota;

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (local.certificate || local.privateKey) return;
    upload.mutate({ certificate, privateKey, bundleMethod, type, ...(geo ? { geoRestriction: geo } : {}) });
  }

  return <Modal size="xl" title={t('cc_uploadTitle')} description={t('cc_uploadDescription', { zone: data.zone.name })} busy={upload.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      {full ? <Banner size="sm" variant="alert" description={t('cc_quotaFull', { quota: data.quota })} />
        : <Banner size="sm" description={t('cc_keyNotStored')} />}
      <div className="grid gap-4 lg:grid-cols-2">
        <PemField label={t('cc_certificate')} value={certificate} onChange={(value) => { setCertificate(value); upload.reset(); }}
          error={errors.certificate} description={t('cc_certificateHelp')} accept=".pem,.crt,.cer,.txt"
          placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'} />
        <PemField label={t('cc_privateKey')} value={privateKey} onChange={(value) => { setPrivateKey(value); upload.reset(); }}
          error={errors.privateKey} description={t('cc_privateKeyHelp')} accept=".pem,.key,.txt"
          placeholder={'-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----'} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <BundleSelect value={bundleMethod} onChange={setBundleMethod} />
        <div className="grid content-start gap-1.5">
          <span className="text-sm font-medium">{t('cc_type')}</span>
          <Segmented label={t('cc_type')} value={type} onChange={setType} fullWidth size="base"
            options={(['sni_custom', 'legacy_custom'] as const).map((value) => ({ value, label: t('cc_type_' + value) }))} />
          <span className="text-xs text-kumo-subtle">{t('cc_typeHelp_' + type)}</span>
        </div>
      </div>
      {data.zone.plan === 'enterprise' && <Select label={t('cc_geo')} value={geo} onChange={(value) => setGeo(value as GeoRestriction | '')}
        description={t('cc_geoHelp')}
        options={[{ value: '', label: t('cc_geo_none') }, ...GEO.map((value) => ({ value, label: t('cc_geo_' + value) }))]} />}
      {!fromServer && <ErrorNotice error={upload.error} />}
      <FormActions submit={t('cc_uploadSubmit')} onClose={onClose} busy={upload.isPending} />
    </form>
  </Modal>;
}

function ReplaceDialog({ zoneId, certificate: current, onClose }: { zoneId: string; certificate: CustomCertificate; onClose: () => void }) {
  const { t } = useTranslation();
  const check = usePemChecks();
  const serverErrors = useServerFieldErrors();
  const [mode, setMode] = useState<'pair' | 'bundle'>('pair');
  const [certificate, setCertificate] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [bundleMethod, setBundleMethod] = useState<BundleMethod>(current.bundleMethod ?? 'ubiquitous');
  const [touched, setTouched] = useState(false);
  const replace = useMutation({
    mutationFn: () => customCertificatesApi.replace(zoneId, current.id, mode === 'pair'
      ? { certificate, privateKey, ...(bundleMethod !== current.bundleMethod ? { bundleMethod } : {}) }
      : { bundleMethod }),
    onSuccess: () => {
      notify.success(t('cc_replaced'));
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: customKey(zoneId) }),
  });
  const local = mode === 'pair' ? check(certificate, privateKey) : {};
  const fromServer = serverErrors(replace.error);
  const errors: PemErrors = touched ? { certificate: local.certificate ?? fromServer?.certificate, privateKey: local.privateKey ?? fromServer?.privateKey } : {};
  const unchanged = mode === 'bundle' && bundleMethod === current.bundleMethod;

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (local.certificate || local.privateKey || unchanged) return;
    replace.mutate();
  }

  return <Modal size={mode === 'pair' ? 'xl' : 'lg'} title={t('cc_replaceTitle')} description={t('cc_replaceDescription', { hosts: current.hosts.join(', ') })}
    busy={replace.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <Segmented label={t('cc_replaceMode')} value={mode} onChange={(value) => { setMode(value); setTouched(false); replace.reset(); }} size="base" fullWidth
        options={(['pair', 'bundle'] as const).map((value) => ({ value, label: t('cc_replaceMode_' + value) }))} />
      {mode === 'pair' && <>
        <Banner size="sm" description={t('cc_replaceHint')} />
        <div className="grid gap-4 lg:grid-cols-2">
          <PemField label={t('cc_certificate')} value={certificate} onChange={(value) => { setCertificate(value); replace.reset(); }}
            error={errors.certificate} description={t('cc_certificateHelp')} accept=".pem,.crt,.cer,.txt"
            placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'} />
          <PemField label={t('cc_privateKey')} value={privateKey} onChange={(value) => { setPrivateKey(value); replace.reset(); }}
            error={errors.privateKey} description={t('cc_privateKeyHelp')} accept=".pem,.key,.txt"
            placeholder={'-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----'} />
        </div>
      </>}
      <BundleSelect value={bundleMethod} onChange={(value) => { setBundleMethod(value); replace.reset(); }} />
      {touched && unchanged && <FieldMessage error={t('cc_errBundleUnchanged')} />}
      {!fromServer && <ErrorNotice error={replace.error} />}
      <FormActions submit={t('cc_replaceSubmit')} onClose={onClose} busy={replace.isPending} />
    </form>
  </Modal>;
}

/** Puts the certificates in the order Cloudflare should try them when more than one covers a hostname. */
function OrderDialog({ zoneId, certificates, onClose }: { zoneId: string; certificates: CustomCertificate[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [order, setOrder] = useState(certificates);
  const changed = order.some((certificate, index) => certificate.id !== certificates[index]?.id);
  const save = useMutation({
    mutationFn: () => customCertificatesApi.prioritize(zoneId, order.map((certificate) => certificate.id)),
    onSuccess: () => {
      notify.success(t('cc_reordered'));
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: customKey(zoneId) }),
  });
  const move = (index: number, by: -1 | 1) => setOrder((list) => {
    const next = [...list];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    return next;
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (changed) save.mutate();
    else onClose();
  }

  return <Modal title={t('cc_orderTitle')} description={t('cc_orderDescription')} busy={save.isPending} onClose={onClose} dirty={changed}>
    <form className="grid gap-4" onSubmit={submit}>
      <ol className="m-0 grid list-none gap-2 p-0" aria-label={t('cc_orderTitle')}>
        {order.map((certificate, index) => <li key={certificate.id}
          className="flex items-center gap-3 rounded-md border border-kumo-line px-3 py-2">
          <span className="w-6 shrink-0 text-center font-mono text-sm tabular-nums text-kumo-subtle"><span aria-hidden="true">{index + 1}</span><span className="sr-only">{t('cc_priorityN', { n: index + 1 })}</span></span>
          <div className="min-w-0 flex-1"><Hosts hosts={certificate.hosts} /></div>
          <span className="flex shrink-0 gap-1">
            <Button size="xs" shape="square" icon={ArrowUpIcon} disabled={index === 0 || save.isPending}
              aria-label={t('cc_moveUp', { hosts: certificate.hosts[0] ?? certificate.id })} onClick={() => move(index, -1)} />
            <Button size="xs" shape="square" icon={ArrowDownIcon} disabled={index === order.length - 1 || save.isPending}
              aria-label={t('cc_moveDown', { hosts: certificate.hosts[0] ?? certificate.id })} onClick={() => move(index, 1)} />
          </span>
        </li>)}
      </ol>
      <ErrorNotice error={save.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

/** Keyless SSL servers: read-only, they are set up with Cloudflare alongside the key servers themselves. */
function KeylessPanel({ list }: { list: UseQueryResult<CustomCertificateList> }) {
  const { t } = useTranslation();
  const data = list.data;
  const enterprise = data?.zone.plan === 'enterprise';
  const servers = data?.keyless ?? [];
  const columns: TableColumn[] = [
    { header: t('name') },
    { header: t('cc_keylessHost') },
    { header: t('status'), width: '8rem' },
    { header: t('cc_keylessEnabled'), width: '7rem' },
  ];
  return <Panel title={<span className="inline-flex items-center gap-2"><KeyIcon size={16} aria-hidden />{t('cc_keylessTitle')}</span>}
    description={t('cc_keylessDescription')}>
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
      : data && !enterprise ? <PlanLocked need="enterprise" current={data.zone.plan} title={t('cc_keylessPlan')} description={t('cc_keylessPlanDescription')} />
      : <DataTable label={t('cc_keylessTitle')} columns={columns} loading={list.isPending} minWidth="36rem"
        empty={!list.isPending && servers.length === 0 && <EmptyState compact icon={KeyIcon} title={t('cc_keylessEmpty')} description={t('cc_keylessEmptyDescription')} />}>
        {servers.map((server) => <Table.Row key={server.id}>
          <Table.Cell><span className="font-medium">{server.name}</span></Table.Cell>
          <Table.Cell><span className="font-mono text-xs">
            {server.tunnel ? t('cc_keylessTunnel', { ip: server.tunnel.privateIp }) : [server.host, server.port].filter(Boolean).join(':') || '—'}
          </span></Table.Cell>
          <Table.Cell>{server.status
            ? <Badge appearance="dot" variant={server.status === 'active' ? 'success' : 'warning'}>{t('cc_keylessStatus_' + server.status, { defaultValue: server.status })}</Badge>
            : '—'}</Table.Cell>
          <Table.Cell>{server.enabled ? t('enabled') : t('disabled')}</Table.Cell>
        </Table.Row>)}
      </DataTable>}
  </Panel>;
}

/**
 * Custom (uploaded) edge certificates of the zone, in the order Cloudflare uses them, and its Keyless SSL servers.
 * `item=custom-new` opens the upload form, `item=custom-order` the priority order, `item=custom:<id>` the replace form.
 */
export function CustomCertificatesPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('ssl:write');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<CustomCertificate | null>(null);
  const list = useQuery({ queryKey: customKey(zoneId), queryFn: ({ signal }) => customCertificatesApi.list(zoneId, signal) });
  const setItem = (next: string | undefined, replace = true) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, item: next }), replace,
  });
  const remove = useMutation({
    mutationFn: (certificate: CustomCertificate) => customCertificatesApi.remove(zoneId, certificate.id),
    onSuccess: () => {
      setDeleting(null);
      notify.success(t('cc_deleted'));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: customKey(zoneId) }),
  });

  const data = list.data;
  const certificates = data?.certificates ?? [];
  const replacing = item?.startsWith(REPLACE_PREFIX) ? certificates.find((certificate) => REPLACE_PREFIX + certificate.id === item) : undefined;
  const writable = canWrite && data?.available;
  const uploadButton = writable
    ? <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setItem(UPLOAD_ITEM, false)}>{t('cc_upload')}</Button> : null;
  const columns: TableColumn[] = [
    { header: <span title={t('cc_priorityHelp')}>{t('cc_priority')}</span>, width: '4.5rem' },
    { header: t('crt_hosts') },
    { header: t('cc_issuer'), width: '11rem' },
    { header: t('status'), width: '8rem' },
    { header: t('crt_expires'), width: '9rem' },
    { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
  ];

  return <>
    <Panel title={<span className="inline-flex items-center gap-2"><SealCheckIcon size={16} aria-hidden />{t('cc_title')}</span>}
      description={t('cc_description')} actions={data?.available ? <>
        {data.quota !== null && data.quota > 0 && <span className="text-xs tabular-nums text-kumo-subtle">{t('cc_quota', { used: certificates.length, quota: data.quota })}</span>}
        {writable && certificates.length > 1 && <Button size="sm" icon={ArrowsDownUpIcon} onClick={() => setItem(ORDER_ITEM, false)}>{t('cc_reorder')}</Button>}
        {certificates.length > 0 ? uploadButton : null}
      </> : null}>
      {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
        : data && !data.available ? <PlanLocked need="business" current={data.zone.plan} title={t('cc_plan')} description={t('cc_planDescription')} />
        : <>
          {data?.quota === 0 && <div className="px-4 pt-4"><Banner size="sm" variant="alert" description={t('cc_quotaNone')} /></div>}
          <DataTable label={t('cc_title')} columns={columns} loading={list.isPending} minWidth="52rem"
            empty={!list.isPending && certificates.length === 0 && <EmptyState compact icon={SealCheckIcon} title={t('cc_empty')}
              description={t('cc_emptyDescription')} action={uploadButton} />}>
            {certificates.map((certificate) => {
              const status = statusOf(certificate.status);
              const notes = [
                certificate.bundleMethod && t('cc_bundle_' + certificate.bundleMethod),
                certificate.geoRestriction && t('cc_geo_' + certificate.geoRestriction),
                certificate.keylessServer && t('cc_keylessVia', { name: certificate.keylessServer }),
              ].filter(Boolean);
              return <Table.Row key={certificate.id}>
                <Table.Cell><span className="font-mono text-sm tabular-nums">{certificate.priority ?? '—'}</span></Table.Cell>
                <Table.Cell>
                  <Hosts hosts={certificate.hosts} />
                  {notes.length > 0 && <div className="truncate text-xs text-kumo-subtle">{notes.join(' · ')}</div>}
                </Table.Cell>
                <Table.Cell><span className="block truncate" title={certificate.issuer ?? undefined}>{certificate.issuer ?? '—'}</span></Table.Cell>
                <Table.Cell><span title={certificate.status}><Badge appearance="dot" variant={status.variant}>{t(status.key)}</Badge></span></Table.Cell>
                <Table.Cell><Expiry pack={certificate} warnDays={RENEW_WARNING_DAYS} /></Table.Cell>
                <Table.Cell><RowActions actions={[
                  canWrite && { label: t('cc_replace'), icon: ArrowsClockwiseIcon, onSelect: () => setItem(REPLACE_PREFIX + certificate.id, false) },
                  canWrite && { label: t('cc_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { remove.reset(); setDeleting(certificate); } },
                ]} /></Table.Cell>
              </Table.Row>;
            })}
          </DataTable>
        </>}
      {item === UPLOAD_ITEM && writable && data && <UploadDialog zoneId={zoneId} data={data} onClose={() => setItem(undefined)} />}
      {item === ORDER_ITEM && writable && certificates.length > 1 && <OrderDialog zoneId={zoneId} certificates={certificates} onClose={() => setItem(undefined)} />}
      {replacing && canWrite && <ReplaceDialog zoneId={zoneId} certificate={replacing} onClose={() => setItem(undefined)} />}
      {deleting && <Confirm
        title={t('cc_delete')}
        description={t('cc_deletePrompt', { hosts: deleting.hosts.join('\n') })}
        action={t('delete')}
        busy={remove.isPending}
        error={remove.error}
        onClose={() => setDeleting(null)}
        onConfirm={() => remove.mutate(deleting)}
      />}
    </Panel>
    <KeylessPanel list={list} />
  </>;
}
