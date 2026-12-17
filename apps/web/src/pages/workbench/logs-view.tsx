import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { BroomIcon, CaretRightIcon, LightningIcon, PauseIcon, PlayIcon, StopIcon } from '@phosphor-icons/react';
import { INSTANT_LOG_SAMPLES, planAllows, type PlanTier } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PlanLocked, useCan } from '../../components/access';
import { DetailList, EmptyState, SearchField } from '../../components/layout';
import { ErrorNotice, Select } from '../../components/ui';
import { Panel, Segmented, formatBytes } from '../../components/workbench-ui';
import { findZoneByCfId, zonesQuery } from '../../lib/api';
import { INSTANT_LOGS_KEEP, type InstantLogEntry, type InstantLogsOptions, useInstantLogs } from '../../lib/instant-logs';
import { LOGPUSH_WRITE, LogpushJobsPanel } from '../logpush-jobs';

/** Analytics → Logs: the zone's Logpush jobs and Instant Logs. */
export function LogsView({ zoneId }: { zoneId: string }) {
  const zones = useQuery(zonesQuery);
  const planId = findZoneByCfId(zones.data?.zones, zoneId)?.planId;
  const plan: PlanTier | null = planId === 'free' || planId === 'pro' || planId === 'business' || planId === 'enterprise' ? planId : null;
  return <div className="grid gap-4">
    <InstantLogsPanel zoneId={zoneId} plan={plan} />
    <LogpushJobsPanel owner={{ scope: 'zone', id: zoneId }} plan={plan} />
  </div>;
}

const clock = (ms: number) => {
  const d = new Date(ms);
  return `${d.toLocaleTimeString(undefined, { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};

function statusVariant(status: number | null): 'success' | 'neutral' | 'warning' | 'error' {
  if (!status) return 'neutral';
  if (status >= 500) return 'error';
  return status >= 400 ? 'warning' : 'success';
}

function LogRow({ entry }: { entry: InstantLogEntry }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  return <li className="border-b border-kumo-hairline last:border-b-0">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="grid w-full cursor-pointer grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 text-left text-sm hover:bg-kumo-tint focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-brand">
      <span className="font-mono text-xs text-kumo-subtle tabular-nums">{clock(entry.timestamp)}</span>
      <Badge variant={statusVariant(entry.status)}>{`${entry.method} ${entry.status ?? '—'}`}</Badge>
      <span className="min-w-0 truncate font-mono text-xs"><span className="text-kumo-subtle">{entry.host}</span>{entry.path}</span>
      <span className="flex items-center gap-2 text-xs text-kumo-subtle">
        {entry.securityAction && entry.securityAction !== 'unknown' && <Badge variant="error">{entry.securityAction}</Badge>}
        {entry.cacheStatus && <span className="hidden md:inline">{entry.cacheStatus}</span>}
        {entry.colo && <span className="hidden sm:inline">{[entry.country, entry.colo].filter(Boolean).join(' · ')}</span>}
        <CaretRightIcon size={12} aria-hidden className={'transition-transform ' + (open ? 'rotate-90' : '')} />
      </span>
    </button>
    {open && <div className="bg-kumo-tint px-4 py-2.5 text-xs">
      <DetailList items={[
        [t('il_ray'), <span className="font-mono">{entry.rayId ?? '—'}</span>],
        [t('il_client'), <span className="font-mono">{[entry.clientIp, entry.country].filter(Boolean).join(' · ') || '—'}</span>],
        [t('il_colo'), entry.colo ?? '—'],
        [t('il_cache'), entry.cacheStatus ?? '—'],
        [t('il_bytes'), entry.bytes != null ? formatBytes(entry.bytes, i18n.resolvedLanguage) : '—'],
        entry.securityAction ? [t('il_security'), entry.securityAction] : null,
        [t('il_userAgent'), <span className="font-mono break-all">{entry.userAgent ?? '—'}</span>],
      ]} />
    </div>}
  </li>;
}

type StatusFilter = 'all' | '4' | '5';

/** Live requests of the zone, sampled at the edge. Business and Enterprise only; starting one needs zone:manage. */
function InstantLogsPanel({ zoneId, plan }: { zoneId: string; plan: PlanTier | null }) {
  const { t } = useTranslation();
  const canWrite = useCan(LOGPUSH_WRITE.zone);
  const logs = useInstantLogs(zoneId);
  const [sample, setSample] = useState('1');
  const [host, setHost] = useState('');
  const [path, setPath] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [query, setQuery] = useState('');
  const [paused, setPaused] = useState<InstantLogEntry[] | null>(null);
  const live = logs.state.status === 'live' || logs.state.status === 'connecting';
  const source = paused ?? logs.entries;
  const pending = paused ? logs.entries.filter((entry) => entry.seq > (paused[0]?.seq ?? 0)).length : 0;
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? source.filter((entry) => `${entry.method} ${entry.status} ${entry.host}${entry.path} ${entry.rayId} ${entry.clientIp} ${entry.colo}`.toLowerCase().includes(needle)) : source;
  }, [source, query]);
  const options: InstantLogsOptions = { sample: Number(sample), host, path, minStatus: status === 'all' ? 0 : Number(status) as 4 | 5 };
  const start = () => { setPaused(null); void logs.start(options); };

  if (plan && !planAllows(plan, 'business')) {
    return <Panel title={t('il_title')} description={t('il_hint')}>
      <PlanLocked need="business" current={plan} description={t('il_planDescription')} />
    </Panel>;
  }

  const stateText = logs.state.status === 'connecting' ? t('il_connecting')
    : logs.state.status === 'live' ? t('il_live')
      : logs.state.status === 'ended' && logs.entries.length ? t('il_ended_' + (['stopped', 'timeout', 'error', 'closed'].includes(logs.state.reason) ? logs.state.reason : 'other'))
        : null;

  return <Panel title={<span className="flex items-center gap-2">{t('il_title')}
    {stateText && <span className="flex items-center gap-1.5 text-xs font-normal text-kumo-subtle">
      {logs.state.status === 'live' && <span className="size-2 animate-pulse rounded-full bg-kumo-success" aria-hidden />}{stateText}
    </span>}</span>}
    description={t('il_hint')}
    actions={<>
      {live && <Button size="sm" icon={paused ? PlayIcon : PauseIcon} onClick={() => setPaused(paused ? null : logs.entries)}>
        {paused ? t('il_resume', { count: pending }) : t('il_pause')}
      </Button>}
      {logs.entries.length > 0 && <Button size="sm" variant="ghost" icon={BroomIcon} onClick={() => { logs.clear(); setPaused(null); }}>{t('il_clear')}</Button>}
      {live
        ? <Button size="sm" icon={StopIcon} onClick={() => { logs.stop(); setPaused(null); }}>{t('il_stop')}</Button>
        : <Button size="sm" variant="primary" icon={PlayIcon} disabled={!canWrite} onClick={start}>{t('il_start')}</Button>}
    </>}>
    <form className="grid gap-3 border-t border-kumo-hairline px-4 py-3 sm:grid-cols-[8rem_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
      onSubmit={(event) => { event.preventDefault(); if (canWrite) start(); }}>
      <Select label={t('il_sample')} value={sample} onChange={setSample} disabled={live}
        options={INSTANT_LOG_SAMPLES.map((value) => ({ value: String(value), label: value === 1 ? t('il_sampleAll') : `1/${value}` }))} />
      <Input label={t('il_host')} size="sm" value={host} placeholder="*.example.com" disabled={live} autoComplete="off" spellCheck={false}
        onChange={(event) => setHost(event.target.value)} />
      <Input label={t('il_path')} size="sm" value={path} placeholder="/api/" disabled={live} autoComplete="off" spellCheck={false}
        onChange={(event) => setPath(event.target.value)} />
      <Segmented label={t('il_status')} value={status} onChange={setStatus} disabled={live}
        options={[{ value: 'all', label: t('il_status_all') }, { value: '4', label: '4xx+' }, { value: '5', label: '5xx' }]} />
      <button type="submit" hidden />
    </form>
    {live && <p className="m-0 px-4 pb-2 text-xs text-kumo-subtle">{t('il_filtersLocked')}</p>}
    {logs.state.status === 'error' && <div className="px-4 pb-3"><ErrorNotice error={logs.state.error} retry={canWrite ? start : undefined} /></div>}
    {logs.entries.length > 0 && <div className="flex flex-wrap items-center gap-2 border-y border-kumo-hairline px-4 py-2">
      <SearchField value={query} onChange={setQuery} label={t('il_search')} placeholder={t('il_searchPlaceholder')} />
      <span className="ms-auto text-xs text-kumo-subtle tabular-nums">
        {t('il_count', { shown: shown.length, total: source.length, keep: INSTANT_LOGS_KEEP })}
        {logs.dropped > 0 && <span className="ms-2 text-kumo-warning">{t('il_dropped', { count: logs.dropped })}</span>}
      </span>
    </div>}
    {!logs.entries.length
      ? <EmptyState compact icon={LightningIcon}
        title={live ? t('il_waiting') : canWrite ? t('il_idle') : t('il_readOnly')}
        description={live ? t('il_waitingHint') : t('il_idleHint')} />
      : !shown.length
        ? <EmptyState compact icon={LightningIcon} title={t('il_noMatch')}
          action={<Button size="sm" onClick={() => setQuery('')}>{t('il_clearSearch')}</Button>} />
        : <ul aria-label={t('il_title')} className="max-h-[60dvh] overflow-y-auto">
          {shown.map((entry) => <LogRow key={entry.seq} entry={entry} />)}
        </ul>}
  </Panel>;
}
