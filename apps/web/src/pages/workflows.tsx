import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowCounterClockwiseIcon, CheckCircleIcon, CircleDashedIcon, ClockIcon, FlowArrowIcon, HourglassIcon,
  PauseIcon, PlayIcon, StopIcon, TrashIcon, WarningCircleIcon, XCircleIcon, type Icon,
} from '@phosphor-icons/react';
import {
  CreateWorkflowInstanceSchema, WORKFLOW_FINAL_STATUSES, WORKFLOW_INSTANCE_STATUSES, WORKFLOW_LOCATION_HINTS, workflowActionsFor,
  type CreateWorkflowInstanceInput, type WorkflowInstance, type WorkflowInstanceAction, type WorkflowInstanceStatus, type WorkflowList,
  type WorkflowStep, type WorkflowSummary,
} from '@flarehub/shared';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { InstanceStatusBadge, ProductUnavailable, formatDuration, prettyJson, span } from '../components/ai-products-ui';
import { DataTable, LoadMore, tableColumns } from '../components/data-table';
import { DetailList, EmptyState, ListItem, PanelError, RowActions, SkeletonBlock, SkeletonRows, SplitView, TypedConfirm } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, JsonView, Panel } from '../components/workbench-ui';
import { workflowKeys, workflowsApi, type InstancePage } from '../lib/api-ai-products';
import { queryClient } from '../lib/api';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';

const route = getRouteApi('/_app/workflows');
const WRITE = 'platform:write' as const;
const VIEWS = ['instances', 'versions'] as const;
type View = (typeof VIEWS)[number];

const total = (workflow: WorkflowSummary) => Object.values(workflow.instances).reduce((sum, n) => sum + (n ?? 0), 0);
const isFinal = (status: WorkflowInstanceStatus) => WORKFLOW_FINAL_STATUSES.includes(status);

/** Every cached view of a workflow's instances and its counts, after a change. */
const refreshWorkflow = (accountId: string, name: string) => Promise.all([
  queryClient.invalidateQueries({ queryKey: workflowKeys.allInstances(accountId, name) }),
  queryClient.invalidateQueries({ queryKey: workflowKeys.list(accountId), exact: true }),
]);

// =======================================================================================
// Start an instance
// =======================================================================================

function StartDialog({ accountId, workflow, onClose, onStarted }: {
  accountId: string;
  workflow: WorkflowSummary;
  onClose: () => void;
  onStarted: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [instanceId, setInstanceId] = useState('');
  const [params, setParams] = useState('');
  const [locationHint, setLocationHint] = useState('');
  const values: CreateWorkflowInstanceInput = { instanceId, params, ...(locationHint ? { locationHint: locationHint as CreateWorkflowInstanceInput['locationHint'] } : {}) };
  const start = useMutation({
    mutationFn: (input: CreateWorkflowInstanceInput) => workflowsApi.create(accountId, workflow.name, input),
    onSuccess: async ({ instance }) => {
      notify.success(t('wf_started'), instance.id);
      onStarted(instance.id);
      await refreshWorkflow(accountId, workflow.name);
    },
  });
  const check = useFormCheck(CreateWorkflowInstanceSchema, values, start.error);
  const format = () => {
    try {
      setParams(JSON.stringify(JSON.parse(params), null, 2));
    } catch {
      // Left as typed: the check below the field says what is wrong.
    }
  };
  return <Modal title={t('wf_startTitle', { name: workflow.name })} description={t('wf_startHint')} onClose={onClose} busy={start.isPending}
    dirty={Boolean(instanceId || params)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => start.mutate(input))}>
      <InputArea label={t('wf_params')} className="fh-mono text-xs leading-5" rows={8} spellCheck={false} autoFocus value={params}
        placeholder={'{\n  "orderId": "NW-10001"\n}'} description={t('wf_paramsHint')}
        onChange={(event) => setParams(event.target.value)} onBlur={format} {...check.field('params')} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('wf_instanceId')} value={instanceId} autoComplete="off" spellCheck={false} placeholder={t('wf_instanceIdAuto')}
          description={t('wf_instanceIdHint')} onChange={(event) => setInstanceId(event.target.value)} {...check.field('instanceId')} />
        <Select label={t('wf_locationHint')} value={locationHint} onChange={setLocationHint} description={t('wf_locationHintHint')}
          options={[{ value: '', label: t('wf_locationAuto') }, ...WORKFLOW_LOCATION_HINTS.map((value) => ({ value, label: t('wf_location_' + value.replace('-', '_')) }))]} />
      </div>
      <ErrorNotice error={start.error} fields={check.shownAt} />
      <FormActions submit={t('wf_start')} onClose={onClose} busy={start.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// One instance
// =======================================================================================

const EXPECTED: Record<WorkflowInstanceAction['action'], WorkflowInstanceStatus> = { pause: 'paused', resume: 'running', terminate: 'terminated', restart: 'queued' };
const ACTION_ICONS: Record<WorkflowInstanceAction['action'], Icon> = { pause: PauseIcon, resume: PlayIcon, terminate: StopIcon, restart: ArrowCounterClockwiseIcon };

function stepIcon(step: WorkflowStep): { icon: Icon; tone: string } {
  if (step.type === 'termination') return { icon: StopIcon, tone: 'text-kumo-subtle' };
  const failed = ('success' in step && step.success === false) || ('error' in step && step.error);
  if (failed) return { icon: XCircleIcon, tone: 'text-kumo-danger' };
  if (step.type === 'sleep') return { icon: step.finished ? ClockIcon : HourglassIcon, tone: step.finished ? 'text-kumo-subtle' : 'text-kumo-brand' };
  if (step.type === 'waitForEvent') return { icon: step.finished ? CheckCircleIcon : HourglassIcon, tone: step.finished ? 'text-kumo-success' : 'text-kumo-brand' };
  return step.end ? { icon: CheckCircleIcon, tone: 'text-kumo-success' } : { icon: CircleDashedIcon, tone: 'text-kumo-brand' };
}

function StepRow({ step, canRestart, onRestart }: { step: WorkflowStep; canRestart: boolean; onRestart: (step: Extract<WorkflowStep, { name: string }>) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { icon: StepIcon, tone } = stepIcon(step);
  if (step.type === 'termination') {
    return <li className="flex items-center gap-3 px-4 py-2.5 text-sm text-kumo-subtle">
      <StepIcon size={16} className={tone} aria-hidden />{t('wf_terminatedBy', { source: step.source })}
    </li>;
  }
  const failedAttempts = step.type === 'step' || step.type === 'rollback' ? step.attempts.filter((a) => a.error) : [];
  const error = 'error' in step ? step.error : failedAttempts.at(-1)?.error ?? null;
  const output = 'output' in step ? step.output : null;
  const details = Boolean(output || error || failedAttempts.length || step.type === 'step');
  const state = step.type === 'sleep' ? (step.finished ? t('wf_slept') : t('wf_sleeping'))
    : step.type === 'waitForEvent' ? (step.finished ? t('wf_eventReceived') : t('wf_waitingFor', { event: step.eventType ?? '—' }))
      : step.success === false ? t('wf_stepFailed') : step.end ? t('wf_stepDone') : t('wf_stepRunning');
  return <li className="border-b border-kumo-hairline last:border-b-0">
    <div className="flex items-center gap-3 px-4 py-2.5">
      <StepIcon size={16} className={'shrink-0 ' + tone} aria-hidden />
      <button type="button" className="grid min-w-0 flex-1 gap-0.5 text-left disabled:cursor-default" disabled={!details} aria-expanded={details ? open : undefined}
        onClick={() => setOpen(!open)}>
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">{step.name}</span>
          <Badge variant="outline">{t('wf_stepType_' + step.type)}</Badge>
          {step.type !== 'sleep' && step.type !== 'waitForEvent' && step.attempts.length > 1 && <Badge variant="warning">{t('wf_attempts', { count: step.attempts.length })}</Badge>}
        </span>
        <span className="text-xs text-kumo-subtle">{state} · {formatDuration(span(step.start, step.end))}</span>
      </button>
      {canRestart && <Button size="xs" variant="ghost" icon={ArrowCounterClockwiseIcon} onClick={() => onRestart(step)}>{t('wf_restartHere')}</Button>}
    </div>
    {open && details && <div className="grid gap-2 px-4 pb-3 pl-11 text-sm">
      {error && <p className="rounded-lg bg-kumo-danger-tint px-3 py-2 text-kumo-default"><span className="font-medium">{error.name}</span>: {error.message}</p>}
      {failedAttempts.length > 1 && <ol className="grid gap-1 text-xs text-kumo-subtle">
        {failedAttempts.map((attempt, index) => <li key={index}>{t('wf_attemptN', { n: index + 1 })} · <IsoDate value={attempt.start} /> · {attempt.error?.message}</li>)}
      </ol>}
      {(step.type === 'step' || step.type === 'rollback') && <p className="text-xs text-kumo-subtle">
        {t('wf_retryPolicy', { limit: step.retries.limit ?? '—', delay: step.retries.delay ?? '—', backoff: step.retries.backoff ?? '—', timeout: step.timeout ?? '—' })}
      </p>}
      {output && (output === '[REDACTED]'
        ? <p className="text-xs text-kumo-subtle">{t('wf_outputRedacted')}</p>
        : <JsonView value={prettyJson(output)} className="max-h-48 text-xs" />)}
    </div>}
  </li>;
}

function InstanceDialog({ accountId, workflowName, instanceId, canWrite, onClose }: {
  accountId: string;
  workflowName: string;
  instanceId: string;
  canWrite: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const key = workflowKeys.instance(accountId, workflowName, instanceId);
  const detail = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => workflowsApi.instance(accountId, workflowName, instanceId, signal),
    // A live instance moves on its own: follow it while the dialog is open.
    refetchInterval: (query) => (query.state.data && !isFinal(query.state.data.instance.status) ? 5000 : false),
  });
  const [terminating, setTerminating] = useState(false);
  const [rollback, setRollback] = useState(false);
  const change = useMutation({
    mutationFn: (action: WorkflowInstanceAction) => workflowsApi.change(accountId, workflowName, instanceId, action),
    onMutate: async (action) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<{ instance: WorkflowInstance }>(key);
      if (previous) queryClient.setQueryData(key, { instance: { ...previous.instance, status: EXPECTED[action.action] } });
      return { previous };
    },
    onError: (_error, _action, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
    },
    onSuccess: (result, action) => {
      notify.success(t('wf_done_' + action.action), instanceId);
      setTerminating(false);
      queryClient.setQueryData<{ instance: WorkflowInstance }>(key, (data) => (data ? { instance: { ...data.instance, status: result.status } } : data));
    },
    onSettled: () => Promise.all([queryClient.invalidateQueries({ queryKey: key }), refreshWorkflow(accountId, workflowName)]),
  });

  const instance = detail.data?.instance;
  const allowed = instance && canWrite ? workflowActionsFor(instance.status) : [];
  const act = (action: WorkflowInstanceAction) => change.mutate(action);
  return <Modal title={t('wf_instanceTitle')} size="xl" onClose={onClose}
    description={<span className="flex min-w-0 items-center gap-2"><code className="truncate font-mono text-xs">{instanceId}</code><CopyButton text={instanceId} size="xs" /></span>}>
    {detail.isPending ? <div className="grid gap-3"><SkeletonBlock className="h-16 rounded-lg" /><SkeletonBlock className="h-48 rounded-lg" /></div>
      : detail.isError ? <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />
        : instance && <div className="grid gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <InstanceStatusBadge status={instance.status} />
            <span className="text-sm text-kumo-subtle">{t('wf_trigger_' + instance.triggerSource)}</span>
            <span className="ml-auto flex flex-wrap gap-2">
              {!terminating && allowed.filter((action) => action !== 'terminate').map((action) => <Button key={action} size="sm" icon={ACTION_ICONS[action]}
                loading={change.isPending && change.variables?.action === action} disabled={change.isPending}
                onClick={() => act({ action } as WorkflowInstanceAction)}>{t('wf_action_' + action)}</Button>)}
              {!terminating && allowed.includes('terminate') && <Button size="sm" variant="secondary-destructive" icon={StopIcon} disabled={change.isPending}
                onClick={() => setTerminating(true)}>{t('wf_action_terminate')}</Button>}
            </span>
          </div>
          {terminating && <div className="grid gap-3 rounded-lg bg-kumo-danger-tint px-4 py-3">
            <p className="text-sm font-medium">{t('wf_terminateTitle')}</p>
            <p className="-mt-2 text-sm text-kumo-subtle">{t('wf_terminateHint')}</p>
            <Switch size="sm" label={t('wf_rollback')} checked={rollback} onCheckedChange={setRollback} />
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={() => setTerminating(false)} disabled={change.isPending}>{t('cancel')}</Button>
              <Button size="sm" variant="destructive" icon={StopIcon} loading={change.isPending} onClick={() => act({ action: 'terminate', rollback })}>{t('wf_action_terminate')}</Button>
            </div>
          </div>}
          {change.isError && <ErrorNotice error={change.error} />}
          {instance.error && <div className="rounded-lg bg-kumo-danger-tint px-4 py-3 text-sm">
            <p className="flex items-center gap-2 font-medium"><WarningCircleIcon size={16} className="text-kumo-danger" aria-hidden />{instance.error.name}</p>
            <p className="mt-1 text-kumo-default">{instance.error.message}</p>
          </div>}
          {instance.rollback && <p className="text-sm text-kumo-subtle">{t('wf_rollbackOutcome', { outcome: instance.rollback.outcome })}</p>}
          <div className="rounded-lg px-4 py-3 ring ring-kumo-hairline">
            <DetailList items={[
              [t('wf_queued'), <IsoDate value={instance.queued} />],
              [t('wf_startedAt'), <IsoDate value={instance.start} />],
              [t('wf_endedAt'), <IsoDate value={instance.end} />],
              [t('wf_duration'), formatDuration(span(instance.start, instance.end))],
              [t('wf_version'), instance.versionId ? <code className="font-mono text-xs">{instance.versionId}</code> : '—'],
              instance.schedule && [t('wf_schedule'), <code className="font-mono text-xs">{instance.schedule.cron}</code>],
            ]} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="grid min-w-0 content-start gap-1.5">
              <div className="flex items-center justify-between"><h3 className="text-sm font-medium">{t('wf_params')}</h3>
                <CopyButton text={prettyJson(instance.params)} size="xs" /></div>
              <JsonView value={prettyJson(instance.params)} className="max-h-64 text-xs" />
            </section>
            <section className="grid min-w-0 content-start gap-1.5">
              <h3 className="text-sm font-medium">{t('wf_output')}</h3>
              {instance.output === null || instance.output === '' ? <p className="rounded-lg bg-kumo-tint px-3 py-2 text-sm text-kumo-subtle">{isFinal(instance.status) ? t('wf_noOutput') : t('wf_outputPending')}</p>
                : <JsonView value={prettyJson(instance.output)} className="max-h-64 text-xs" />}
            </section>
          </div>
          <section className="grid gap-1.5">
            <h3 className="text-sm font-medium">{t('wf_steps', { count: instance.stepCount })}</h3>
            {instance.steps.length === 0 ? <p className="rounded-lg bg-kumo-tint px-3 py-2 text-sm text-kumo-subtle">{t('wf_noSteps')}</p>
              : <ol className="overflow-hidden rounded-lg ring ring-kumo-hairline">
                {instance.steps.map((step, index) => <StepRow key={index} step={step}
                  canRestart={allowed.includes('restart') && step.type !== 'termination' && !change.isPending}
                  onRestart={(target) => act({ action: 'restart', from: { name: target.name, type: target.type === 'sleep' ? 'sleep' : target.type === 'waitForEvent' ? 'waitForEvent' : 'do' } })} />)}
              </ol>}
          </section>
        </div>}
  </Modal>;
}

// =======================================================================================
// Instances and versions of a workflow
// =======================================================================================

function InstancesPanel({ accountId, workflow, status, onStatus, onOpen }: {
  accountId: string;
  workflow: WorkflowSummary;
  status: WorkflowInstanceStatus | undefined;
  onStatus: (status: WorkflowInstanceStatus | undefined) => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const instances = useInfiniteQuery({
    queryKey: workflowKeys.instances(accountId, workflow.name, status),
    queryFn: ({ pageParam, signal }) => workflowsApi.instances(accountId, workflow.name, { status, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: InstancePage) => last.cursor,
  });
  const rows = instances.data?.pages.flatMap((page) => page.instances) ?? [];
  const count = instances.data?.pages[0]?.totalCount;
  const filter = <Select aria-label={t('wf_filterStatus')} size="sm" className="w-full" value={status ?? ''} onChange={(value) => onStatus((value || undefined) as WorkflowInstanceStatus | undefined)}
    options={[{ value: '', label: t('wf_allStatuses') }, ...WORKFLOW_INSTANCE_STATUSES.map((value) => ({ value, label: `${t('wf_status_' + value)}${workflow.instances[value] ? ` (${workflow.instances[value]})` : ''}` }))]} />;
  return <Panel title={t('wf_instances')} description={t('wf_instancesHint')} actions={<div className="w-48">{filter}</div>}>
    {instances.isPending ? <SkeletonRows rows={5} columns={5} />
      : instances.isError ? <PanelError error={instances.error} retry={() => void instances.refetch()} />
        : <>
          <DataTable label={t('wf_instances')} minWidth="44rem" columns={tableColumns(
            [t('wf_instance'), t('status'), t('wf_triggerColumn'), t('created'), t('wf_duration')],
            ['', '9rem', '7rem', '11rem', '7rem'],
          )} empty={!rows.length && <EmptyState compact icon={FlowArrowIcon} title={status ? t('wf_noInstancesWithStatus', { status: t('wf_status_' + status) }) : t('wf_noInstances')}
            description={status ? undefined : t('wf_noInstancesHint')}
            action={status && <Button size="sm" onClick={() => onStatus(undefined)}>{t('wf_showAll')}</Button>} />}>
            {rows.map((instance) => <Table.Row key={instance.id} data-clickable="" onClick={() => onOpen(instance.id)}>
              <Table.Cell>
                <button type="button" className="block max-w-full cursor-pointer truncate text-left font-mono text-xs text-kumo-link hover:underline" title={instance.id}
                  onClick={(event) => { event.stopPropagation(); onOpen(instance.id); }}>{instance.id}</button>
              </Table.Cell>
              <Table.Cell><InstanceStatusBadge status={instance.status} /></Table.Cell>
              <Table.Cell><span className="text-sm text-kumo-subtle">{t('wf_trigger_' + instance.triggerSource)}</span></Table.Cell>
              <Table.Cell><IsoDate value={instance.createdOn} /></Table.Cell>
              <Table.Cell className="tabular-nums">{instance.startedOn ? formatDuration(span(instance.startedOn, instance.endedOn)) : '—'}</Table.Cell>
            </Table.Row>)}
          </DataTable>
          <LoadMore hasMore={instances.hasNextPage} loading={instances.isFetchingNextPage} onLoad={() => void instances.fetchNextPage()}
            summary={rows.length ? (count !== null && count !== undefined ? t('wf_shownOf', { shown: rows.length, total: count }) : t('wf_shown', { count: rows.length })) : undefined} />
        </>}
  </Panel>;
}

function VersionsPanel({ accountId, workflow }: { accountId: string; workflow: WorkflowSummary }) {
  const { t } = useTranslation();
  const versions = useQuery({ queryKey: workflowKeys.versions(accountId, workflow.name), queryFn: ({ signal }) => workflowsApi.versions(accountId, workflow.name, signal) });
  const list = versions.data?.versions ?? [];
  const days = (ms: number | null) => (ms === null ? '—' : formatDuration(ms));
  return <Panel title={t('wf_versions')} description={t('wf_versionsHint')}>
    {versions.isPending ? <SkeletonRows rows={3} columns={5} />
      : versions.isError ? <PanelError error={versions.error} retry={() => void versions.refetch()} />
        : <DataTable label={t('wf_versions')} minWidth="44rem" columns={tableColumns(
          [t('wf_version'), t('created'), t('wf_language'), t('wf_concurrency'), t('wf_retention')],
          ['', '11rem', '7rem', '7rem', '11rem'],
        )} empty={!list.length && t('wf_noVersions')}>
          {list.map((version, index) => <Table.Row key={version.id}>
            <Table.Cell>
              <span className="flex min-w-0 items-center gap-2">
                <code className="truncate font-mono text-xs" title={version.id}>{version.id}</code>
                {index === 0 && <Badge variant="success">{t('wf_current')}</Badge>}
              </span>
            </Table.Cell>
            <Table.Cell><IsoDate value={version.createdOn} /></Table.Cell>
            <Table.Cell>{version.language ?? '—'}</Table.Cell>
            <Table.Cell className="tabular-nums">{version.concurrencyLimit ?? '—'}</Table.Cell>
            <Table.Cell className="text-xs text-kumo-subtle">{t('wf_retentionValue', { success: days(version.successRetentionMs), error: days(version.errorRetentionMs) })}</Table.Cell>
          </Table.Row>)}
        </DataTable>}
  </Panel>;
}

// =======================================================================================
// One workflow
// =======================================================================================

function WorkflowDetail({ accountId, workflow, canWrite, view, onView, onStart, onOpen, onDelete }: {
  accountId: string;
  workflow: WorkflowSummary;
  canWrite: boolean;
  view: View;
  onView: (view: View) => void;
  onStart: () => void;
  onOpen: (id: string) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<WorkflowInstanceStatus | undefined>();
  const counts = WORKFLOW_INSTANCE_STATUSES.filter((value) => workflow.instances[value]);
  const filterBy = (value: WorkflowInstanceStatus) => {
    setStatus(status === value ? undefined : value);
    onView('instances');
  };
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{workflow.name}</span>
      {workflow.jurisdiction && <Badge variant="outline">{workflow.jurisdiction.toUpperCase()}</Badge>}</span>}
      description={t('wf_boundTo', { className: workflow.className })}
      actions={canWrite && <div className="flex items-center gap-1">
        <Button size="sm" icon={PlayIcon} disabled={workflow.scriptDeleted} onClick={onStart}>{t('wf_start')}</Button>
        <RowActions actions={[{ label: t('wf_delete'), icon: TrashIcon, danger: true, onSelect: onDelete }]} />
      </div>}>
      <div className="grid gap-4 p-4">
        {workflow.scriptDeleted && <Banner variant="alert" size="sm" description={t('wf_scriptDeleted', { script: workflow.scriptName })} />}
        {counts.length > 0 && <div className="flex flex-wrap gap-2" role="group" aria-label={t('wf_countsLabel')}>
          {counts.map((value) => <button key={value} type="button" aria-pressed={status === value}
            className={'flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm ring transition-colors ' + (status === value ? 'bg-kumo-tint ring-kumo-brand' : 'ring-kumo-hairline hover:bg-kumo-tint')}
            onClick={() => filterBy(value)}>
            <InstanceStatusBadge status={value} /><span className="font-medium tabular-nums">{workflow.instances[value]}</span>
          </button>)}
        </div>}
        <DetailList items={[
          [t('wf_worker'), <Link to="/workers" search={{ account: accountId, item: workflow.scriptName }} className="font-mono text-xs text-kumo-link hover:underline">{workflow.scriptName}</Link>],
          [t('wf_class'), <code className="font-mono text-xs">{workflow.className}</code>],
          [t('wf_lastTriggered'), <IsoDate value={workflow.triggeredOn} />],
          workflow.schedules.length > 0 && [t('wf_schedule'), <span className="grid gap-0.5">
            {workflow.schedules.map((schedule) => <span key={schedule.cron}><code className="font-mono text-xs">{schedule.cron}</code>
              {schedule.nextInstance && <span className="text-xs text-kumo-subtle"> · {t('wf_nextRun')} <IsoDate value={schedule.nextInstance} /></span>}</span>)}
          </span>],
          [t('created'), <IsoDate value={workflow.createdOn} />],
          [t('wf_deployed'), <IsoDate value={workflow.modifiedOn} />],
        ]} />
      </div>
    </Panel>
    <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as View)}
      tabs={VIEWS.map((value) => ({ value, label: value === 'instances' ? t('wf_tabInstances', { n: total(workflow) }) : t('wf_versions') }))}
      labels={{ scrollStart: t('scrollTabsLeft'), scrollEnd: t('scrollTabsRight') }} />
    {view === 'instances' ? <InstancesPanel accountId={accountId} workflow={workflow} status={status} onStatus={setStatus} onOpen={onOpen} />
      : <VersionsPanel accountId={accountId} workflow={workflow} />}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

type Dialog = { kind: 'start' } | { kind: 'instance'; id: string } | { kind: 'delete' };

function WorkflowsConsole({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const list = useQuery({ queryKey: workflowKeys.list(accountId), queryFn: ({ signal }) => workflowsApi.list(accountId, signal) });
  const workflows = list.data?.workflows ?? [];
  const selected = workflows.find((workflow) => workflow.name === search.item) ?? workflows[0];
  const view: View = VIEWS.find((value) => value === search.view) ?? 'instances';
  const select = (name: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: name }) });
  const onView = (next: View) => void navigate({ search: (prev) => ({ ...prev, view: next === 'instances' ? undefined : next }), replace: true });
  const remove = useMutation({
    mutationFn: (name: string) => workflowsApi.remove(accountId, name),
    onSuccess: (_result, name) => {
      notify.success(t('ux_deleted', { name }));
      setDialog(null);
      queryClient.setQueryData<WorkflowList>(workflowKeys.list(accountId), (data) => (data?.available ? { ...data, workflows: data.workflows.filter((w) => w.name !== name) } : data));
      select(workflows.find((w) => w.name !== name)?.name);
      void queryClient.invalidateQueries({ queryKey: workflowKeys.list(accountId) });
    },
  });

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /><SkeletonBlock className="h-72 rounded-xl" /></SplitView>;
  }
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;
  if (!list.data.available) return <ProductUnavailable product={t('nav_workflows')} refusal={list.data} icon={FlowArrowIcon} />;
  if (!workflows.length) {
    return <div className="panel"><EmptyState icon={FlowArrowIcon} title={t('wf_none')} description={t('wf_noneHint')}
      action={<Link to="/workers" search={{ account: accountId }} className="text-sm text-kumo-link hover:underline">{t('wf_goToWorkers')}</Link>} /></div>;
  }

  return <>
    <SplitView list={<div className="panel overflow-clip">
      <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
        {workflows.map((workflow) => <ListItem key={workflow.name} selected={workflow.name === selected?.name} onSelect={() => select(workflow.name)}
          title={workflow.name}
          meta={<span className="truncate">{workflow.scriptName} · {t('wf_instanceCount', { count: total(workflow) })}</span>}
          trailing={workflow.scriptDeleted ? <Badge variant="warning">{t('wf_inactive')}</Badge>
            : workflow.instances.errored ? <Badge variant="error">{t('wf_erroredCount', { count: workflow.instances.errored })}</Badge>
              : workflow.instances.running ? <Badge variant="info">{t('wf_runningCount', { count: workflow.instances.running })}</Badge> : undefined} />)}
      </div>
      <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('wf_count', { count: workflows.length })}</div>
    </div>}>
      {selected && <WorkflowDetail key={selected.name} accountId={accountId} workflow={selected} canWrite={canWrite} view={view} onView={onView}
        onStart={() => setDialog({ kind: 'start' })} onOpen={(id) => setDialog({ kind: 'instance', id })} onDelete={() => setDialog({ kind: 'delete' })} />}
    </SplitView>
    {dialog?.kind === 'start' && selected && canWrite && <StartDialog accountId={accountId} workflow={selected} onClose={() => setDialog(null)}
      onStarted={(id) => setDialog({ kind: 'instance', id })} />}
    {dialog?.kind === 'instance' && selected && <InstanceDialog accountId={accountId} workflowName={selected.name} instanceId={dialog.id} canWrite={canWrite}
      onClose={() => setDialog(null)} />}
    {dialog?.kind === 'delete' && selected && canWrite && <TypedConfirm title={t('wf_deleteTitle', { name: selected.name })} name={selected.name}
      description={<WorkflowDeleteText workflow={selected} />} action={t('wf_delete')} busy={remove.isPending} error={remove.error}
      onClose={() => setDialog(null)} onConfirm={() => remove.mutate(selected.name)} />}
  </>;
}

function WorkflowDeleteText({ workflow }: { workflow: WorkflowSummary }): ReactNode {
  const { t } = useTranslation();
  const live = (workflow.instances.running ?? 0) + (workflow.instances.waiting ?? 0) + (workflow.instances.queued ?? 0) + (workflow.instances.paused ?? 0);
  return <div className="grid gap-2">
    <p>{t('wf_deleteHint', { count: total(workflow), script: workflow.scriptName })}</p>
    {live > 0 && <p className="text-kumo-danger">{t('wf_deleteLive', { count: live })}</p>}
  </div>;
}

export function WorkflowsPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  return <AccountPage title={t('nav_workflows')} description={t('wf_pageDescription')} account={search.account} needs={[WRITE]}>
    {(accountId) => <WorkflowsConsole accountId={accountId} />}
  </AccountPage>;
}
