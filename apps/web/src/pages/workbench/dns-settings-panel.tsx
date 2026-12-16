import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowCounterClockwiseIcon, FloppyDiskIcon, SealCheckIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { PanelError, SkeletonRows } from '../../components/layout';
import { Confirm, ErrorNotice, Loading, Select } from '../../components/ui';
import { UnsavedChangesGuard } from '../../components/unsaved';
import { CopyButton, Panel, SettingRow, SuccessNote } from '../../components/workbench-ui';
import {
  ApiError, dnsSettingsApi, dnssecApi, hasCapability, queryClient,
  type DnsSettings, type DnsSettingsPatch, type DnsSettingsView as DnsSettingsData, type DnssecPatch, type NameserverType, type SoaRecord,
} from '../../lib/api';
import { notify } from '../../lib/toast';
import { usePrincipal } from '../auth';
import { CustomNameserversDialog, TransfersPanel, settingsKey } from './dns-servers';

const dnssecKey = (zoneId: string) => ['zone', zoneId, 'dnssec'] as const;

function errorText(error: unknown) {
  return error instanceof ApiError ? error.detail ?? undefined : undefined;
}

/** Saves a patch, writes the answer into the cache and says what happened. */
function useSettingsMutation(zoneId: string, onDone?: () => void) {
  const { t } = useTranslation();
  return useMutation({
    mutationFn: ({ patch, confirmed }: { patch: DnsSettingsPatch; confirmed?: boolean }) => dnsSettingsApi.update(zoneId, patch, confirmed),
    onSuccess: (result) => {
      queryClient.setQueryData<DnsSettingsData>(settingsKey(zoneId), (data) => data && { ...data, settings: result.settings });
      notify.success(t(result.changed ? 'dset_saved' : 'dset_noChange'));
      onDone?.();
    },
    onError: (error) => notify.error(t('dset_failed'), errorText(error)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: settingsKey(zoneId) }),
  });
}

// =======================================================================================
// Resolution: CNAME flattening, multi-provider, secondary overrides
// =======================================================================================

function ResolutionPanel({ zoneId, data, canWrite }: { zoneId: string; data: DnsSettingsData; canWrite: boolean }) {
  const { t } = useTranslation();
  const save = useSettingsMutation(zoneId);
  const settings = data.settings;
  const paid = data.zone.plan !== 'free';
  const pending = save.isPending ? save.variables?.patch : undefined;
  const value = <K extends 'flattenAllCnames' | 'multiProvider' | 'secondaryOverrides'>(key: K) => pending?.[key] ?? settings[key];
  const toggle = (key: 'flattenAllCnames' | 'multiProvider' | 'secondaryOverrides') => (checked: boolean) => save.mutate({ patch: { [key]: checked } });
  const flatten = value('flattenAllCnames');

  return <Panel title={t('dset_resolution')} description={t('dset_resolutionDescription')}>
    <SettingRow label={t('dset_flatten')} description={!paid && !flatten ? t('dset_flattenPlan') : t(flatten ? 'dset_flattenOn' : 'dset_flattenOff')}>
      {!paid && <Badge variant="neutral">{t('pro')}+</Badge>}
      <Switch aria-label={t('dset_flatten')} checked={flatten} disabled={!canWrite || save.isPending || (!paid && !flatten)}
        onCheckedChange={toggle('flattenAllCnames')} />
    </SettingRow>
    <SettingRow label={t('dset_multiProvider')} description={t('dset_multiProviderHelp')}>
      <Switch aria-label={t('dset_multiProvider')} checked={value('multiProvider')} disabled={!canWrite || save.isPending}
        onCheckedChange={toggle('multiProvider')} />
    </SettingRow>
    {data.zone.type === 'secondary' && <SettingRow label={t('dset_secondaryOverrides')} description={t('dset_secondaryOverridesHelp')}>
      <Switch aria-label={t('dset_secondaryOverrides')} checked={value('secondaryOverrides')} disabled={!canWrite || save.isPending}
        onCheckedChange={toggle('secondaryOverrides')} />
    </SettingRow>}
  </Panel>;
}

// =======================================================================================
// Nameservers: which ones serve the zone, and their TTL
// =======================================================================================

type NsChoice = { value: string; type: NameserverType; nsSet?: number; label: string; names: string[] };

function choiceValue(type: string, nsSet: number | null | undefined) {
  return type === 'custom.account' ? `${type}:${nsSet ?? 1}` : type;
}

function NameserversPanel({ zoneId, data, canWrite }: { zoneId: string; data: DnsSettingsData; canWrite: boolean }) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<NsChoice | null>(null);
  const save = useSettingsMutation(zoneId, () => setTarget(null));
  const ttl = useSettingsMutation(zoneId);
  const settings = data.settings;
  const plan = data.zone.plan;
  const enterprise = plan === 'enterprise';
  const [ttlDraft, setTtlDraft] = useState<string | null>(null);
  const [managing, setManaging] = useState(false);

  const sets = new Map<number, string[]>();
  for (const ns of data.customNameservers ?? []) sets.set(ns.set, [...(sets.get(ns.set) ?? []), ns.name]);
  const choices: NsChoice[] = [
    { value: 'cloudflare.standard', type: 'cloudflare.standard', label: t('dset_ns_standard'), names: [] },
    ...(enterprise ? [{ value: 'cloudflare.advanced', type: 'cloudflare.advanced' as const, label: t('dset_ns_advanced'), names: [] }] : []),
    ...[...sets].sort(([a], [b]) => a - b).map(([set, names]) => ({
      value: choiceValue('custom.account', set), type: 'custom.account' as const, nsSet: set, label: t('dset_ns_account', { set }), names,
    })),
    ...(data.vanityNameServers.length ? [{ value: 'custom.zone', type: 'custom.zone' as const, label: t('dset_ns_zone'), names: data.vanityNameServers }] : []),
  ];
  const current = choiceValue(settings.nameservers.type, settings.nameservers.nsSet);
  if (!choices.some((choice) => choice.value === current)) {
    choices.push({ value: current, type: settings.nameservers.type as NameserverType, label: t('dset_ns_unknown', { type: settings.nameservers.type }), names: [] });
  }
  const options = choices.map((choice) => ({ value: choice.value, label: choice.names.length ? `${choice.label} — ${choice.names.join(', ')}` : choice.label }));

  const ttlText = ttlDraft ?? String(settings.nsTtl);
  const ttlNumber = Number(ttlText);
  const ttlInvalid = !/^\d+$/.test(ttlText.trim()) || ttlNumber < 30 || ttlNumber > 86400;
  const ttlDirty = ttlDraft !== null && ttlNumber !== settings.nsTtl;

  return <Panel title={t('dset_nameservers')} description={t('dset_nameserversDescription')}>
    <div className="grid gap-2 border-b border-kumo-hairline p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">{t('dset_assigned')}</div>
          <div className="text-xs text-kumo-subtle">{t('dset_assignedHelp')}</div>
        </div>
        {data.nameServers.length > 0 && <CopyButton text={data.nameServers.join('\n')} />}
      </div>
      {data.nameServers.length
        ? <ul className="m-0 grid list-none gap-1 p-0">{data.nameServers.map((name) => <li key={name} className="fh-mono text-sm">{name}</li>)}</ul>
        : <p className="m-0 text-xs text-kumo-subtle">{t('dset_assignedNone')}</p>}
    </div>
    <div className="grid gap-2 border-b border-kumo-hairline p-4">
      <Select label={t('dset_nsType')} value={current} options={options} disabled={!canWrite || save.isPending || choices.length < 2}
        description={t('dset_nsTypeHelp')}
        onChange={(value) => {
          const choice = choices.find((item) => item.value === value);
          if (choice && value !== current) { save.reset(); setTarget(choice); }
        }} />
      {!enterprise && <p className="m-0 text-xs text-kumo-subtle">{t('dset_nsPlanHint')}</p>}
      {data.customNameservers === null && <p className="m-0 text-xs text-kumo-subtle">{t('dset_nsAccountUnreadable')}</p>}
    </div>
    {data.customNameservers !== null && <SettingRow label={t('dcns_title')} description={t('dcns_rowHelp')}>
      <span className="text-sm tabular-nums text-kumo-subtle">{t('dcns_count', { count: data.customNameservers.length })}</span>
      <Button size="sm" onClick={() => setManaging(true)}>{t(data.canManageNameservers ? 'dcns_manage' : 'dcns_view')}</Button>
    </SettingRow>}
    <form onSubmit={(event: FormEvent) => {
      event.preventDefault();
      if (ttlDirty && !ttlInvalid) ttl.mutate({ patch: { nsTtl: ttlNumber } }, { onSuccess: () => setTtlDraft(null) });
    }}>
      <SettingRow label={t('dset_nsTtl')} description={enterprise ? t('dset_nsTtlHelp') : t('dset_nsTtlPlan')}
        warning={ttlDraft !== null && ttlInvalid ? t('dset_range', { min: 30, max: '86,400' }) : undefined}>
        {!enterprise && <Badge variant="neutral">{t('enterprise')}</Badge>}
        <div className="w-32">
          <Input aria-label={t('dset_nsTtl')} type="number" inputMode="numeric" size="sm" min={30} max={86400} value={ttlText}
            disabled={!canWrite || !enterprise || ttl.isPending} onChange={(event) => setTtlDraft(event.target.value)} />
        </div>
        {canWrite && enterprise && <Button type="submit" size="sm" variant="primary" icon={FloppyDiskIcon} loading={ttl.isPending}
          disabled={!ttlDirty || ttlInvalid}>{t('save')}</Button>}
      </SettingRow>
    </form>
    <UnsavedChangesGuard dirty={ttlDirty} busy={ttl.isPending} />
    {managing && <CustomNameserversDialog zoneId={zoneId} data={data} onClose={() => setManaging(false)} />}
    {target && <Confirm variant="destructive" title={t('dset_switchTitle')}
      description={t('dset_switchPrompt', { target: target.names.length ? `${target.label} (${target.names.join(', ')})` : target.label })}
      action={t('dset_switch')} busy={save.isPending} error={save.error} onClose={() => setTarget(null)}
      onConfirm={() => save.mutate({ patch: { nameservers: { type: target.type, ...(target.nsSet ? { nsSet: target.nsSet } : {}) } }, confirmed: true })} />}
  </Panel>;
}

// =======================================================================================
// SOA record
// =======================================================================================

type SoaNumberField = 'refresh' | 'retry' | 'expire' | 'minTtl' | 'ttl';
const SOA_NUMBERS: Array<{ key: SoaNumberField; label: string; help: string; min: number; max: number }> = [
  { key: 'refresh', label: 'dset_refresh', help: 'dset_refreshHelp', min: 600, max: 86400 },
  { key: 'retry', label: 'dset_retry', help: 'dset_retryHelp', min: 600, max: 86400 },
  { key: 'expire', label: 'dset_expire', help: 'dset_expireHelp', min: 86400, max: 2419200 },
  { key: 'minTtl', label: 'dset_minTtl', help: 'dset_minTtlHelp', min: 60, max: 86400 },
  { key: 'ttl', label: 'dset_soaTtl', help: 'dset_soaTtlHelp', min: 300, max: 86400 },
];
const DNS_NAME = /^(?=.{1,253}\.?$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{1,63}\.?$/i;

type SoaDraft = Record<keyof SoaRecord, string>;
const draftOf = (soa: SoaRecord): SoaDraft => ({
  mname: soa.mname ?? '', rname: soa.rname ?? '',
  refresh: String(soa.refresh ?? ''), retry: String(soa.retry ?? ''), expire: String(soa.expire ?? ''), minTtl: String(soa.minTtl ?? ''), ttl: String(soa.ttl ?? ''),
});

function soaErrors(draft: SoaDraft, t: TFunction) {
  const errors: Partial<Record<keyof SoaRecord, string>> = {};
  if (draft.mname.trim() && !DNS_NAME.test(draft.mname.trim())) errors.mname = t('dset_invalidName');
  if (!DNS_NAME.test(draft.rname.trim())) errors.rname = t('dset_invalidName');
  for (const field of SOA_NUMBERS) {
    const text = draft[field.key].trim();
    const value = Number(text);
    if (!/^\d+$/.test(text) || value < field.min || value > field.max) {
      errors[field.key] = t('dset_range', { min: field.min.toLocaleString('en-US'), max: field.max.toLocaleString('en-US') });
    }
  }
  return errors;
}

function SoaPanel({ zoneId, settings, enterprise, canWrite }: { zoneId: string; settings: DnsSettings; enterprise: boolean; canWrite: boolean }) {
  const { t } = useTranslation();
  const saved = draftOf(settings.soa);
  const [draft, setDraft] = useState<SoaDraft | null>(null);
  const [attempted, setAttempted] = useState(false);
  const save = useSettingsMutation(zoneId, () => { setDraft(null); setAttempted(false); });
  const editable = canWrite && enterprise;
  const current = draft ?? saved;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(saved);
  const errors = soaErrors(current, t);
  const shown = (key: keyof SoaRecord) => (attempted || (draft && draft[key] !== saved[key]) ? errors[key] : undefined);
  const set = (key: keyof SoaRecord) => (event: { target: { value: string } }) => setDraft({ ...current, [key]: event.target.value });

  function submit(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (!dirty || Object.keys(errors).length) return;
    save.mutate({
      patch: {
        soa: {
          mname: current.mname.trim() ? current.mname.trim().toLowerCase() : null,
          rname: current.rname.trim().toLowerCase(),
          ...Object.fromEntries(SOA_NUMBERS.map((field) => [field.key, Number(current[field.key])])),
        },
      },
    });
  }

  return <Panel title={t('dset_soa')} description={t('dset_soaDescription')}>
    {!enterprise && <div className="border-b border-kumo-hairline p-4"><Banner size="sm" description={t('dset_soaPlan')} /></div>}
    <form onSubmit={submit} noValidate>
      <fieldset disabled={!editable || save.isPending} className="contents">
        <div className="grid gap-4 border-b border-kumo-hairline px-4 py-3.5">
          <Input label={t('dset_mname')} value={current.mname} placeholder={t('dset_mnameDefault')} spellCheck={false} autoComplete="off"
            className="fh-mono" description={t('dset_mnameHelp')} error={shown('mname')} onChange={set('mname')} />
          <Input label={t('dset_rname')} value={current.rname} spellCheck={false} autoComplete="off" className="fh-mono"
            description={t('dset_rnameHelp')} error={shown('rname')} onChange={set('rname')} />
        </div>
        {SOA_NUMBERS.map((field) => <SettingRow key={field.key} label={t(field.label)} description={t(field.help)} warning={shown(field.key)}>
          <div className="w-32">
            <Input aria-label={t(field.label)} size="sm" type="number" inputMode="numeric" min={field.min} max={field.max}
              value={current[field.key]} onChange={set(field.key)} />
          </div>
        </SettingRow>)}
      </fieldset>
      {editable && <div className="flex justify-end gap-2 border-t border-kumo-hairline px-4 py-3">
        <Button type="button" icon={ArrowCounterClockwiseIcon} disabled={!draft || save.isPending} onClick={() => { setDraft(null); setAttempted(false); }}>
          {t('dset_reset')}</Button>
        <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty}>{t('save')}</Button>
      </div>}
    </form>
    <UnsavedChangesGuard dirty={dirty} busy={save.isPending} />
  </Panel>;
}

// =======================================================================================
// DNSSEC
// =======================================================================================

const dnssecVariants: Record<string, BadgeVariant> = {
  active: 'success', pending: 'warning', 'pending-disabled': 'warning', disabled: 'neutral', error: 'error',
};

export function DnssecPanel({ zoneId, secondary }: { zoneId: string; secondary: boolean }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'dns:write');
  const [confirming, setConfirming] = useState<'active' | 'disabled' | null>(null);
  const [notice, setNotice] = useState('');
  const dnssec = useQuery({ queryKey: dnssecKey(zoneId), queryFn: ({ signal }) => dnssecApi.get(zoneId, signal), retry: false });
  const update = useMutation({
    mutationFn: (patch: DnssecPatch) => dnssecApi.update(zoneId, patch),
    onMutate: () => setNotice(''),
    onSuccess: (data, patch) => {
      setConfirming(null);
      queryClient.setQueryData(dnssecKey(zoneId), data);
      if (patch.status) setNotice(t(patch.status === 'active' ? 'dnssecEnabling' : 'dnssecDisabling'));
      else notify.success(t('dnssec_optionSaved'));
    },
    onError: (error, patch) => { if (!patch.status) notify.error(t('dnssec_optionFailed'), errorText(error)); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: dnssecKey(zoneId) }),
  });

  if (dnssec.isPending) return <Panel title={t('dnssec')}><Loading /></Panel>;
  if (dnssec.isError) return <Panel title={t('dnssec')}><div className="p-4"><ErrorNotice error={dnssec.error} retry={() => void dnssec.refetch()} /></div></Panel>;
  const data = dnssec.data;
  const status = data.status;
  const on = status === 'active' || status === 'pending';
  const ds = data.ds ?? '';
  const details: Array<[string, string | number | null | undefined]> = [
    [t('dnssecKeyTag'), data.key_tag],
    [t('dnssecAlgorithm'), data.algorithm],
    [t('dnssecDigestType'), data.digest_type],
    [t('dnssecDigest'), data.digest],
    [t('dnssecFlags'), data.flags],
  ];
  const pendingOption = update.isPending && !update.variables?.status ? update.variables : undefined;
  const option = (key: 'dnssec_use_nsec3' | 'dnssec_multi_signer' | 'dnssec_presigned') => pendingOption?.[key] ?? data[key] ?? false;
  const optionRow = (key: 'dnssec_use_nsec3' | 'dnssec_multi_signer' | 'dnssec_presigned', label: string, help: string) =>
    <SettingRow key={key} label={t(label)} description={t(help)}>
      <Switch aria-label={t(label)} checked={option(key)} disabled={!canWrite || update.isPending}
        onCheckedChange={(checked) => update.mutate({ [key]: checked })} />
    </SettingRow>;

  return <Panel title={<span className="inline-flex items-center gap-2"><SealCheckIcon size={16} aria-hidden />{t('dnssec')}</span>}
    description={t('dnssecDescription')}
    actions={<Badge appearance="dot" variant={dnssecVariants[status] ?? 'neutral'}>{t('dnssec_' + status, { defaultValue: status })}</Badge>}>
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      <SuccessNote>{notice}</SuccessNote>
      {!confirming && update.variables?.status && <ErrorNotice error={update.error} />}
    </div>
    <SettingRow label={t('dnssecToggle')} description={t(on ? 'dnssecOnDescription' : 'dnssecOffDescription')}>
      <Switch aria-label={t('dnssecToggle')} checked={on} disabled={!canWrite || update.isPending || status === 'pending-disabled'}
        onCheckedChange={(value) => { update.reset(); setConfirming(value ? 'active' : 'disabled'); }} />
    </SettingRow>
    {status === 'pending' && <div className="px-3 pt-3 sm:px-4"><Banner variant="alert" size="sm" description={t('dnssecPendingHint')} /></div>}
    {ds ? <div className="grid gap-2 border-b border-kumo-hairline p-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">{t('dnssecDsRecord')}</div>
          <div className="text-xs text-kumo-subtle">{t('dnssecDsHint')}</div>
        </div>
        <CopyButton text={ds} label={t('copyDs')} />
      </div>
      <pre className="code-block overflow-x-auto whitespace-pre-wrap break-all">{ds}</pre>
      <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_1fr]">
        {details.filter(([, value]) => value !== undefined && value !== null && value !== '').map(([label, value]) => <div key={label} className="contents">
          <dt className="text-kumo-subtle">{label}</dt>
          <dd className="font-mono break-all">{String(value)}</dd>
        </div>)}
      </dl>
    </div> : on && <p className="border-b border-kumo-hairline p-3 text-xs text-kumo-subtle sm:px-4">{t('dnssecDsMissing')}</p>}
    <div className="px-4 pt-3 pb-1 text-xs font-medium tracking-wide text-kumo-subtle uppercase">{t('dnssec_advanced')}</div>
    {optionRow('dnssec_use_nsec3', 'dnssec_nsec3', 'dnssec_nsec3Help')}
    {optionRow('dnssec_multi_signer', 'dnssec_multiSigner', 'dnssec_multiSignerHelp')}
    {secondary && optionRow('dnssec_presigned', 'dnssec_presigned', 'dnssec_presignedHelp')}
    {confirming && <Confirm
      variant={confirming === 'active' ? 'primary' : 'destructive'}
      title={t(confirming === 'active' ? 'dnssecEnableTitle' : 'dnssecDisableTitle')}
      description={t(confirming === 'active' ? 'dnssecEnablePrompt' : 'dnssecDisablePrompt')}
      action={t(confirming === 'active' ? 'dnssecEnable' : 'dnssecDisable')}
      busy={update.isPending}
      error={update.error}
      onClose={() => setConfirming(null)}
      onConfirm={() => update.mutate({ status: confirming })}
    />}
  </Panel>;
}

// =======================================================================================
// View
// =======================================================================================

/** DNS tab, Settings view: resolution options, nameservers, SOA and DNSSEC. */
export function DnsSettingsView({ zoneId }: { zoneId: string }) {
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'dns:write');
  const query = useQuery({ queryKey: settingsKey(zoneId), queryFn: ({ signal }) => dnsSettingsApi.get(zoneId, signal) });

  if (query.isPending) return <div className="panel"><SkeletonRows rows={6} columns={2} /></div>;
  if (query.isError) return <div className="grid items-start gap-4 xl:grid-cols-2">
    <div className="panel"><PanelError error={query.error} retry={() => void query.refetch()} /></div>
    <DnssecPanel zoneId={zoneId} secondary={false} />
  </div>;
  const data = query.data;
  return <div className="grid items-start gap-4 xl:grid-cols-2">
    <div className="grid gap-4">
      <ResolutionPanel zoneId={zoneId} data={data} canWrite={canWrite} />
      <NameserversPanel zoneId={zoneId} data={data} canWrite={canWrite} />
      <TransfersPanel zoneId={zoneId} secondary={data.zone.type === 'secondary'} />
    </div>
    <div className="grid gap-4">
      <DnssecPanel zoneId={zoneId} secondary={data.zone.type === 'secondary'} />
      <SoaPanel zoneId={zoneId} settings={data.settings} enterprise={data.zone.plan === 'enterprise'} canWrite={canWrite} />
    </div>
  </div>;
}
