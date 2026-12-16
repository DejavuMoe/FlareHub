import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, ClockCounterClockwiseIcon, GitDiffIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PanelError, RowActions, SkeletonRows } from '../../components/layout';
import { Confirm, DateValue, ErrorNotice, Loading, Modal, Select } from '../../components/ui';
import { DiffList, JsonView, Panel } from '../../components/workbench-ui';
import { queryClient, snapshotsApi, type Snapshot } from '../../lib/api';
import { notify } from '../../lib/toast';
import { DataTable, tableColumns } from '../../components/data-table';
import { useCanCheck } from '../../components/access';

const snapshotsKey = (zoneId: string) => ['zone', zoneId, 'snapshots'] as const;

function DiffDialog({ snapshot, others, onClose, onRollback }: {
  snapshot: Snapshot;
  others: Snapshot[];
  onClose: () => void;
  /** Left out when the user may not roll this snapshot back. */
  onRollback?: () => void;
}) {
  const { t } = useTranslation();
  const [against, setAgainst] = useState('current');
  const [showState, setShowState] = useState(false);
  const diff = useQuery({
    queryKey: ['snapshots', snapshot.id, 'diff', against],
    queryFn: ({ signal }) => snapshotsApi.diff(snapshot.id, against, signal),
  });
  const detail = useQuery({
    queryKey: ['snapshots', snapshot.id, 'detail'],
    queryFn: ({ signal }) => snapshotsApi.get(snapshot.id, signal),
    enabled: showState,
  });
  const comparable = others.filter((item) => item.id !== snapshot.id && item.resourceType === snapshot.resourceType &&
    item.resourceKey === snapshot.resourceKey);

  return <Modal title={t('snapshotDiff')} size="xl" onClose={onClose}>
    <div className="grid gap-3">
      <p className="text-sm">{snapshot.summary}</p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-full max-w-md">
          <Select label={t('compareAgainst')} value={against} onChange={setAgainst}
            options={[
              { value: 'current', label: t('liveState') },
              ...comparable.map((item) => ({ value: item.id, label: `${new Date(item.createdAt).toLocaleString()} · ${item.summary.slice(0, 60)}` })),
            ]} />
        </div>
        <div className="flex gap-3 text-xs text-kumo-subtle">
          <span className="flex items-center gap-1.5"><span className="diff-swatch bg-kumo-success" />{t('diff_added')}</span>
          <span className="flex items-center gap-1.5"><span className="diff-swatch bg-kumo-warning" />{t('diff_changed')}</span>
          <span className="flex items-center gap-1.5"><span className="diff-swatch bg-kumo-danger" />{t('diff_removed')}</span>
        </div>
      </div>
      <p className="text-xs text-kumo-subtle">{t('snapshotDiffHint')}</p>
      <div className="max-h-96 overflow-auto rounded-lg border border-kumo-line">
        {diff.isPending ? <Loading /> : diff.isError ? <div className="p-3"><ErrorNotice error={diff.error} retry={() => void diff.refetch()} /></div>
          : <DiffList changes={diff.data.changes} />}
      </div>
      <button type="button" className="w-fit text-sm text-kumo-link underline" onClick={() => setShowState(!showState)}>
        {showState ? t('hideState') : t('showState')}
      </button>
      {showState && (detail.isPending ? <Loading /> : detail.isError ? <ErrorNotice error={detail.error} />
        : <JsonView value={detail.data.snapshot.state} />)}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>{t('close')}</Button>
        {onRollback && <Button variant="destructive" icon={ArrowCounterClockwiseIcon} onClick={onRollback}>{t('rollback')}</Button>}
      </div>
    </div>
  </Modal>;
}

export function SnapshotsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const [viewing, setViewing] = useState<Snapshot | null>(null);
  const [rollingBack, setRollingBack] = useState<Snapshot | null>(null);
  const [resource, setResource] = useState('');
  // Rolling back needs the permission that changes that kind of resource (DNS, SSL, a ruleset …).
  const check = useCanCheck();
  const canRollback = (snapshot: Snapshot) => check(snapshot.rollbackCapability);
  const list = useQuery({ queryKey: snapshotsKey(zoneId), queryFn: ({ signal }) => snapshotsApi.list(zoneId, 200, signal) });
  const rollback = useMutation({
    mutationFn: (snapshot: Snapshot) => snapshotsApi.rollback(snapshot.id),
    onSuccess: (result) => {
      setRollingBack(null);
      setViewing(null);
      notify.success(result.changed ? t('rolledBack') : t('rollbackNoChange'),
        result.newSnapshotId ? t('snapshotRef', { id: result.newSnapshotId }) : undefined);
      return queryClient.invalidateQueries({ queryKey: ['zone', zoneId] });
    },
  });
  const snapshots = list.data?.snapshots ?? [];
  const resources = [...new Set(snapshots.map((snapshot) => snapshot.resourceType))].sort();
  const filtered = snapshots.filter((snapshot) => !resource || snapshot.resourceType === resource);

  return <Panel
    title={t('snapshots')}
    description={t('snapshotsDescription')}
    actions={<>
      <Select aria-label={t('resourceType')} value={resource} onChange={setResource} size="sm" className="min-w-36"
        options={[{ value: '', label: t('allResources') }, ...resources.map((item) => ({ value: item, label: t('res_' + item, { defaultValue: item }) }))]} />
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
        loading={list.isFetching} onClick={() => void list.refetch()} />
    </>}
  >
    {rollback.error && !rollingBack ? <PanelError error={rollback.error} /> : null}
    {list.isPending ? <SkeletonRows rows={6} columns={4} /> : list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
      : !filtered.length ? <EmptyState icon={ClockCounterClockwiseIcon} title={t('snapshotsEmpty')} />
      : <DataTable label={t('snapshots')} minWidth="52rem" columns={tableColumns([t('timestamp'), t('resourceType'), t('summary'), <span className="sr-only">{t('actions')}</span>], ['11rem', '24%', '', '8rem'])}>
        {filtered.map((snapshot) => <Table.Row key={snapshot.id}>
          <Table.Cell className="text-kumo-subtle"><DateValue value={snapshot.createdAt} /></Table.Cell>
          <Table.Cell>
            <div className="flex min-w-0 items-center gap-1.5">
              <Badge variant="outline">{t('res_' + snapshot.resourceType, { defaultValue: snapshot.resourceType })}</Badge>
              {snapshot.resourceKey && <code className="min-w-0 truncate text-xs text-kumo-subtle" title={snapshot.resourceKey}>{snapshot.resourceKey}</code>}
            </div>
          </Table.Cell>
          <Table.Cell><span className="line-clamp-2 wrap-anywhere" title={snapshot.summary}>{snapshot.summary}</span>
            <code className="text-[0.6875rem] text-kumo-inactive">{snapshot.id.slice(0, 12)}</code></Table.Cell>
          <Table.Cell>
            <div className="flex items-center justify-end gap-1">
              <Button size="sm" icon={GitDiffIcon} onClick={() => setViewing(snapshot)}>{t('diff')}</Button>
              <RowActions actions={[canRollback(snapshot) && { label: t('rollback'), icon: ArrowCounterClockwiseIcon, danger: true,
                onSelect: () => { rollback.reset(); setRollingBack(snapshot); } }]} />
            </div>
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {viewing && !rollingBack && <DiffDialog snapshot={viewing} others={snapshots} onClose={() => setViewing(null)}
      onRollback={canRollback(viewing) ? () => { rollback.reset(); setRollingBack(viewing); } : undefined} />}
    {rollingBack && <Confirm
      title={t('rollbackTitle')}
      description={t('rollbackPrompt', { summary: rollingBack.summary, time: new Date(rollingBack.createdAt).toLocaleString() })}
      action={t('rollback')}
      busy={rollback.isPending}
      error={rollback.error}
      onClose={() => setRollingBack(null)}
      onConfirm={() => rollback.mutate(rollingBack)}
    />}
  </Panel>;
}
