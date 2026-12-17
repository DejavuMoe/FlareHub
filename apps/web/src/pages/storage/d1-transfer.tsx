/**
 * D1 import and export. Both run as jobs on the server, which follows Cloudflare's polling flow; this tab starts
 * them, polls the server while one runs and shows its progress, the final counts of an import and the download of
 * an export. An import can overwrite or drop data, so it needs the database name typed out.
 */
import { D1_IMPORT_MAX_BYTES, type D1Transfer } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { DownloadSimpleIcon, ExportIcon, UploadSimpleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../../components/data-table';
import { DetailList, Panel, PanelError, SkeletonBlock, SkeletonRows } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { Bytes, Num, triggerDownload, useCanWriteStorage } from '../../components/storage-ui';
import { ErrorNotice } from '../../components/ui';
import { CopyButton, Segmented, formatBytes } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { storageApi, storageKeys } from '../../lib/api-storage';
import { transferApi, transferKeys } from '../../lib/api-storage-transfer';
import { notify } from '../../lib/toast';
import { FileDrop } from './transfer-ui';

type What = 'both' | 'schema' | 'data';

function StatusBadge({ transfer }: { transfer: D1Transfer }) {
  const { t } = useTranslation();
  const variant = transfer.status === 'complete' ? 'success' : transfer.status === 'error' ? 'error' : 'info';
  const label = transfer.status === 'running' ? t('d1x_phase_' + transfer.phase) : t('d1x_status_' + transfer.status);
  return <Badge appearance="dot" variant={variant}>{label}</Badge>;
}

/** Progress and outcome of one transfer. */
function TransferCard({ accountId, databaseId, transfer }: { accountId: string; databaseId: string; transfer: D1Transfer }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const log = useRef<HTMLPreElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the log as lines arrive
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [transfer.messages.length]);
  const r = transfer.result;
  return <div className="grid gap-3 rounded-lg border border-kumo-hairline p-4" aria-live="polite">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
        {transfer.kind === 'export' ? t('d1x_exportOf', { name: transfer.databaseName }) : t('d1x_importOf', { file: transfer.filename ?? '' })}
        <StatusBadge transfer={transfer} />
      </span>
      {transfer.downloadable && canWrite && <Button size="sm" variant="primary" icon={DownloadSimpleIcon}
        onClick={() => triggerDownload(transferApi.d1DownloadUrl(accountId, databaseId, transfer.id))}>{t('d1x_download')}</Button>}
    </div>
    {transfer.status === 'running' && <div className="h-1 overflow-hidden rounded-full bg-kumo-elevated"><div className="fh-skeleton h-full w-full" /></div>}
    {transfer.error && <Banner variant="error" size="sm" description={transfer.error} />}
    {r && <DetailList items={[
      [t('d1x_queries'), <Num value={r.numQueries} />],
      [t('d1x_rowsWritten'), <Num value={r.rowsWritten} />],
      [t('d1x_rowsRead'), <Num value={r.rowsRead} />],
      [t('d1x_sizeAfter'), <Bytes value={r.sizeAfter} />],
      r.finalBookmark ? [t('d1x_finalBookmark'), <span className="flex min-w-0 items-center gap-1.5"><code className="truncate text-xs">{r.finalBookmark}</code>
        <CopyButton text={r.finalBookmark} size="xs" /></span>] : null,
    ]} />}
    {transfer.kind === 'import' && transfer.atBookmark && transfer.status !== 'running' && <p className="m-0 text-xs text-kumo-subtle">
      {t('d1x_restoreHint')} <code className="break-all">{transfer.atBookmark}</code>
    </p>}
    {transfer.messages.length > 0 && <pre ref={log} className="code-block m-0 max-h-36 overflow-auto p-2.5 text-xs leading-5 whitespace-pre-wrap">
      {transfer.messages.join('\n')}
    </pre>}
  </div>;
}

function ExportPanel({ accountId, databaseId, busy, onStarted }: { accountId: string; databaseId: string; busy: boolean; onStarted: () => void }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const [what, setWhat] = useState<What>('both');
  const [allTables, setAllTables] = useState(true);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const tables = useQuery({
    queryKey: storageKeys.d1(accountId, databaseId, 'tables'),
    queryFn: ({ signal }) => storageApi.d1Tables(accountId, databaseId, signal),
    enabled: !allTables,
  });
  const names = (tables.data?.tables ?? []).filter((table) => table.type === 'table').map((table) => table.name);
  const start = useMutation({
    mutationFn: () => transferApi.d1Export(accountId, databaseId, {
      noData: what === 'schema', noSchema: what === 'data', tables: allTables ? [] : [...chosen],
    }),
    onSuccess: () => {
      notify.info(t('d1x_exportStarted'));
      onStarted();
    },
  });
  const nothingChosen = !allTables && chosen.size === 0;
  return <Panel title={t('d1x_exportTitle')} description={t('d1x_exportHelp')}>
    <form className="grid gap-4 p-4" onSubmit={(event) => { event.preventDefault(); if (!nothingChosen) start.mutate(); }}>
      <Segmented label={t('d1x_what')} value={what} onChange={setWhat} options={[
        { value: 'both', label: t('d1x_what_both') }, { value: 'schema', label: t('d1x_what_schema') }, { value: 'data', label: t('d1x_what_data') },
      ]} />
      <Switch size="sm" label={t('d1x_allTables')} checked={allTables} onCheckedChange={setAllTables} />
      {!allTables && (tables.isPending ? <SkeletonBlock className="h-16" />
        : tables.isError ? <ErrorNotice error={tables.error} retry={() => void tables.refetch()} />
          : !names.length ? <p className="m-0 text-sm text-kumo-subtle">{t('d1x_noTables')}</p>
            : <div className="grid max-h-48 gap-1.5 overflow-y-auto rounded-lg border border-kumo-hairline p-3 sm:grid-cols-2">
              {names.map((name) => <Checkbox key={name} label={<span className="fh-mono text-xs">{name}</span>} checked={chosen.has(name)}
                onCheckedChange={(on) => setChosen((current) => {
                  const next = new Set(current);
                  if (on) next.add(name); else next.delete(name);
                  return next;
                })} />)}
            </div>)}
      <p className="m-0 text-xs text-kumo-subtle">{t('d1x_exportBlocks')}</p>
      <ErrorNotice error={start.error} />
      {canWrite && <div className="flex justify-end">
        <Button type="submit" variant="primary" icon={ExportIcon} loading={start.isPending} disabled={busy || nothingChosen}
          title={busy ? t('d1x_busy') : undefined}>{t('d1x_startExport')}</Button>
      </div>}
    </form>
  </Panel>;
}

function ImportPanel({ accountId, databaseId, databaseName, busy, onStarted }: {
  accountId: string;
  databaseId: string;
  databaseName: string;
  busy: boolean;
  onStarted: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [file, setFile] = useState<File | null>(null);
  const [typed, setTyped] = useState('');
  const tooBig = Boolean(file && file.size > D1_IMPORT_MAX_BYTES);
  const start = useMutation({
    mutationFn: async () => transferApi.d1Import(accountId, databaseId, { filename: file!.name, sql: await file!.text(), confirmName: typed }),
    onSuccess: () => {
      notify.info(t('d1x_importStarted'), file?.name);
      setFile(null);
      setTyped('');
      onStarted();
    },
  });
  const ready = Boolean(file) && !tooBig && typed === databaseName && !busy;
  return <Panel title={t('d1x_importTitle')} description={t('d1x_importHelp')}>
    <form className="grid gap-4 p-4" noValidate onSubmit={(event) => { event.preventDefault(); if (ready) start.mutate(); }}>
      <FileDrop accept=".sql,application/sql,text/plain" hint={t('d1x_dropHint', { max: formatBytes(D1_IMPORT_MAX_BYTES, i18n.resolvedLanguage) })}
        file={file} onFile={(next) => { setFile(next); start.reset(); }} disabled={start.isPending}
        error={tooBig ? t('d1x_fileTooLarge', { max: formatBytes(D1_IMPORT_MAX_BYTES, i18n.resolvedLanguage) }) : null} />
      {file && !tooBig && <>
        <Banner variant="alert" size="sm" description={t('d1x_importWarning')} />
        <Input label={t('d1x_confirmLabel', { name: databaseName })} value={typed} autoComplete="off" spellCheck={false} className="fh-mono"
          placeholder={databaseName} onChange={(event) => setTyped(event.target.value)} />
      </>}
      <ErrorNotice error={start.error} />
      <div className="flex justify-end">
        <Button type="submit" variant="destructive" icon={UploadSimpleIcon} loading={start.isPending} disabled={!ready}
          title={busy ? t('d1x_busy') : undefined}>{t('d1x_startImport')}</Button>
      </div>
    </form>
  </Panel>;
}

export function D1TransferTab({ accountId, databaseId, databaseName }: { accountId: string; databaseId: string; databaseName: string }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const transfers = useQuery({
    queryKey: transferKeys.d1(accountId, databaseId),
    queryFn: ({ signal }) => transferApi.d1Transfers(accountId, databaseId, signal),
    refetchInterval: (query) => (query.state.data?.transfers.some((item) => item.status === 'running') ? 1_000 : false),
  });
  const list = transfers.data?.transfers ?? [];
  const running = list.find((item) => item.status === 'running');
  const latest = running ?? list[0];

  // Announce outcomes once, and refresh what an import changed.
  const seen = useRef(new Map<string, string>());
  useEffect(() => {
    for (const item of list) {
      const before = seen.current.get(item.id);
      seen.current.set(item.id, item.status);
      if (before !== 'running' || item.status === 'running') continue;
      if (item.status === 'complete') {
        notify.success(t(item.kind === 'export' ? 'd1x_exportDone' : 'd1x_importDone'), item.filename ?? undefined);
        if (item.kind === 'import') {
          void queryClient.invalidateQueries({ queryKey: storageKeys.d1(accountId, databaseId) });
          void queryClient.invalidateQueries({ queryKey: storageKeys.d1(accountId, 'list') });
        }
      } else {
        notify.error(t(item.kind === 'export' ? 'd1x_exportFailed' : 'd1x_importFailed'), item.error ?? undefined);
      }
    }
  }, [list, accountId, databaseId, t]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: transferKeys.d1(accountId, databaseId) });
  return <div className="grid gap-4">
    {!canWrite && <Banner variant="default" size="sm" description={t('d1x_readOnly')} />}
    {transfers.isPending ? <SkeletonBlock className="h-24 rounded-xl" />
      : transfers.isError ? <div className="panel"><PanelError error={transfers.error} retry={() => void transfers.refetch()} /></div>
        : latest && <TransferCard accountId={accountId} databaseId={databaseId} transfer={latest} />}
    <div className="grid gap-4 xl:grid-cols-2">
      <ExportPanel accountId={accountId} databaseId={databaseId} busy={Boolean(running)} onStarted={refresh} />
      {canWrite && <ImportPanel accountId={accountId} databaseId={databaseId} databaseName={databaseName} busy={Boolean(running)} onStarted={refresh} />}
    </div>
    {list.length > 1 && <Panel title={t('d1x_recent')} description={t('d1x_recentHelp')}>
      {transfers.isPending ? <SkeletonRows rows={3} columns={4} /> : <DataTable label={t('d1x_recent')} minWidth="40rem" columns={[
        { header: t('d1x_kind'), width: '7rem' }, { header: t('d1x_file') }, { header: t('status'), width: '9rem' }, { header: t('d1x_started'), width: '11.5rem' },
        { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
      ]}>
        {list.map((item) => <Table.Row key={item.id}>
          <Table.Cell>{t('d1x_kind_' + item.kind)}</Table.Cell>
          <Table.Cell><span className="fh-mono block truncate text-xs" title={item.error ?? item.filename ?? ''}>{item.filename ?? '—'}</span></Table.Cell>
          <Table.Cell><StatusBadge transfer={item} /></Table.Cell>
          <Table.Cell><IsoDate value={item.startedAt} /></Table.Cell>
          <Table.Cell className="text-right">{item.downloadable && canWrite && <Button size="sm" variant="ghost" shape="square" icon={DownloadSimpleIcon}
            aria-label={t('d1x_download')} onClick={() => triggerDownload(transferApi.d1DownloadUrl(accountId, databaseId, item.id))} />}</Table.Cell>
        </Table.Row>)}
      </DataTable>}
    </Panel>}
  </div>;
}
