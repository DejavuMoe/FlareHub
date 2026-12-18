/**
 * R2 object browser: folders (prefix + delimiter), breadcrumbs, cursor pagination, object detail, upload,
 * download and (bulk) delete. Files above the single-request limit go up in parts (see ./r2-multipart).
 */
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, ClockCounterClockwiseIcon, CloudArrowUpIcon, DownloadSimpleIcon, EyeIcon, FileIcon, FolderSimpleIcon, StopIcon, TrashIcon,
  UploadSimpleIcon,
} from '@phosphor-icons/react';
import { R2_MULTIPART_DEFAULT_PART_BYTES, R2_MULTIPART_MAX_OBJECT_BYTES, planR2Multipart } from '@flarehub/shared';
import { useInfiniteQuery, useMutation, useQuery, type InfiniteData } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, Panel, PanelError, RowActions, SearchField, Section, SkeletonRows, Toolbar } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { Bytes, PrefixBreadcrumbs, SelectAll, Truncate, byteLength, triggerDownload, useCanWriteStorage, useDebounced } from '../../components/storage-ui';
import { Confirm, ErrorNotice, Modal, Select } from '../../components/ui';
import { CopyButton, Segmented, formatBytes } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  R2_BULK_DELETE_MAX, R2_DOWNLOAD_LIMIT_BYTES, R2_STORAGE_CLASSES, R2_UPLOAD_LIMIT_BYTES, encodeBucketRef, fileToBase64, storageApi, storageKeys,
  type BucketRef, type R2Object, type R2ObjectList, type R2StorageClass,
} from '../../lib/api-storage';
import { r2OpsKeys, uploadLargeFile, type TransferProgress } from '../../lib/api-r2-ops';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { IncompleteUploadsDialog, TransferStatus, UploadTokenPanel, useIncompleteUploads, useLeaveGuard, useMultipartSupport } from './r2-multipart';
import { Table } from '@cloudflare/kumo/components/table';
import { DataTable, LoadMore } from '../../components/data-table';

const PAGE_SIZE = 200;

type Dialog =
  | { kind: 'view'; object: R2Object }
  | { kind: 'bulk' }
  | { kind: 'upload'; files: File[] }
  | { kind: 'incomplete' };

/** Public URL of an object when the bucket has r2.dev access enabled (keys are encoded per path segment). */
export function useR2PublicBase(accountId: string, ref: BucketRef) {
  const managed = useQuery({
    queryKey: storageKeys.r2(accountId, 'bucket', encodeBucketRef(ref), 'managed-domain'),
    queryFn: ({ signal }) => storageApi.r2ManagedDomain(accountId, ref, signal),
    retry: false,
    staleTime: 60_000,
  });
  return managed.data?.enabled && managed.data.domain ? `https://${managed.data.domain}` : null;
}

function publicUrl(base: string, key: string) {
  return base + '/' + key.split('/').map(encodeURIComponent).join('/');
}

// =======================================================================================
// Object detail
// =======================================================================================

function ObjectDetail({ accountId, bucket, object, publicBase, canWrite, onClose, onDelete }: {
  accountId: string;
  bucket: BucketRef;
  object: R2Object;
  publicBase: string | null;
  canWrite: boolean;
  onClose: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const http = object.httpMetadata;
  const custom = Object.entries(object.customMetadata ?? {});
  const tooLarge = (object.size ?? 0) > R2_DOWNLOAD_LIMIT_BYTES;
  const url = publicBase ? publicUrl(publicBase, object.key) : null;
  return <Modal size="xl" title={object.key.split('/').filter(Boolean).at(-1) ?? object.key} onClose={onClose}>
    <div className="grid gap-6">
      <Section title={t('sto_details')}>
        <DetailList items={[
          [t('sto_r2Key'), <span className="flex min-w-0 items-center gap-1.5"><code className="min-w-0 text-xs break-all">{object.key}</code><CopyButton text={object.key} size="xs" /></span>],
          [t('sto_size'), <Bytes value={object.size} />],
          [t('sto_r2LastModified'), <IsoDate value={object.lastModified} />],
          [t('sto_r2StorageClass'), object.storageClass ? t('sto_class_' + object.storageClass, { defaultValue: object.storageClass }) : null],
          [t('sto_r2Etag'), object.etag ? <code className="text-xs break-all">{object.etag}</code> : null],
          url ? [t('sto_r2PublicUrl'), <span className="flex min-w-0 items-center gap-1.5">
            <a href={url} target="_blank" rel="noreferrer noopener" className="min-w-0 truncate text-kumo-link hover:underline" title={url}>{url}</a>
            <CopyButton text={url} size="xs" />
          </span>] : null,
        ]} />
      </Section>
      <Section title={t('sto_r2HttpMetadata')}>
        <DetailList items={[
          [t('sto_r2ContentType'), http.contentType ? <code className="text-xs">{http.contentType}</code> : null],
          [t('sto_r2ContentEncoding'), http.contentEncoding],
          [t('sto_r2ContentLanguage'), http.contentLanguage],
          [t('sto_r2ContentDisposition'), http.contentDisposition ? <code className="text-xs break-all">{http.contentDisposition}</code> : null],
          [t('sto_r2CacheControl'), http.cacheControl ? <code className="text-xs">{http.cacheControl}</code> : null],
          [t('sto_r2CacheExpiry'), http.cacheExpiry ? <IsoDate value={http.cacheExpiry} /> : null],
        ]} />
      </Section>
      <Section title={t('sto_r2CustomMetadata')}>
        {custom.length ? <div className="overflow-hidden rounded-lg border border-kumo-hairline">
          <DataTable label={t('sto_r2CustomMetadata')} minWidth="24rem" columns={[{ header: t('sto_kvKey'), width: '35%' }, { header: t('sto_value') }]}>
            {custom.map(([key, value]) => <Table.Row key={key}><Table.Cell><Truncate mono text={key} /></Table.Cell><Table.Cell><Truncate mono text={value} /></Table.Cell></Table.Row>)}
          </DataTable>
        </div> : <p className="text-sm text-kumo-subtle">{t('sto_r2NoCustomMetadata')}</p>}
      </Section>
      {tooLarge && <Banner variant="alert" size="sm" description={t('sto_r2DownloadTooLarge', { limit: formatBytes(R2_DOWNLOAD_LIMIT_BYTES) })} />}
      <div className="flex flex-wrap justify-end gap-2">
        {canWrite && <Button variant="destructive" icon={TrashIcon} onClick={onDelete} className="mr-auto">{t('delete')}</Button>}
        {url && <LinkButton href={url} external icon={ArrowSquareOutIcon}>{t('sto_r2OpenPublic')}</LinkButton>}
        <Button icon={DownloadSimpleIcon} disabled={tooLarge} onClick={() => triggerDownload(storageApi.r2DownloadUrl(accountId, bucket, object.key))}>{t('sto_download')}</Button>
        <Button variant="primary" onClick={onClose}>{t('close')}</Button>
      </div>
    </div>
  </Modal>;
}

// =======================================================================================
// Upload
// =======================================================================================

type UploadStatus = 'pending' | 'uploading' | 'done' | 'failed' | 'skipped' | 'cancelled';
type FileStatus = { state: UploadStatus; error?: string; progress?: TransferProgress };

const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';

function UploadDialog({ accountId, bucket, prefix, initialFiles, onClose, onUploaded }: {
  accountId: string;
  bucket: BucketRef;
  prefix: string;
  initialFiles: File[];
  onClose: () => void;
  onUploaded: () => void;
}) {
  const { t, i18n } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>(initialFiles);
  const [folder, setFolder] = useState(prefix);
  const [singleKey, setSingleKey] = useState('');
  const [storageClass, setStorageClass] = useState('');
  const chosenClass = (storageClass || undefined) as R2StorageClass | undefined;
  const [status, setStatus] = useState<Record<number, FileStatus>>({});
  const [dragging, setDragging] = useState(false);
  const stopper = useRef<AbortController | null>(null);
  const multipart = useMultipartSupport(accountId);
  const partsAvailable = multipart.data?.available === true;
  const single = files.length === 1;
  const keyFor = (file: File) => (single && singleKey ? singleKey : folder + file.name);
  // Small files take the single-request upload; larger ones go up in parts, when the credential can sign S3 requests.
  const inParts = (file: File) => file.size > R2_UPLOAD_LIMIT_BYTES;
  const tooBig = (file: File) => inParts(file) && (!partsAvailable || !planR2Multipart(file.size));
  const keyError = (key: string) => (!key ? t('sto_required') : byteLength(key) > 1024 ? t('sto_tooLong', { max: '1024 B' }) : null);
  const uploadable = files.filter((file) => !tooBig(file) && !keyError(keyFor(file)));
  const folderError = folder && !folder.endsWith('/') ? t('sto_r2FolderSlash') : null;

  const upload = useMutation({
    mutationFn: async () => {
      const controller = new AbortController();
      stopper.current = controller;
      let ok = 0;
      let cancelled = 0;
      for (const [index, file] of files.entries()) {
        if (status[index]?.state === 'done') { ok += 1; continue; }
        if (controller.signal.aborted) {
          cancelled += 1;
          setStatus((prev) => ({ ...prev, [index]: { state: 'cancelled' } }));
          continue;
        }
        if (tooBig(file) || keyError(keyFor(file))) {
          setStatus((prev) => ({ ...prev, [index]: { state: 'skipped' } }));
          continue;
        }
        setStatus((prev) => ({ ...prev, [index]: { state: 'uploading' } }));
        try {
          if (inParts(file)) {
            let shown = 0;
            await uploadLargeFile({
              accountId, ref: bucket, key: keyFor(file), file, storageClass: chosenClass, signal: controller.signal,
              onProgress: (progress) => {
                // A few repaints a second are enough for a progress bar.
                const now = performance.now();
                if (now - shown < 150 && progress.loaded < progress.total) return;
                shown = now;
                setStatus((prev) => ({ ...prev, [index]: { state: 'uploading', progress } }));
              },
            });
          } else {
            await storageApi.r2Upload(accountId, bucket, keyFor(file), {
              contentBase64: await fileToBase64(file),
              contentType: file.type || undefined,
              storageClass: chosenClass,
            });
          }
          ok += 1;
          setStatus((prev) => ({ ...prev, [index]: { state: 'done' } }));
        } catch (error) {
          if (isAbort(error)) {
            cancelled += 1;
            setStatus((prev) => ({ ...prev, [index]: { state: 'cancelled' } }));
          } else {
            setStatus((prev) => ({ ...prev, [index]: { state: 'failed', error: error instanceof Error ? (error as { detail?: string }).detail ?? error.message : String(error) } }));
          }
        }
      }
      stopper.current = null;
      return { ok, cancelled };
    },
    onSuccess: ({ ok, cancelled }) => {
      onUploaded();
      const failed = files.length - ok - cancelled;
      if (ok) notify.success(t('sto_r2Uploaded', { count: ok }));
      if (cancelled) notify.info(t('r2x_uploadsCancelled', { count: cancelled }));
      if (failed > 0) notify.warning(t('sto_r2UploadFailedCount', { count: failed }));
      if (failed <= 0 && !cancelled) onClose();
    },
  });
  useLeaveGuard(upload.isPending);

  function addFiles(list: FileList | null) {
    if (!list?.length) return;
    setFiles((current) => [...current, ...Array.from(list)]);
    setStatus({});
  }
  function onPick(event: ChangeEvent<HTMLInputElement>) {
    addFiles(event.target.files);
    event.target.value = '';
  }
  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    addFiles(event.dataTransfer.files);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!uploadable.length || folderError) return;
    upload.mutate();
  }
  const fmt = (n: number) => formatBytes(n, i18n.resolvedLanguage);
  const badge = (state: UploadStatus | undefined, file: File) => {
    if (tooBig(file)) {
      return <Badge variant="error">{t(!inParts(file) || !planR2Multipart(file.size) ? 'sto_r2TooLarge' : multipart.data?.newUploadToken ? 'r2x_needsToken' : 'sto_r2TooLarge')}</Badge>;
    }
    if (state === 'uploading') return <Badge variant="info">{t('sto_r2Uploading')}</Badge>;
    if (state === 'cancelled') return <Badge variant="neutral">{t('r2x_cancelled')}</Badge>;
    if (state === 'done') return <Badge variant="success">{t('sto_r2Done')}</Badge>;
    if (state === 'failed') return <Badge variant="error">{t('sto_r2Failed')}</Badge>;
    if (state === 'skipped') return <Badge variant="neutral">{t('sto_r2Skipped')}</Badge>;
    return <Badge variant="secondary">{t('sto_r2Ready')}</Badge>;
  };

  const hint = partsAvailable
    ? t('r2x_uploadHintParts', { limit: fmt(R2_UPLOAD_LIMIT_BYTES), part: fmt(R2_MULTIPART_DEFAULT_PART_BYTES), max: fmt(R2_MULTIPART_MAX_OBJECT_BYTES) })
    : multipart.data?.newUploadToken ? t('r2x_uploadHintGlobalKey', { limit: fmt(R2_UPLOAD_LIMIT_BYTES) })
      : t('sto_r2UploadHint', { limit: fmt(R2_UPLOAD_LIMIT_BYTES) });
  return <Modal size="xl" title={t('sto_r2UploadTitle')} description={hint}
    busy={upload.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit}>
      {multipart.data && <UploadTokenPanel accountId={accountId} support={multipart.data} limit={fmt(R2_UPLOAD_LIMIT_BYTES)} />}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target; the file picker inside is the keyboard route */}
      <div onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop}
        className={'grid place-items-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center text-sm transition-colors '
          + (dragging ? 'border-kumo-brand bg-kumo-tint' : 'border-kumo-line')}>
        <CloudArrowUpIcon size={26} className="text-kumo-subtle" aria-hidden />
        <span className="text-kumo-subtle">{t('sto_r2DropFiles')}</span>
        <input ref={input} type="file" multiple className="sr-only" onChange={onPick} tabIndex={-1} />
        <Button type="button" size="sm" icon={UploadSimpleIcon} disabled={upload.isPending} onClick={() => input.current?.click()}>{t('sto_r2ChooseFiles')}</Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('sto_r2DestinationFolder')} value={folder} spellCheck={false} placeholder="images/2026/"
          description={t('sto_r2DestinationHint')} error={folderError ?? undefined} disabled={upload.isPending}
          onChange={(event) => setFolder(event.target.value.replace(/^\/+/, ''))} />
        <Select label={t('sto_r2StorageClass')} value={storageClass} onChange={setStorageClass} disabled={upload.isPending}
          options={[{ value: '', label: t('sto_r2BucketDefault') }, ...R2_STORAGE_CLASSES.map((value) => ({ value, label: t('sto_class_' + value) }))]} />
        {single && <Input className="sm:col-span-2" label={t('sto_r2ObjectKey')} value={singleKey || folder + files[0]!.name} spellCheck={false}
          description={t('sto_r2ObjectKeyHint')} disabled={upload.isPending} error={keyError(keyFor(files[0]!)) ?? undefined}
          onChange={(event) => setSingleKey(event.target.value)} />}
      </div>

      {files.length > 0 && <div className="overflow-hidden rounded-lg border border-kumo-hairline">
        <DataTable label={t('sto_r2Files')} minWidth="32rem" columns={[
          { header: t('sto_r2ObjectKey') }, { header: t('sto_size'), width: '7rem' }, { header: t('status'), width: '12rem' }, { header: <span className="sr-only">{t('actions')}</span>, width: '3rem' },
        ]}>
          {files.map((file, index) => <Table.Row key={index} title={status[index]?.error}>
            <Table.Cell><Truncate mono text={keyFor(file)} /></Table.Cell>
            <Table.Cell><span className={'tabular-nums ' + (tooBig(file) ? 'text-kumo-danger' : '')}>{fmt(file.size)}</span></Table.Cell>
            <Table.Cell>{status[index]?.state === 'uploading' && status[index]?.progress
              ? <TransferStatus progress={status[index]!.progress!} />
              : <span className="flex flex-wrap items-center gap-1.5">{badge(status[index]?.state, file)}
                {inParts(file) && !tooBig(file) && !status[index] && <span className="text-xs text-kumo-subtle">{t('r2x_inParts')}</span>}</span>}</Table.Cell>
            <Table.Cell className="text-right">
              <Button type="button" size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('remove')} disabled={upload.isPending}
                onClick={() => { setFiles(files.filter((_, i) => i !== index)); setStatus({}); setSingleKey(''); }} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>
      </div>}

      <ErrorNotice error={upload.error} />
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-kumo-subtle tabular-nums">{t('sto_r2UploadSummary', { count: uploadable.length, size: fmt(uploadable.reduce((sum, f) => sum + f.size, 0)) })}</span>
        {upload.isPending
          ? <Button type="button" variant="secondary-destructive" icon={StopIcon} onClick={() => stopper.current?.abort()}>{t('r2x_stopUpload')}</Button>
          : <Button type="button" onClick={onClose}>{t('cancel')}</Button>}
        <Button type="submit" variant="primary" icon={UploadSimpleIcon} loading={upload.isPending} disabled={!uploadable.length || Boolean(folderError)}>
          {t('sto_r2Upload')}
        </Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// Browser
// =======================================================================================

export function R2ObjectsTab({ accountId, bucket, prefix, onPrefix }: {
  accountId: string;
  bucket: BucketRef;
  prefix: string;
  onPrefix: (prefix: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const canWrite = useCanWriteStorage();
  const item = encodeBucketRef(bucket);
  const publicBase = useR2PublicBase(accountId, bucket);
  const [filter, setFilter] = useState('');
  const debounced = useDebounced(filter);
  const [mode, setMode] = useState<'folders' | 'flat'>('folders');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const listPrefix = prefix + debounced;
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear the selection when the listing changes
  useEffect(() => setSelected(new Set()), [listPrefix, mode]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear the filter when the folder changes
  useEffect(() => setFilter(''), [prefix]);

  const objectsKey = storageKeys.r2(accountId, 'bucket', item, 'objects', listPrefix, mode);
  const objects = useInfiniteQuery({
    queryKey: objectsKey,
    queryFn: ({ pageParam, signal }) => storageApi.r2Objects(accountId, bucket, {
      prefix: listPrefix || undefined, delimiter: mode === 'folders' ? '/' : undefined, cursor: pageParam, perPage: PAGE_SIZE,
    }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.truncated && last.cursor ? last.cursor : undefined),
  });
  const pages = objects.data?.pages ?? [];
  // biome-ignore lint/correctness/useExhaustiveDependencies: pages derives from objects.data
  const folders = useMemo(() => [...new Set(pages.flatMap((page) => page.prefixes))], [objects.data]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: pages derives from objects.data
  const files = useMemo(() => pages.flatMap((page) => page.objects), [objects.data]);
  const invalidate = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'bucket', item, 'objects') }),
    queryClient.invalidateQueries({ queryKey: r2OpsKeys.uploads(accountId, bucket) }),
  ]);
  const incomplete = useIncompleteUploads(accountId, bucket, useMultipartSupport(accountId).data?.available === true);
  const incompleteCount = incomplete.data?.uploads.length ?? 0;

  // One object is hidden at once and deleted after the undo window; R2 keeps no copy once it is sent.
  const removeOne = (object: R2Object) => {
    setDialog(null);
    setSelected((current) => { const next = new Set(current); next.delete(object.key); return next; });
    deleteWithUndo<InfiniteData<R2ObjectList>>({
      queryKey: objectsKey,
      hide: (data) => ({ ...data, pages: data.pages.map((page) => ({ ...page, objects: page.objects.filter((entry) => entry.key !== object.key) })) }),
      commit: () => storageApi.r2DeleteObject(accountId, bucket, object.key),
      message: t('ux_deleted', { name: object.key }),
      invalidate: [storageKeys.r2(accountId, 'bucket', item, 'objects')],
    });
  };
  const removeMany = useMutation({
    mutationFn: (keys: string[]) => storageApi.r2DeleteObjects(accountId, bucket, keys),
    onSuccess: async (result) => {
      setDialog(null);
      setSelected(new Set());
      if (result.deleted) notify.success(t('sto_r2ObjectsDeleted', { count: result.deleted }));
      if (result.failed) notify.warning(t('sto_r2ObjectsFailed', { count: result.failed }), result.errors.slice(0, 3).join('; '));
      await invalidate();
    },
  });

  const toggle = (key: string, on: boolean) => setSelected((current) => {
    const next = new Set(current);
    if (on) next.add(key); else next.delete(key);
    return next;
  });
  const count = selected.size;
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const relative = (key: string) => (mode === 'folders' && key.startsWith(prefix) ? key.slice(prefix.length) : key) || key;
  const empty = !folders.length && !files.length;

  return <Panel title={<PrefixBreadcrumbs root={bucket.name} prefix={prefix} onNavigate={onPrefix} />}
    actions={canWrite && <Button size="sm" variant="primary" icon={UploadSimpleIcon} onClick={() => setDialog({ kind: 'upload', files: [] })}>{t('sto_r2Upload')}</Button>}>
    <Toolbar end={<>
      {/* Bulk actions appear with a selection instead of sitting disabled in the toolbar. */}
      {canWrite && count > 0 && <>
        <span className="text-sm text-kumo-subtle tabular-nums">{t('selectedCount', { count })}</span>
        <Button size="sm" variant="secondary-destructive" icon={TrashIcon} onClick={() => { removeMany.reset(); setDialog({ kind: 'bulk' }); }}>{t('delete')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>{t('clearSelection')}</Button>
      </>}
      {incompleteCount > 0 && <Button size="sm" variant="ghost" icon={ClockCounterClockwiseIcon} onClick={() => setDialog({ kind: 'incomplete' })}>
        {t('r2x_incompleteButton', { count: incompleteCount })}
      </Button>}
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')}
        loading={objects.isFetching && !objects.isFetchingNextPage} onClick={() => void objects.refetch()} />
    </>}>
      <SearchField value={filter} onChange={setFilter} label={t('sto_r2SearchPrefix')} className="w-full sm:w-72"
        placeholder={t(prefix ? 'sto_r2SearchInFolder' : 'sto_r2SearchPrefixPlaceholder')} />
      <Segmented label={t('sto_r2ViewMode')} value={mode} onChange={setMode}
        options={[{ value: 'folders', label: t('sto_r2Folders') }, { value: 'flat', label: t('sto_r2Flat') }]} />
    </Toolbar>
    {objects.isPending ? <SkeletonRows rows={8} columns={5} />
      : objects.isError ? <PanelError error={objects.error} retry={() => void objects.refetch()} />
        : <DataTable label={t('sto_r2Objects')} minWidth="48rem" columns={[
          { header: canWrite ? <SelectAll label={t('selectAll')} total={files.length} selected={count}
            onChange={(all) => setSelected(all ? new Set(files.slice(0, R2_BULK_DELETE_MAX).map((o) => o.key)) : new Set())} /> : null, width: '2.75rem' },
          { header: t('name') },
          { header: t('sto_size'), width: '7rem' },
          { header: t('sto_r2ContentType'), width: '12rem' },
          { header: t('sto_r2LastModified'), width: '11.5rem' },
          { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={empty ? <EmptyState compact icon={FolderSimpleIcon}
          title={t(listPrefix ? 'sto_r2NoObjectsPrefix' : 'sto_r2NoObjects')}
          description={listPrefix ? t('sto_r2NoObjectsPrefixHint', { prefix: listPrefix }) : t('sto_r2NoObjectsHint')}
          action={filter ? <Button size="sm" onClick={() => setFilter('')}>{t('ux_clearFilters')}</Button> : undefined} /> : undefined}>
          {folders.map((folder) => <Table.Row key={'d:' + folder}>
            <Table.Cell />
            <Table.Cell>
              <button type="button" className="flex w-full min-w-0 cursor-pointer items-center gap-2 text-left text-kumo-link hover:underline"
                onClick={() => onPrefix(folder)}>
                <FolderSimpleIcon size={15} weight="fill" className="shrink-0 text-kumo-subtle" aria-hidden />
                <Truncate mono text={relative(folder)} />
              </button>
            </Table.Cell>
            <Table.Cell><span className="text-kumo-subtle">—</span></Table.Cell>
            <Table.Cell className="text-xs text-kumo-subtle">{t('sto_r2Folder')}</Table.Cell>
            <Table.Cell />
            <Table.Cell />
          </Table.Row>)}
          {files.map((object) => <Table.Row key={object.key} data-selected={selected.has(object.key) || undefined}>
            <Table.Cell>{canWrite && <Checkbox aria-label={t('sto_selectItem', { name: object.key })} checked={selected.has(object.key)}
              disabled={!selected.has(object.key) && count >= R2_BULK_DELETE_MAX} onCheckedChange={(on) => toggle(object.key, Boolean(on))} />}</Table.Cell>
            <Table.Cell>
              <button type="button" className="flex w-full min-w-0 cursor-pointer items-center gap-2 text-left text-kumo-link hover:underline"
                onClick={() => setDialog({ kind: 'view', object })}>
                <FileIcon size={15} className="shrink-0 text-kumo-subtle" aria-hidden />
                <Truncate mono text={relative(object.key)} />
              </button>
            </Table.Cell>
            <Table.Cell><Bytes value={object.size} /></Table.Cell>
            <Table.Cell><Truncate text={object.httpMetadata.contentType ?? '—'} className="text-xs text-kumo-subtle" /></Table.Cell>
            <Table.Cell><IsoDate value={object.lastModified} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={[
                { label: t('view'), icon: EyeIcon, onSelect: () => setDialog({ kind: 'view', object }) },
                { label: t('sto_download'), icon: DownloadSimpleIcon, disabled: (object.size ?? 0) > R2_DOWNLOAD_LIMIT_BYTES,
                  onSelect: () => triggerDownload(storageApi.r2DownloadUrl(accountId, bucket, object.key)) },
                publicBase ? { label: t('sto_r2OpenPublic'), icon: ArrowSquareOutIcon, onSelect: () => { window.open(publicUrl(publicBase, object.key), '_blank', 'noopener,noreferrer'); } } : null,
                canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => removeOne(object) },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {!objects.isPending && !objects.isError && <LoadMore hasMore={Boolean(objects.hasNextPage)} loading={objects.isFetchingNextPage}
      onLoad={() => void objects.fetchNextPage()}
      summary={!empty ? t('sto_r2ListedSummary', { folders: fmt(folders.length), objects: fmt(files.length) }) : undefined} />}

    {dialog?.kind === 'view' && <ObjectDetail accountId={accountId} bucket={bucket} object={dialog.object} publicBase={publicBase} canWrite={canWrite}
      onClose={() => setDialog(null)} onDelete={() => removeOne(dialog.object)} />}
    {dialog?.kind === 'upload' && <UploadDialog accountId={accountId} bucket={bucket} prefix={prefix} initialFiles={dialog.files}
      onClose={() => setDialog(null)} onUploaded={() => void invalidate()} />}
    {dialog?.kind === 'incomplete' && <IncompleteUploadsDialog accountId={accountId} bucket={bucket} canWrite={canWrite} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'bulk' && <Confirm title={t('sto_r2BulkDeleteTitle', { count })}
      description={t('sto_r2BulkDeletePrompt', { count, bucket: bucket.name, sample: [...selected].slice(0, 5).join('\n') })}
      action={t('sto_deleteCount', { count })} busy={removeMany.isPending} error={removeMany.error}
      onClose={() => setDialog(null)} onConfirm={() => removeMany.mutate([...selected])} />}
  </Panel>;
}
