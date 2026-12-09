import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, CaretDownIcon, CaretRightIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon, WrenchIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ToneBadge } from '../components/platform-ui';
import { Confirm, DataTable, DateValue, ErrorNotice, FormActions, Loading, Modal, PageHeading, Select, formText } from '../components/ui';
import { Panel, SuccessNote, formatValue } from '../components/workbench-ui';
import {
  blueprintsApi, driftApi, findZoneByCfId, hasCapability, queryClient, zonesQuery,
  type DriftMonitor, type DriftReconcileResult, type DriftRun,
} from '../lib/api';
import { usePrincipal } from './auth';

const monitorsKey = ['drift', 'monitors'] as const;
const runsKey = (id: string) => ['drift', 'monitors', id, 'runs'] as const;

function intervalLabel(minutes: number, t: (key: string, options?: Record<string, unknown>) => string) {
  if (minutes % 1440 === 0) return t('everyDays', { count: minutes / 1440 });
  if (minutes % 60 === 0) return t('everyHours', { count: minutes / 60 });
  return t('everyMinutes', { count: minutes });
}

function MonitorDialog({ monitor, onClose, onSaved }: { monitor?: DriftMonitor; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const blueprints = useQuery({ queryKey: ['blueprints', 'list'], queryFn: ({ signal }) => blueprintsApi.list(signal) });
  const zones = useQuery(zonesQuery);
  const [enabled, setEnabled] = useState(monitor?.enabled ?? true);
  const [alertOnDrift, setAlertOnDrift] = useState(monitor?.alertOnDrift ?? true);
  const save = useMutation({
    mutationFn: (form: FormData) => {
      const fields = {
        name: formText(form, 'name').trim(),
        blueprintId: formText(form, 'blueprintId'),
        intervalMinutes: Number(formText(form, 'intervalMinutes')),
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
      <Select label={t('blueprint')} name="blueprintId" required defaultValue={monitor?.blueprintId ?? ''}>
        <option value="" disabled>{blueprints.isPending ? t('loading') : t('choose')}</option>
        {(blueprints.data?.blueprints ?? []).map((blueprint) => <option key={blueprint.id} value={blueprint.id}>
          {blueprint.name} ({t('itemCount', { count: blueprint.items.length })})
        </option>)}
      </Select>
      <Select label={t('zone')} name="cfZoneId" required disabled={Boolean(monitor)} defaultValue={monitor?.cfZoneId ?? ''}>
        <option value="" disabled>{zones.isPending ? t('loading') : t('choose')}</option>
        {(zones.data?.zones ?? []).map((zone) => <option key={zone.cfZoneId} value={zone.cfZoneId}>
          {zone.name}{zone.accountName ? ` · ${zone.accountName}` : ''}
        </option>)}
      </Select>
      {monitor && <p className="-mt-2 text-xs text-kumo-subtle">{t('driftZoneFixed')}</p>}
      <Input label={t('intervalMinutes')} name="intervalMinutes" type="number" required min={1} max={525_600} step={1}
        defaultValue={monitor?.intervalMinutes ?? 60} />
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
            <td><code className="break-all">{entry.target}</code></td>
            <td><code className="break-all text-kumo-success">{formatValue(entry.expected)}</code></td>
            <td><code className="break-all text-kumo-danger">{formatValue(entry.actual)}</code></td>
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
  return <Modal title={t('reconcileResult')} wide onClose={onClose}>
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
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'tweaks:write');
  const monitors = useQuery({ queryKey: monitorsKey, queryFn: ({ signal }) => driftApi.monitors(signal), refetchInterval: 60_000 });
  const zones = useQuery(zonesQuery);
  const blueprints = useQuery({ queryKey: ['blueprints', 'list'], queryFn: ({ signal }) => blueprintsApi.list(signal), retry: false });
  const [editing, setEditing] = useState<DriftMonitor | 'new' | null>(null);
  const [deleting, setDeleting] = useState<DriftMonitor | null>(null);
  const [reconciling, setReconciling] = useState<DriftMonitor | null>(null);
  const [reconciled, setReconciled] = useState<DriftReconcileResult | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState('');

  const refresh = async (id?: string) => {
    await queryClient.invalidateQueries({ queryKey: monitorsKey, exact: true });
    if (id) await queryClient.invalidateQueries({ queryKey: runsKey(id) });
  };
  const check = useMutation({
    mutationFn: (monitor: DriftMonitor) => driftApi.check(monitor.id),
    onMutate: () => setNotice(''),
    onSuccess: async ({ run }, monitor) => {
      setNotice(t('driftCheckDone', { name: monitor.name, status: t('v2st_' + run.status), count: run.driftCount }));
      if (run.status !== 'clean') setExpanded((prev) => new Set(prev).add(monitor.id));
      await refresh(monitor.id);
    },
  });
  const toggle = useMutation({
    mutationFn: ({ monitor, enabled }: { monitor: DriftMonitor; enabled: boolean }) => driftApi.update(monitor.id, { enabled }),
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
  const remove = useMutation({
    mutationFn: (monitor: DriftMonitor) => driftApi.remove(monitor.id),
    onSuccess: async () => {
      setDeleting(null);
      setNotice(t('driftMonitorDeleted'));
      await refresh();
    },
  });

  const list = monitors.data?.monitors ?? [];
  const zoneName = (id: string) => findZoneByCfId(zones.data?.zones, id)?.name ?? id;
  const blueprintName = (id: string) => blueprints.data?.blueprints.find((item) => item.id === id)?.name ?? id;
  const counts = { drifted: list.filter((m) => m.lastStatus === 'drifted').length, error: list.filter((m) => m.lastStatus === 'error').length };
  const toggleExpanded = (id: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return <>
    <PageHeading title={t('driftDetection')} description={t('driftDescription')}
      actions={<>
        <Button icon={ArrowsClockwiseIcon} loading={monitors.isFetching} onClick={() => void monitors.refetch()}>{t('refresh')}</Button>
        {canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setEditing('new')}>{t('addDriftMonitor')}</Button>}
      </>} />
    {(counts.drifted > 0 || counts.error > 0) && <Banner variant="alert" size="sm"
      description={t('driftAttention', { drifted: counts.drifted, error: counts.error })} />}
    <Panel title={t('driftMonitors')} description={t('driftSchedulerHint')}>
      <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
        <SuccessNote>{notice}</SuccessNote>
        <ErrorNotice error={check.error ?? toggle.error} />
      </div>
      {monitors.isPending ? <Loading /> : monitors.isError ? <div className="p-4"><ErrorNotice error={monitors.error} retry={() => void monitors.refetch()} /></div>
        : <DataTable title={t('driftMonitors')}
          headers={['', t('name'), t('zone'), t('blueprint'), t('interval'), t('status'), t('driftCount'), t('lastChecked'), t('enabled'), t('actions')]}
          empty={list.length ? undefined : t('noDriftMonitors')}>
          {list.map((monitor) => {
            const open = expanded.has(monitor.id);
            return <Fragment key={monitor.id}>
              <Table.Row>
                <Table.Cell className="w-8">
                  <Button size="xs" variant="ghost" shape="square" icon={open ? CaretDownIcon : CaretRightIcon}
                    aria-label={t('runHistory')} aria-expanded={open} onClick={() => toggleExpanded(monitor.id)} />
                </Table.Cell>
                <Table.Cell className="font-medium">
                  {monitor.name}
                  {monitor.alertOnDrift && <Badge className="ml-2" variant="outline">{t('alerting')}</Badge>}
                </Table.Cell>
                <Table.Cell>
                  <Link to="/zones/$zoneId" params={{ zoneId: monitor.cfZoneId }} search={{ tab: 'tweaks' }} className="text-kumo-link hover:underline">
                    {zoneName(monitor.cfZoneId)}
                  </Link>
                </Table.Cell>
                <Table.Cell>
                  <Link to="/blueprints" search={{ id: monitor.blueprintId }} className="text-kumo-link hover:underline">{blueprintName(monitor.blueprintId)}</Link>
                </Table.Cell>
                <Table.Cell className="whitespace-nowrap">{intervalLabel(monitor.intervalMinutes, t)}</Table.Cell>
                <Table.Cell><ToneBadge value={monitor.lastStatus} /></Table.Cell>
                <Table.Cell>{monitor.lastStatus === 'never' ? '—'
                  : <span className={monitor.lastDriftCount ? 'font-semibold text-kumo-warning' : ''}>{monitor.lastDriftCount}</span>}</Table.Cell>
                <Table.Cell><DateValue value={monitor.lastCheckedAt} /></Table.Cell>
                <Table.Cell><Switch size="sm" aria-label={t('enabled')} checked={monitor.enabled} disabled={!canWrite || toggle.isPending}
                  onCheckedChange={(enabled) => toggle.mutate({ monitor, enabled })} /></Table.Cell>
                <Table.Cell>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" icon={MagnifyingGlassIcon} loading={check.isPending && check.variables?.id === monitor.id}
                      disabled={check.isPending} onClick={() => check.mutate(monitor)}>{t('checkNow')}</Button>
                    {canWrite && <>
                      <Button size="sm" variant={monitor.lastStatus === 'drifted' ? 'primary' : 'secondary'} icon={WrenchIcon}
                        onClick={() => { reconcile.reset(); setReconciling(monitor); }}>{t('reconcile')}</Button>
                      <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('edit')} onClick={() => setEditing(monitor)} />
                      <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('delete')}
                        onClick={() => { remove.reset(); setDeleting(monitor); }} />
                    </>}
                  </div>
                </Table.Cell>
              </Table.Row>
              {open && <Table.Row>
                <Table.Cell colSpan={10} className="bg-kumo-tint">
                  <div className="grid gap-2 py-1">
                    <p className="text-sm font-medium">{t('runHistory')}</p>
                    <RunHistory monitor={monitor} />
                  </div>
                </Table.Cell>
              </Table.Row>}
            </Fragment>;
          })}
        </DataTable>}
    </Panel>
    {editing && <MonitorDialog monitor={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)}
      onSaved={() => { setEditing(null); setNotice(t('saved')); void refresh(); }} />}
    {deleting && <Confirm title={t('deleteDriftMonitor')} description={t('deleteDriftMonitorPrompt', { name: deleting.name })}
      action={t('delete')} busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
    {reconciling && <Confirm title={t('reconcileTitle', { name: reconciling.name })}
      description={t('reconcilePrompt', {
        zone: zoneName(reconciling.cfZoneId), blueprint: blueprintName(reconciling.blueprintId), count: reconciling.lastDriftCount,
      })}
      action={t('reconcile')} busy={reconcile.isPending} error={reconcile.error}
      onClose={() => setReconciling(null)} onConfirm={() => reconcile.mutate(reconciling)} />}
    {reconciled && <ReconcileResultView result={reconciled} onClose={() => setReconciled(null)} />}
  </>;
}
