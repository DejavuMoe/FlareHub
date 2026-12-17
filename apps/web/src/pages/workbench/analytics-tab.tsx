import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArchiveIcon, ArrowsClockwiseIcon } from '@phosphor-icons/react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DateValue, ErrorNotice, Loading, Select } from '../../components/ui';
import { SkeletonBlock, Stat } from '../../components/layout';
import { Panel, Segmented, SettingRow, compactNumber, formatBytes, niceCeil } from '../../components/workbench-ui';
import { analyticsApi, queryClient, type AnalyticsRange, type ArchivePolicy, type Granularity } from '../../lib/api';
import { notify } from '../../lib/toast';
import { useCan } from '../../components/access';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { LogsView } from './logs-view';
import { SpeedView } from './speed-view';
import { TrafficBreakdown } from './traffic-breakdown';

const route = getRouteApi('/_app/zones/$zoneId');
const VIEWS = ['traffic', 'speed', 'logs'] as const;
type View = (typeof VIEWS)[number];

/**
 * `view`: traffic (the default), Observatory speed tests (`speed`, with `item` the chosen page) or `logs` (Instant Logs
 * and the zone's Logpush jobs).
 */
export function AnalyticsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const view: View = search.view === 'speed' || search.view === 'logs' ? search.view : 'traffic';
  const setView = (next: View) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'analytics' as const, view: next === 'traffic' ? undefined : next, item: undefined, q: undefined }),
    replace: true,
  });
  return <div className="grid gap-4">
    <Segmented label={t('an_sections')} value={view} onChange={setView} size="base" className="justify-self-start"
      options={VIEWS.map((value) => ({ value, label: t('an_view_' + value) }))} />
    {view === 'traffic' ? <TrafficView zoneId={zoneId} /> : view === 'speed' ? <SpeedView zoneId={zoneId} /> : <LogsView zoneId={zoneId} />}
  </div>;
}

const RANGES: AnalyticsRange[] = ['24h', '7d', '30d', 'archive'];

interface Point { ts: number; value: number; secondary?: number }

/** Lightweight responsive SVG time-series chart (bars or line), theme-aware via Kumo tokens. */
function TimeChart({ title, points, kind, color, secondaryColor, format, granularity, max: fixedMax }: {
  title: string;
  points: Point[];
  kind: 'bar' | 'line';
  color: string;
  secondaryColor?: string;
  format: (value: number) => string;
  granularity: Granularity;
  max?: number;
}) {
  const { i18n } = useTranslation();
  const gradient = useId();
  const width = 640;
  const height = 180;
  const pad = { top: 10, right: 8, bottom: 22, left: 44 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const max = fixedMax ?? niceCeil(Math.max(1, ...points.map((p) => Math.max(p.value, p.secondary ?? 0))));
  // Bars sit in bands inside the plot area (a bar centred on the axis would cover the tick labels); line
  // points run edge to edge.
  const band = innerW / Math.max(1, points.length);
  const x = (index: number) => kind === 'bar'
    ? pad.left + (index + 0.5) * band
    : pad.left + (points.length <= 1 ? innerW / 2 : (index / (points.length - 1)) * innerW);
  const y = (value: number) => pad.top + innerH - (value / max) * innerH;
  const barW = Math.max(1, band - 2);
  const label = (ts: number) => new Date(ts).toLocaleString(i18n.resolvedLanguage,
    granularity === 'hour' ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' });
  const ticks = [0, 0.5, 1].map((ratio) => ratio * max);
  const step = Math.max(1, Math.ceil(points.length / 6));
  const line = points.map((p, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');

  return <figure className="grid gap-1">
    <figcaption className="text-sm font-medium">{title}</figcaption>
    {points.length === 0 ? <div className="grid h-32 place-items-center rounded-lg border border-dashed border-kumo-line text-xs text-kumo-subtle">—</div>
      : <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={title}>
        <defs>
          <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.28" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <g className="chart-grid">
          {ticks.map((tick) => <line key={tick} x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} strokeDasharray="3 3" />)}
        </g>
        {ticks.map((tick) => <text key={tick} className="chart-axis" x={pad.left - 6} y={y(tick) + 3} textAnchor="end">{format(tick)}</text>)}
        {points.map((p, index) => index % step === 0 && <text key={p.ts} className="chart-axis" x={x(index)} y={height - 6} textAnchor="middle">{label(p.ts)}</text>)}
        {kind === 'bar' ? points.map((p, index) => <g key={p.ts}>
          <rect x={x(index) - barW / 2} y={y(p.value)} width={barW} height={Math.max(0, pad.top + innerH - y(p.value))} fill={color} rx={1.5} opacity={0.85}>
            <title>{label(p.ts)}: {format(p.value)}{p.secondary !== undefined ? ` / ${format(p.secondary)}` : ''}</title>
          </rect>
          {p.secondary !== undefined && secondaryColor && <rect x={x(index) - barW / 2} y={y(p.secondary)} width={barW}
            height={Math.max(0, pad.top + innerH - y(p.secondary))} fill={secondaryColor} rx={1.5} />}
        </g>) : <>
          <path d={`${line} L${x(points.length - 1)},${pad.top + innerH} L${x(0)},${pad.top + innerH} Z`} fill={`url(#${gradient})`} />
          <path d={line} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" />
          {points.map((p, index) => <circle key={p.ts} cx={x(index)} cy={y(p.value)} r={points.length > 40 ? 0 : 2.5} fill={color}>
            <title>{label(p.ts)}: {format(p.value)}</title>
          </circle>)}
        </>}
      </svg>}
  </figure>;
}

function ArchivePanel({ zoneId, canWrite }: { zoneId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const key = ['zone', zoneId, 'analytics-policy'];
  const policy = useQuery({ queryKey: key, queryFn: ({ signal }) => analyticsApi.policy(zoneId, signal) });
  const update = useMutation({
    mutationFn: (patch: Partial<Pick<ArchivePolicy, 'enabled' | 'granularity' | 'retentionDays'>>) => analyticsApi.setPolicy(zoneId, patch),
    onSuccess: (data) => { queryClient.setQueryData(key, data); notify.success(t('saved')); },
  });
  const archive = useMutation({
    mutationFn: () => analyticsApi.archiveNow(zoneId),
    onSuccess: (data) => {
      queryClient.setQueryData(key, { policy: data.policy });
      notify.success(t('archivePulled', { http: data.pulled.http, dns: data.pulled.dns, security: data.pulled.security, pruned: data.pulled.pruned }));
      return queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'analytics', 'archive'] });
    },
  });
  const data = policy.data?.policy;
  const disabled = !canWrite || update.isPending;

  return <Panel title={t('longTermArchive')} description={t('longTermArchiveDescription')} actions={canWrite && <Button size="sm" icon={ArchiveIcon}
    loading={archive.isPending} disabled={!data?.enabled} onClick={() => archive.mutate()}>{t('archiveNow')}</Button>}>
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      <ErrorNotice error={update.error ?? archive.error} />
      {data?.lastError && <p className="text-xs text-kumo-danger">{data.lastError}</p>}
    </div>
    {policy.isPending ? <Loading /> : policy.isError ? <div className="p-4"><ErrorNotice error={policy.error} retry={() => void policy.refetch()} /></div>
      : data && <>
        <SettingRow label={t('archiveEnabled')} description={<>{t('lastPulled')} <DateValue value={data.lastPulledAt} /></>}>
          <Switch aria-label={t('archiveEnabled')} checked={data.enabled} disabled={disabled}
            onCheckedChange={(enabled) => update.mutate({ enabled })} />
        </SettingRow>
        <SettingRow label={t('granularity')}>
          <Segmented label={t('granularity')} value={data.granularity} disabled={disabled}
            onChange={(granularity) => !disabled && update.mutate({ granularity })}
            options={[{ value: 'hour', label: t('hourly') }, { value: 'day', label: t('daily') }]} />
        </SettingRow>
        <SettingRow label={t('retentionDays')}>
          <Select aria-label={t('retentionDays')} value={String(data.retentionDays)} disabled={disabled} size="sm" className="min-w-28"
            onChange={(value) => update.mutate({ retentionDays: Number(value) })}
            options={[...new Set([30, 90, 180, 365, 730, 1825, 3650, data.retentionDays])].sort((a, b) => a - b).map((days) =>
              ({ value: String(days), label: t('daysCount', { count: days }) }))} />
        </SettingRow>
      </>}
  </Panel>;
}

/** Requests per edge status code over the period. */
function StatusCodes({ codes, format }: { codes: Record<string, number>; format: (value: number) => string }) {
  const { t } = useTranslation();
  return <Panel title={t('statusCodes')}>
    <div className="flex flex-wrap gap-2 p-3 sm:px-4">
      {Object.entries(codes).sort(([a], [b]) => a.localeCompare(b)).map(([code, count]) =>
        <span key={code} className="rounded-md border border-kumo-line px-2 py-1 text-xs">
          <strong className={code.startsWith('5') ? 'text-kumo-danger' : code.startsWith('4') ? 'text-kumo-warning' : ''}>{code}</strong>
          <span className="ml-1.5 tabular-nums text-kumo-subtle">{format(count)}</span>
        </span>)}
    </div>
  </Panel>;
}

function TrafficView({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan('tweaks:write');
  const [range, setRange] = useState<AnalyticsRange>('24h');
  const analytics = useQuery({
    queryKey: ['zone', zoneId, 'analytics', range],
    queryFn: ({ signal }) => analyticsApi.get(zoneId, range, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const locale = i18n.resolvedLanguage;
  const num = (value: number) => compactNumber(value, locale);
  const data = analytics.data;
  const totals = data?.totals;
  const hasSecurity = Boolean(data?.security?.length);

  return <div className="grid gap-4">
    <div className="flex flex-wrap items-center gap-3">
      <Segmented label={t('timeRange')} value={range} onChange={setRange}
        options={RANGES.map((value) => ({ value, label: t('range_' + value) }))} />
      {data && <span className="text-xs text-kumo-subtle">
        {t('analyticsSource_' + data.source)} · {data.since ? new Date(data.since).toLocaleString(locale) : '—'} → {data.until ? new Date(data.until).toLocaleString(locale) : '—'}
      </span>}
      <Button size="sm" className="ml-auto" icon={ArrowsClockwiseIcon} loading={analytics.isFetching}
        onClick={() => void analytics.refetch()}>{t('refresh')}</Button>
    </div>
    {analytics.isPending ? <div className="grid gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">{Array.from({ length: 5 }, (_, i) => <SkeletonBlock key={i} className="h-[5.25rem]" />)}</div>
      <div className="grid gap-4 xl:grid-cols-2">{Array.from({ length: 4 }, (_, i) => <SkeletonBlock key={i} className="h-64" />)}</div>
    </div> : analytics.isError ? <ErrorNotice error={analytics.error} retry={() => void analytics.refetch()} />
      : data && totals && <div className={'grid gap-4 transition-opacity ' + (analytics.isPlaceholderData ? 'opacity-60' : '')}>
        {data.notes.map((note) => <Banner key={note} variant="secondary" size="sm" description={note} />)}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {([
            ['requests', num(totals.requests)],
            ['cacheHitRatio', (totals.cacheHitRatio * 100).toFixed(1) + '%'],
            ['bandwidth', formatBytes(totals.bytes, locale)],
            ['threats', num(totals.threats)],
            ['dnsQueries', num(totals.dnsQueries)],
          ] as const).map(([label, value]) => <Stat key={label} label={t(label)} value={value} />)}
        </div>
        <div className="grid gap-4 xl:grid-cols-2">
          <Panel><div className="p-3 sm:p-4">
            <TimeChart title={t('requestsCached')} kind="bar" granularity={data.granularity} format={num}
              color="var(--color-kumo-line)" secondaryColor="var(--color-kumo-brand)"
              points={data.http.map((p) => ({ ts: p.ts, value: p.requests, secondary: p.cachedRequests }))} />
            <div className="mt-2 flex gap-4 text-xs text-kumo-subtle">
              <span className="flex items-center gap-1.5"><span className="diff-swatch bg-kumo-line" />{t('requests')}</span>
              <span className="flex items-center gap-1.5"><span className="diff-swatch bg-kumo-brand" />{t('cachedRequests')}</span>
            </div>
          </div></Panel>
          <Panel><div className="p-3 sm:p-4">
            <TimeChart title={t('cachedPercent')} kind="line" granularity={data.granularity} max={100}
              format={(value) => value.toFixed(0) + '%'} color="var(--color-kumo-success)"
              points={data.http.map((p) => ({ ts: p.ts, value: p.requests ? (p.cachedRequests / p.requests) * 100 : 0 }))} />
          </div></Panel>
          <Panel><div className="p-3 sm:p-4">
            <TimeChart title={t('threats')} kind="bar" granularity={data.granularity} format={num} color="var(--color-kumo-danger)"
              points={data.http.map((p) => ({ ts: p.ts, value: p.threats }))} />
          </div></Panel>
          <Panel><div className="p-3 sm:p-4">
            <TimeChart title={t('dnsQueries')} kind="line" granularity={data.granularity} format={num} color="var(--color-kumo-info)"
              points={data.dns.map((p) => ({ ts: p.ts, value: p.queryCount }))} />
          </div></Panel>
          {hasSecurity && <Panel><div className="p-3 sm:p-4">
            <TimeChart title={t('an_securityEvents', { total: num(totals.securityEvents ?? 0) })} kind="bar" granularity={data.granularity} format={num}
              color="var(--color-kumo-line)" secondaryColor="var(--color-kumo-danger)"
              points={(data.security ?? []).map((p) => ({ ts: p.ts, value: p.block + p.challenge + p.other, secondary: p.block }))} />
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle">
              <span className="flex items-center gap-1.5"><span className="diff-swatch bg-kumo-line" />{t('an_securityAll')}</span>
              <span className="flex items-center gap-1.5"><span className="diff-swatch bg-kumo-danger" />{t('an_securityBlocked')}</span>
              {(data.security ?? []).some((p) => p.basis === 'sample') && <span>{t('an_securitySampled')}</span>}
            </div>
          </div></Panel>}
          {Object.keys(totals.statusCodes).length > 0 && hasSecurity && <StatusCodes codes={totals.statusCodes} format={num} />}
        </div>
        {Object.keys(totals.statusCodes).length > 0 && !hasSecurity && <StatusCodes codes={totals.statusCodes} format={num} />}
      </div>}
    {range !== 'archive' && <TrafficBreakdown zoneId={zoneId} range={range === '24h' ? '24h' : '7d'} />}
    <ArchivePanel zoneId={zoneId} canWrite={canWrite} />
  </div>;
}
