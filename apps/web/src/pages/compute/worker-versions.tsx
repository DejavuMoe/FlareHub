import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, ArrowUpIcon, ChartLineIcon, CopyIcon, EyeIcon, GitBranchIcon, PulseIcon, RocketLaunchIcon,
} from '@phosphor-icons/react';
import {
  CreateWorkerDeploymentSchema, WORKER_DEPLOYMENT_MESSAGE_MAX, WORKER_ROLLOUT_STEPS, type CreateWorkerDeploymentInput, type WorkerVersionBinding,
} from '@flarehub/shared';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trunc, useCanWriteCompute, VarTypeBadge, VarValue } from '../../components/compute-ui';
import { DataTable } from '../../components/data-table';
import { DetailList, EmptyState, Panel, PanelError, RowActions, SkeletonBlock, SkeletonRows } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { OTHER_SERIES_COLOR, SERIES_COLORS } from '../../components/time-series-chart';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { computeApi, computeKeys, invalidateWorker, type WorkerDeployment, type WorkerVersion } from '../../lib/api-compute';
import { workerVersionApi, workerVersionKeys } from '../../lib/api-worker-versions';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { notifyWithUndo } from '../../lib/undo';

type Split = Array<{ versionId: string; percentage: number }>;
type DeploymentList = { deployments: WorkerDeployment[] };

const shortId = (id: string) => id.slice(0, 8);
const round2 = (value: number) => Math.round(value * 100) / 100;

function copyText(text: string, done: string) {
  void navigator.clipboard.writeText(text).then(() => notify.success(done), () => undefined);
}

// =======================================================================================
// Shared state of the versions and analytics tabs
// =======================================================================================

/** Deployments, versions (paged) and how to name a version, for one Worker. */
export function useReleases(accountId: string, name: string) {
  const deployments = useQuery({
    queryKey: computeKeys.worker(accountId, name, 'deployments'),
    queryFn: ({ signal }) => computeApi.workerDeployments(accountId, name, signal),
  });
  const versions = useInfiniteQuery({
    queryKey: computeKeys.worker(accountId, name, 'versions'),
    queryFn: ({ pageParam, signal }) => computeApi.versions(accountId, name, pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
  });
  const versionList = useMemo(() => versions.data?.pages.flatMap((page) => page.versions) ?? [], [versions.data]);
  const numbers = useMemo(() => new Map(versionList.map((v) => [v.id, v.number])), [versionList]);
  const active = deployments.data?.deployments[0];
  const numberOf = (id: string) => numbers.get(id) ?? null;
  const label = (id: string) => (numbers.get(id) != null ? `#${numbers.get(id)}` : shortId(id));
  return { deployments, versions, versionList, active, numberOf, label };
}

/** The versions of a deployment, oldest first: the order their colours follow, here and in the analytics. */
export function byAge(split: Split, numberOf: (id: string) => number | null): Split {
  return [...split].sort((a, b) => (numberOf(a.versionId) ?? 0) - (numberOf(b.versionId) ?? 0));
}

/** A version's colour: its slot within the active deployment (oldest first), anything else neutral. */
export function versionColor(active: WorkerDeployment | undefined, numberOf: (id: string) => number | null) {
  const order = byAge(active?.versions ?? [], numberOf).map((v) => v.versionId);
  return (versionId: string) => (order.includes(versionId) ? SERIES_COLORS[order.indexOf(versionId)] ?? OTHER_SERIES_COLOR : OTHER_SERIES_COLOR);
}

/** The two versions of a gradual deployment, or null when one version serves everything. */
export function splitOf(active: WorkerDeployment | undefined, numberOf: (id: string) => number | null) {
  if (!active || active.versions.length < 2) return null;
  const [stable, canary] = byAge(active.versions, numberOf);
  return { stable: stable!, canary: canary! };
}

/**
 * One whole split into its versions: a bar per share, 2px apart, with each version named below (number, share and
 * message), so the split never depends on colour alone.
 */
export function SplitBar({ split, label, colorOf, describe }: {
  split: Split;
  label: (versionId: string) => string;
  colorOf: (versionId: string) => string;
  describe?: (versionId: string) => string | null;
}) {
  const { t } = useTranslation();
  return <div className="grid gap-2">
    <div role="img" aria-label={t('wv_splitAria', { split: split.map((v) => `${label(v.versionId)} ${v.percentage}%`).join(', ') })}
      className="flex h-7 w-full gap-0.5 overflow-hidden rounded">
      {split.map((v) => <div key={v.versionId} className="grid min-w-1.5 place-items-center rounded-[4px] text-xs font-medium text-white"
        style={{ flexGrow: v.percentage, flexBasis: 0, background: colorOf(v.versionId) }}>
        {v.percentage >= 18 && <span aria-hidden className="tabular-nums">{label(v.versionId)} · {v.percentage}%</span>}
      </div>)}
    </div>
    <ul className="grid gap-1 text-sm">
      {split.map((v) => <li key={v.versionId} className="flex min-w-0 items-center gap-2">
        <span aria-hidden className="size-2.5 flex-none rounded-[3px]" style={{ background: colorOf(v.versionId) }} />
        <strong className="tabular-nums">{v.percentage}%</strong>
        <span className="tabular-nums font-medium">{label(v.versionId)}</span>
        {describe?.(v.versionId) && <span className="min-w-0 truncate text-kumo-subtle">{describe(v.versionId)}</span>}
      </li>)}
    </ul>
  </div>;
}

// =======================================================================================
// Deploying: one mutation for the dialog, promotion and rollback, with an optimistic history and undo
// =======================================================================================

function useDeploy(accountId: string, name: string, label: (id: string) => string, onDeployed?: (split: Split) => void) {
  const { t } = useTranslation();
  const key = computeKeys.worker(accountId, name, 'deployments');
  const describe = (split: Split) => split.map((v) => t('wv_splitPart', { version: label(v.versionId), percentage: v.percentage })).join(', ');
  const mutation = useMutation({
    mutationFn: (input: CreateWorkerDeploymentInput) => workerVersionApi.deploy(accountId, name, input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<DeploymentList>(key);
      if (previous) {
        const pending: WorkerDeployment = {
          id: 'pending', createdOn: new Date().toISOString(), source: 'api', strategy: 'percentage', authorEmail: null,
          message: input.message ?? null, triggeredBy: 'deployment', versions: input.versions.map((v) => ({ versionId: v.versionId, percentage: v.percentage })),
        };
        queryClient.setQueryData<DeploymentList>(key, { ...previous, deployments: [pending, ...previous.deployments] });
      }
      return { previous };
    },
    onError: (_error, _input, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
    },
    onSuccess: ({ deployment }, input, context) => {
      queryClient.setQueryData<DeploymentList>(key, (data) => data && { ...data, deployments: data.deployments.map((d) => (d.id === 'pending' ? deployment : d)) });
      void invalidateWorker(accountId, name);
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(accountId) });
      const before = context?.previous?.deployments[0]?.versions;
      const split = input.versions.map((v) => ({ versionId: v.versionId, percentage: v.percentage }));
      const message = t('wv_deployed', { name, split: describe(split) });
      if (before?.length) notifyWithUndo(message, () => mutation.mutate({ versions: before }));
      else notify.success(message);
      onDeployed?.(split);
    },
  });
  return mutation;
}

// =======================================================================================
// Gradual deployment dialog
// =======================================================================================

export interface RolloutPlan {
  target: string;
  base: string;
  percentage: number;
}

function RolloutDialog({ accountId, name, versions, plan, label, colorOf, onClose, onDeployed }: {
  accountId: string;
  name: string;
  versions: WorkerVersion[];
  plan: RolloutPlan;
  label: (id: string) => string;
  colorOf: (versionId: string, split: Split) => string;
  onClose: () => void;
  onDeployed: (split: Split) => void;
}) {
  const { t } = useTranslation();
  const [target, setTarget] = useState(plan.target);
  const [base, setBase] = useState(plan.base);
  const [share, setShare] = useState(String(plan.percentage));
  const [message, setMessage] = useState('');
  const percentage = Number(share.replace(',', '.'));
  const all = percentage === 100;
  const split: Split = all ? [{ versionId: target, percentage: 100 }] : [{ versionId: target, percentage }, { versionId: base, percentage: round2(100 - percentage) }];
  const values: CreateWorkerDeploymentInput = { versions: split, message: message || undefined, intent: all ? 'promote' : 'gradual' };
  const deploy = useDeploy(accountId, name, label, (deployed) => { onDeployed(deployed); onClose(); });
  const fields = ['versions.0.versionId', 'versions.0.percentage', 'versions.1.versionId', 'versions.1.percentage', 'message'] as const;
  const check = useFormCheck(CreateWorkerDeploymentSchema, values, deploy.error, { fields });
  const options = versions.map((v) => ({
    value: v.id,
    label: `${v.number != null ? `#${v.number}` : shortId(v.id)}${v.tag ? ` · ${v.tag}` : ''}${v.message ? ` · ${v.message.length > 60 ? `${v.message.slice(0, 57)}…` : v.message}` : ''}`,
  }));
  const preview = Number.isFinite(percentage) && percentage > 0 && percentage <= 100 && (all || base !== target)
    ? byAge(split, (id) => versions.find((v) => v.id === id)?.number ?? null) : null;
  const shareError = check.field('versions.0.percentage').error ?? check.field('versions.1.percentage').error;

  return <Modal title={t('wv_rolloutTitle', { name })} description={t('wv_rolloutDescription')} busy={deploy.isPending} onClose={onClose}
    dirty={target !== plan.target || base !== plan.base || share !== String(plan.percentage) || Boolean(message)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => deploy.mutate(input))}>
      <Select label={t('wv_newVersion')} value={target} onChange={setTarget} options={options} description={t('wv_newVersionHint')}
        error={check.field('versions.0.versionId').error} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('wv_share')}</span>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented label={t('wv_share')} value={String(percentage)} onChange={setShare}
            options={[...WORKER_ROLLOUT_STEPS, 100].map((step) => ({ value: String(step), label: `${step}%` }))} />
          <div className="w-28">
            <Input aria-label={t('wv_shareCustom')} inputMode="decimal" value={share} onChange={(event) => setShare(event.target.value)}
              error={shareError} aria-invalid={shareError ? true : undefined} />
          </div>
        </div>
        <p className="text-sm text-kumo-subtle">{all ? t('wv_shareAllHint') : t('wv_shareHint')}</p>
      </div>
      {!all && <Select label={t('wv_baseVersion')} value={base} onChange={setBase} options={options} description={t('wv_baseVersionHint', { percentage: Number.isFinite(percentage) ? round2(100 - percentage) : '—' })}
        error={check.field('versions.1.versionId').error} />}
      {preview && <div className="rounded-lg p-3 ring ring-kumo-hairline">
        <p className="mb-2 text-xs font-medium text-kumo-subtle">{t('wv_preview')}</p>
        <SplitBar split={preview} label={label} colorOf={(id) => colorOf(id, preview)}
          describe={(id) => versions.find((v) => v.id === id)?.message ?? null} />
      </div>}
      <Input label={t('cmp_deploymentMessage')} value={message} maxLength={WORKER_DEPLOYMENT_MESSAGE_MAX} placeholder={t('wv_messagePlaceholder')}
        onChange={(event) => setMessage(event.target.value)} description={t('cmp_deploymentMessageHelp')} {...check.field('message')} />
      <ErrorNotice error={deploy.error} fields={check.shownAt} />
      <FormActions submit={all ? t('wv_deployAll') : t('wv_deploySplit', { percentage })} onClose={onClose} busy={deploy.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Version detail
// =======================================================================================

const TARGET_KEYS = ['namespace_id', 'id', 'database_id', 'bucket_name', 'service', 'queue_name', 'index_name', 'class_name', 'dataset', 'workflow_name', 'namespace', 'certificate_id', 'pipeline'];

function bindingValue(binding: WorkerVersionBinding) {
  if (binding.type === 'plain_text') return <VarValue value={binding.text} secret={false} />;
  if (binding.type === 'json') return <VarValue value={binding.json} secret={false} />;
  if (binding.redacted) return <VarValue value={undefined} secret />;
  const target = TARGET_KEYS.filter((key) => typeof binding[key] === 'string' && binding[key]).map((key) => `${key}=${String(binding[key])}`).join(' · ');
  return <Trunc mono title={target}>{target || '—'}</Trunc>;
}

function VersionDetailDialog({ accountId, name, version, traffic, canWrite, onDeploy, onClose }: {
  accountId: string;
  name: string;
  version: WorkerVersion;
  traffic: number;
  canWrite: boolean;
  onDeploy: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const detail = useQuery({
    queryKey: workerVersionKeys.version(accountId, name, version.id),
    queryFn: ({ signal }) => workerVersionApi.version(accountId, name, version.id, signal),
    staleTime: 5 * 60_000,
  });
  const data = detail.data?.version;
  const title = version.number != null ? t('wv_versionTitle', { number: version.number }) : shortId(version.id);
  return <Modal title={title} size="xl" onClose={onClose}
    description={traffic > 0 ? t('wv_versionServing', { percentage: traffic }) : t('wv_versionIdle')}>
    <div className="grid gap-5">
      <DetailList items={[
        [t('cmp_versionId'), <span className="flex items-center gap-2"><span className="fh-mono text-xs">{version.id}</span>
          <Button size="xs" variant="ghost" shape="square" icon={CopyIcon} aria-label={t('cmp_copyVersionId')} onClick={() => copyText(version.id, t('cmp_copied'))} /></span>],
        [t('created'), <IsoDate value={version.createdOn} />],
        [t('cmp_author'), version.authorEmail ?? '—'],
        [t('source'), version.source ?? '—'],
        version.tag ? [t('wv_tag'), <Badge variant="info">{version.tag}</Badge>] : null,
        version.message ? [t('cmp_message'), <span className="whitespace-pre-wrap break-words">{version.message}</span>] : null,
        data?.triggeredBy ? [t('wv_triggeredBy'), t('wv_trigger_' + data.triggeredBy, { defaultValue: data.triggeredBy })] : null,
      ]} />
      {detail.isPending ? <SkeletonBlock className="h-48" />
        : detail.isError ? <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />
          : data && <>
            <section className="grid gap-2">
              <h3 className="text-sm font-semibold">{t('wv_runtime')}</h3>
              <DetailList items={[
                [t('cmp_compatDate'), <span className="fh-mono">{data.compatibilityDate ?? '—'}</span>],
                [t('wv_compatFlags'), data.compatibilityFlags.length
                  ? <span className="flex flex-wrap gap-1">{data.compatibilityFlags.map((flag) => <Badge key={flag} variant="outline"><span className="fh-mono">{flag}</span></Badge>)}</span>
                  : <span className="text-kumo-subtle">{t('wv_noFlags')}</span>],
                [t('cmp_usageModel'), data.usageModel ? t('cmp_usage_' + data.usageModel, { defaultValue: data.usageModel }) : '—'],
                [t('cmp_handlers'), data.handlers.length ? <span className="flex flex-wrap gap-1">{data.handlers.map((h) => <Badge key={h} variant="outline">{h}</Badge>)}</span> : '—'],
                [t('wv_contentHash'), data.etag ? <span className="fh-mono text-xs" title={data.etag}>{data.etag.slice(0, 16)}</span> : '—'],
              ]} />
            </section>
            <section className="grid gap-2">
              <h3 className="text-sm font-semibold">{t('wv_bindings', { count: data.bindings.length })}</h3>
              <DataTable label={t('cmp_bindings')} minWidth="36rem" columns={[
                { header: t('name'), width: '30%' },
                { header: t('cmp_type'), width: '10rem' },
                { header: t('wv_valueOrTarget') },
              ]} empty={data.bindings.length ? undefined : t('cmp_noBindings')}>
                {data.bindings.map((binding) => <Table.Row key={binding.type + ':' + binding.name}>
                  <Table.Cell><Trunc mono>{binding.name}</Trunc></Table.Cell>
                  <Table.Cell><VarTypeBadge type={binding.type} /></Table.Cell>
                  <Table.Cell>{bindingValue(binding)}</Table.Cell>
                </Table.Row>)}
              </DataTable>
            </section>
          </>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>{t('close')}</Button>
        {canWrite && traffic < 100 && <Button variant="primary" icon={RocketLaunchIcon} onClick={onDeploy}>{t('wv_deployGradually')}</Button>}
      </div>
    </div>
  </Modal>;
}

// =======================================================================================
// The tab
// =======================================================================================

export function WorkerVersionsTab({ accountId, name, onView }: { accountId: string; name: string; onView: (view: 'logs' | 'analytics') => void }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const { deployments, versions, versionList, active, numberOf, label } = useReleases(accountId, name);
  const [planning, setPlanning] = useState<RolloutPlan | null>(null);
  const [viewing, setViewing] = useState<WorkerVersion | null>(null);
  const [justDeployed, setJustDeployed] = useState<Split | null>(null);
  const deploy = useDeploy(accountId, name, label, setJustDeployed);
  const colorOf = versionColor(active, numberOf);
  /** Colours for a split that is not live yet (the dialog's preview) follow the same oldest-first rule. */
  const previewColor = (versionId: string, split: Split) => {
    const order = byAge(split, numberOf).map((v) => v.versionId);
    return SERIES_COLORS[order.indexOf(versionId)] ?? OTHER_SERIES_COLOR;
  };
  const traffic = (versionId: string) => active?.versions.find((v) => v.versionId === versionId)?.percentage ?? 0;
  const pair = splitOf(active, numberOf);
  const primary = active ? [...active.versions].sort((a, b) => b.percentage - a.percentage)[0]?.versionId : undefined;
  const previous = deployments.data?.deployments.slice(1).find((d) => d.versions.length === 1 && d.versions[0]!.versionId !== primary)
    ?? deployments.data?.deployments.slice(1).find((d) => d.versions.some((v) => v.versionId !== primary));
  const rollbackTo = pair ? pair.stable.versionId
    : previous ? [...previous.versions].filter((v) => v.versionId !== primary).sort((a, b) => b.percentage - a.percentage)[0]?.versionId : undefined;
  const messageOf = (id: string) => versionList.find((v) => v.id === id)?.message ?? null;
  const newestOther = versionList.find((v) => v.id !== primary)?.id;
  const busy = deploy.isPending || active?.id === 'pending';

  const startRollout = (target?: string) => {
    if (pair && (!target || target === pair.canary.versionId)) {
      setPlanning({ target: pair.canary.versionId, base: pair.stable.versionId, percentage: pair.canary.percentage });
      return;
    }
    const chosen = target ?? newestOther;
    if (!chosen || !primary) return;
    setPlanning({ target: chosen, base: chosen === primary ? (newestOther ?? primary) : primary, percentage: chosen === primary ? 100 : 10 });
  };

  const versionColumns = [
    { header: t('cmp_version'), width: '9rem' },
    { header: t('created'), width: '11.5rem' },
    { header: t('cmp_author'), width: '13rem' },
    { header: t('source'), width: '7.5rem' },
    { header: t('cmp_message') },
    { header: t('cmp_traffic'), width: '6.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  const deploymentColumns = [
    { header: t('created'), width: '11.5rem' },
    { header: t('cmp_versions'), width: '12rem' },
    { header: t('cmp_author'), width: '13rem' },
    { header: t('source'), width: '7.5rem' },
    { header: t('cmp_message') },
  ];

  return <div className="grid gap-4">
    <Panel title={t('wv_current')} description={pair ? t('wv_currentSplitHelp') : t('wv_currentHelp')}
      actions={<>
        <Button size="sm" icon={PulseIcon} onClick={() => onView('logs')}>{t('wv_watchLogs')}</Button>
        <Button size="sm" icon={ChartLineIcon} onClick={() => onView('analytics')}>{t('wv_openAnalytics')}</Button>
        <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} loading={deployments.isFetching}
          onClick={() => { void deployments.refetch(); void versions.refetch(); }} />
      </>}>
      <div className="grid gap-4 p-4">
        {deployments.isPending || versions.isPending ? <SkeletonBlock className="h-36" />
          : deployments.isError ? <ErrorNotice error={deployments.error} retry={() => void deployments.refetch()} />
            : !active ? <EmptyState compact icon={GitBranchIcon} title={t('cmp_noDeployments')} description={t('wv_noDeploymentsHint')} />
              : <>
                <SplitBar split={byAge(active.versions, numberOf)} label={label} colorOf={colorOf} describe={messageOf} />
                <DetailList items={[
                  [t('cmp_deployedAt'), active.id === 'pending' ? <span className="text-kumo-subtle">{t('wv_deploying')}</span> : <IsoDate value={active.createdOn} />],
                  [t('cmp_author'), active.authorEmail ?? '—'],
                  active.message ? [t('cmp_message'), active.message] : null,
                ]} />
                {justDeployed && justDeployed.length > 1 && <div className="flex flex-wrap items-center gap-3 rounded-lg bg-kumo-tint px-3 py-2.5 text-sm">
                  <PulseIcon size={16} aria-hidden className="flex-none text-kumo-brand" />
                  <span className="min-w-0 flex-1">{t('wv_watchCanary', { version: label(byAge(justDeployed, numberOf)[1]!.versionId) })}</span>
                  <Button size="sm" variant="primary" icon={PulseIcon} onClick={() => onView('logs')}>{t('wv_watchLogs')}</Button>
                </div>}
                {canWrite ? <div className="flex flex-wrap gap-2">
                  {pair ? <>
                    <Button variant="primary" icon={ArrowUpIcon} loading={deploy.isPending && deploy.variables?.intent === 'promote'} disabled={busy}
                      onClick={() => deploy.mutate({ versions: [{ versionId: pair.canary.versionId, percentage: 100 }], intent: 'promote' })}>
                      {t('wv_promote', { version: label(pair.canary.versionId) })}
                    </Button>
                    <Button icon={GitBranchIcon} disabled={busy} onClick={() => startRollout()}>{t('wv_adjustSplit')}</Button>
                  </> : <Button variant="primary" icon={GitBranchIcon} disabled={busy || !newestOther} onClick={() => startRollout()}>{t('wv_startRollout')}</Button>}
                  {rollbackTo && <Button icon={ArrowCounterClockwiseIcon} loading={deploy.isPending && deploy.variables?.intent === 'rollback'} disabled={busy}
                    onClick={() => deploy.mutate({ versions: [{ versionId: rollbackTo, percentage: 100 }], intent: 'rollback' })}>
                    {t('wv_rollback', { version: label(rollbackTo) })}
                  </Button>}
                </div> : <p className="text-sm text-kumo-subtle">{t('wv_readOnly')}</p>}
                {deploy.isError && <ErrorNotice error={deploy.error} />}
              </>}
      </div>
    </Panel>

    <Panel title={t('cmp_versionHistory')} description={t('wv_versionsHelp')}>
      {versions.isPending ? <SkeletonRows rows={4} columns={6} />
        : versions.isError ? <PanelError error={versions.error} retry={() => void versions.refetch()} />
          : <DataTable label={t('cmp_versionHistory')} columns={versionColumns} minWidth="56rem" empty={versionList.length ? undefined : t('cmp_noVersions')}>
            {versionList.map((version) => {
              const share = traffic(version.id);
              return <Table.Row key={version.id} data-clickable="" className="cursor-pointer" onClick={() => setViewing(version)}>
                <Table.Cell>
                  <button type="button" className="tabular cursor-pointer font-medium hover:underline" onClick={(event) => { event.stopPropagation(); setViewing(version); }}
                    aria-label={t('wv_viewVersion', { version: version.number ?? shortId(version.id) })}>
                    {version.number != null ? `#${version.number}` : '—'}
                  </button>
                  <span className="fh-mono ml-2 text-kumo-subtle" title={version.id}>{shortId(version.id)}</span>
                </Table.Cell>
                <Table.Cell><IsoDate value={version.createdOn} /></Table.Cell>
                <Table.Cell><Trunc>{version.authorEmail ?? '—'}</Trunc></Table.Cell>
                <Table.Cell><Trunc>{version.source ?? '—'}</Trunc></Table.Cell>
                <Table.Cell>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {version.tag && <Badge variant="info">{version.tag}</Badge>}
                    <Trunc title={version.message ?? undefined}>{version.message ?? <span className="text-kumo-subtle">—</span>}</Trunc>
                  </span>
                </Table.Cell>
                <Table.Cell>{share > 0
                  ? <span className="flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full" style={{ background: colorOf(version.id) }} /><span className="tabular font-medium">{share}%</span></span>
                  : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                <Table.Cell className="text-right" onClick={(event) => event.stopPropagation()}>
                  <RowActions actions={[
                    { label: t('wv_viewDetails'), icon: EyeIcon, onSelect: () => setViewing(version) },
                    canWrite && share < 100 && { label: t('wv_deployGradually'), icon: GitBranchIcon, onSelect: () => startRollout(version.id) },
                    canWrite && share < 100 && { label: t('wv_deployAllNow'), icon: RocketLaunchIcon, disabled: busy, onSelect: () => deploy.mutate({ versions: [{ versionId: version.id, percentage: 100 }], intent: numberOf(version.id)! < (numberOf(primary ?? '') ?? 0) ? 'rollback' : 'promote' }) },
                    { label: t('cmp_copyVersionId'), icon: CopyIcon, onSelect: () => copyText(version.id, t('cmp_copied')) },
                  ]} />
                </Table.Cell>
              </Table.Row>;
            })}
          </DataTable>}
      {versions.hasNextPage && <div className="flex justify-center border-t border-kumo-hairline p-2.5">
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={versions.isFetchingNextPage} onClick={() => void versions.fetchNextPage()}>{t('cmp_loadMore')}</Button>
      </div>}
    </Panel>

    <Panel title={t('cmp_deploymentHistory')}>
      {deployments.isPending ? <SkeletonRows rows={3} columns={5} />
        : deployments.isError ? <PanelError error={deployments.error} retry={() => void deployments.refetch()} />
          : <DataTable label={t('cmp_deploymentHistory')} columns={deploymentColumns} minWidth="52rem"
            empty={deployments.data.deployments.length ? undefined : t('cmp_noDeployments')}>
            {deployments.data.deployments.map((deployment) => <Table.Row key={deployment.id}>
              <Table.Cell>{deployment.id === 'pending' ? <span className="text-kumo-subtle">{t('wv_deploying')}</span> : <IsoDate value={deployment.createdOn} />}</Table.Cell>
              <Table.Cell>
                <Trunc title={deployment.versions.map((v) => `${v.versionId} ${v.percentage}%`).join(', ')}>
                  <span className="tabular">{byAge(deployment.versions, numberOf).map((v) => `${label(v.versionId)} ${v.percentage}%`).join(' · ')}</span>
                </Trunc>
              </Table.Cell>
              <Table.Cell><Trunc>{deployment.authorEmail ?? '—'}</Trunc></Table.Cell>
              <Table.Cell><Trunc>{deployment.source ?? '—'}</Trunc></Table.Cell>
              <Table.Cell><Trunc title={deployment.message ?? undefined}>{deployment.message ?? deployment.triggeredBy ?? <span className="text-kumo-subtle">—</span>}</Trunc></Table.Cell>
            </Table.Row>)}
          </DataTable>}
    </Panel>

    {viewing && <VersionDetailDialog accountId={accountId} name={name} version={viewing} traffic={traffic(viewing.id)} canWrite={canWrite}
      onDeploy={() => { const id = viewing.id; setViewing(null); startRollout(id); }} onClose={() => setViewing(null)} />}
    {planning && <RolloutDialog accountId={accountId} name={name} versions={versionList} plan={planning} label={label} colorOf={previewColor}
      onClose={() => setPlanning(null)} onDeployed={setJustDeployed} />}
  </div>;
}
