import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, ChartLineIcon, GitBranchIcon, PulseIcon, TableIcon, WarningIcon } from '@phosphor-icons/react';
import { WORKER_ANALYTICS_RANGES, type WorkerAnalytics, type WorkerAnalyticsRange, type WorkerAnalyticsTotals } from '@flarehub/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../../components/data-table';
import { EmptyState, Panel, SkeletonBlock, Stat } from '../../components/layout';
import { ORDINAL_COLORS, OTHER_SERIES_COLOR, SERIES_COLORS, TimeSeriesChart, type ChartSeries } from '../../components/time-series-chart';
import { ErrorNotice } from '../../components/ui';
import { compactNumber, Segmented } from '../../components/workbench-ui';
import { workerVersionApi, workerVersionKeys } from '../../lib/api-worker-versions';
import { byAge, splitOf, useReleases, versionColor } from './worker-versions';

/** Error rate of a version this many times the other's (and at least 0.5 points above it) is called out. */
const ERROR_RATE_ALERT = 1.5;

function useFormats() {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const count = (value: number) => compactNumber(value, locale);
  const exact = (value: number) => new Intl.NumberFormat(locale).format(Math.round(value));
  const percent = (rate: number) => `${(rate * 100).toFixed(rate > 0 && rate < 0.01 ? 2 : 1)}%`;
  const ms = (value: number | null) => value === null ? '—'
    : value >= 1000 ? `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)} s` : `${value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0)} ms`;
  return { count, exact, percent, ms };
}

interface VersionLine {
  key: string;
  label: string;
  color: string;
  requests: number[];
  errors: number[];
}

/**
 * The versions to draw: those of the active deployment in their own colours (oldest first), every other version that
 * served traffic in the range folded into one neutral "other versions" series. Null when one version served it all.
 */
function versionLines(data: WorkerAnalytics, activeIds: string[], label: (id: string) => string, colorOf: (id: string) => string, other: string): VersionLine[] | null {
  if (data.versions.length < 2) return null;
  const lines: VersionLine[] = activeIds
    .map((id) => data.versions.find((v) => v.versionId === id))
    .filter((v): v is WorkerAnalytics['versions'][number] => Boolean(v))
    .map((v) => ({ key: v.versionId, label: label(v.versionId), color: colorOf(v.versionId), requests: v.series.map((p) => p.requests), errors: v.series.map((p) => p.errors) }));
  const rest = data.versions.filter((v) => !activeIds.includes(v.versionId));
  if (rest.length) {
    lines.push({
      key: 'other', label: other, color: OTHER_SERIES_COLOR,
      requests: data.series.map((_, i) => rest.reduce((sum, v) => sum + (v.series[i]?.requests ?? 0), 0)),
      errors: data.series.map((_, i) => rest.reduce((sum, v) => sum + (v.series[i]?.errors ?? 0), 0)),
    });
  }
  return lines.length >= 2 ? lines : null;
}

function Comparison({ data, ids, label, colorOf }: { data: WorkerAnalytics; ids: string[]; label: (id: string) => string; colorOf: (id: string) => string }) {
  const { t } = useTranslation();
  const f = useFormats();
  const rows = ids.map((id) => data.versions.find((v) => v.versionId === id)).filter((v): v is WorkerAnalytics['versions'][number] => Boolean(v));
  if (rows.length < 2) return null;
  const [stable, canary] = rows as [typeof rows[0], typeof rows[0]];
  const worse = canary.totals.requests > 0 && canary.totals.errorRate > stable.totals.errorRate * ERROR_RATE_ALERT && canary.totals.errorRate - stable.totals.errorRate >= 0.005;
  const total = rows.reduce((sum, row) => sum + row.totals.requests, 0);
  return <Panel title={t('wa_compareTitle')} description={t('wa_compareHelp')}>
    {worse && <p className="mx-4 mt-3 flex items-start gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm">
      <WarningIcon size={16} aria-hidden className="mt-0.5 flex-none text-kumo-warning" />
      {t('wa_canaryWorse', { version: label(canary.versionId), canary: f.percent(canary.totals.errorRate), stable: f.percent(stable.totals.errorRate), base: label(stable.versionId) })}
    </p>}
    <DataTable label={t('wa_compareTitle')} minWidth="46rem" columns={[
      { header: t('cmp_version'), width: '8rem' },
      { header: t('wa_shareOfRequests'), width: '8rem' },
      { header: t('wa_requests') },
      { header: t('wa_errors') },
      { header: t('wa_errorRate') },
      { header: t('wa_cpuP50') },
      { header: t('wa_cpuP99') },
    ]}>
      {rows.map((row) => <Table.Row key={row.versionId}>
        <Table.Cell><span className="flex items-center gap-2"><span aria-hidden className="size-2.5 rounded-[3px]" style={{ background: colorOf(row.versionId) }} />
          <span className="tabular font-medium">{label(row.versionId)}</span></span></Table.Cell>
        <Table.Cell className="tabular-nums">{total ? f.percent(row.totals.requests / total) : '—'}</Table.Cell>
        <Table.Cell className="tabular-nums">{f.exact(row.totals.requests)}</Table.Cell>
        <Table.Cell className="tabular-nums">{f.exact(row.totals.errors)}</Table.Cell>
        <Table.Cell className="tabular-nums">
          <span className="flex items-center gap-1.5">{f.percent(row.totals.errorRate)}
            {worse && row === canary && <Badge variant="warning"><WarningIcon size={11} className="mr-1" aria-hidden />{t('wa_higher')}</Badge>}</span>
        </Table.Cell>
        <Table.Cell className="tabular-nums">{f.ms(row.totals.cpuP50Ms)}</Table.Cell>
        <Table.Cell className="tabular-nums">{f.ms(row.totals.cpuP99Ms)}</Table.Cell>
      </Table.Row>)}
    </DataTable>
  </Panel>;
}

function SeriesTable({ data }: { data: WorkerAnalytics }) {
  const { t, i18n } = useTranslation();
  const f = useFormats();
  const when = (ts: number) => new Date(ts).toLocaleString(i18n.resolvedLanguage, data.granularity === 'day'
    ? { month: 'short', day: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return <Panel title={t('wa_tableTitle')}>
    <div className="max-h-[28rem] overflow-y-auto">
      <DataTable label={t('wa_tableTitle')} minWidth="44rem" columns={[
        { header: t('wa_time'), width: '10rem' },
        { header: t('wa_requests') },
        { header: t('wa_errors') },
        { header: t('wa_errorRate') },
        { header: t('wa_subrequests') },
        { header: t('wa_cpuP50') },
        { header: t('wa_cpuP99') },
      ]}>
        {[...data.series].reverse().map((point) => <Table.Row key={point.ts}>
          <Table.Cell>{when(point.ts)}</Table.Cell>
          <Table.Cell className="tabular-nums">{f.exact(point.requests)}</Table.Cell>
          <Table.Cell className="tabular-nums">{f.exact(point.errors)}</Table.Cell>
          <Table.Cell className="tabular-nums">{point.requests ? f.percent(point.errors / point.requests) : '—'}</Table.Cell>
          <Table.Cell className="tabular-nums">{f.exact(point.subrequests)}</Table.Cell>
          <Table.Cell className="tabular-nums">{f.ms(point.cpuP50Ms)}</Table.Cell>
          <Table.Cell className="tabular-nums">{f.ms(point.cpuP99Ms)}</Table.Cell>
        </Table.Row>)}
      </DataTable>
    </div>
  </Panel>;
}

function Tiles({ totals }: { totals: WorkerAnalyticsTotals }) {
  const { t } = useTranslation();
  const f = useFormats();
  return <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
    <Stat label={t('wa_requests')} value={f.count(totals.requests)} />
    <Stat label={t('wa_errorRate')} value={f.percent(totals.errorRate)} hint={t('wa_errorsCount', { count: totals.errors, formatted: f.exact(totals.errors) })} />
    <Stat label={t('wa_subrequests')} value={f.count(totals.subrequests)} hint={totals.requests ? t('wa_perRequest', { value: (totals.subrequests / totals.requests).toFixed(1) }) : undefined} />
    <Stat label={t('wa_cpuP50')} value={f.ms(totals.cpuP50Ms)} />
    <Stat label={t('wa_cpuP99')} value={f.ms(totals.cpuP99Ms)} />
  </div>;
}

export function WorkerAnalyticsTab({ accountId, name, onView }: { accountId: string; name: string; onView: (view: 'logs' | 'versions') => void }) {
  const { t, i18n } = useTranslation();
  const f = useFormats();
  const [range, setRange] = useState<WorkerAnalyticsRange>('24h');
  const [table, setTable] = useState(false);
  const { active, numberOf, label } = useReleases(accountId, name);
  const analytics = useQuery({
    queryKey: workerVersionKeys.analytics(accountId, name, range),
    queryFn: ({ signal }) => workerVersionApi.analytics(accountId, name, range, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const data = analytics.data;
  const colorOf = versionColor(active, numberOf);
  const activeIds = byAge(active?.versions ?? [], numberOf).map((v) => v.versionId);
  const pair = splitOf(active, numberOf);
  const lines = data ? versionLines(data, activeIds, label, colorOf, t('wa_otherVersions')) : null;
  const locale = i18n.resolvedLanguage;
  const timestamps = data?.series.map((p) => p.ts) ?? [];
  const rate = (errors: number, requests: number) => (requests ? (errors / requests) * 100 : null);

  const requestSeries: ChartSeries[] = lines
    ? lines.map((line) => ({ key: line.key, label: line.label, color: line.color, values: line.requests }))
    : [{ key: 'requests', label: t('wa_requests'), color: SERIES_COLORS[0], values: data?.series.map((p) => p.requests) ?? [] }];
  const errorSeries: ChartSeries[] = lines
    ? lines.map((line) => ({ key: line.key, label: line.label, color: line.color, values: line.requests.map((requests, i) => rate(line.errors[i] ?? 0, requests)) }))
    : [{ key: 'errors', label: t('wa_errorRate'), color: SERIES_COLORS[0], values: data?.series.map((p) => rate(p.errors, p.requests)) ?? [] }];
  const cpuSeries: ChartSeries[] = [
    { key: 'p50', label: 'p50', color: ORDINAL_COLORS.low, values: data?.series.map((p) => p.cpuP50Ms) ?? [] },
    { key: 'p99', label: 'p99', color: ORDINAL_COLORS.high, values: data?.series.map((p) => p.cpuP99Ms) ?? [] },
  ];

  return <div className="grid gap-4">
    <div className="flex flex-wrap items-center gap-3">
      <Segmented label={t('timeRange')} value={range} onChange={setRange}
        options={WORKER_ANALYTICS_RANGES.map((value) => ({ value, label: t('range_' + value) }))} />
      {data && <span className="text-xs text-kumo-subtle">
        {new Date(data.since).toLocaleString(locale)} → {new Date(data.until).toLocaleString(locale)} · {t(data.granularity === 'day' ? 'wa_byDay' : 'wa_byHour')}
      </span>}
      <div className="ms-auto flex gap-2">
        <Button size="sm" icon={TableIcon} aria-pressed={table} onClick={() => setTable(!table)}>{table ? t('wa_hideTable') : t('wa_showTable')}</Button>
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={analytics.isFetching} onClick={() => void analytics.refetch()}>{t('refresh')}</Button>
      </div>
    </div>

    {pair && <div className="flex flex-wrap items-center gap-3 rounded-lg bg-kumo-tint px-3 py-2.5 text-sm">
      <GitBranchIcon size={16} aria-hidden className="flex-none text-kumo-brand" />
      <span className="min-w-0 flex-1">{t('wa_splitActive', {
        canary: label(pair.canary.versionId), canaryShare: pair.canary.percentage, stable: label(pair.stable.versionId), stableShare: pair.stable.percentage,
      })}</span>
      <Button size="sm" icon={PulseIcon} onClick={() => onView('logs')}>{t('wv_watchLogs')}</Button>
      <Button size="sm" variant="ghost" onClick={() => onView('versions')}>{t('wa_manageRollout')}</Button>
    </div>}

    {analytics.isPending ? <div className="grid gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">{Array.from({ length: 5 }, (_, i) => <SkeletonBlock key={i} className="h-[5.25rem]" />)}</div>
      <div className="grid gap-4 xl:grid-cols-2">{Array.from({ length: 4 }, (_, i) => <SkeletonBlock key={i} className="h-64" />)}</div>
    </div> : analytics.isError ? <ErrorNotice error={analytics.error} retry={() => void analytics.refetch()} />
      : data && <div className={'grid gap-4 transition-opacity ' + (analytics.isPlaceholderData ? 'opacity-60' : '')}>
        <Tiles totals={data.totals} />
        {data.totals.requests === 0 ? <div className="panel"><EmptyState icon={ChartLineIcon} title={t('wa_empty')} description={t('wa_emptyHint')} /></div> : <>
          <div className="grid gap-4 xl:grid-cols-2">
            <Panel><div className="p-3 sm:p-4">
              <TimeSeriesChart title={lines ? t('wa_requestsByVersion') : t('wa_requests')} kind="column" granularity={data.granularity}
                timestamps={timestamps} series={requestSeries} format={f.count} />
            </div></Panel>
            <Panel><div className="p-3 sm:p-4">
              <TimeSeriesChart title={lines ? t('wa_errorRateByVersion') : t('wa_errorRate')} kind="line" granularity={data.granularity}
                timestamps={timestamps} series={errorSeries} format={(value) => `${value.toFixed(value > 0 && value < 1 ? 2 : 1)}%`} />
            </div></Panel>
            <Panel><div className="p-3 sm:p-4">
              <TimeSeriesChart title={t('wa_cpuTime')} kind="line" granularity={data.granularity} timestamps={timestamps} series={cpuSeries} format={f.ms} />
            </div></Panel>
            <Panel><div className="p-3 sm:p-4">
              <TimeSeriesChart title={t('wa_subrequests')} kind="column" granularity={data.granularity} timestamps={timestamps}
                series={[{ key: 'subrequests', label: t('wa_subrequests'), color: SERIES_COLORS[0], values: data.series.map((p) => p.subrequests) }]} format={f.count} />
            </div></Panel>
          </div>
          {pair && <Comparison data={data} ids={activeIds} label={label} colorOf={colorOf} />}
          {data.versions.length === 0 && pair && <p className="text-xs text-kumo-subtle">{t('wa_noVersionBreakdown')}</p>}
          {table && <SeriesTable data={data} />}
          <p className="text-xs text-kumo-subtle">{t('wa_cpuNote')}</p>
        </>}
      </div>}
  </div>;
}
