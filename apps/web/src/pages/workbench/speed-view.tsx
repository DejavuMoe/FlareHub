import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { DEFAULT_SPEED_REGION, SpeedTestSchema, pageInZone, type SpeedRegion } from '@flarehub/shared';
import {
  ArrowSquareOutIcon, CheckCircleIcon, DesktopIcon, DeviceMobileIcon, GaugeIcon, PlayIcon, SpinnerGapIcon, TrashIcon, WarningCircleIcon, XCircleIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../../components/access';
import { DataTable } from '../../components/data-table';
import { EmptyState, ListItem, Panel, RowActions, SkeletonBlock, SplitView, Toolbar } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { Segmented, SettingRow } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  pageKey, running, speedApi, speedKeys, type SpeedOverview, type SpeedPage, type SpeedReport, type SpeedTest,
} from '../../lib/api-observatory';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';

const route = getRouteApi('/_app/zones/$zoneId');

type Device = 'mobile' | 'desktop';
type Rating = 'good' | 'improve' | 'poor';
type TimedMetric = 'fcp' | 'lcp' | 'tbt' | 'si' | 'tti' | 'ttfb';

/** Lighthouse thresholds: at or under the first is good, at or under the second needs improvement. */
const THRESHOLDS: Record<TimedMetric | 'cls', [number, number]> = {
  fcp: [1800, 3000], lcp: [2500, 4000], cls: [0.1, 0.25], tbt: [200, 600], si: [3400, 5800], tti: [3800, 7300], ttfb: [800, 1800],
};
const METRICS: Array<TimedMetric | 'cls'> = ['lcp', 'fcp', 'cls', 'tbt', 'si', 'tti', 'ttfb'];

const scoreRating = (score: number): Rating => (score >= 90 ? 'good' : score >= 50 ? 'improve' : 'poor');
const metricRating = (metric: TimedMetric | 'cls', value: number): Rating => {
  const [good, improve] = THRESHOLDS[metric];
  return value <= good ? 'good' : value <= improve ? 'improve' : 'poor';
};
const RATING_TONE: Record<Rating, string> = { good: 'text-kumo-success', improve: 'text-kumo-warning', poor: 'text-kumo-danger' };
const RATING_ICON = { good: CheckCircleIcon, improve: WarningCircleIcon, poor: XCircleIcon };

function formatMetric(metric: TimedMetric | 'cls', value: number) {
  if (metric === 'cls') return value.toFixed(3);
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
}

/** A score in its rating colour, with the rating's icon so it never rests on colour alone. */
function Score({ report, size = 'sm' }: { report: SpeedReport | null | undefined; size?: 'sm' | 'lg' }) {
  const { t } = useTranslation();
  if (!report) return <span className="text-kumo-subtle">—</span>;
  if (report.state === 'RUNNING') return <SpinnerGapIcon className="animate-spin text-kumo-subtle" aria-label={t('sp_running')} />;
  if (report.state === 'FAILED' || report.performanceScore === null) {
    return <span className="text-kumo-danger" title={t('sp_failed')}><XCircleIcon aria-label={t('sp_failed')} /></span>;
  }
  const rating = scoreRating(report.performanceScore);
  const Icon = RATING_ICON[rating];
  return <span className={'inline-flex items-center gap-1 tabular-nums font-semibold ' + RATING_TONE[rating] + (size === 'lg' ? ' text-3xl' : '')}
    title={t('sp_rating_' + rating)}>
    <Icon size={size === 'lg' ? 22 : 13} weight="fill" aria-hidden />{report.performanceScore}
  </span>;
}

function useOverview(zoneId: string) {
  return useQuery({
    queryKey: speedKeys.overview(zoneId),
    queryFn: ({ signal }) => speedApi.overview(zoneId, signal),
    refetchInterval: (query) => (query.state.data?.pages.some((page) => running(page.latest)) ? 5000 : false),
  });
}

/** Observatory: the zone's tested pages on the left, the chosen page's latest run and history on the right. */
export function SpeedView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('tweaks:write');
  const search = route.useSearch();
  const navigate = useNavigate();
  const overview = useOverview(zoneId);
  const [adding, setAdding] = useState(false);
  const select = (key: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'analytics' as const, view: 'speed', item: key }), replace: true,
  });

  if (overview.isPending) return <SplitView list={<SkeletonBlock className="h-64" />}><SkeletonBlock className="h-96" /></SplitView>;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  const data = overview.data;
  const selected = data.pages.find((page) => pageKey(page) === search.item) ?? data.pages[0];
  const outOfTests = data.tests.remaining === 0;

  const quota = <span className="text-xs text-kumo-subtle tabular-nums">
    {t('sp_quota', { tests: data.tests.remaining ?? '–', testsLimit: data.tests.perPlan ?? '–', schedules: data.schedules.remaining ?? '–', schedulesLimit: data.schedules.perPlan ?? '–' })}
  </span>;
  const addButton = canWrite && <Button variant="primary" icon={PlayIcon} disabled={outOfTests} title={outOfTests ? t('sp_noTestsLeft') : undefined}
    onClick={() => setAdding(true)}>{t('sp_testPage')}</Button>;

  return <div className="grid gap-4">
    {data.pages.length === 0 ? <Panel>
      <EmptyState icon={GaugeIcon} title={t('sp_empty')} description={<>{t('sp_emptyHint')}<span className="mt-1 block">{quota}</span></>} action={addButton || undefined} />
    </Panel> : <>
      <Toolbar end={addButton}>{quota}{outOfTests && <span className="text-xs text-kumo-warning">{t('sp_noTestsLeft')}</span>}</Toolbar>
      <SplitView listWidth="20rem" list={<Panel title={t('sp_pages')}>
        <div role="list" aria-label={t('sp_pages')}>
          {data.pages.map((page) => <div role="listitem" key={pageKey(page)}>
            <ListItem selected={selected === page} onSelect={() => select(pageKey(page))} title={page.url}
              trailing={<>
                <DeviceMobileIcon size={13} className="text-kumo-subtle" aria-label={t('sp_mobile')} /><Score report={page.latest?.mobile} />
                <DesktopIcon size={13} className="ml-1 text-kumo-subtle" aria-label={t('sp_desktop')} /><Score report={page.latest?.desktop} />
              </>}
              meta={<>{page.region.label}{page.frequency ? ' · ' + t('sp_frequency_' + page.frequency) : ''}</>} />
          </div>)}
        </div>
      </Panel>}>
        {selected && <PageDetail key={pageKey(selected)} zoneId={zoneId} page={selected} overview={data} canWrite={canWrite}
          onGone={() => select(undefined)} />}
      </SplitView>
    </>}
    {adding && <NewTestDialog zoneId={zoneId} overview={data} onClose={() => setAdding(false)}
      onStarted={(key) => { setAdding(false); select(key); }} />}
  </div>;
}

function PageDetail({ zoneId, page, overview, canWrite, onGone }: {
  zoneId: string;
  page: SpeedPage;
  overview: SpeedOverview;
  canWrite: boolean;
  onGone: () => void;
}) {
  const { t } = useTranslation();
  const [device, setDevice] = useState<Device>('mobile');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const region = page.region.value as SpeedRegion;
  const testsKey = speedKeys.tests(zoneId, page.url, region);
  const history = useQuery({
    queryKey: testsKey,
    queryFn: ({ signal }) => speedApi.tests(zoneId, page.url, region, signal),
    refetchInterval: (query) => (running(query.state.data?.tests[0]) ? 5000 : false),
  });
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: speedKeys.overview(zoneId) }),
    queryClient.invalidateQueries({ queryKey: testsKey }),
  ]);
  const start = useMutation({
    mutationFn: () => speedApi.start(zoneId, { url: page.url, region }),
    onSuccess: () => { notify.success(t('sp_started')); return refresh(); },
  });
  const schedule = useMutation({
    mutationFn: async (on: boolean) => { if (on) await speedApi.schedule(zoneId, page.url, region); else await speedApi.unschedule(zoneId, page.url, region); },
    onSuccess: (_, on) => { notify.success(t(on ? 'sp_scheduled' : 'sp_unscheduled')); return refresh(); },
  });
  const remove = useMutation({
    mutationFn: () => speedApi.deleteTests(zoneId, page.url, region),
    onSuccess: (result) => {
      setConfirmDelete(false);
      notify.success(t('sp_deleted', { count: result.deleted }));
      if (!page.frequency) onGone();
      return refresh();
    },
  });

  const tests = history.data?.tests ?? (page.latest ? [page.latest] : []);
  const latest = tests[0] ?? null;
  const report = latest?.[device] ?? null;
  const busy = running(latest);
  const scheduleBlocked = !page.frequency && overview.schedules.remaining === 0;

  return <>
    <Panel title={<a href={`https://${page.url}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 hover:underline">
      {page.url}<ArrowSquareOutIcon size={14} aria-hidden /></a>}
      description={<>{t('sp_from', { region: page.region.label })}{latest?.date && <> · {t('sp_lastRun')} <IsoDate value={latest.date} /></>}</>}
      actions={<div className="flex items-center gap-1">
        {canWrite && <Button size="sm" icon={PlayIcon} loading={start.isPending} disabled={busy || overview.tests.remaining === 0}
          title={busy ? t('sp_runningHint') : overview.tests.remaining === 0 ? t('sp_noTestsLeft') : undefined}
          onClick={() => start.mutate()}>{t('sp_runAgain')}</Button>}
        {canWrite && <RowActions label={t('actions')} actions={[
          { label: t('sp_deleteHistory'), icon: TrashIcon, danger: true, disabled: busy, onSelect: () => { remove.reset(); setConfirmDelete(true); } },
        ]} />}
      </div>}>
      <div className="grid gap-2 px-4 pt-3 empty:hidden">
        <ErrorNotice error={start.error ?? schedule.error} />
      </div>
      <SettingRow label={t('sp_schedule')}
        description={page.frequency ? t('sp_scheduleOn_' + page.frequency, { region: page.region.label }) : scheduleBlocked ? t('sp_noSchedulesLeft') : t('sp_scheduleOff')}>
        <Switch aria-label={t('sp_schedule')} checked={!!page.frequency} disabled={!canWrite || schedule.isPending || scheduleBlocked}
          onCheckedChange={(on) => schedule.mutate(on)} />
      </SettingRow>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-hairline px-4 py-3">
        <Segmented label={t('sp_device')} value={device} onChange={setDevice} options={[
          { value: 'mobile', label: <span className="inline-flex items-center gap-1.5"><DeviceMobileIcon aria-hidden />{t('sp_mobile')}</span> },
          { value: 'desktop', label: <span className="inline-flex items-center gap-1.5"><DesktopIcon aria-hidden />{t('sp_desktop')}</span> },
        ]} />
      </div>
      <ReportView report={report} />
    </Panel>
    <Panel title={t('sp_history')} description={t('sp_historyHint')}>
      {history.isPending ? <SkeletonBlock className="m-4 h-40" />
        : history.isError ? <div className="p-4"><ErrorNotice error={history.error} retry={() => void history.refetch()} /></div>
          : <>
            <ScoreChart tests={tests} device={device} />
            <HistoryTable tests={tests} device={device} />
          </>}
    </Panel>
    {confirmDelete && <Confirm title={t('sp_deleteHistoryTitle')} description={t('sp_deleteHistoryPrompt', { url: page.url, count: tests.length })}
      action={t('sp_deleteHistory')} busy={remove.isPending} error={remove.error} onClose={() => setConfirmDelete(false)} onConfirm={() => remove.mutate()} />}
  </>;
}

function ReportView({ report }: { report: SpeedReport | null }) {
  const { t } = useTranslation();
  if (!report) return <EmptyState compact icon={GaugeIcon} title={t('sp_noReport')} />;
  if (report.state === 'RUNNING') {
    return <div className="flex items-center gap-2 p-4 text-sm text-kumo-subtle"><SpinnerGapIcon className="animate-spin" aria-hidden />{t('sp_runningHint')}</div>;
  }
  if (report.state === 'FAILED' || report.performanceScore === null) {
    const code = report.error?.code ?? 'UNKNOWN';
    return <div className="grid gap-1 p-4">
      <p className="m-0 flex items-center gap-1.5 text-sm font-medium text-kumo-danger"><XCircleIcon aria-hidden />{t('sp_error_' + code, { defaultValue: t('sp_error_UNKNOWN') })}</p>
      {report.error?.detail && <p className="m-0 text-xs text-kumo-subtle">{report.error.detail}</p>}
    </div>;
  }
  const rating = scoreRating(report.performanceScore);
  return <div className="grid gap-4 p-4 md:grid-cols-[10rem_minmax(0,1fr)]">
    <div className="grid content-start gap-1">
      <span className="text-xs text-kumo-subtle">{t('sp_performanceScore')}</span>
      <Score report={report} size="lg" />
      <span className={'text-xs ' + RATING_TONE[rating]}>{t('sp_rating_' + rating)}</span>
    </div>
    <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 xl:grid-cols-4">
      {METRICS.map((metric) => {
        const value = report[metric];
        const metricRatingValue = value === null ? null : metricRating(metric, value);
        const Icon = metricRatingValue ? RATING_ICON[metricRatingValue] : null;
        return <div key={metric} className="grid gap-0.5">
          <dt className="text-xs text-kumo-subtle" title={t('sp_metricHint_' + metric)}>{t('sp_metric_' + metric)}</dt>
          <dd className={'m-0 inline-flex items-center gap-1 text-sm font-medium tabular-nums ' + (metricRatingValue ? RATING_TONE[metricRatingValue] : 'text-kumo-subtle')}>
            {Icon && <Icon size={13} weight="fill" aria-label={t('sp_rating_' + metricRatingValue)} />}
            {value === null ? '—' : formatMetric(metric, value)}
          </dd>
        </div>;
      })}
    </dl>
  </div>;
}

/** Performance score over the page's runs, oldest to newest, with the 50 and 90 bands marked. */
function ScoreChart({ tests, device }: { tests: SpeedTest[]; device: Device }) {
  const { t, i18n } = useTranslation();
  const points = useMemo(() => tests.slice().reverse()
    .map((test) => ({ test, score: test[device]?.state === 'COMPLETE' ? test[device]?.performanceScore ?? null : null }))
    .filter((point): point is { test: SpeedTest; score: number } => point.score !== null), [tests, device]);
  if (points.length < 2) return <p className="m-0 px-4 py-3 text-xs text-kumo-subtle">{t('sp_chartNeedsTwo')}</p>;
  const width = 640;
  const height = 160;
  const pad = { top: 10, right: 12, bottom: 22, left: 32 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const x = (index: number) => pad.left + (index / (points.length - 1)) * innerW;
  const y = (score: number) => pad.top + innerH - (score / 100) * innerH;
  const date = (value: string | null) => (value ? new Date(value).toLocaleDateString(i18n.resolvedLanguage, { month: 'short', day: 'numeric' }) : '');
  const step = Math.max(1, Math.ceil(points.length / 6));
  const line = points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.score).toFixed(1)}`).join(' ');
  const title = t('sp_chartTitle', { device: t(device === 'mobile' ? 'sp_mobile' : 'sp_desktop') });
  return <figure className="m-0 grid gap-1 border-b border-kumo-hairline px-4 py-3">
    <figcaption className="text-sm font-medium">{title}</figcaption>
    <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={title}>
      <g className="chart-grid">
        {[50, 90].map((tick) => <line key={tick} x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} strokeDasharray="3 3" />)}
      </g>
      {[0, 50, 90].map((tick) => <text key={tick} className="chart-axis" x={pad.left - 6} y={y(tick) + 3} textAnchor="end">{tick}</text>)}
      {points.map((point, index) => index % step === 0 && <text key={point.test.id} className="chart-axis" x={x(index)} y={height - 6} textAnchor="middle">{date(point.test.date)}</text>)}
      <path d={line} fill="none" stroke="var(--color-kumo-brand)" strokeWidth={2} strokeLinejoin="round" />
      {points.map((point, index) => <g key={point.test.id}>
        <circle cx={x(index)} cy={y(point.score)} r={4} fill="var(--color-kumo-brand)" stroke="var(--color-kumo-base)" strokeWidth={2} />
        {/* A larger invisible target than the mark, so the tooltip is easy to hit. */}
        <circle cx={x(index)} cy={y(point.score)} r={12} fill="transparent">
          <title>{date(point.test.date)}: {point.score}</title>
        </circle>
      </g>)}
    </svg>
  </figure>;
}

function HistoryTable({ tests, device }: { tests: SpeedTest[]; device: Device }) {
  const { t } = useTranslation();
  return <DataTable label={t('sp_history')} minWidth="36rem" columns={[
    { header: t('sp_when'), width: '11rem' },
    { header: t('sp_mobile'), width: '5.5rem' },
    { header: t('sp_desktop'), width: '5.5rem' },
    { header: t('sp_column', { metric: 'LCP', device: t(device === 'mobile' ? 'sp_mobile' : 'sp_desktop') }) },
    { header: t('sp_column', { metric: 'CLS', device: t(device === 'mobile' ? 'sp_mobile' : 'sp_desktop') }) },
    { header: t('sp_trigger'), width: '6rem' },
  ]} empty={tests.length ? undefined : t('sp_noTests')}>
    {tests.map((test) => {
      const report = test[device];
      return <Table.Row key={test.id}>
        <Table.Cell><IsoDate value={test.date} /></Table.Cell>
        <Table.Cell><Score report={test.mobile} /></Table.Cell>
        <Table.Cell><Score report={test.desktop} /></Table.Cell>
        <Table.Cell className="tabular-nums">{report?.lcp != null ? formatMetric('lcp', report.lcp) : '—'}</Table.Cell>
        <Table.Cell className="tabular-nums">{report?.cls != null ? formatMetric('cls', report.cls) : '—'}</Table.Cell>
        <Table.Cell>{test.frequency ? <Badge variant="secondary">{t('sp_scheduledRun')}</Badge> : <span className="text-xs text-kumo-subtle">{t('sp_manualRun')}</span>}</Table.Cell>
      </Table.Row>;
    })}
  </DataTable>;
}

function NewTestDialog({ zoneId, overview, onClose, onStarted }: {
  zoneId: string;
  overview: SpeedOverview;
  onClose: () => void;
  onStarted: (key: string) => void;
}) {
  const { t } = useTranslation();
  const zone = overview.zone.name;
  const available = overview.regions.filter((region) => region.available);
  const [url, setUrl] = useState(zone);
  const [region, setRegion] = useState<string>(available.some((item) => item.value === DEFAULT_SPEED_REGION) ? DEFAULT_SPEED_REGION : available[0]?.value ?? DEFAULT_SPEED_REGION);
  const schema = useMemo(() => SpeedTestSchema.superRefine((value, ctx) => {
    if (!pageInZone(value.url, zone)) ctx.addIssue({ code: 'custom', path: ['url'], message: 'Outside the zone', params: { key: 'outsideZone' } });
  }), [zone]);
  const start = useMutation({
    mutationFn: (input: { url: string; region: SpeedRegion }) => speedApi.start(zoneId, input),
    onSuccess: ({ test }) => {
      notify.success(t('sp_started'));
      void queryClient.invalidateQueries({ queryKey: speedKeys.overview(zoneId) });
      onStarted(pageKey(test));
    },
  });
  const check = useFormCheck(schema, { url, region: region as SpeedRegion }, start.error);
  const locked = overview.regions.length - available.length;

  return <Modal title={t('sp_testPage')} description={t('sp_testPageHint')} onClose={onClose} busy={start.isPending} dirty={url !== zone}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => start.mutate(input))}>
      <Input label={t('sp_pageAddress')} value={url} placeholder={`${zone}/pricing`} spellCheck={false} autoFocus
        description={t('sp_pageAddressHint', { zone })} onChange={(event) => setUrl(event.target.value)} {...check.field('url')} />
      <Select label={t('sp_region')} value={region} onChange={setRegion} error={check.error('region')}
        description={locked ? t('sp_regionsLocked', { count: locked }) : undefined}
        options={available.map((item) => ({ value: item.value, label: `${item.label} (${item.value})` }))} />
      <p className="m-0 text-xs text-kumo-subtle">{t('sp_quotaShort', { count: overview.tests.remaining ?? 0 })}</p>
      <ErrorNotice error={start.error} fields={check.shownAt} />
      <FormActions submit={t('sp_start')} onClose={onClose} busy={start.isPending} />
    </form>
  </Modal>;
}
