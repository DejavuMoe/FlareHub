import { FORMATS, ORIGIN_VALIDITY_DAYS } from '@flarehub/shared';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { DownloadSimpleIcon, PlusIcon, ShieldCheckIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../components/data-table';
import { EmptyState, PanelError, RowActions } from '../../components/layout';
import { CodeArea } from '../../components/rules-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton, Panel, Segmented, downloadText } from '../../components/workbench-ui';
import { originCaApi, queryClient, type IssuedOriginCertificate, type OriginCertificate, type OriginCertificateInput } from '../../lib/api';
import { notify } from '../../lib/toast';
import { Expiry, Hosts } from './certificates-panel';
import { useCan } from '../../components/access';

const route = getRouteApi('/_app/zones/$zoneId');
const originKey = (zoneId: string) => ['zone', zoneId, 'origin-certificates'] as const;
const VALIDITIES = ORIGIN_VALIDITY_DAYS;
const NEW_ITEM = 'origin-new';
/** Nothing renews an origin certificate on its own: a month's notice leaves time to replace it on the origin. */
const RENEW_WARNING_DAYS = 30;

function CreateDialog({ zoneId, zoneName, onClose, onIssued }: {
  zoneId: string; zoneName: string; onClose: () => void; onIssued: (issued: IssuedOriginCertificate) => void;
}) {
  const { t } = useTranslation();
  const [hostsText, setHostsText] = useState(`${zoneName}\n*.${zoneName}`);
  const [keyType, setKeyType] = useState<NonNullable<OriginCertificateInput['keyType']>>('rsa');
  const [validity, setValidity] = useState<(typeof VALIDITIES)[number]>(5475);
  const [touched, setTouched] = useState(false);
  const hostnames = [...new Set(hostsText.split(/[\s,]+/).map((host) => host.trim().toLowerCase()).filter(Boolean))];
  const invalid = hostnames.filter((host) => !FORMATS.wildcardHostname.test(host));
  const foreign = hostnames.filter((host) => {
    const bare = host.replace(/^\*\./, '');
    return !invalid.includes(host) && bare !== zoneName && !bare.endsWith('.' + zoneName);
  });
  const hostsError = !hostnames.length ? t('crt_errNoHosts')
    : hostnames.length > 100 ? t('crt_errTooMany')
    : invalid.length ? t('crt_errInvalid', { hosts: invalid.join(', ') })
    : foreign.length ? t('crt_errForeign', { zone: zoneName, hosts: foreign.join(', ') }) : null;
  const create = useMutation({
    mutationFn: (input: OriginCertificateInput) => originCaApi.create(zoneId, input),
    onSuccess: onIssued,
    onSettled: () => queryClient.invalidateQueries({ queryKey: originKey(zoneId) }),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!hostsError) create.mutate({ hostnames, keyType, validityDays: validity });
  }

  return <Modal title={t('oca_createTitle')} description={t('oca_createDescription')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <Banner size="sm" description={t('oca_keyOnce')} />
      <CodeArea label={t('crt_hostsLabel')} rows={4} value={hostsText} onChange={setHostsText}
        description={t('oca_hostsHelp', { zone: zoneName })} error={touched ? hostsError : null} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid content-start gap-1.5">
          <span className="text-sm font-medium">{t('oca_keyType')}</span>
          <Segmented label={t('oca_keyType')} value={keyType} onChange={setKeyType} fullWidth size="base"
            options={(['rsa', 'ecc'] as const).map((value) => ({ value, label: t('oca_key_' + value) }))} />
        </div>
        <Select label={t('crt_validity')} value={String(validity)} onChange={(value) => setValidity(Number(value) as (typeof VALIDITIES)[number])}
          options={VALIDITIES.map((days) => ({ value: String(days), label: t('oca_validity_' + days) }))} />
      </div>
      <ErrorNotice error={create.error} />
      <FormActions submit={t('oca_submit')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

export function PemBlock({ label, text, filename }: { label: string; text: string; filename: string }) {
  const { t } = useTranslation();
  return <div className="grid gap-1.5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm font-medium">{label}</span>
      <span className="flex gap-2">
        <CopyButton text={text} size="xs" />
        <Button size="xs" icon={DownloadSimpleIcon} onClick={() => downloadText(filename, text, 'application/x-pem-file')}>{t('oca_download')}</Button>
      </span>
    </div>
    <pre className="code-block max-h-40 overflow-auto text-xs" role="region" tabIndex={0} aria-label={label}>{text}</pre>
  </div>;
}

/**
 * The one moment the private key exists on screen. The dialog does not close on Escape or an outside click, so a
 * stray key press cannot throw the key away.
 */
function IssuedDialog({ issued, onClose }: { issued: IssuedOriginCertificate; onClose: () => void }) {
  const { t } = useTranslation();
  const name = (issued.certificate.hostnames[0] ?? 'origin').replace(/^\*\./, '').replace(/[^a-z0-9.-]/gi, '_');
  return <Modal size="xl" busy title={t('oca_issuedTitle')} description={t('oca_issuedDescription')} onClose={onClose}>
    <div className="grid gap-4">
      <Banner size="sm" variant="alert" description={t('oca_keyOnce')} />
      <PemBlock label={t('oca_certificate')} text={issued.pem} filename={`${name}.pem`} />
      <PemBlock label={t('oca_privateKey')} text={issued.privateKey} filename={`${name}.key`} />
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t('oca_saved')}</Button></div>
    </div>
  </Modal>;
}

/**
 * Origin CA certificates of the zone: list, create (key pair made by the server, shown once) and revoke.
 * `item=origin-new` opens the create form.
 */
export function OriginCaPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('ssl:write');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const [issued, setIssued] = useState<IssuedOriginCertificate | null>(null);
  const [revoking, setRevoking] = useState<OriginCertificate | null>(null);
  const list = useQuery({ queryKey: originKey(zoneId), queryFn: ({ signal }) => originCaApi.list(zoneId, signal) });
  const setItem = (next: string | undefined, replace = true) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, item: next }), replace,
  });
  const revoke = useMutation({
    mutationFn: (certificate: OriginCertificate) => originCaApi.revoke(zoneId, certificate.id),
    onSuccess: () => {
      setRevoking(null);
      notify.success(t('oca_revoked'));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: originKey(zoneId) }),
  });

  const certificates = list.data?.certificates ?? [];
  const createButton = canWrite && list.data
    ? <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setItem(NEW_ITEM, false)}>{t('oca_create')}</Button> : null;
  const columns: TableColumn[] = [
    { header: t('crt_hosts') },
    { header: t('oca_keyType'), width: '9rem' },
    { header: t('crt_expires'), width: '9rem' },
    { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={<span className="inline-flex items-center gap-2"><ShieldCheckIcon size={16} aria-hidden />{t('oca_title')}</span>}
    description={t('oca_description')} actions={certificates.length > 0 ? createButton : null}>
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} /> : <DataTable
      label={t('oca_title')} columns={columns} loading={list.isPending} minWidth="36rem"
      empty={!list.isPending && certificates.length === 0 && <EmptyState compact icon={ShieldCheckIcon} title={t('oca_empty')}
        description={t('oca_emptyDescription')} action={createButton} />}>
      {certificates.map((certificate) => <Table.Row key={certificate.id}>
        <Table.Cell><Hosts hosts={certificate.hostnames} /></Table.Cell>
        <Table.Cell>{certificate.keyType ? t('oca_key_' + certificate.keyType, { defaultValue: certificate.keyType }) : '—'}</Table.Cell>
        <Table.Cell><Expiry pack={certificate} warnDays={RENEW_WARNING_DAYS} /></Table.Cell>
        <Table.Cell><RowActions actions={[
          canWrite && { label: t('oca_revoke'), icon: TrashIcon, danger: true, onSelect: () => { revoke.reset(); setRevoking(certificate); } },
        ]} /></Table.Cell>
      </Table.Row>)}
    </DataTable>}
    {item === NEW_ITEM && !issued && canWrite && list.data && <CreateDialog zoneId={zoneId} zoneName={list.data.zone.name}
      onClose={() => setItem(undefined)} onIssued={(result) => { setIssued(result); setItem(undefined); }} />}
    {issued && <IssuedDialog issued={issued} onClose={() => setIssued(null)} />}
    {revoking && <Confirm
      title={t('oca_revoke')}
      description={t('oca_revokePrompt', { hosts: revoking.hostnames.join('\n') })}
      action={t('oca_revokeAction')}
      busy={revoke.isPending}
      error={revoke.error}
      onClose={() => setRevoking(null)}
      onConfirm={() => revoke.mutate(revoking)}
    />}
  </Panel>;
}
