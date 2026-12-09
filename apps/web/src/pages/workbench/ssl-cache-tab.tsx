import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { BroomIcon, WarningIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, ErrorNotice, Loading } from '../../components/ui';
import { Panel, Segmented, SettingRow, SuccessNote, ttlLabel } from '../../components/workbench-ui';
import {
  ApiError, cacheApi, hasCapability, queryClient, sslApi,
  type CacheSettingsPatch, type FieldResult, type Hsts, type OnOff, type PurgeInput, type SslMode, type SslPatch, type TlsVersion,
} from '../../lib/api';
import { usePrincipal } from '../auth';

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
      queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] }),
    ]),
  });

  function change(patch: SslPatch) {
    if (patch.ssl === 'off' || patch.universalSsl === false) setRisky(patch);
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
      <Segmented label={t('sslMode')} value={data.ssl ?? 'full'}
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
      <select className="native-select w-auto" aria-label={t('minTlsVersion')} value={data.minTlsVersion ?? '1.0'} disabled={disabled}
        onChange={(event) => change({ minTlsVersion: event.target.value as TlsVersion })}>
        {TLS_VERSIONS.map((version) => <option key={version} value={version}>TLS {version}</option>)}
      </select>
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
    {risky && <Confirm
      title={t('confirmWeakenTls')}
      description={[
        risky.ssl === 'off' ? t('sslOffWarning') : '',
        risky.universalSsl === false ? t('universalSslOffWarning') : '',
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
        <select className="native-select w-auto" aria-label={t('browserCacheTtl')} value={data.browserCacheTtl ?? 0} disabled={disabled}
          onChange={(event) => update.mutate({ browserCacheTtl: Number(event.target.value) })}>
          {[...new Set([...BROWSER_TTLS, data.browserCacheTtl ?? 0])].sort((a, b) => a - b).map((ttl) =>
            <option key={ttl} value={ttl}>{ttl === 0 ? t('respectOrigin') : ttlLabel(ttl, '')}</option>)}
        </select>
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

export function SslCacheTab({ zoneId }: { zoneId: string }) {
  return <div className="grid items-start gap-4 xl:grid-cols-2">
    <SslPanel zoneId={zoneId} />
    <CachePanel zoneId={zoneId} />
  </div>;
}
