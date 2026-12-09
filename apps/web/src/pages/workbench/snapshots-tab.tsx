import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, GitDiffIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, DataTable, DateValue, ErrorNotice, Loading, Modal } from '../../components/ui';
import { DiffList, JsonView, Panel, SuccessNote } from '../../components/workbench-ui';
import { queryClient, snapshotsApi, type Snapshot } from '../../lib/api';

const snapshotsKey = (zoneId: string) => ['zone', zoneId, 'snapshots'] as const;

function DiffDialog({ snapshot, others, onClose, onRollback }: {
  snapshot: Snapshot;
  others: Snapshot[];
  onClose: () => void;
  onRollback: () => void;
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

  return <Modal title={t('snapshotDiff')} wide onClose={onClose}>
    <div className="grid gap-3">
      <p className="text-sm">{snapshot.summary}</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">{t('compareAgainst')}</span>
          <select className="native-select" value={against} onChange={(event) => setAgainst(event.target.value)}>
            <option value="current">{t('liveState')}</option>
            {comparable.map((item) => <option key={item.id} value={item.id}>
              {new Date(item.createdAt).toLocaleString()} · {item.summary.slice(0, 60)}
            </option>)}
          </select>
        </label>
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
        <Button variant="destructive" icon={ArrowCounterClockwiseIcon} onClick={onRollback}>{t('rollback')}</Button>
      </div>
    </div>
  </Modal>;
}

export function SnapshotsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const [viewing, setViewing] = useState<Snapshot | null>(null);
  const [rollingBack, setRollingBack] = useState<Snapshot | null>(null);
  const [notice, setNotice] = useState('');
  const [resource, setResource] = useState('');
  const list = useQuery({ queryKey: snapshotsKey(zoneId), queryFn: ({ signal }) => snapshotsApi.list(zoneId, 200, signal) });
  const rollback = useMutation({
    mutationFn: (snapshot: Snapshot) => snapshotsApi.rollback(snapshot.id),
    onSuccess: (result) => {
      setRollingBack(null);
      setViewing(null);
      setNotice(result.changed
        ? t('rolledBack') + (result.newSnapshotId ? ' · ' + t('snapshotRef', { id: result.newSnapshotId }) : '')
        : t('rollbackNoChange'));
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
      <select className="native-select w-auto" aria-label={t('resourceType')} value={resource} onChange={(event) => setResource(event.target.value)}>
        <option value="">{t('allResources')}</option>
        {resources.map((item) => <option key={item} value={item}>{t('res_' + item, { defaultValue: item })}</option>)}
      </select>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={list.isFetching} onClick={() => void list.refetch()}>{t('refresh')}</Button>
    </>}
  >
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      <SuccessNote>{notice}</SuccessNote>
      {!rollingBack && <ErrorNotice error={rollback.error} />}
    </div>
    {list.isPending ? <Loading /> : list.isError ? <div className="p-4"><ErrorNotice error={list.error} retry={() => void list.refetch()} /></div>
      : <DataTable
        title={t('snapshots')}
        headers={[t('timestamp'), t('resourceType'), t('summary'), t('snapshotId'), t('actions')]}
        empty={filtered.length ? undefined : t('snapshotsEmpty')}
      >
        {filtered.map((snapshot) => <Table.Row key={snapshot.id}>
          <Table.Cell><DateValue value={snapshot.createdAt} /></Table.Cell>
          <Table.Cell>
            <Badge variant="outline">{t('res_' + snapshot.resourceType, { defaultValue: snapshot.resourceType })}</Badge>
            {snapshot.resourceKey && <code className="ml-1.5 text-xs text-kumo-subtle">{snapshot.resourceKey}</code>}
          </Table.Cell>
          <Table.Cell className="max-w-md break-words">{snapshot.summary}</Table.Cell>
          <Table.Cell><code className="text-xs text-kumo-subtle">{snapshot.id.slice(0, 12)}</code></Table.Cell>
          <Table.Cell>
            <div className="flex justify-end gap-1.5">
              <Button size="sm" icon={GitDiffIcon} onClick={() => setViewing(snapshot)}>{t('diff')}</Button>
              <Button size="sm" variant="secondary-destructive" icon={ArrowCounterClockwiseIcon}
                onClick={() => { rollback.reset(); setRollingBack(snapshot); }}>{t('rollback')}</Button>
            </div>
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {viewing && !rollingBack && <DiffDialog snapshot={viewing} others={snapshots} onClose={() => setViewing(null)}
      onRollback={() => { rollback.reset(); setRollingBack(viewing); }} />}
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
