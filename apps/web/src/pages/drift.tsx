import type { TFunction } from 'i18next';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, CaretDownIcon, CaretRightIcon, CheckCircleIcon, GitDiffIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, PulseIcon,
  TrashIcon, WarningCircleIcon, WrenchIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ToneBadge } from '../components/platform-ui';
import { EmptyState, PageHeader, PanelError, RowActions, SkeletonRows, Stat } from '../components/layout';
import { Confirm, DateValue, ErrorNotice, FormActions, Loading, Modal, Select, formText } from '../components/ui';
import { Panel, formatValue } from '../components/workbench-ui';
import {
  blueprintsApi, driftApi, findZoneByCfId, queryClient, zonesQuery,
  type DriftMonitor, type DriftReconcileResult, type DriftRun,
} from '../lib/api';
import { hotkey } from '../lib/hotkeys';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';
import { usePrincipal } from './auth';
import { DataTable, tableColumns } from '../components/data-table';
import { sortRows, useUrlSort } from '../lib/table-sort';
import { can } from '../lib/permissions';
import { ReadOnlyHint } from '../components/access';

const monitorsKey = ['drift', 'monitors'] as const;
const runsKey = (id: string) => ['drift', 'monitors', id, 'runs'] as const;

function intervalLabel(minutes: number, t: TFunction) {
  if (minutes % 1440 === 0) return t('everyDays', { count: minutes / 1440 });
  if (minutes % 60 === 0) return t('everyHours', { count: minutes / 60 });
  return t('everyMinutes', { count: minutes });
}

const INTERVAL_PRESETS = [15, 30, 60, 180, 360, 720, 1440, 10_080];

function MonitorDialog({ monitor, onClose, onSaved }: { monitor?: DriftMonitor; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const blueprints = useQuery({ queryKey: ['blueprints', 'list'], queryFn: ({ signal }) => blueprintsApi.list(signal) });
  const zones = useQuery(zonesQuery);
  const [enabled, setEnabled] = useState(monitor?.enabled ?? true);
  const [alertOnDrift, setAlertOnDrift] = useState(monitor?.alertOnDrift ?? true);
  const [interval, setIntervalMinutes] = useState(String(monitor?.intervalMinutes ?? 60));
  const intervals = [...new Set([...INTERVAL_PRESETS, Number(interval)])].sort((a, b) => a - b);
  const save = useMutation({
    mutationFn: (form: FormData) => {
      const fields = {
        name: formText(form, 'name').trim(),
        blueprintId: formText(form, 'blueprintId'),
        intervalMinutes: Number(interval),
        enabled,
        alertOnDrift,
      };
      return monitor ? driftApi.update(monitor.id, fields) : driftApi.create({ ...fields, cfZoneId: formText(form, 'cfZoneId') });
    },
    onSuccess: onSaved,
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save.mutate(new FormData(event.currentTarget));
  }
  return <Modal title={t(monitor ? 'editDriftMonitor' : 'addDriftMonitor')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('name')} name="name" required maxLength={100} defaultValue={monitor?.name} />
      <Select label={t('blueprint')} name="blueprintId" required defaultValue={monitor?.blueprintId ?? ''}
        placeholder={blueprints.isPending ? t('loading') : t('choose')}
        options={(blueprints.data?.blueprints ?? []).map((blueprint) => ({
          value: blueprint.id, label: `${blueprint.name} (${t('itemCount', { count: blueprint.items.length })})`,
        }))} />
      <Select label={t('zone')} name="cfZoneId" required disabled={Boolean(monitor)} defaultValue={monitor?.cfZoneId ?? ''}
        placeholder={zones.isPending ? t('loading') : t('choose')}
        options={(zones.data?.zones ?? []).map((zone) => ({
          value: zone.cfZoneId, label: zone.name + (zone.accountName ? ` · ${zone.accountName}` : ''),
        }))} />
      {monitor && <p className="-mt-2 text-xs text-kumo-subtle">{t('driftZoneFixed')}</p>}
      <Select label={t('interval')} value={interval} onChange={setIntervalMinutes}
        options={intervals.map((minutes) => ({ value: String(minutes), label: intervalLabel(minutes, t) }))} />
      <div className="flex flex-wrap gap-5">
        <Checkbox label={t('enabled')} checked={enabled} onCheckedChange={(checked) => setEnabled(Boolean(checked))} />
        <Checkbox label={t('alertOnDrift')} checked={alertOnDrift} onCheckedChange={(checked) => setAlertOnDrift(Boolean(checked))} />
      </div>
      {alertOnDrift && <p className="-mt-2 text-xs text-kumo-subtle">
        {t('alertOnDriftHint')} <Link to="/notifications" className="text-kumo-link underline">{t('notifications')}</Link>
      </p>}
      {monitor && <p className="text-xs text-kumo-subtle">{t('driftBlueprintChangeHint')}</p>}
      <ErrorNotice error={save.error ?? blueprints.error ?? zones.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function DriftDiffTable({ run }: { run: DriftRun }) {
  const { t } = useTranslation();
  return <div className="grid gap-2">
    {run.diff.length > 0 && <div className="overflow-x-auto rounded-lg border border-kumo-line">
      <table className="diff-table w-full text-sm">
        <thead><tr><th>{t('driftTarget')}</th><th>{t('expected')}</th><th>{t('actual')}</th></tr></thead>
        <tbody>
          {run.diff.map((entry) => <tr key={entry.target} className="diff-modified">
            <td><code className="wrap-anywhere">{entry.target}</code></td>
            <td><code className="line-clamp-4 wrap-anywhere text-kumo-success">{formatValue(entry.expected)}</code></td>
            <td><code className="line-clamp-4 wrap-anywhere text-kumo-danger">{formatValue(entry.actual)}</code></td>
          </tr>)}
        </tbody>
      </table>
    </div>}
    {run.errorMessage && <pre className="code-block max-h-40 overflow-auto text-xs whitespace-pre-wrap text-kumo-danger">{run.errorMessage}</pre>}
    {!run.diff.length && !run.errorMessage && <p className="text-sm text-kumo-subtle">{t('driftNoDifferences')}</p>}
  </div>;
}

function RunHistory({ monitor }: { monitor: DriftMonitor }) {
  const { t } = useTranslation();
  const runs = useQuery({ queryKey: runsKey(monitor.id), queryFn: ({ signal }) => driftApi.runs(monitor.id, { limit: 25 }, signal) });
  const [openRun, setOpenRun] = useState<string | null>(null);
  const list = runs.data?.runs ?? [];
  const current = openRun ?? list.find((run) => run.diff.length || run.errorMessage)?.id ?? null;
  if (runs.isPending) return <Loading />;
  if (runs.isError) return <ErrorNotice error={runs.error} retry={() => void runs.refetch()} />;
  if (!list.length) return <p className="text-sm text-kumo-subtle">{t('noDriftRuns')}</p>;
  return <ol className="grid gap-2">
    {list.map((run) => {
      const open = run.id === current;
      return <li key={run.id} className="rounded-lg border border-kumo-line bg-kumo-base">
        <button type="button" aria-expanded={open} className="flex w-full flex-wrap items-center gap-3 px-3 py-2 text-left text-sm"
          onClick={() => setOpenRun(open ? '' : run.id)}>
          {open ? <CaretDownIcon aria-hidden /> : <CaretRightIcon aria-hidden />}
          <DateValue value={run.createdAt} />
          <ToneBadge value={run.status} />
          <span className="text-xs text-kumo-subtle">{t('driftFields', { count: run.driftCount })}</span>
          {run.notified && <Badge variant="info">{t('alertSent')}</Badge>}
        </button>
        {open && <div className="border-t border-kumo-line p-3"><DriftDiffTable run={run} /></div>}
      </li>;
    })}
  </ol>;
}

function ReconcileResultView({ result, onClose }: { result: DriftReconcileResult; onClose: () => void }) {
  const { t } = useTranslation();
  return <Modal title={t('reconcileResult')} size="xl" onClose={onClose}>
    <div className="grid gap-3">
      <Banner variant={result.errors.length ? 'alert' : 'default'} size="sm"
        description={t('reconcileSummary', { applied: result.applied.length, errors: result.errors.length })} />
      {result.applied.length > 0 && <ul className="grid gap-1 text-sm">
        {result.applied.map((item, index) => <li key={item.target + index} className="flex flex-wrap items-center gap-2">
          <code className="text-xs">{item.target}</code>
          <span className="text-xs text-kumo-subtle">{formatValue(item.before)} → {formatValue(item.after)}</span>
          {item.snapshotId && <Badge variant="secondary">{t('snapshot')}</Badge>}
        </li>)}
      </ul>}
      {result.errors.length > 0 && <ul className="list-disc pl-5 text-xs text-kumo-danger">
        {result.errors.map((error) => <li key={error.target}><code>{error.target}</code>: {error.error}</li>)}
      </ul>}
      <p className="text-sm font-medium">{t('reconcileAfter')}</p>
      <div className="flex items-center gap-2"><ToneBadge value={result.run.status} />
        <span className="text-xs text-kumo-subtle">{t('driftFields', { count: result.run.driftCount })}</span></div>
      <DriftDiffTable run={result.run} />
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}

export function DriftPage() {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const user = usePrincipal();
  const canWrite = can(user, 'tweaks:write');
  const monitors = useQuery({ queryKey: monitorsKey, queryFn: ({ signal }) => driftApi.monitors(signal), refetchInterval: 60_000 });
  const zones = useQuery(zonesQuery);
  const blueprints = useQuery({ queryKey: ['blueprints', 'list'], queryFn: ({ signal }) => blueprintsApi.list(signal), retry: false });
  const [editing, setEditing] = useState<DriftMonitor | 'new' | null>(null);
  const [reconciling, setReconciling] = useState<DriftMonitor | null>(null);
  const [reconciled, setReconciled] = useState<DriftReconcileResult | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const refresh = async (id?: string) => {
    await queryClient.invalidateQueries({ queryKey: monitorsKey, exact: true });
    if (id) await queryClient.invalidateQueries({ queryKey: runsKey(id) });
  };
  const check = useMutation({
    mutationFn: (monitor: DriftMonitor) => driftApi.check(monitor.id),
    onSuccess: async ({ run }, monitor) => {
      (run.status === 'clean' ? notify.success : notify.warning)(t('driftCheckDone', { name: monitor.name, status: t('v2st_' + run.status), count: run.driftCount }));
      if (run.status !== 'clean') setExpanded((prev) => new Set(prev).add(monitor.id));
      await refresh(monitor.id);
    },
  });
  const toggle = useMutation({
    mutationFn: ({ monitor, enabled }: { monitor: DriftMonitor; enabled: boolean }) => driftApi.update(monitor.id, { enabled }),
    onError: (error) => notify.error(t('error'), error instanceof Error ? error.message : undefined),
    onSettled: () => refresh(),
  });
  const reconcile = useMutation({
    mutationFn: (monitor: DriftMonitor) => driftApi.reconcile(monitor.id),
    onSuccess: async (result, monitor) => {
      setReconciling(null);
      setReconciled(result);
      await refresh(monitor.id);
    },
  });
  const remove = (monitor: DriftMonitor) => deleteWithUndo<{ monitors: DriftMonitor[] }>({
    queryKey: monitorsKey,
    hide: (data) => ({ ...data, monitors: data.monitors.filter((item) => item.id !== monitor.id) }),
    commit: () => driftApi.remove(monitor.id),
    message: t('ux_deleted', { name: monitor.name }),
  });

  const zoneName = (id: string) => findZoneByCfId(zones.data?.zones, id)?.name ?? id;
  const list = sortRows(monitors.data?.monitors ?? [], sort, {
    name: (monitor) => monitor.name,
    zone: (monitor) => zoneName(monitor.cfZoneId),
    interval: (monitor) => monitor.intervalMinutes,
    // Drift first when descending: more drifted settings rank higher than an error, an error higher than clean.
    status: (monitor) => (monitor.lastStatus === 'drifted' ? 1000 + monitor.lastDriftCount : monitor.lastStatus === 'error' ? 500 : monitor.lastStatus === 'clean' ? 0 : null),
    checked: (monitor) => monitor.lastCheckedAt,
    enabled: (monitor) => (monitor.enabled ? 1 : 0),
  }, i18n.resolvedLanguage);
  const blueprintName = (id: string) => blueprints.data?.blueprints.find((item) => item.id === id)?.name ?? id;
  const counts = { drifted: list.filter((m) => m.lastStatus === 'drifted').length, error: list.filter((m) => m.lastStatus === 'error').length };
  const toggleExpanded = (id: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return <>
    <PageHeader title={t('driftDetection')} description={t('driftDescription')} meta={<ReadOnlyHint needs={['tweaks:write']} />}
      actions={<Button variant="ghost" shape="square" icon={ArrowsClockwiseIcon} loading={monitors.isFetching}
        aria-label={t('refresh')} {...hotkey('r')} onClick={() => void monitors.refetch()} />}
      primaryAction={canWrite && <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setEditing('new')}>{t('addDriftMonitor')}</Button>} />
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat label={t('driftMonitors')} icon={PulseIcon} value={monitors.data ? list.length : '—'} />
      <Stat label={t('enabled')} icon={CheckCircleIcon} value={monitors.data ? list.filter((m) => m.enabled).length : '—'} />
      <Stat label={t('v2st_drifted')} icon={GitDiffIcon} value={monitors.data ? counts.drifted : '—'} />
      <Stat label={t('v2st_error')} icon={WarningCircleIcon} value={monitors.data ? counts.error : '—'} />
    </div>
    <Panel title={t('driftMonitors')} description={t('driftSchedulerHint')}>
      {check.error ? <PanelError error={check.error} /> : null}
      {monitors.isPending ? <SkeletonRows rows={4} columns={6} /> : monitors.isError ? <PanelError error={monitors.error} retry={() => void monitors.refetch()} />
        : !list.length ? <EmptyState primary icon={PulseIcon} title={t('noDriftMonitors')} description={t('dr_emptyHint')}
          action={canWrite ? <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setEditing('new')}>{t('addDriftMonitor')}</Button> : undefined} />
        : <DataTable label={t('driftMonitors')} minWidth="64rem" sort={sort} onSort={toggleSort}
          columns={tableColumns([<span className="sr-only">{t('runHistory')}</span>, t('name'), t('zone'), t('interval'), t('status'), t('lastChecked'), t('enabled'), <span className="sr-only">{t('actions')}</span>],
            ['2.75rem', '', '18%', '7rem', '9rem', '10rem', '6.5rem', '10rem'], [undefined, 'name', 'zone', 'interval', 'status', 'checked', 'enabled'])}>
          {list.map((monitor) => {
            const open = expanded.has(monitor.id);
            return <Fragment key={monitor.id}>
              <Table.Row>
                <Table.Cell>
                  <Button size="xs" variant="ghost" shape="square" icon={open ? CaretDownIcon : CaretRightIcon}
                    aria-label={t('runHistory')} aria-expanded={open} onClick={() => toggleExpanded(monitor.id)} />
                </Table.Cell>
                <Table.Cell>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium" title={monitor.name}>{monitor.name}</span>
                    {monitor.alertOnDrift && <Badge variant="outline">{t('alerting')}</Badge>}
                  </div>
                  <Link to="/blueprints" search={{ id: monitor.blueprintId }} className="block truncate text-xs text-kumo-subtle hover:text-kumo-link">
                    {blueprintName(monitor.blueprintId)}
                  </Link>
                </Table.Cell>
                <Table.Cell>
                  <Link to="/zones/$zoneId" params={{ zoneId: monitor.cfZoneId }} search={{ tab: 'tweaks' }} className="block truncate text-kumo-link hover:underline">
                    {zoneName(monitor.cfZoneId)}
                  </Link>
                </Table.Cell>
                <Table.Cell className="whitespace-nowrap text-kumo-strong">{intervalLabel(monitor.intervalMinutes, t)}</Table.Cell>
                <Table.Cell>
                  <div className="flex items-center gap-2">
                    <ToneBadge value={monitor.lastStatus} />
                    {monitor.lastStatus !== 'never' && monitor.lastDriftCount > 0 && <span className="text-xs tabular-nums text-kumo-warning">{monitor.lastDriftCount}</span>}
                  </div>
                </Table.Cell>
                <Table.Cell className="text-kumo-subtle"><DateValue value={monitor.lastCheckedAt} /></Table.Cell>
                <Table.Cell><Switch size="sm" aria-label={t('enabled')} checked={monitor.enabled} disabled={!canWrite || toggle.isPending}
                  onCheckedChange={(enabled) => toggle.mutate({ monitor, enabled })} /></Table.Cell>
                <Table.Cell>
                  <div className="flex items-center justify-end gap-1">
                    {canWrite && monitor.lastStatus === 'drifted'
                      ? <Button size="sm" variant="primary" icon={WrenchIcon} onClick={() => { reconcile.reset(); setReconciling(monitor); }}>{t('reconcile')}</Button>
                      : <Button size="sm" icon={MagnifyingGlassIcon} loading={check.isPending && check.variables?.id === monitor.id}
                        disabled={check.isPending} onClick={() => check.mutate(monitor)}>{t('checkNow')}</Button>}
                    <RowActions actions={[
                      monitor.lastStatus === 'drifted' && { label: t('checkNow'), icon: MagnifyingGlassIcon, disabled: check.isPending, onSelect: () => check.mutate(monitor) },
                      canWrite && monitor.lastStatus !== 'drifted' && { label: t('reconcile'), icon: WrenchIcon, onSelect: () => { reconcile.reset(); setReconciling(monitor); } },
                      canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(monitor) },
                      canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(monitor) },
                    ]} />
                  </div>
                </Table.Cell>
              </Table.Row>
              {open && <Table.Row>
                <Table.Cell colSpan={8} className="bg-kumo-recessed">
                  <div className="grid gap-2 py-1">
                    <p className="fh-section-title">{t('runHistory')}</p>
                    <RunHistory monitor={monitor} />
                  </div>
                </Table.Cell>
              </Table.Row>}
            </Fragment>;
          })}
        </DataTable>}
    </Panel>
    {editing && <MonitorDialog monitor={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)}
      onSaved={() => { setEditing(null); notify.success(t('saved')); void refresh(); }} />}
    {reconciling && <Confirm title={t('reconcileTitle', { name: reconciling.name })}
      description={t('reconcilePrompt', {
        zone: zoneName(reconciling.cfZoneId), blueprint: blueprintName(reconciling.blueprintId), count: reconciling.lastDriftCount,
      })}
      action={t('reconcile')} busy={reconcile.isPending} error={reconcile.error}
      onClose={() => setReconciling(null)} onConfirm={() => reconcile.mutate(reconciling)} />}
    {reconciled && <ReconcileResultView result={reconciled} onClose={() => setReconciled(null)} />}
  </>;
}
