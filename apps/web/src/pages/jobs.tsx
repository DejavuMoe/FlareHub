import { Table } from '@cloudflare/kumo/components/table';
import { ArrowRightIcon, QueueIcon } from '@phosphor-icons/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../components/data-table';
import { EmptyState, PageHeader, Panel, SkeletonRows } from '../components/layout';
import { DateValue, ErrorNotice, Modal } from '../components/ui';
import { JobStatusBadge, Segmented } from '../components/workbench-ui';
import { blueprintsApi, type BulkJobStatus } from '../lib/api';
import { jobKeys, jobsApi, type JobFilter, type JobSummary } from '../lib/api-jobs';
import { pollUnlessLive, useLive } from '../lib/live-state';

const route = getRouteApi('/_app/jobs');
const FILTERS: JobFilter[] = ['all', 'active', 'finished'];
const RUNNING: ReadonlySet<BulkJobStatus> = new Set(['queued', 'running']);

/** How long a job ran (or has been running), in the person's language. */
function useDuration() {
  const { i18n } = useTranslation();
  return (job: JobSummary) => {
    const start = job.startedAt ?? job.createdAt;
    const end = job.finishedAt ?? (RUNNING.has(job.status) ? Date.now() : null);
    if (!end) return '—';
    const seconds = Math.max(0, Math.round((end - start) / 1000));
    const [value, unit] = seconds < 60 ? [seconds, 'second'] : seconds < 3600 ? [Math.round(seconds / 60), 'minute'] : [Math.round(seconds / 360) / 10, 'hour'];
    return new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'unit', unit, unitDisplay: 'short' }).format(value);
  };
}

/** What a job does, in a few words: its kind and what it was asked. */
function useJobTitle(blueprintNames: Map<string, string>) {
  const { t } = useTranslation();
  return (job: JobSummary) => {
    if (job.kind === 'blueprint_apply') {
      const name = job.blueprintId ? blueprintNames.get(job.blueprintId) : undefined;
      return { kind: t('jb_kind_blueprint_apply'), detail: name ?? null };
    }
    if (job.kind === 'dns_bulk_replace') {
      const { find, replace } = job.params as { find?: string; replace?: string };
      return { kind: t('jb_kind_dns_bulk_replace'), detail: find !== undefined ? `${find} → ${replace ?? ''}` : null };
    }
    if (job.kind === 'rule_pack_apply') {
      const { pack, version } = job.params as { pack?: string; version?: string };
      return { kind: t('jb_kind_rule_pack_apply'), detail: pack ? `${pack} ${version ?? ''}`.trim() : null };
    }
    return { kind: job.kind, detail: null };
  };
}

function Progress({ job }: { job: JobSummary }) {
  const { t } = useTranslation();
  const done = job.okItems + job.failedItems + job.skippedItems;
  const share = (n: number) => (job.totalItems ? (n / job.totalItems) * 100 : 0);
  return <div className="grid min-w-0 gap-1">
    <div className="flex h-1.5 overflow-hidden rounded-full bg-kumo-recessed" role="progressbar" aria-label={t('progress')}
      aria-valuemin={0} aria-valuemax={job.totalItems} aria-valuenow={done}>
      <span className="h-full bg-kumo-success" style={{ width: share(job.okItems) + '%' }} />
      <span className="h-full bg-kumo-warning" style={{ width: share(job.skippedItems) + '%' }} />
      <span className="h-full bg-kumo-danger" style={{ width: share(job.failedItems) + '%' }} />
    </div>
    <span className="text-xs tabular-nums text-kumo-subtle">
      {t('jb_progress', { done, total: job.totalItems })}
      {job.failedItems > 0 && <> · <span className="text-kumo-danger">{t('jb_failedCount', { count: job.failedItems })}</span></>}
      {job.skippedItems > 0 && <> · {t('jb_skippedCount', { count: job.skippedItems })}</>}
    </span>
  </div>;
}

function JobDetail({ jobId, title, onClose }: { jobId: string; title: string; onClose: () => void }) {
  const { t } = useTranslation();
  const job = useQuery({
    queryKey: jobKeys.detail(jobId),
    queryFn: ({ signal }) => jobsApi.get(jobId, signal),
    refetchInterval: (query) => (RUNNING.has(query.state.data?.job.status ?? 'queued') ? pollUnlessLive(2_000)() : false),
  });
  return <Modal title={title} description={<code className="text-xs">{jobId}</code>} onClose={onClose} size="xl">
    {job.isPending ? <SkeletonRows rows={5} columns={4} />
      : job.isError ? <ErrorNotice error={job.error} retry={() => void job.refetch()} />
        : <div className="grid gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <JobStatusBadge value={job.data.job.status} />
            <div className="min-w-48 flex-1"><Progress job={{ ...job.data.job, createdByName: null }} /></div>
          </div>
          {!job.data.items.length ? <p className="text-sm text-kumo-subtle">{t('jb_noItems')}</p>
            : <DataTable label={t('jb_items')} layout="auto" columns={[
              { header: t('zone') }, { header: t('jb_target') }, { header: t('status') }, { header: t('updatedAt') },
            ]}>
              {job.data.items.map((item) => <Table.Row key={item.id}>
                <Table.Cell><Link to="/zones/$zoneId" params={{ zoneId: item.cfZoneId }} className="text-kumo-link hover:underline">{item.zoneName}</Link></Table.Cell>
                <Table.Cell><span className="block max-w-72 truncate font-mono text-xs" title={item.target}>{item.target}</span></Table.Cell>
                <Table.Cell>
                  <JobStatusBadge value={item.status} />
                  {item.error && <div className="mt-1 line-clamp-2 max-w-80 text-xs text-kumo-danger" title={item.error}>{item.error}</div>}
                </Table.Cell>
                <Table.Cell><DateValue value={item.updatedAt} /></Table.Cell>
              </Table.Row>)}
            </DataTable>}
        </div>}
  </Modal>;
}

export function JobsPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const live = useLive();
  const duration = useDuration();
  const filter: JobFilter = search.view === 'active' || search.view === 'finished' ? search.view : 'all';
  const jobs = useQuery({
    queryKey: jobKeys.list(filter),
    queryFn: ({ signal }) => jobsApi.list(filter, signal),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => pollUnlessLive(query.state.data?.jobs.some((job) => RUNNING.has(job.status)) ? 3_000 : 30_000)(),
  });
  const blueprints = useQuery({ queryKey: ['blueprints', 'list'], queryFn: ({ signal }) => blueprintsApi.list(signal), staleTime: 60_000 });
  const names = new Map((blueprints.data?.blueprints ?? []).map((blueprint) => [blueprint.id, blueprint.name]));
  const title = useJobTitle(names);
  const open = (id: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: id }) });
  const selected = jobs.data?.jobs.find((job) => job.id === search.item);

  const rows = jobs.data?.jobs ?? [];
  return <>
    <PageHeader title={t('nav_jobs')} description={t('jb_pageDescription')}
      meta={<span className="inline-flex items-center gap-1.5 text-xs text-kumo-subtle">
        <span className={'size-2 rounded-full ' + (live ? 'bg-kumo-success' : 'bg-kumo-line')} aria-hidden />
        {live ? t('jb_live') : t('jb_polling')}
      </span>} />
    <Segmented label={t('jb_filter')} size="base" className="justify-self-start" value={filter}
      onChange={(next) => void navigate({ search: (prev) => ({ ...prev, view: next === 'all' ? undefined : next, item: undefined }), replace: true })}
      options={FILTERS.map((value) => ({ value, label: t('jb_filter_' + value) }))} />
    <Panel>
      {jobs.isPending ? <SkeletonRows rows={6} columns={6} />
        : jobs.isError ? <div className="p-4"><ErrorNotice error={jobs.error} retry={() => void jobs.refetch()} /></div>
          : <DataTable label={t('nav_jobs')} minWidth="62rem" columns={[
            { header: t('jb_job') },
            { header: t('status'), width: '9rem' },
            { header: t('progress'), width: '22%' },
            { header: t('jb_startedBy'), width: '11rem' },
            { header: t('jb_createdAt'), width: '10.5rem' },
            { header: t('jb_duration'), width: '6rem' },
            { header: <span className="sr-only">{t('actions')}</span>, width: '3rem' },
          ]} empty={rows.length ? undefined : <EmptyState icon={QueueIcon}
            title={filter === 'active' ? t('jb_noneActive') : filter === 'finished' ? t('jb_noneFinished') : t('jb_none')}
            description={t('jb_noneHint')} />}>
            {rows.map((job) => {
              const { kind, detail } = title(job);
              return <Table.Row key={job.id} className="cursor-pointer" onClick={() => open(job.id)}>
                <Table.Cell>
                  <button type="button" className="grid min-w-0 gap-0.5 text-left focus-visible:outline-2 focus-visible:outline-kumo-brand"
                    onClick={(event) => { event.stopPropagation(); open(job.id); }}>
                    <span className="truncate font-medium">{kind}</span>
                    {detail && <span className="truncate font-mono text-xs text-kumo-subtle">{detail}</span>}
                  </button>
                </Table.Cell>
                <Table.Cell><JobStatusBadge value={job.status} /></Table.Cell>
                <Table.Cell><Progress job={job} /></Table.Cell>
                <Table.Cell><span className="block truncate text-sm">{job.createdByName ?? '—'}</span></Table.Cell>
                <Table.Cell><DateValue value={job.createdAt} /></Table.Cell>
                <Table.Cell className="tabular-nums text-sm">{duration(job)}</Table.Cell>
                <Table.Cell className="text-right"><ArrowRightIcon size={14} aria-hidden className="text-kumo-subtle" /></Table.Cell>
              </Table.Row>;
            })}
          </DataTable>}
    </Panel>
    {search.item && <JobDetail jobId={search.item} title={selected ? title(selected).kind : t('bulkJob')} onClose={() => open(undefined)} />}
  </>;
}
