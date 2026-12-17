import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { BroomIcon, CaretRightIcon, PauseIcon, PlayIcon, PulseIcon, StopIcon, WarningIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCanWriteCompute } from '../../components/compute-ui';
import { EmptyState, SearchField } from '../../components/layout';
import { ErrorNotice } from '../../components/ui';
import { Panel, Segmented } from '../../components/workbench-ui';
import { isProblem, TAIL_KEEP, type TailEntry, useWorkerTail } from '../../lib/worker-tail';

type Filter = 'all' | 'problems';

const clock = (ms: number) => {
  const d = new Date(ms);
  return `${d.toLocaleTimeString(undefined, { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};

const LEVEL_CLASS: Record<string, string> = {
  error: 'text-kumo-danger',
  warn: 'text-kumo-warning',
  debug: 'text-kumo-subtle',
};

function statusVariant(entry: TailEntry): 'success' | 'neutral' | 'warning' | 'error' {
  const status = entry.request?.status;
  if (entry.outcome !== 'ok' || (status ?? 0) >= 500) return 'error';
  if ((status ?? 0) >= 400) return 'warning';
  return status ? 'success' : 'neutral';
}

function LogRow({ entry }: { entry: TailEntry }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const lines = entry.logs.length + entry.exceptions.length;
  const target = entry.request ? (() => {
    try {
      const url = new URL(entry.request.url);
      return { host: url.host, path: url.pathname + url.search };
    } catch {
      return { host: '', path: entry.request.url };
    }
  })() : null;
  return <li className="border-b border-kumo-hairline last:border-b-0">
    <button type="button" aria-expanded={lines ? open : undefined} disabled={!lines} onClick={() => setOpen(!open)}
      className="grid w-full grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 text-left text-sm enabled:cursor-pointer enabled:hover:bg-kumo-tint focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-brand">
      <span className="font-mono text-xs text-kumo-subtle tabular-nums">{clock(entry.timestamp)}</span>
      <Badge variant={statusVariant(entry)}>
        {entry.request ? `${entry.request.method} ${entry.request.status ?? '—'}` : t('wl_kind_' + entry.kind)}
      </Badge>
      <span className="min-w-0 truncate font-mono text-xs">
        {target ? <><span className="text-kumo-subtle">{target.host}</span>{target.path}</> : entry.trigger ?? '—'}
      </span>
      <span className="flex items-center gap-2 text-xs text-kumo-subtle">
        {entry.outcome !== 'ok' && <Badge variant="error">{t('wl_outcome', { outcome: entry.outcome })}</Badge>}
        {entry.request?.colo && <span className="hidden sm:inline">{entry.request.country} · {entry.request.colo}</span>}
        {lines > 0 && <span className="flex items-center gap-0.5 tabular-nums">{t('wl_lines', { count: lines })}
          <CaretRightIcon size={12} aria-hidden className={'transition-transform ' + (open ? 'rotate-90' : '')} /></span>}
      </span>
    </button>
    {open && <div className="grid gap-1 bg-kumo-tint px-4 py-2.5 font-mono text-xs leading-5">
      {entry.logs.map((line, i) => <div key={i} className={'flex gap-3 ' + (LEVEL_CLASS[line.level] ?? '')}>
        <span className="w-10 flex-none uppercase opacity-70">{line.level}</span>
        <span className="min-w-0 whitespace-pre-wrap break-all">{line.message}</span>
      </div>)}
      {entry.exceptions.map((e, i) => <div key={'e' + i} className="flex gap-3 text-kumo-danger">
        <WarningIcon size={14} className="mt-0.5 w-10 flex-none" aria-hidden />
        <span className="min-w-0 whitespace-pre-wrap break-all"><strong>{e.name}</strong>: {e.message}</span>
      </div>)}
    </div>}
  </li>;
}

export function WorkerLogs({ accountId, name, url }: { accountId: string; name: string; url: string | null }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const tail = useWorkerTail(accountId, name);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [paused, setPaused] = useState<TailEntry[] | null>(null);
  const live = tail.state.status === 'live' || tail.state.status === 'connecting';
  const source = paused ?? tail.entries;
  const pending = paused ? tail.entries.filter((entry) => entry.seq > (paused[0]?.seq ?? 0)).length : 0;
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return source.filter((entry) => (filter === 'all' || isProblem(entry)) && (!needle
      || entry.request?.url.toLowerCase().includes(needle) || entry.trigger?.toLowerCase().includes(needle)
      || entry.logs.some((line) => line.message.toLowerCase().includes(needle))
      || entry.exceptions.some((e) => e.message.toLowerCase().includes(needle))));
  }, [source, filter, query]);

  const status = tail.state.status === 'connecting' ? t('wl_connecting')
    : tail.state.status === 'live' ? t('wl_live')
      : tail.state.status === 'ended' && tail.entries.length ? t('wl_ended_' + (['stopped', 'timeout', 'error'].includes(tail.state.reason) ? tail.state.reason : 'other'))
        : null;

  return <Panel title={<span className="flex items-center gap-2">{t('wl_title')}
    {status && <span className="flex items-center gap-1.5 text-xs font-normal text-kumo-subtle">
      {tail.state.status === 'live' && <span className="size-2 animate-pulse rounded-full bg-kumo-success" aria-hidden />}{status}
    </span>}</span>}
    description={t('wl_hint')}
    actions={<>
      {live && <Button size="sm" icon={paused ? PlayIcon : PauseIcon} onClick={() => setPaused(paused ? null : tail.entries)}>
        {paused ? t('wl_resume', { count: pending }) : t('wl_pause')}
      </Button>}
      {tail.entries.length > 0 && <Button size="sm" variant="ghost" icon={BroomIcon} onClick={() => { tail.clear(); setPaused(null); }}>{t('wl_clear')}</Button>}
      {live
        ? <Button size="sm" icon={StopIcon} onClick={() => { tail.stop(); setPaused(null); }}>{t('wl_stop')}</Button>
        : <Button size="sm" variant="primary" icon={PlayIcon} disabled={!canWrite} onClick={() => void tail.start()}>{t('wl_start')}</Button>}
    </>}>
    {tail.state.status === 'error' && <div className="px-4 pb-3"><ErrorNotice error={tail.state.error} retry={() => void tail.start()} /></div>}
    {tail.entries.length > 0 && <div className="flex flex-wrap items-center gap-2 border-y border-kumo-hairline px-4 py-2">
      <Segmented label={t('wl_filter')} value={filter} onChange={setFilter}
        options={[{ value: 'all', label: t('wl_filter_all') }, { value: 'problems', label: t('wl_filter_problems') }]} />
      <SearchField value={query} onChange={setQuery} label={t('wl_search')} placeholder={t('wl_searchPlaceholder')} />
      <span className="ms-auto text-xs text-kumo-subtle tabular-nums">
        {t('wl_count', { shown: shown.length, total: source.length, keep: TAIL_KEEP })}
        {tail.dropped > 0 && <span className="ms-2 text-kumo-warning">{t('wl_dropped', { count: tail.dropped })}</span>}
      </span>
    </div>}
    {!tail.entries.length
      ? <EmptyState compact icon={PulseIcon}
        title={live ? t('wl_waiting') : canWrite ? t('wl_idle') : t('wl_readOnly')}
        description={live ? (url ? t('wl_waitingHint', { url }) : t('wl_waitingHintNoUrl')) : t('wl_idleHint')} />
      : !shown.length
        ? <EmptyState compact icon={PulseIcon} title={t('wl_noMatch')}
          action={<Button size="sm" onClick={() => { setFilter('all'); setQuery(''); }}>{t('wl_clearFilters')}</Button>} />
        : <ul aria-label={t('wl_title')} className="max-h-[60dvh] overflow-y-auto">
          {shown.map((entry) => <LogRow key={entry.seq} entry={entry} />)}
        </ul>}
  </Panel>;
}
