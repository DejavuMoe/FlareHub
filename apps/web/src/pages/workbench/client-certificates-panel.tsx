import { FORMATS } from '@flarehub/shared';
import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowCounterClockwiseIcon, DownloadSimpleIcon, GlobeSimpleIcon, IdentificationCardIcon, PencilSimpleIcon, PlusIcon, ProhibitIcon, ShieldWarningIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../components/data-table';
import { EmptyState, PanelError, RowActions } from '../../components/layout';
import { CodeArea } from '../../components/rules-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton, Panel, Segmented, downloadText } from '../../components/workbench-ui';
import { clientCertificatesApi, queryClient, type ClientCertificate, type ClientCertificateInput, type ClientCertificateList, type IssuedClientCertificate } from '../../lib/api';
import { notify } from '../../lib/toast';
import { Expiry } from './certificates-panel';
import { PemField } from './custom-certificates-panel';
import { PemBlock } from './origin-ca-panel';
import { useCan } from '../../components/access';

const route = getRouteApi('/_app/zones/$zoneId');
const clientKey = (zoneId: string) => ['zone', zoneId, 'client-certificates'] as const;
const NEW_ITEM = 'mtls-new';
const HOSTNAMES_ITEM = 'mtls-hostnames';
/** Items of this panel, for the SSL tab to know which section a link points at. */
export const CLIENT_CERTIFICATE_ITEMS = [NEW_ITEM, HOSTNAMES_ITEM];
const FILTERS = ['active', 'revoked', 'all'] as const;
type Filter = (typeof FILTERS)[number];
const VALIDITIES = [30, 365, 730, 1825, 3650, 5475];
/** Clients do not renew themselves: a month's notice leaves time to issue and install the next certificate. */
const RENEW_WARNING_DAYS = 30;

function statusOf(status: string): { key: string; variant: BadgeVariant } {
  if (status === 'active') return { key: 'crt_status_active', variant: 'success' };
  if (status === 'revoked') return { key: 'mtls_status_revoked', variant: 'neutral' };
  if (status === 'pending_revocation') return { key: 'mtls_status_revoking', variant: 'warning' };
  return { key: 'mtls_status_reactivating', variant: 'warning' };
}

const matches = (filter: Filter, certificate: ClientCertificate) =>
  filter === 'all' || (filter === 'revoked' ? certificate.status === 'revoked' : certificate.status !== 'revoked');

/** The WAF expression that turns "asked for" into "required": no valid certificate, or a revoked one, is blocked. */
export function mtlsRuleExpression(hostnames: string[]) {
  return `(http.host in {${hostnames.map((hostname) => JSON.stringify(hostname)).join(' ')}} and (not cf.tls_client_auth.cert_verified or cf.tls_client_auth.cert_revoked))`;
}

function fileName(certificate: ClientCertificate) {
  return (certificate.commonName ?? certificate.id).replace(/[^a-z0-9.-]+/gi, '_');
}

function CreateDialog({ zoneId, onClose, onIssued }: { zoneId: string; onClose: () => void; onIssued: (issued: IssuedClientCertificate) => void }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'generate' | 'csr'>('generate');
  const [commonName, setCommonName] = useState('');
  const [keyType, setKeyType] = useState<'rsa' | 'ecc'>('rsa');
  const [csr, setCsr] = useState('');
  const [validity, setValidity] = useState(365);
  const [touched, setTouched] = useState(false);
  const create = useMutation({
    mutationFn: (input: ClientCertificateInput) => clientCertificatesApi.create(zoneId, input),
    onSuccess: onIssued,
    onSettled: () => queryClient.invalidateQueries({ queryKey: clientKey(zoneId) }),
  });
  const name = commonName.trim();
  const nameError = mode !== 'generate' ? null
    : !name ? t('mtls_errNameEmpty')
    : name.length > 64 || !FORMATS.printableAscii.test(name) ? t('mtls_errNameInvalid') : null;
  const csrError = mode !== 'csr' ? null
    : !csr.trim() ? t('mtls_errCsrEmpty')
    : !/-----BEGIN (NEW )?CERTIFICATE REQUEST-----/.test(csr) ? t('mtls_errCsrInvalid') : null;

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (nameError || csrError) return;
    create.mutate(mode === 'generate' ? { commonName: name, keyType, validityDays: validity } : { csr: csr.trim(), validityDays: validity });
  }

  return <Modal size={mode === 'csr' ? 'xl' : 'lg'} title={t('mtls_createTitle')} description={t('mtls_createDescription')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <Segmented label={t('mtls_keySource')} value={mode} onChange={(value) => { setMode(value); setTouched(false); create.reset(); }} fullWidth size="base"
        options={(['generate', 'csr'] as const).map((value) => ({ value, label: t('mtls_keySource_' + value) }))} />
      {mode === 'generate' ? <>
        <Banner size="sm" description={t('oca_keyOnce')} />
        <Input label={t('mtls_commonName')} className="w-full" value={commonName} maxLength={64} autoComplete="off" spellCheck={false}
          placeholder="payments-terminal-01" description={t('mtls_commonNameHelp')} error={touched ? nameError ?? undefined : undefined}
          onChange={(event) => setCommonName(event.target.value)} />
        <div className="grid content-start gap-1.5">
          <span className="text-sm font-medium">{t('oca_keyType')}</span>
          <Segmented label={t('oca_keyType')} value={keyType} onChange={setKeyType} fullWidth size="base"
            options={(['rsa', 'ecc'] as const).map((value) => ({ value, label: t('oca_key_' + value) }))} />
        </div>
      </> : <PemField label={t('mtls_csr')} value={csr} onChange={(value) => { setCsr(value); create.reset(); }} error={touched ? csrError : null}
        description={t('mtls_csrHelp')} accept=".csr,.pem,.txt" placeholder={'-----BEGIN CERTIFICATE REQUEST-----\n…\n-----END CERTIFICATE REQUEST-----'} />}
      <Select label={t('crt_validity')} value={String(validity)} onChange={(value) => setValidity(Number(value))}
        options={VALIDITIES.map((days) => ({ value: String(days), label: t('oca_validity_' + days, { defaultValue: t('crt_validityDays', { count: days }) }) }))} />
      <ErrorNotice error={create.error} />
      <FormActions submit={t('mtls_createSubmit')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

/** The one moment a generated key exists on screen; the dialog ignores Escape and outside clicks while it holds one. */
function IssuedDialog({ issued, onClose }: { issued: IssuedClientCertificate; onClose: () => void }) {
  const { t } = useTranslation();
  const name = fileName(issued.certificate);
  return <Modal size="xl" busy={Boolean(issued.privateKey)} title={t('mtls_issuedTitle')}
    description={t(issued.privateKey ? 'mtls_issuedDescription' : 'mtls_issuedOwnKey', { name: issued.certificate.commonName ?? '' })} onClose={onClose}>
    <div className="grid gap-4">
      {issued.privateKey && <Banner size="sm" variant="alert" description={t('oca_keyOnce')} />}
      {issued.certificate.pem && <PemBlock label={t('oca_certificate')} text={issued.certificate.pem} filename={`${name}.pem`} />}
      {issued.privateKey && <PemBlock label={t('oca_privateKey')} text={issued.privateKey} filename={`${name}.key`} />}
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t(issued.privateKey ? 'oca_saved' : 'close')}</Button></div>
    </div>
  </Modal>;
}

function HostnamesDialog({ zoneId, data, onClose }: { zoneId: string; data: ClientCertificateList; onClose: () => void }) {
  const { t } = useTranslation();
  const current = data.hostnames ?? [];
  const [text, setText] = useState(current.join('\n'));
  const [touched, setTouched] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const save = useMutation({
    mutationFn: (confirmed: boolean) => clientCertificatesApi.setHostnames(zoneId, hostnames, confirmed),
    onSuccess: () => {
      notify.success(t('saved'));
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: clientKey(zoneId) }),
  });
  const zone = data.zone.name;
  const hostnames = [...new Set(text.split(/[\s,]+/).map((host) => host.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))];
  const invalid = hostnames.filter((host) => !FORMATS.wildcardHostname.test(host));
  const foreign = hostnames.filter((host) => !invalid.includes(host) && host.replace(/^\*\./, '') !== zone && !host.endsWith('.' + zone));
  const error = invalid.length ? t('crt_errInvalid', { hosts: invalid.join(', ') })
    : foreign.length ? t('crt_errForeign', { zone, hosts: foreign.join(', ') }) : null;
  const removed = current.filter((host) => !hostnames.includes(host));

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (error) return;
    if (removed.length) setConfirming(true);
    else save.mutate(false);
  }

  if (confirming) {
    return <Confirm title={t('mtls_removeHostsTitle')} description={t('mtls_removeHostsPrompt', { hosts: removed.join('\n') })} action={t('save')}
      busy={save.isPending} error={save.error} onClose={() => setConfirming(false)} onConfirm={() => save.mutate(true)} />;
  }
  return <Modal title={t('mtls_hostnamesTitle')} description={t('mtls_hostnamesDescription')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <CodeArea label={t('crt_hostsLabel')} rows={5} value={text} onChange={(value) => { setText(value); save.reset(); }}
        placeholder={`api.${zone}`} description={t('mtls_hostnamesHelp', { zone })} error={touched ? error : null} />
      <ErrorNotice error={save.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

/** Where certificates are asked for, and the rule that makes them required. */
function HostnamesPanel({ zoneId, data, canWrite, onEdit }: { zoneId: string; data: ClientCertificateList; canWrite: boolean; onEdit: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const hostnames = data.hostnames ?? [];
  const expression = mtlsRuleExpression(hostnames);
  const editButton = canWrite && data.hostnames !== null
    ? <Button size="sm" icon={hostnames.length ? PencilSimpleIcon : PlusIcon} variant={hostnames.length ? 'secondary' : 'primary'} onClick={onEdit}>
      {t(hostnames.length ? 'mtls_editHostnames' : 'mtls_addHostnames')}</Button> : null;
  return <Panel title={<span className="inline-flex items-center gap-2"><GlobeSimpleIcon size={16} aria-hidden />{t('mtls_hostnames')}</span>}
    description={t('mtls_hostnamesPanelDescription')} actions={hostnames.length ? editButton : null}>
    {data.hostnames === null ? <div className="p-4 text-sm text-kumo-subtle">{t('mtls_hostnamesUnknown')}</div>
      : !hostnames.length ? <EmptyState compact icon={GlobeSimpleIcon} title={t('mtls_hostnamesEmpty')} description={t('mtls_hostnamesEmptyDescription')} action={editButton} />
      : <div className="grid gap-3 p-4">
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label={t('mtls_hostnames')}>
          {hostnames.map((hostname) => <li key={hostname} className="rounded-md border border-kumo-line px-2 py-1 font-mono text-xs">{hostname}</li>)}
        </ul>
        <div className="grid gap-2 rounded-md border border-kumo-line p-3">
          <div className="flex items-start gap-2 text-sm">
            <ShieldWarningIcon size={16} className="mt-0.5 shrink-0 text-kumo-warning" aria-hidden />
            <span>{t('mtls_enforceHint')}</span>
          </div>
          <pre className="code-block m-0 overflow-x-auto text-xs" role="region" tabIndex={0} aria-label={t('mtls_ruleExpression')}>{expression}</pre>
          <div className="flex flex-wrap justify-end gap-2">
            <CopyButton text={expression} size="xs" />
            <Button size="xs" onClick={() => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'rulesets', view: 'http_request_firewall_custom' } })}>
              {t('mtls_openWaf')}</Button>
          </div>
        </div>
      </div>}
  </Panel>;
}

/**
 * mTLS client certificates issued by Cloudflare's managed CA, and the hostnames that ask for them.
 * `status` filters the list, `item=mtls-new` opens the create form, `item=mtls-hostnames` the hostname editor.
 */
export function ClientCertificatesPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('ssl:write');
  const search = route.useSearch();
  const navigate = useNavigate();
  const filter: Filter = FILTERS.includes(search.status as Filter) ? search.status as Filter : 'active';
  const [issued, setIssued] = useState<IssuedClientCertificate | null>(null);
  const [revoking, setRevoking] = useState<ClientCertificate | null>(null);
  const list = useQuery({ queryKey: clientKey(zoneId), queryFn: ({ signal }) => clientCertificatesApi.list(zoneId, signal) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: clientKey(zoneId) });
  const setSearch = (next: { item?: string; status?: string }, replace = true) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, ...next }), replace,
  });
  const revoke = useMutation({
    mutationFn: (certificate: ClientCertificate) => clientCertificatesApi.revoke(zoneId, certificate.id),
    onSuccess: () => {
      setRevoking(null);
      notify.success(t('mtls_revoked'));
    },
    onSettled: refresh,
  });
  const reactivate = useMutation({
    mutationFn: (certificate: ClientCertificate) => clientCertificatesApi.reactivate(zoneId, certificate.id),
    onSuccess: () => notify.success(t('mtls_reactivated')),
    onSettled: refresh,
  });

  const data = list.data;
  const all = data?.certificates ?? [];
  const shown = all.filter((certificate) => matches(filter, certificate));
  const counts = Object.fromEntries(FILTERS.map((value) => [value, all.filter((certificate) => matches(value, certificate)).length])) as Record<Filter, number>;
  const createButton = canWrite && data
    ? <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setSearch({ item: NEW_ITEM }, false)}>{t('mtls_create')}</Button> : null;
  const columns: TableColumn[] = [
    { header: t('mtls_commonName') },
    { header: t('mtls_serial'), width: '10rem' },
    { header: t('status'), width: '8.5rem' },
    { header: t('crt_expires'), width: '9rem' },
    { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
  ];

  return <>
    <Panel title={<span className="inline-flex items-center gap-2"><IdentificationCardIcon size={16} aria-hidden />{t('mtls_title')}</span>}
      description={t('mtls_description')} actions={data && all.length > 0 ? <>
        <Segmented label={t('mtls_filter')} value={filter} onChange={(value) => setSearch({ status: value === 'active' ? undefined : value })}
          options={FILTERS.map((value) => ({ value, label: <>{t('mtls_filter_' + value)} <span className="tabular-nums text-kumo-subtle">{counts[value]}</span></> }))} />
        {createButton}
      </> : null}>
      {!revoking && <div className="empty:hidden px-4 pt-3"><ErrorNotice error={reactivate.error} /></div>}
      {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} /> : <DataTable
        label={t('mtls_title')} columns={columns} loading={list.isPending} minWidth="44rem"
        empty={!list.isPending && shown.length === 0 && (all.length === 0
          ? <EmptyState compact icon={IdentificationCardIcon} title={t('mtls_empty')} description={t('mtls_emptyDescription')} action={createButton} />
          : <EmptyState compact icon={IdentificationCardIcon} title={t('mtls_emptyFilter')} />)}>
        {shown.map((certificate) => {
          const status = statusOf(certificate.status);
          return <Table.Row key={certificate.id}>
            <Table.Cell>
              <div className="grid min-w-0 leading-tight">
                <span className="truncate font-medium">{certificate.commonName ?? '—'}</span>
                {certificate.organization && <span className="truncate text-xs text-kumo-subtle">{certificate.organization}</span>}
              </div>
            </Table.Cell>
            <Table.Cell><span className="block truncate font-mono text-xs" title={certificate.serialNumber ?? undefined}>{certificate.serialNumber?.slice(0, 16) ?? '—'}</span></Table.Cell>
            <Table.Cell><span title={certificate.status}><Badge appearance="dot" variant={status.variant}>{t(status.key)}</Badge></span></Table.Cell>
            <Table.Cell>{certificate.status === 'revoked' ? <span className="text-kumo-subtle">—</span> : <Expiry pack={certificate} warnDays={RENEW_WARNING_DAYS} />}</Table.Cell>
            <Table.Cell><RowActions actions={[
              Boolean(certificate.pem) && { label: t('mtls_download'), icon: DownloadSimpleIcon,
                onSelect: () => downloadText(`${fileName(certificate)}.pem`, certificate.pem!, 'application/x-pem-file') },
              canWrite && certificate.status === 'pending_revocation' && { label: t('mtls_reactivate'), icon: ArrowCounterClockwiseIcon, disabled: reactivate.isPending,
                onSelect: () => reactivate.mutate(certificate) },
              canWrite && certificate.status === 'active' && { label: t('mtls_revoke'), icon: ProhibitIcon, danger: true, separated: true,
                onSelect: () => { revoke.reset(); setRevoking(certificate); } },
            ]} /></Table.Cell>
          </Table.Row>;
        })}
      </DataTable>}
      {search.item === NEW_ITEM && !issued && canWrite && data && <CreateDialog zoneId={zoneId}
        onClose={() => setSearch({ item: undefined })} onIssued={(result) => { setIssued(result); setSearch({ item: undefined }); }} />}
      {issued && <IssuedDialog issued={issued} onClose={() => setIssued(null)} />}
      {revoking && <Confirm
        title={t('mtls_revoke')}
        description={t('mtls_revokePrompt', { name: revoking.commonName ?? revoking.id })}
        action={t('mtls_revoke')}
        busy={revoke.isPending}
        error={revoke.error}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoke.mutate(revoking)}
      />}
    </Panel>
    {data && <HostnamesPanel zoneId={zoneId} data={data} canWrite={canWrite} onEdit={() => setSearch({ item: HOSTNAMES_ITEM }, false)} />}
    {search.item === HOSTNAMES_ITEM && canWrite && data && data.hostnames !== null &&
      <HostnamesDialog zoneId={zoneId} data={data} onClose={() => setSearch({ item: undefined })} />}
  </>;
}
