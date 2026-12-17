import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import {
  ArrowsClockwiseIcon, CaretDownIcon, CaretLeftIcon, CaretRightIcon, CheckCircleIcon, CircleIcon, GlobeHemisphereWestIcon, PencilSimpleIcon, PlusIcon,
  SpinnerGapIcon, TrashIcon, WarningCircleIcon,
} from '@phosphor-icons/react';
import {
  CreateCustomHostnameSchema, CUSTOM_HOSTNAME_CAS, CUSTOM_HOSTNAME_TLS_VERSIONS, customHostnamePhase, DCV_METHODS, fallbackOriginPending, FallbackOriginSchema,
  SNI_REQUEST_HOST, UpdateCustomHostnameSchema, planAllows,
  type CustomHostnameCa, type CustomHostnamePhase, type CustomHostnameTlsVersion, type DcvMethod, type PlanTier, type UpdateCustomHostnameInput,
} from '@flarehub/shared';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyNote, useCan } from '../../components/access';
import { DetailList, EmptyState, ListItem, PanelError, RowActions, SearchField, SkeletonBlock, SplitView } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { useDebounced } from '../../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton, Panel, Segmented } from '../../components/workbench-ui';
import { findZoneByCfId, queryClient, zonesQuery } from '../../lib/api';
import { customHostnameKeys, customHostnamesApi, type CustomHostname, type CustomHostnameList, type FallbackOrigin } from '../../lib/api-custom-hostnames';
import { useFormCheck } from '../../lib/form-check';
import { optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';

const route = getRouteApi('/_app/zones/$zoneId');
const WRITE = 'ssl:write' as const;
/** How often a pending hostname is checked again. */
const POLL_MS = 5000;

const PHASE_VARIANT: Record<CustomHostnamePhase, BadgeVariant> = { active: 'success', pending: 'warning', failed: 'error', other: 'neutral' };

function useZonePlan(zoneId: string): PlanTier | null {
  const zones = useQuery(zonesQuery);
  const plan = findZoneByCfId(zones.data?.zones, zoneId)?.planId;
  return plan === 'free' || plan === 'pro' || plan === 'business' || plan === 'enterprise' ? plan : null;
}

/** "Active", "Validating", "Issuing"… as one badge. */
function PhaseBadge({ hostname }: { hostname: CustomHostname }) {
  const { t } = useTranslation();
  const phase = customHostnamePhase(hostname);
  const status = hostname.ssl?.status ?? hostname.status;
  return <span title={status}><Badge appearance="dot" variant={PHASE_VARIANT[phase]}>
    {phase === 'active' ? t('saas_phase_active') : t('saas_ssl_' + status, { defaultValue: t('saas_phase_' + phase) })}
  </Badge></span>;
}

type StepState = 'done' | 'current' | 'failed' | 'todo';

/** Where the certificate is: ownership, validation, issuance, deployment. */
function Steps({ hostname }: { hostname: CustomHostname }) {
  const { t } = useTranslation();
  const phase = customHostnamePhase(hostname);
  const ssl = hostname.ssl?.status ?? '';
  const reached = ssl === 'active' ? 4 : ['pending_deployment', 'staging_deployment', 'holding_deployment'].includes(ssl) ? 3 : ssl === 'pending_issuance' ? 2 : 1;
  const failedAt = phase === 'failed' ? (ssl === 'issuance_timed_out' ? 2 : ssl === 'deployment_timed_out' ? 3 : 1) : 0;
  const ownership: StepState = hostname.status === 'active' ? 'done' : phase === 'failed' && hostname.verificationErrors.length ? 'failed' : 'current';
  const step = (index: number): StepState => failedAt === index ? 'failed' : reached > index ? 'done' : reached === index ? 'current' : 'todo';
  const items: Array<[string, StepState]> = [
    [t('saas_step_ownership'), ownership], [t('saas_step_validation'), step(1)], [t('saas_step_issuance'), step(2)], [t('saas_step_deployment'), step(3)],
  ];
  return <ol className="m-0 grid list-none grid-cols-2 gap-2 p-0 sm:grid-cols-4" aria-label={t('saas_progress')}>
    {items.map(([label, state]) => <li key={label} className={'flex items-center gap-2 rounded-lg px-3 py-2 text-sm ring ring-kumo-hairline '
      + (state === 'done' ? 'text-kumo-default' : state === 'failed' ? 'bg-kumo-danger-tint text-kumo-danger' : state === 'current' ? 'bg-kumo-warning-tint' : 'text-kumo-subtle')}>
      {state === 'done' ? <CheckCircleIcon size={16} weight="fill" className="shrink-0 text-kumo-success" aria-hidden />
        : state === 'failed' ? <WarningCircleIcon size={16} weight="fill" className="shrink-0" aria-hidden />
          : state === 'current' && phase === 'pending' ? <SpinnerGapIcon size={16} className="shrink-0 animate-spin text-kumo-warning" aria-hidden />
            : <CircleIcon size={16} className="shrink-0" aria-hidden />}
      <span className="min-w-0 truncate">{label}</span>
      <span className="sr-only">{t('saas_stepState_' + state)}</span>
    </li>)}
  </ol>;
}

/** One DNS record (or file) the customer publishes: what, where and the value, each copyable. */
function RecordRow({ kind, name, value, hint }: { kind: string; name: string; value: string; hint?: string }) {
  const { t } = useTranslation();
  return <div className="grid gap-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0 sm:grid-cols-[4.5rem_minmax(0,1fr)_minmax(0,1.4fr)] sm:items-start">
    <span><Badge variant="outline">{kind}</Badge></span>
    <div className="grid min-w-0 gap-1">
      <span className="text-xs text-kumo-subtle">{kind === 'HTTP' ? t('saas_recordUrl') : t('saas_recordName')}</span>
      <span className="flex min-w-0 items-center gap-1"><code className="min-w-0 flex-1 truncate font-mono text-xs" title={name}>{name}</code><CopyButton text={name} size="xs" /></span>
    </div>
    <div className="grid min-w-0 gap-1">
      <span className="text-xs text-kumo-subtle">{kind === 'HTTP' ? t('saas_recordBody') : t('saas_recordValue')}</span>
      <span className="flex min-w-0 items-center gap-1"><code className="min-w-0 flex-1 truncate font-mono text-xs" title={value}>{value}</code><CopyButton text={value} size="xs" /></span>
      {hint && <span className="text-xs text-kumo-subtle">{hint}</span>}
    </div>
  </div>;
}

/** Everything the customer has to publish, as plain text for an email or a ticket. */
function recordsText(hostname: CustomHostname, cnameTarget: string | null): string {
  const lines = [`# ${hostname.hostname}`];
  if (cnameTarget && hostname.status !== 'active') lines.push(`CNAME  ${hostname.hostname.replace(/^\*\./, '')}  ${cnameTarget}`);
  if (hostname.ownershipVerification) lines.push(`TXT    ${hostname.ownershipVerification.name}  ${hostname.ownershipVerification.value}`);
  for (const record of hostname.ssl?.validationRecords ?? []) {
    if (record.txtName && record.txtValue) lines.push(`TXT    ${record.txtName}  ${record.txtValue}`);
    if (record.httpUrl && record.httpBody) lines.push(`HTTP   ${record.httpUrl}  ${record.httpBody}`);
    if (record.emails.length) lines.push(`EMAIL  ${record.emails.join(', ')}`);
  }
  return lines.join('\n');
}

function RecordsPanel({ hostname, fallback }: { hostname: CustomHostname; fallback: FallbackOrigin | null }) {
  const { t } = useTranslation();
  const [http, setHttp] = useState(false);
  const records = hostname.ssl?.validationRecords ?? [];
  const cnameTarget = hostname.customOriginServer ?? fallback?.origin ?? null;
  const owner = hostname.ownershipVerification;
  const ownerHttp = hostname.ownershipVerificationHttp;
  if (hostname.status === 'active' && !records.length) return null;
  return <Panel title={t('saas_recordsTitle')} description={t('saas_recordsHint')}
    actions={<CopyButton text={recordsText(hostname, cnameTarget)} label={t('saas_copyAll')} />}>
    {hostname.status !== 'active' && <>
      {cnameTarget
        ? <RecordRow kind="CNAME" name={hostname.hostname.replace(/^\*\./, '')} value={cnameTarget} hint={t('saas_cnameHint')} />
        : <p className="m-0 border-b border-kumo-hairline px-4 py-3 text-sm text-kumo-subtle">{t('saas_cnameNoTarget')}</p>}
      {owner && !http && <RecordRow kind="TXT" name={owner.name} value={owner.value} hint={t('saas_ownershipHint')} />}
      {ownerHttp && http && <RecordRow kind="HTTP" name={ownerHttp.url} value={ownerHttp.body} hint={t('saas_ownershipHttpHint')} />}
      {owner && ownerHttp && <div className="border-b border-kumo-hairline px-4 py-2">
        <Button size="xs" variant="ghost" onClick={() => setHttp(!http)}>{http ? t('saas_ownershipUseTxt') : t('saas_ownershipUseHttp')}</Button>
      </div>}
    </>}
    {records.map((record, index) => <div key={index}>
      {record.txtName && record.txtValue && <RecordRow kind="TXT" name={record.txtName} value={record.txtValue} hint={t('saas_validationTxtHint')} />}
      {record.httpUrl && record.httpBody && <RecordRow kind="HTTP" name={record.httpUrl} value={record.httpBody} hint={t('saas_validationHttpHint')} />}
      {record.emails.length > 0 && <div className="border-b border-kumo-hairline px-4 py-3 text-sm last:border-b-0">
        <p className="m-0">{t('saas_validationEmailHint')}</p>
        <p className="m-0 mt-1 font-mono text-xs text-kumo-subtle">{record.emails.join(', ')}</p>
      </div>}
    </div>)}
  </Panel>;
}

// =======================================================================================
// Add or edit a hostname
// =======================================================================================

const lines = (text: string) => text.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);

/** `key=value` lines as an object; null when a line is not of that shape. */
function parseMetadata(text: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const line of text.split('\n').map((item) => item.trim()).filter(Boolean)) {
    const at = line.indexOf('=');
    if (at <= 0) return null;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

const flatMetadata = (metadata: Record<string, unknown>) => Object.values(metadata).every((value) => typeof value === 'string');
const metadataText = (metadata: Record<string, unknown>) => Object.entries(metadata).map(([key, value]) => `${key}=${String(value)}`).join('\n');

function ChoiceField({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium" aria-hidden>{label}</span>
    {children}
    <p className="m-0 text-sm text-kumo-subtle">{hint}</p>
  </div>;
}

function HostnameDialog({ zoneId, zoneName, enterprise, hostname, onClose, onSaved }: {
  zoneId: string;
  zoneName: string;
  enterprise: boolean;
  hostname?: CustomHostname;
  onClose: () => void;
  onSaved: (hostname: CustomHostname) => void;
}) {
  const { t } = useTranslation();
  const ssl = hostname?.ssl;
  const [name, setName] = useState(hostname?.hostname ?? '');
  const [method, setMethod] = useState<DcvMethod>(ssl?.method ?? 'txt');
  const [ca, setCa] = useState<CustomHostnameCa | ''>((CUSTOM_HOSTNAME_CAS as readonly string[]).includes(ssl?.certificateAuthority ?? '') ? ssl!.certificateAuthority as CustomHostnameCa : '');
  const [minTls, setMinTls] = useState<CustomHostnameTlsVersion | ''>(ssl?.minTlsVersion ?? '');
  const [origin, setOrigin] = useState(hostname?.customOriginServer ?? '');
  const [sni, setSni] = useState(hostname?.customOriginSni ?? '');
  const [ciphers, setCiphers] = useState((ssl?.ciphers ?? []).join('\n'));
  const editableMetadata = !hostname || flatMetadata(hostname.customMetadata);
  const [metadata, setMetadata] = useState(hostname && editableMetadata ? metadataText(hostname.customMetadata) : '');
  const [advanced, setAdvanced] = useState(Boolean(ssl?.ciphers.length || (hostname && Object.keys(hostname.customMetadata).length)));
  const parsedMetadata = parseMetadata(metadata);

  const sslValues = {
    method,
    ...(ca ? { certificateAuthority: ca } : {}),
    ...(minTls ? { minTlsVersion: minTls } : {}),
    ...(lines(ciphers).length ? { ciphers: lines(ciphers) } : {}),
  };
  const createValues = {
    hostname: name,
    ssl: sslValues,
    ...(origin.trim() ? { customOriginServer: origin } : {}),
    ...(sni.trim() ? { customOriginSni: sni } : {}),
    ...(parsedMetadata && Object.keys(parsedMetadata).length ? { customMetadata: parsedMetadata } : {}),
  };
  // An edit sends only what changed.
  const sslChanged = Boolean(hostname) && (method !== ssl?.method || (ca || null) !== (ssl?.certificateAuthority ?? null)
    || (minTls || null) !== (ssl?.minTlsVersion ?? null) || lines(ciphers).join(',') !== (ssl?.ciphers ?? []).join(','));
  const editValues: UpdateCustomHostnameInput = {
    ...(sslChanged ? { ssl: sslValues } : {}),
    ...(origin.trim() !== (hostname?.customOriginServer ?? '') ? { customOriginServer: origin.trim() || null } : {}),
    ...(sni.trim() !== (hostname?.customOriginSni ?? '') ? { customOriginSni: sni.trim() || null } : {}),
    ...(editableMetadata && parsedMetadata && metadata.trim() !== metadataText(hostname?.customMetadata ?? {}) ? { customMetadata: parsedMetadata } : {}),
  };

  const save = useMutation({
    mutationFn: async () => hostname
      ? (await customHostnamesApi.update(zoneId, hostname.id, editValues)).hostname
      : (await customHostnamesApi.create(zoneId, createValues)).hostname,
    onSuccess: async (saved) => {
      queryClient.setQueryData(customHostnameKeys.detail(zoneId, saved.id), { hostname: saved });
      notify.success(hostname ? t('saved') : t('saas_added', { name: saved.hostname }), hostname ? saved.hostname : t('saas_addedHint'));
      onSaved(saved);
      await queryClient.invalidateQueries({ queryKey: customHostnameKeys.all(zoneId) });
    },
  });
  const createCheck = useFormCheck(CreateCustomHostnameSchema, createValues, hostname ? undefined : save.error, { fields: ['hostname', 'ssl', 'customOriginServer', 'customOriginSni', 'customMetadata'] });
  const editCheck = useFormCheck(UpdateCustomHostnameSchema, editValues, hostname ? save.error : undefined, { fields: ['ssl', 'customOriginServer', 'customOriginSni', 'customMetadata'] });
  const check = hostname ? editCheck : createCheck;
  const dirty = hostname ? Object.keys(editValues).length > 0 : Boolean(name.trim() || origin.trim());
  const metadataError = parsedMetadata === null ? t('saas_metadataLines') : check.error('customMetadata');

  function submit(event: { preventDefault: () => void }) {
    if (parsedMetadata === null) { event.preventDefault(); return; }
    if (hostname && !Object.keys(editValues).length) { event.preventDefault(); onClose(); return; }
    check.submit(() => save.mutate())(event);
  }

  return <Modal title={hostname ? t('saas_editTitle', { name: hostname.hostname }) : t('saas_addTitle')} description={hostname ? undefined : t('saas_addHint', { zone: zoneName })}
    onClose={onClose} busy={save.isPending} dirty={dirty} size="lg">
    <form className="grid gap-4" noValidate onSubmit={submit}>
      {!hostname && <Input label={t('saas_hostname')} value={name} autoFocus autoComplete="off" spellCheck={false} placeholder="app.customer.com"
        description={t('saas_hostnameHint')} onChange={(event) => setName(event.target.value)} {...check.field('hostname')} />}
      <ChoiceField label={t('saas_method')} hint={t('saas_methodHint_' + method)}>
        <Segmented label={t('saas_method')} size="base" fullWidth value={method} onChange={setMethod}
          options={DCV_METHODS.map((value) => ({ value, label: t('saas_method_' + value) }))} />
      </ChoiceField>
      {hostname && method !== ssl?.method && <Banner size="sm" variant="alert" description={t('saas_methodChangeHint')} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('saas_ca')} value={ca} onChange={(value) => setCa(value as CustomHostnameCa | '')} description={t('saas_caHint')}
          options={[{ value: '', label: t('saas_caDefault') }, ...CUSTOM_HOSTNAME_CAS.map((value) => ({ value, label: t('crt_ca_' + value, { defaultValue: value }) }))]} />
        <Select label={t('saas_minTls')} value={minTls} onChange={(value) => setMinTls(value as CustomHostnameTlsVersion | '')} description={t('saas_minTlsHint')}
          options={[{ value: '', label: t('saas_minTlsDefault') }, ...CUSTOM_HOSTNAME_TLS_VERSIONS.map((value) => ({ value, label: `TLS ${value}` }))]} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('saas_origin')} value={origin} autoComplete="off" spellCheck={false} placeholder={`eu-origin.${zoneName}`}
          description={t('saas_originHint', { zone: zoneName })} onChange={(event) => setOrigin(event.target.value)} {...check.field('customOriginServer')} />
        <Input label={t('saas_sni')} value={sni} autoComplete="off" spellCheck={false} placeholder={SNI_REQUEST_HOST}
          description={t('saas_sniHint', { value: SNI_REQUEST_HOST })} onChange={(event) => setSni(event.target.value)} {...check.field('customOriginSni')} />
      </div>
      <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          {t('saas_advanced')}
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-4 pt-3">
          <InputArea label={t('saas_ciphers')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={ciphers}
            placeholder={'ECDHE-ECDSA-AES128-GCM-SHA256\nECDHE-RSA-AES128-GCM-SHA256'} description={t('saas_ciphersHint')}
            onChange={(event) => setCiphers(event.target.value)} error={check.error('ssl.ciphers')} />
          {editableMetadata
            ? <InputArea label={t('saas_metadata')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={metadata} disabled={!enterprise}
              placeholder={'customer_id=acme-1042\ntier=pro'} description={enterprise ? t('saas_metadataHint') : t('saas_metadataEnterprise')}
              onChange={(event) => setMetadata(event.target.value)} error={metadataError} />
            : <p className="m-0 text-sm text-kumo-subtle">{t('saas_metadataNested')}</p>}
        </Collapsible.Panel>
      </Collapsible.Root>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={hostname ? t('save') : t('saas_add')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// One hostname
// =======================================================================================

const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour12: false });

function HostnameDetail({ zoneId, initial, fallback, canWrite, onEdit, onDelete }: {
  zoneId: string;
  initial: CustomHostname;
  fallback: FallbackOrigin | null;
  canWrite: boolean;
  onEdit: (hostname: CustomHostname) => void;
  onDelete: (hostname: CustomHostname) => void;
}) {
  const { t } = useTranslation();
  const key = customHostnameKeys.detail(zoneId, initial.id);
  // While the hostname is pending, its detail is read again every few seconds, so the certificate can be followed
  // until it is issued.
  const detail = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => customHostnamesApi.get(zoneId, initial.id, signal),
    initialData: { hostname: initial },
    initialDataUpdatedAt: 0,
    refetchInterval: (query) => (customHostnamePhase(query.state.data?.hostname ?? initial) === 'pending' ? POLL_MS : false),
  });
  const hostname = detail.data.hostname;
  const phase = customHostnamePhase(hostname);
  const previous = useRef(phase);
  useEffect(() => {
    if (previous.current === 'pending' && phase !== 'pending') {
      if (phase === 'active') notify.success(t('saas_issued', { name: hostname.hostname }), t('saas_issuedHint'));
      else if (phase === 'failed') notify.error(t('saas_failedToast', { name: hostname.hostname }));
      void queryClient.invalidateQueries({ queryKey: customHostnameKeys.all(zoneId), predicate: (query) => query.queryKey[3] === 'list' });
    }
    previous.current = phase;
  }, [phase, hostname.hostname, zoneId, t]);

  const revalidate = useMutation(optimistic(key, (data: { hostname: CustomHostname }) => ({
    hostname: { ...data.hostname, verificationErrors: [], ssl: data.hostname.ssl ? { ...data.hostname.ssl, status: 'pending_validation', validationErrors: [] } : null },
  }), {
    mutationFn: () => customHostnamesApi.revalidate(zoneId, hostname.id),
    onSuccess: (result) => {
      queryClient.setQueryData(key, result);
      notify.success(t('saas_revalidated', { name: hostname.hostname }), t('saas_revalidatedHint'));
    },
  }));
  const errors = [...hostname.verificationErrors, ...(hostname.ssl?.validationErrors ?? [])];
  const ssl = hostname.ssl;
  const metadata = Object.entries(hostname.customMetadata);

  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate font-mono">{hostname.hostname}</span><PhaseBadge hostname={hostname} /></span>}
      description={t('saas_phaseHint_' + phase)}
      actions={<>
        {canWrite && phase !== 'active' && <Button size="sm" variant={phase === 'failed' ? 'primary' : 'secondary'} icon={ArrowsClockwiseIcon}
          loading={revalidate.isPending} onClick={() => revalidate.mutate()}>{t('saas_revalidate')}</Button>}
        {canWrite && <RowActions actions={[
          { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => onEdit(hostname) },
          { label: t('saas_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => onDelete(hostname) },
        ]} />}
      </>}>
      <div className="grid gap-3 p-4">
        <Steps hostname={hostname} />
        {phase === 'pending' && <p className="m-0 flex items-center gap-2 text-xs text-kumo-subtle" aria-live="polite">
          <span className="size-2 animate-pulse rounded-full bg-kumo-warning" aria-hidden />
          {t('saas_polling', { seconds: POLL_MS / 1000, time: clock(detail.dataUpdatedAt || Date.now()) })}
        </p>}
        {errors.length > 0 && <Banner variant="error" size="sm" title={t('saas_errorsTitle')} description={<ul className="m-0 grid gap-1 ps-4">
          {errors.map((message) => <li key={message}>{message}</li>)}
        </ul>} />}
        {detail.isError && <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />}
      </div>
      <div className="border-t border-kumo-hairline px-4 py-3">
        <DetailList items={[
          [t('saas_method'), ssl?.method ? t('saas_method_' + ssl.method) : '—'],
          [t('saas_ca'), ssl?.certificateAuthority ? t('crt_ca_' + ssl.certificateAuthority, { defaultValue: ssl.certificateAuthority }) : t('saas_caDefault')],
          Boolean(ssl?.issuer) && [t('saas_issuer'), ssl?.issuer],
          Boolean(ssl?.expiresOn) && [t('crt_expires'), <IsoDate value={ssl?.expiresOn} />],
          [t('saas_minTls'), ssl?.minTlsVersion ? `TLS ${ssl.minTlsVersion}` : t('saas_minTlsDefault')],
          Boolean(ssl?.ciphers.length) && [t('saas_ciphers'), <span className="font-mono text-xs">{ssl?.ciphers.join(', ')}</span>],
          [t('saas_origin'), hostname.customOriginServer
            ? <span className="font-mono text-xs">{hostname.customOriginServer}</span>
            : <span className="text-kumo-subtle">{fallback ? t('saas_originFallback', { origin: fallback.origin }) : t('saas_originNone')}</span>],
          Boolean(hostname.customOriginSni) && [t('saas_sni'), <span className="font-mono text-xs">{hostname.customOriginSni}</span>],
          metadata.length > 0 && [t('saas_metadata'), <span className="flex flex-wrap gap-1">
            {metadata.map(([name, value]) => <code key={name} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{name}={typeof value === 'string' ? value : JSON.stringify(value)}</code>)}
          </span>],
          [t('saas_created'), <IsoDate value={hostname.createdAt} />],
        ]} />
      </div>
    </Panel>
    <RecordsPanel hostname={hostname} fallback={fallback} />
  </>;
}

// =======================================================================================
// Fallback origin
// =======================================================================================

function FallbackOriginPanel({ zoneId, zoneName, canWrite }: { zoneId: string; zoneName: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const key = customHostnameKeys.fallback(zoneId);
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => customHostnamesApi.fallback(zoneId, signal),
    refetchInterval: (q) => (q.state.data?.fallbackOrigin && fallbackOriginPending(q.state.data.fallbackOrigin) ? POLL_MS : false),
  });
  const [editing, setEditing] = useState(false);
  const [origin, setOrigin] = useState('');
  const save = useMutation({
    mutationFn: () => customHostnamesApi.setFallback(zoneId, origin),
    onSuccess: (result) => {
      queryClient.setQueryData(key, result);
      setEditing(false);
      notify.success(t('saas_fallbackSaved', { origin: result.fallbackOrigin.origin }));
    },
  });
  const check = useFormCheck(FallbackOriginSchema, { origin }, save.error);
  const current = query.data?.fallbackOrigin ?? null;

  const remove = (value: FallbackOrigin) => deleteWithUndo<{ fallbackOrigin: FallbackOrigin | null }>({
    queryKey: key,
    hide: () => ({ fallbackOrigin: null }),
    message: t('saas_fallbackRemoved', { origin: value.origin }),
    commit: () => customHostnamesApi.removeFallback(zoneId),
  });

  const form = <form className="flex flex-wrap items-start gap-2" noValidate onSubmit={check.submit(() => save.mutate())}>
    <Input size="sm" className="w-72" aria-label={t('saas_fallback')} value={origin} autoFocus autoComplete="off" spellCheck={false}
      placeholder={`saas.${zoneName}`} onChange={(event) => setOrigin(event.target.value)} {...check.field('origin')} />
    <Button size="sm" variant="primary" type="submit" loading={save.isPending}>{t('save')}</Button>
    {current && <Button size="sm" onClick={() => { setEditing(false); save.reset(); }}>{t('cancel')}</Button>}
    {save.isError && !check.shownAt('origin') && <div className="basis-full"><ErrorNotice error={save.error} /></div>}
  </form>;

  return <Panel title={t('saas_fallback')} description={t('saas_fallbackHint')}>
    {query.isPending ? <div className="p-4"><SkeletonBlock className="h-9 w-80 rounded-lg" /></div>
      : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
        : <div className="grid gap-2 p-4">
          {current && !editing && <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-lg bg-kumo-tint px-3 py-1.5 font-mono text-sm">{current.origin}</code>
            <Badge appearance="dot" variant={current.status === 'active' ? 'success' : fallbackOriginPending(current) ? 'warning' : 'error'}>
              {t('saas_fallback_' + current.status, { defaultValue: current.status })}
            </Badge>
            {canWrite && <span className="ms-auto flex gap-1">
              <Button size="sm" icon={PencilSimpleIcon} onClick={() => { setOrigin(current.origin); save.reset(); setEditing(true); }}>{t('edit')}</Button>
              <Button size="sm" variant="ghost" icon={TrashIcon} onClick={() => remove(current)}>{t('remove')}</Button>
            </span>}
          </div>}
          {current && current.errors.length > 0 && <Banner variant="error" size="sm" description={current.errors.join(' ')} />}
          {!current && !editing && <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-kumo-subtle">{t('saas_fallbackNone')}</span>
            {canWrite && <Button size="sm" icon={PlusIcon} onClick={() => { setOrigin(''); save.reset(); setEditing(true); }}>{t('saas_fallbackSet')}</Button>}
          </div>}
          {editing && canWrite && form}
        </div>}
  </Panel>;
}

// =======================================================================================
// The section
// =======================================================================================

type Dialog = { kind: 'add' } | { kind: 'edit'; hostname: CustomHostname };

/** Cloudflare for SaaS: the zone's custom hostnames (`item` = the selected one) and their fallback origin. */
export function CustomHostnamesPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan(WRITE);
  const search = route.useSearch();
  const navigate = useNavigate();
  const plan = useZonePlan(zoneId);
  const zones = useQuery(zonesQuery);
  const zoneName = findZoneByCfId(zones.data?.zones, zoneId)?.name ?? '';
  const [input, setInput] = useState('');
  const q = useDebounced(input.trim().toLowerCase());
  // The page belongs to a search: a new search starts on page 1.
  const [paging, setPaging] = useState({ q: '', page: 1 });
  const page = paging.q === q ? paging.page : 1;
  const setPage = (next: number) => setPaging({ q, page: next });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const listKey = customHostnameKeys.list(zoneId, q, page);
  const list = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => customHostnamesApi.list(zoneId, { q, page }, signal),
    placeholderData: keepPreviousData,
  });
  const fallback = useQuery({ queryKey: customHostnameKeys.fallback(zoneId), queryFn: ({ signal }) => customHostnamesApi.fallback(zoneId, signal) });
  const data = list.data;
  const hostnames = data?.available ? data.hostnames : [];
  const selected = hostnames.find((item) => item.id === search.item) ?? hostnames[0];
  const select = (id: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, view: 'saas', item: id }), replace: true,
  });

  const remove = (hostname: CustomHostname) => {
    select(hostnames.find((item) => item.id !== hostname.id)?.id);
    deleteWithUndo<CustomHostnameList>({
      queryKey: listKey,
      hide: (cached) => (cached.available ? { ...cached, total: cached.total - 1, hostnames: cached.hostnames.filter((item) => item.id !== hostname.id) } : cached),
      message: t('ux_deleted', { name: hostname.hostname }),
      commit: () => customHostnamesApi.remove(zoneId, hostname.id),
    });
  };

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-80 rounded-xl" />}><SkeletonBlock className="h-24 rounded-xl" /><SkeletonBlock className="h-64 rounded-xl" /></SplitView>;
  }
  if (list.isError) return <Panel title={t('saas_title')}><PanelError error={list.error} retry={() => void list.refetch()} /></Panel>;
  if (data && !data.available) {
    return <Panel title={t('saas_title')}>
      <EmptyState icon={GlobeHemisphereWestIcon} title={t('saas_unavailable')} description={<>
        {t('saas_unavailableHint')}
        <span className="mt-2 block font-mono text-xs">{data.reason}</span>
      </>} />
    </Panel>;
  }

  const addButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('saas_add')}</Button>;
  const total = data?.available ? data.total : 0;
  const totalPages = data?.available ? data.totalPages : 1;
  const quota = data?.available ? data.quota : null;

  return <div className="grid gap-4">
    <FallbackOriginPanel zoneId={zoneId} zoneName={zoneName} canWrite={canWrite} />
    {!hostnames.length && !q && page === 1
      ? <Panel title={t('saas_title')} description={t('saas_description')}>
        <EmptyState icon={GlobeHemisphereWestIcon} title={t('saas_none')} description={t('saas_noneHint')} action={addButton} />
        <ReadOnlyNote needs={WRITE} className="px-4 pb-4" />
      </Panel>
      : <SplitView listWidth="20rem" list={<div className="panel overflow-clip">
        <div className="grid gap-2 border-b border-kumo-hairline p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">{t('saas_title')}</span>
            {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('saas_add')}</Button>}
          </div>
          <SearchField value={input} onChange={setInput} placeholder={t('saas_search')} className="w-full" />
        </div>
        {hostnames.length
          ? <div className={'fh-list max-h-[calc(100dvh-20rem)] overflow-y-auto ' + (list.isPlaceholderData ? 'opacity-60' : '')}>
            {hostnames.map((item) => <ListItem key={item.id} selected={item.id === selected?.id} onSelect={() => select(item.id)}
              title={<span className="font-mono">{item.hostname}</span>}
              meta={<span className="truncate">{item.customOriginServer ?? t('saas_viaFallback')}</span>}
              trailing={<PhaseBadge hostname={item} />} />)}
          </div>
          : <EmptyState compact title={t('saas_noMatch')} action={<Button size="sm" onClick={() => setInput('')}>{t('saas_clearSearch')}</Button>} />}
        <div className="flex items-center justify-between gap-2 border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">
          <span>{t('saas_count', { count: total })}{quota ? ` · ${t('saas_quota', { used: quota.used, allocated: quota.allocated })}` : ''}</span>
          {totalPages > 1 && <span className="flex items-center gap-1">
            <Button size="xs" shape="square" variant="ghost" icon={CaretLeftIcon} aria-label={t('saas_prevPage')} disabled={page <= 1} onClick={() => setPage(page - 1)} />
            <span>{t('saas_page', { page, pages: totalPages })}</span>
            <Button size="xs" shape="square" variant="ghost" icon={CaretRightIcon} aria-label={t('saas_nextPage')} disabled={page >= totalPages} onClick={() => setPage(page + 1)} />
          </span>}
        </div>
      </div>}>
        {selected
          ? <HostnameDetail key={selected.id} zoneId={zoneId} initial={selected} fallback={fallback.data?.fallbackOrigin ?? null} canWrite={canWrite}
            onEdit={(hostname) => setDialog({ kind: 'edit', hostname })} onDelete={remove} />
          : <SkeletonBlock className="h-64 rounded-xl" />}
        <ReadOnlyNote needs={WRITE} className="px-1" />
      </SplitView>}
    {dialog && canWrite && <HostnameDialog zoneId={zoneId} zoneName={zoneName} enterprise={plan ? planAllows(plan, 'enterprise') : false}
      hostname={dialog.kind === 'edit' ? dialog.hostname : undefined} onClose={() => setDialog(null)}
      onSaved={(saved) => { setDialog(null); if (dialog.kind === 'add') { setInput(''); setPage(1); select(saved.id); } }} />}
  </div>;
}
