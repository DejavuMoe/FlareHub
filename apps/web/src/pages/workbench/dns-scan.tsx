import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, BinocularsIcon, CircleNotchIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../components/data-table';
import { ClampedCode, EmptyState, PanelError } from '../../components/layout';
import { ErrorNotice, Modal } from '../../components/ui';
import { ttlLabel } from '../../components/workbench-ui';
import { ApiError, dnsApi, queryClient, snapshotsApi, type DnsScanList, type ScanFit, type ScannedRecord } from '../../lib/api';
import { describeError } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { notifyWithUndo } from '../../lib/undo';

export const dnsScanKey = (zoneId: string) => ['zone', zoneId, 'dns-scan'] as const;

/** How long the dialog keeps polling after a scan was started: Cloudflare reports findings as they come. */
const SCAN_WINDOW_MS = 30_000;
const POLL_MS = 2_000;

const FIT_BADGE: Record<ScanFit, 'success' | 'neutral' | 'warning'> = { new: 'success', exists: 'neutral', conflict: 'warning' };

/**
 * Scanned records waiting for review, for the banner above the records table. Read rarely: Cloudflare only
 * fills the list when someone runs a scan.
 */
export function usePendingScan(zoneId: string, enabled: boolean) {
  return useQuery({
    queryKey: dnsScanKey(zoneId),
    queryFn: ({ signal }) => dnsApi.scanList(zoneId, signal),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/**
 * Cloudflare's record scan: start it, watch what it finds, then add the records worth keeping and discard
 * the rest. New records start selected; records already in the zone or clashing with one cannot be added.
 */
export function ScanDialog({ zoneId, canWrite, onClose, onChanged }: {
  zoneId: string;
  canWrite: boolean;
  onClose: () => void;
  /** Records were added (or an addition was undone): refresh the zone's record list. */
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState(false);
  // New records the user unticked. Everything else that is new counts as picked, including records that
  // arrive while the scan is still running.
  const [unpicked, setUnpicked] = useState<Set<string>>(new Set());
  const [discardRest, setDiscardRest] = useState(true);

  const list = useQuery({
    queryKey: dnsScanKey(zoneId),
    queryFn: ({ signal }) => dnsApi.scanList(zoneId, signal),
    staleTime: 0,
    refetchInterval: scanning ? POLL_MS : false,
  });
  useEffect(() => {
    if (!scanning) return;
    const timer = window.setTimeout(() => setScanning(false), SCAN_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, [scanning]);

  const start = useMutation({
    mutationFn: () => dnsApi.scanStart(zoneId),
    onSuccess: () => {
      setScanned(true);
      setScanning(true);
      return list.refetch();
    },
  });

  const records = list.data?.records ?? [];
  const addable = records.filter((record) => record.fit === 'new');
  const accept = addable.filter((record) => !unpicked.has(record.id)).map((record) => record.id);
  const rest = records.filter((record) => !accept.includes(record.id)).map((record) => record.id);
  const reject = discardRest ? rest : [];

  const review = useMutation({
    mutationFn: (input: { accept: string[]; reject: string[] }) => dnsApi.scanReview(zoneId, input),
    onSuccess: (result, input) => {
      const done = new Set([...input.accept, ...input.reject]);
      const remaining = records.filter((record) => !done.has(record.id));
      queryClient.setQueryData<DnsScanList>(dnsScanKey(zoneId), (data) => data && { ...data, records: data.records.filter((record) => !done.has(record.id)) });
      const added = result.accepted.length;
      const discarded = result.rejected.length;
      const message = added && discarded ? t('dscan_addedDiscarded', { add: added, discard: discarded })
        : added ? t('dscan_added', { count: added }) : t('dscan_discarded', { count: discarded });
      // Adding is the one step that changes the zone; its snapshot takes it back in one click.
      if (added && result.snapshotId) {
        const snapshotId = result.snapshotId;
        notifyWithUndo(message, () => void snapshotsApi.rollback(snapshotId)
          .then(() => { notify.info(t('dscan_undone')); onChanged(); })
          .catch((error: unknown) => notify.error(t('dscan_undoFailed'), describeError(error))));
      } else {
        notify.success(message);
      }
      if (added) onChanged();
      if (!remaining.length) onClose();
    },
    // Someone else reviewed part of the list in the meantime: show what is left.
    onError: (error) => { if (error instanceof ApiError && error.status === 409) void list.refetch(); },
  });

  function toggle(id: string, picked: boolean) {
    setUnpicked((current) => {
      const next = new Set(current);
      if (picked) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const allPicked = addable.length > 0 && accept.length === addable.length;
  const columns: TableColumn[] = [
    ...(canWrite ? [{ width: '2.75rem', header: <Checkbox aria-label={t('selectAll')} checked={allPicked}
      indeterminate={accept.length > 0 && !allPicked} disabled={!addable.length}
      onCheckedChange={(checked) => setUnpicked(checked ? new Set() : new Set(addable.map((record) => record.id)))} /> }] : []),
    { header: t('recordType'), width: '5.5rem' },
    { header: t('recordName'), width: '32%' },
    { header: t('recordContent') },
    { header: t('ttl'), width: '4.5rem' },
    { header: t('status'), width: '6.5rem' },
  ];

  const busy = review.isPending;
  const action = accept.length && reject.length ? t('dscan_addDiscard', { add: accept.length, discard: reject.length })
    : accept.length ? t('dscan_add', { count: accept.length })
      : t('dscan_discard', { count: reject.length });
  const scanButton = canWrite && <Button size="sm" icon={ArrowsClockwiseIcon} loading={start.isPending} disabled={scanning || busy}
    onClick={() => start.mutate()}>{t(records.length || scanned ? 'dscan_again' : 'dscan_start')}</Button>;

  return <Modal title={t('dscan_title')} description={t('dscan_intro')} size="full" busy={busy} onClose={onClose}>
    <div className="grid gap-4">
      {list.isPending ? <DataTable label={t('dscan_title')} columns={columns} loading />
        : list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
        : records.length ? <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-sm text-kumo-subtle" role="status">
              {scanning && <CircleNotchIcon size={14} className="animate-spin" aria-hidden />}
              {scanning ? t('dscan_scanning') : t('recordCount', { count: records.length })}
            </span>
            {scanButton}
          </div>
          <div className="max-h-[22rem] overflow-y-auto rounded-lg border border-kumo-line">
            <DataTable label={t('dscan_title')} columns={columns} minWidth="48rem">
              {records.map((record) => <ScanRow key={record.id} record={record} selectable={canWrite}
                picked={record.fit === 'new' && !unpicked.has(record.id)} onToggle={(picked) => toggle(record.id, picked)} />)}
            </DataTable>
          </div>
        </>
        : scanning ? <div className="fh-empty" role="status">
          <span className="fh-empty-icon"><CircleNotchIcon size={20} className="animate-spin" aria-hidden /></span>
          <p className="fh-empty-title">{t('dscan_scanning')}</p>
        </div>
        : scanned ? <EmptyState icon={BinocularsIcon} title={t('dscan_noneFound')} description={t('dscan_noneFoundHint')}
          action={<>
            <Button icon={ArrowsClockwiseIcon} loading={list.isFetching} onClick={() => void list.refetch()}>{t('dscan_checkAgain')}</Button>
          </>} />
        : <EmptyState icon={BinocularsIcon} title={t('dscan_emptyTitle')} description={canWrite ? t('dscan_emptyHint') : undefined}
          action={canWrite && <Button variant="primary" icon={BinocularsIcon} loading={start.isPending} onClick={() => start.mutate()}>{t('dscan_start')}</Button>} />}
      <ErrorNotice error={start.error ?? review.error} />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-0.5">
          {canWrite && rest.length > 0 && <>
            <Checkbox label={t('dscan_discardRest', { count: rest.length })} checked={discardRest} disabled={busy}
              onCheckedChange={(checked) => setDiscardRest(Boolean(checked))} />
            {discardRest && <span className="pl-6 text-xs text-kumo-subtle">{t('dscan_discardHint')}</span>}
          </>}
        </div>
        <div className="ml-auto flex gap-2">
          <Button onClick={onClose} disabled={busy}>{canWrite && records.length ? t('cancel') : t('close')}</Button>
          {canWrite && records.length > 0 && <Button variant={accept.length ? 'primary' : 'destructive'} loading={busy}
            disabled={!accept.length && !reject.length} onClick={() => review.mutate({ accept, reject })}>{action}</Button>}
        </div>
      </div>
    </div>
  </Modal>;
}

function ScanRow({ record, selectable, picked, onToggle }: {
  record: ScannedRecord;
  selectable: boolean;
  picked: boolean;
  onToggle: (picked: boolean) => void;
}) {
  const { t } = useTranslation();
  const why = record.fit === 'exists' ? t('dscan_existsHint')
    : record.fit === 'conflict' && record.clash ? t('dscan_conflictHint', record.clash) : undefined;
  return <Table.Row>
    {selectable && <Table.Cell>
      <Checkbox aria-label={t('selectRecord', { name: `${record.type} ${record.name}` })} checked={picked}
        disabled={record.fit !== 'new'} onCheckedChange={(checked) => onToggle(Boolean(checked))} />
    </Table.Cell>}
    <Table.Cell><Badge variant="outline" className="font-mono">{record.type}</Badge></Table.Cell>
    <Table.Cell><span className="block truncate font-medium" title={record.name}>{record.name}</span></Table.Cell>
    <Table.Cell>
      <ClampedCode text={record.content} lines={2} className="text-xs" />
      {record.priority !== undefined && <span className="text-xs text-kumo-subtle">{t('priority')} {record.priority}</span>}
      {/* Why it cannot be added, where the eye already is. */}
      {why && <span className={'block truncate text-xs ' + (record.fit === 'conflict' ? 'text-kumo-warning' : 'text-kumo-subtle')} title={why}>{why}</span>}
    </Table.Cell>
    <Table.Cell className="whitespace-nowrap">{ttlLabel(record.ttl, t('auto'))}</Table.Cell>
    <Table.Cell><Badge variant={FIT_BADGE[record.fit]}>{t('dscan_fit_' + record.fit)}</Badge></Table.Cell>
  </Table.Row>;
}
