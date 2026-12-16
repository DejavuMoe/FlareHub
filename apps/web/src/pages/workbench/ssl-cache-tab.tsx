import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { BroomIcon, SealCheckIcon, WarningIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, ErrorNotice, Loading, Select } from '../../components/ui';
import { CopyButton, Panel, Segmented, SettingRow, SuccessNote, ttlLabel } from '../../components/workbench-ui';
import {
  ApiError, cacheApi, dnssecApi, hasCapability, queryClient, sslApi,
  type CacheSettingsPatch, type CertificateAuthority, type FieldResult, type Hsts, type OnOff, type PurgeInput, type SslMode, type SslPatch, type TlsVersion,
} from '../../lib/api';
import { usePrincipal } from '../auth';
import { CertificatesPanel } from './certificates-panel';
import { CLIENT_CERTIFICATE_ITEMS, ClientCertificatesPanel } from './client-certificates-panel';
import { CustomCertificatesPanel } from './custom-certificates-panel';
import { OriginCaPanel } from './origin-ca-panel';
import { ORIGIN_PULL_ITEMS, OriginPullsPanel } from './origin-pulls-panel';

const route = getRouteApi('/_app/zones/$zoneId');

const SSL_MODES: SslMode[] = ['off', 'flexible', 'full', 'strict'];
const TLS_VERSIONS: TlsVersion[] = ['1.0', '1.1', '1.2', '1.3'];
const BROWSER_TTLS = [0, 1800, 3600, 7200, 14400, 28800, 86400, 172800, 604800, 2592000, 31536000];
const sslKey = (zoneId: string) => ['zone', zoneId, 'ssl'] as const;
const cacheKey = (zoneId: string) => ['zone', zoneId, 'cache'] as const;

function failedFields(results: FieldResult[]) {
  return results.filter((result) => !result.ok).map((result) => `${result.field}: ${result.error ?? ''}`).join('; ');
}

function useResultMessage() {
  const { t } = useTranslation();
  return (results: FieldResult[]) => {
    const snapshots = results.map((result) => result.snapshotId).filter(Boolean);
    const changed = results.some((result) => result.changed);
    return (changed ? t('saved') : t('noChange')) + (snapshots.length ? ' · ' + t('snapshotRef', { id: snapshots.join(', ') }) : '');
  };
}

function SslPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'ssl:write');
  const message = useResultMessage();
  const [notice, setNotice] = useState('');
  const [risky, setRisky] = useState<SslPatch | null>(null);
  const ssl = useQuery({ queryKey: sslKey(zoneId), queryFn: ({ signal }) => sslApi.get(zoneId, signal) });
  const update = useMutation({
    mutationFn: (patch: SslPatch) => sslApi.update(zoneId, patch),
    onMutate: () => setNotice(''),
    onSuccess: ({ results }) => {
      setRisky(null);
      setNotice(message(results));
    },
    onError: (error, patch) => {
      // The server refuses weakening TLS without an explicit confirmation round-trip.
      if (error instanceof ApiError && error.status === 409 && error.details.requiresConfirmation && !patch.confirm) setRisky(patch);
    },
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: sslKey(zoneId) }),
      // Universal SSL on or off adds or removes the Universal certificate pack.
      queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'certificates'] }),
      queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] }),
    ]),
  });

  function change(patch: SslPatch) {
    if (patch.ssl === 'off' || patch.universalSsl === false || patch.originPulls === 'off') setRisky(patch);
    else update.mutate(patch);
  }

  if (ssl.isPending) return <Panel title={t('sslTls')}><Loading /></Panel>;
  if (ssl.isError) return <Panel title={t('sslTls')}><div className="p-4"><ErrorNotice error={ssl.error} retry={() => void ssl.refetch()} /></div></Panel>;
  const data = ssl.data;
  const hsts: Hsts = { enabled: false, max_age: 15552000, include_subdomains: false, preload: false, nosniff: true, ...(data.hsts ?? {}) };
  const disabled = !canWrite || update.isPending;
  const partial = update.error instanceof ApiError && Array.isArray(update.error.details.results)
    ? failedFields(update.error.details.results as FieldResult[]) : '';
  const onOff = (value: boolean): OnOff => (value ? 'on' : 'off');

  return <Panel title={t('sslTls')} description={t('sslTlsDescription')}>
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      <SuccessNote>{notice}</SuccessNote>
      {!risky && <ErrorNotice error={update.error} />}
      {partial && <p className="text-xs text-kumo-danger">{partial}</p>}
    </div>
    <SettingRow label={t('sslMode')} description={t('sslModeDescription')}
      warning={data.ssl === 'off' ? <span className="inline-flex items-center gap-1"><WarningIcon aria-hidden />{t('sslOffWarning')}</span> : undefined}>
      <Segmented label={t('sslMode')} value={data.ssl ?? 'full'} disabled={disabled}
        onChange={(value) => !disabled && value !== data.ssl && change({ ssl: value })}
        options={SSL_MODES.map((mode) => ({ value: mode, label: <span className={mode === 'off' ? 'text-kumo-danger' : undefined}>{t('ssl_' + mode)}</span> }))} />
    </SettingRow>
    <SettingRow label={t('universalSsl')} description={t('universalSslDescription')}
      warning={!data.universalSsl ? t('universalSslOffWarning') : undefined}>
      <Switch aria-label={t('universalSsl')} checked={data.universalSsl} disabled={disabled}
        onCheckedChange={(value) => change({ universalSsl: value })} />
    </SettingRow>
    <SettingRow label={t('alwaysUseHttps')} description={t('alwaysUseHttpsDescription')}>
      <Switch aria-label={t('alwaysUseHttps')} checked={data.alwaysUseHttps === 'on'} disabled={disabled}
        onCheckedChange={(value) => change({ alwaysUseHttps: onOff(value) })} />
    </SettingRow>
    <SettingRow label={t('automaticHttpsRewrites')} description={t('automaticHttpsRewritesDescription')}>
      <Switch aria-label={t('automaticHttpsRewrites')} checked={data.automaticHttpsRewrites === 'on'} disabled={disabled}
        onCheckedChange={(value) => change({ automaticHttpsRewrites: onOff(value) })} />
    </SettingRow>
    <SettingRow label={t('minTlsVersion')} description={t('minTlsVersionDescription')}>
      <Select aria-label={t('minTlsVersion')} value={data.minTlsVersion ?? '1.0'} disabled={disabled} size="sm" className="min-w-28"
        onChange={(value) => change({ minTlsVersion: value as TlsVersion })}
        options={TLS_VERSIONS.map((version) => ({ value: version, label: `TLS ${version}` }))} />
    </SettingRow>
    <SettingRow label={t('tls13')} description={t('tls13Description')}>
      <Switch aria-label={t('tls13')} checked={data.tls13 === 'on' || data.tls13 === 'zrt'} disabled={disabled}
        onCheckedChange={(value) => change({ tls13: onOff(value) })} />
    </SettingRow>
    <SettingRow label={t('ech')} description={t('echDescription')}>
      <Switch aria-label={t('ech')} checked={data.ech === 'on'} disabled={disabled || data.ech === null}
        onCheckedChange={(value) => change({ ech: onOff(value) })} />
      {data.ech === null && <span className="text-xs text-kumo-subtle">{t('unavailable')}</span>}
    </SettingRow>
    <SettingRow label={t('hsts')} description={t('hstsDescription', { days: Math.round(hsts.max_age / 86400) })}>
      <Switch aria-label={t('hsts')} checked={hsts.enabled} disabled={disabled}
        onCheckedChange={(value) => change({ hsts: { ...hsts, enabled: value } })} />
    </SettingRow>
    <SettingRow label={t('totalTls')} description={t('totalTlsDescription')}>
      {data.totalTls?.enabled && <Select aria-label={t('totalTlsAuthority')} value={data.totalTls.certificateAuthority} disabled={disabled} size="sm" className="min-w-44"
        onChange={(value) => change({ totalTls: { enabled: true, certificateAuthority: value as CertificateAuthority } })}
        options={[...new Set(['google', 'lets_encrypt', 'ssl_com', data.totalTls.certificateAuthority])].map((value) =>
          ({ value, label: t('crt_ca_' + value, { defaultValue: value }) }))} />}
      {data.totalTls === null && <span className="text-xs text-kumo-subtle">{t('totalTlsUnavailable')}</span>}
      <Switch aria-label={t('totalTls')} checked={data.totalTls?.enabled ?? false} disabled={disabled || data.totalTls === null}
        onCheckedChange={(value) => change({ totalTls: { enabled: value } })} />
    </SettingRow>
    <SettingRow label={t('originPulls')} description={t('originPullsDescription')}>
      <Switch aria-label={t('originPulls')} checked={data.originPulls === 'on'} disabled={disabled || data.originPulls === null}
        onCheckedChange={(value) => change({ originPulls: onOff(value) })} />
      {data.originPulls === null && <span className="text-xs text-kumo-subtle">{t('unavailable')}</span>}
    </SettingRow>
    {risky && <Confirm
      title={t('confirmWeakenTls')}
      description={[
        risky.ssl === 'off' ? t('sslOffWarning') : '',
        risky.universalSsl === false ? t('universalSslOffWarning') : '',
        risky.originPulls === 'off' ? t('originPullsOffWarning') : '',
      ].filter(Boolean).join(' ')}
      action={t('confirmChange')}
      busy={update.isPending}
      error={update.error instanceof ApiError && update.error.status === 409 ? null : update.error}
      onClose={() => { setRisky(null); update.reset(); }}
      onConfirm={() => update.mutate({ ...risky, confirm: true })}
    />}
  </Panel>;
}

function formatCountdown(seconds: number) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

function CachePanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canPurge = hasCapability(user, 'cache:purge');
  const message = useResultMessage();
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'files' | 'hosts' | 'tags' | 'prefixes'>('files');
  const [list, setList] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const settings = useQuery({ queryKey: cacheKey(zoneId), queryFn: ({ signal }) => cacheApi.settings(zoneId, signal) });
  const plan = settings.data?.zone.plan;
  const update = useMutation({
    mutationFn: (patch: CacheSettingsPatch) => cacheApi.updateSettings(zoneId, patch),
    onMutate: () => setNotice(''),
    onSuccess: ({ results }) => setNotice(message(results)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: cacheKey(zoneId) }),
  });
  const purge = useMutation({
    mutationFn: (input: PurgeInput) => cacheApi.purge(zoneId, input),
    onMutate: () => setNotice(''),
    onSuccess: (result) => {
      setConfirmAll(false);
      setList('');
      setNotice(result.purged === 'purge_everything' ? t('purgedEverything') : t('purgedItems', { count: result.count ?? 0 }));
    },
  });
  const entries = list.split(/\s+/).map((item) => item.trim()).filter(Boolean);
  const fileLimit = plan === 'enterprise' ? 500 : 100;
  const enterpriseOnly = mode !== 'files' && plan !== 'enterprise';

  function purgeList() {
    if (!entries.length) return;
    purge.mutate(({ [mode]: entries } as unknown) as PurgeInput);
  }

  const data = settings.data;
  const disabled = !canPurge || update.isPending;
  const onOff = (value: boolean): OnOff => (value ? 'on' : 'off');

  return <Panel title={t('caching')} description={t('cachingDescription')}>
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      <SuccessNote>{notice}</SuccessNote>
      {!confirmAll && <ErrorNotice error={update.error ?? purge.error} />}
    </div>
    <SettingRow label={t('purgeEverything')} description={t('purgeEverythingDescription')}>
      <Button variant="secondary-destructive" icon={BroomIcon} disabled={!canPurge} onClick={() => { purge.reset(); setConfirmAll(true); }}>
        {t('purgeEverything')}
      </Button>
    </SettingRow>
    <div className="grid gap-3 border-b border-kumo-line p-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">{t('customPurge')}</div>
          <div className="text-xs text-kumo-subtle">{t('customPurgeDescription', { limit: fileLimit })}</div>
        </div>
        <Segmented label={t('purgeBy')} value={mode} onChange={(value) => { setMode(value); purge.reset(); }}
          options={(['files', 'hosts', 'tags', 'prefixes'] as const).map((value) => ({ value, label: t('purge_' + value) }))} />
      </div>
      {enterpriseOnly && <Banner variant="alert" size="sm" description={t('purgeEnterpriseOnly')} />}
      <textarea className="code-input min-h-24" aria-label={t('purge_' + mode)} spellCheck={false} value={list}
        placeholder={mode === 'files' ? 'https://example.com/index.html\nhttps://example.com/app.js' : mode === 'hosts' ? 'www.example.com' : mode === 'tags' ? 'product-123' : 'www.example.com/assets/'}
        onChange={(event) => setList(event.target.value)} />
      <div className="flex items-center justify-between gap-2">
        <span className={'text-xs ' + (mode === 'files' && entries.length > fileLimit ? 'text-kumo-danger' : 'text-kumo-subtle')}>
          {t('entryCount', { count: entries.length })}
        </span>
        <Button disabled={!canPurge || !entries.length || (mode === 'files' && entries.length > fileLimit)}
          loading={purge.isPending && !confirmAll} onClick={purgeList}>{t('purgeSelected')}</Button>
      </div>
    </div>
    {settings.isPending ? <Loading /> : settings.isError ? <div className="p-4">
      <ErrorNotice error={settings.error} retry={() => void settings.refetch()} />
    </div> : data && <>
      <SettingRow label={t('developmentMode')} description={data.developmentMode.value === 'on' && data.developmentMode.timeRemaining > 0
        ? t('developmentModeRemaining', { time: formatCountdown(data.developmentMode.timeRemaining) })
        : t('developmentModeDescription')}>
        <Switch aria-label={t('developmentMode')} checked={data.developmentMode.value === 'on'} disabled={disabled}
          onCheckedChange={(value) => update.mutate({ developmentMode: onOff(value) })} />
      </SettingRow>
      <SettingRow label={t('tieredCache')} description={t('tieredCacheDescription')}>
        <Switch aria-label={t('tieredCache')} checked={data.tieredCache === 'on'} disabled={disabled}
          onCheckedChange={(value) => update.mutate({ tieredCache: onOff(value) })} />
      </SettingRow>
      <SettingRow label={t('smartTieredCache')} description={t('smartTieredCacheDescription')}>
        <Switch aria-label={t('smartTieredCache')} checked={data.smartTieredCache === 'on'} disabled={disabled || data.smartTieredCache === null}
          onCheckedChange={(value) => update.mutate({ smartTieredCache: onOff(value) })} />
      </SettingRow>
      <SettingRow label={t('browserCacheTtl')} description={t('browserCacheTtlDescription')}>
        <Select aria-label={t('browserCacheTtl')} value={String(data.browserCacheTtl ?? 0)} disabled={disabled} size="sm" className="min-w-36"
          onChange={(value) => update.mutate({ browserCacheTtl: Number(value) })}
          options={[...new Set([...BROWSER_TTLS, data.browserCacheTtl ?? 0])].sort((a, b) => a - b).map((ttl) =>
            ({ value: String(ttl), label: ttl === 0 ? t('respectOrigin') : ttlLabel(ttl, '') }))} />
      </SettingRow>
      {data.cacheLevel && <SettingRow label={t('cacheLevel')}>
        <code className="text-xs">{data.cacheLevel}</code>
      </SettingRow>}
    </>}
    {confirmAll && <Confirm
      title={t('purgeEverything')}
      description={t('purgeEverythingPrompt')}
      action={t('purgeEverything')}
      busy={purge.isPending}
      error={purge.error}
      onClose={() => setConfirmAll(false)}
      onConfirm={() => purge.mutate({ purge_everything: true })}
    />}
  </Panel>;
}

const dnssecKey = (zoneId: string) => ['zone', zoneId, 'dnssec'] as const;
const dnssecVariants: Record<string, BadgeVariant> = {
  active: 'success', pending: 'warning', 'pending-disabled': 'warning', disabled: 'neutral', error: 'error',
};

function DnssecPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'dns:write');
  const [confirming, setConfirming] = useState<'active' | 'disabled' | null>(null);
  const [notice, setNotice] = useState('');
  const dnssec = useQuery({ queryKey: dnssecKey(zoneId), queryFn: ({ signal }) => dnssecApi.get(zoneId, signal), retry: false });
  const update = useMutation({
    mutationFn: (status: 'active' | 'disabled') => dnssecApi.update(zoneId, status),
    onMutate: () => setNotice(''),
    onSuccess: (data, status) => {
      setConfirming(null);
      queryClient.setQueryData(dnssecKey(zoneId), data);
      setNotice(t(status === 'active' ? 'dnssecEnabling' : 'dnssecDisabling'));
    },
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: dnssecKey(zoneId) }),
      queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] }),
    ]),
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

  return <Panel title={<span className="inline-flex items-center gap-2"><SealCheckIcon size={16} aria-hidden />{t('dnssec')}</span>}
    description={t('dnssecDescription')}
    actions={<Badge appearance="dot" variant={dnssecVariants[status] ?? 'neutral'}>{t('dnssec_' + status, { defaultValue: status })}</Badge>}>
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      <SuccessNote>{notice}</SuccessNote>
      {!confirming && <ErrorNotice error={update.error} />}
    </div>
    <SettingRow label={t('dnssecToggle')} description={t(on ? 'dnssecOnDescription' : 'dnssecOffDescription')}>
      <Switch aria-label={t('dnssecToggle')} checked={on} disabled={!canWrite || update.isPending || status === 'pending-disabled'}
        onCheckedChange={(value) => { update.reset(); setConfirming(value ? 'active' : 'disabled'); }} />
    </SettingRow>
    {status === 'pending' && <div className="px-3 pt-3 sm:px-4"><Banner variant="alert" size="sm" description={t('dnssecPendingHint')} /></div>}
    {ds ? <div className="grid gap-2 p-3 sm:px-4">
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
    </div> : on && <p className="p-3 text-xs text-kumo-subtle sm:px-4">{t('dnssecDsMissing')}</p>}
    {confirming && <Confirm
      variant={confirming === 'active' ? 'primary' : 'destructive'}
      title={t(confirming === 'active' ? 'dnssecEnableTitle' : 'dnssecDisableTitle')}
      description={t(confirming === 'active' ? 'dnssecEnablePrompt' : 'dnssecDisablePrompt')}
      action={t(confirming === 'active' ? 'dnssecEnable' : 'dnssecDisable')}
      busy={update.isPending}
      error={update.error}
      onClose={() => setConfirming(null)}
      onConfirm={() => update.mutate(confirming)}
    />}
  </Panel>;
}

const SSL_VIEWS = ['settings', 'edge', 'origin', 'client'] as const;
type SslView = (typeof SSL_VIEWS)[number];

/** The section a link points at: its `view`, or, for links that name only a dialog (`item`), the section that dialog lives in. */
function sslViewOf(view: string | undefined, item: string | undefined): SslView {
  if (SSL_VIEWS.includes(view as SslView)) return view as SslView;
  if (item === 'origin-new' || ORIGIN_PULL_ITEMS.includes(item ?? '')) return 'origin';
  if (CLIENT_CERTIFICATE_ITEMS.includes(item ?? '')) return 'client';
  return item ? 'edge' : 'settings';
}

/** `view` = section (settings, edge certificates, origin, client certificates), `item` = the dialog open within it. */
export function SslCacheTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const view = sslViewOf(search.view, search.item);
  const setView = (next: SslView) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, view: next === 'settings' ? undefined : next, item: undefined, status: undefined }),
    replace: true,
  });
  // A link that names only a dialog lands in that dialog's section; write the section into the URL at once, or
  // closing the dialog (which drops `item`) would fall back to Settings and unmount the panel, taking along
  // whatever the panel still holds, such as a private key shown once.
  const pinView = !search.view && view !== 'settings';
  useEffect(() => {
    if (pinView) void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'ssl' as const, view }), replace: true });
  }, [pinView, view, zoneId, navigate]);

  return <div className="grid gap-4">
    <Segmented label={t('ssl_sections')} value={view} onChange={setView} size="base" className="justify-self-start"
      options={SSL_VIEWS.map((value) => ({ value, label: t('ssl_view_' + value) }))} />
    {view === 'settings' && <div className="grid items-start gap-4 xl:grid-cols-2">
      <div className="grid gap-4">
        <SslPanel zoneId={zoneId} />
        <DnssecPanel zoneId={zoneId} />
      </div>
      <CachePanel zoneId={zoneId} />
    </div>}
    {view === 'edge' && <>
      <CertificatesPanel zoneId={zoneId} />
      <CustomCertificatesPanel zoneId={zoneId} />
    </>}
    {view === 'client' && <ClientCertificatesPanel zoneId={zoneId} />}
    {view === 'origin' && <>
      <OriginCaPanel zoneId={zoneId} />
      <OriginPullsPanel zoneId={zoneId} onOpenSettings={() => setView('settings')} />
    </>}
  </div>;
}
