/**
 * Multipart pieces of the R2 object browser: whether the account can upload in parts (and, on an account connected
 * with a Global API Key, the dedicated R2 token that makes it possible), the progress of one large file (share,
 * speed, time left), and the uploads that were started and never finished, which can be aborted.
 */
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Table } from '@cloudflare/kumo/components/table';
import type { R2MultipartSupport } from '@flarehub/shared';
import { ArrowsClockwiseIcon, CheckCircleIcon, KeyIcon, TrashIcon, XCircleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyHint, useCan } from '../../components/access';
import { DataTable } from '../../components/data-table';
import { EmptyState, PanelError, SkeletonRows } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { Truncate } from '../../components/storage-ui';
import { Confirm, DateValue, Modal } from '../../components/ui';
import { formatBytes } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { largeUploadsRunning, r2OpsApi, r2OpsKeys, type R2IncompleteUpload, type TransferProgress } from '../../lib/api-r2-ops';
import { storageKeys, type BucketRef } from '../../lib/api-storage';
import { CAPABILITY_LABEL_KEYS } from '../../lib/capabilities';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';

export function useMultipartSupport(accountId: string) {
  return useQuery({
    queryKey: r2OpsKeys.multipart(accountId),
    queryFn: ({ signal }) => r2OpsApi.multipartSupport(accountId, signal),
    staleTime: Infinity,
  });
}

export function useIncompleteUploads(accountId: string, bucket: BucketRef, enabled = true) {
  return useQuery({
    queryKey: r2OpsKeys.uploads(accountId, bucket),
    queryFn: ({ signal }) => r2OpsApi.incompleteUploads(accountId, bucket, signal),
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

/** Asks before the tab is closed while a large file is still going up (the server aborts it if it is). */
export function useLeaveGuard(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!largeUploadsRunning()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);
}

function duration(seconds: number, locale: string | undefined) {
  const format = (value: number, unit: 'second' | 'minute' | 'hour') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow', maximumFractionDigits: 0 }).format(value);
  if (seconds < 60) return format(Math.max(1, seconds), 'second');
  if (seconds < 3600) return format(seconds / 60, 'minute');
  return format(seconds / 3600, 'hour');
}

/** Share, speed and time left of a file going up in parts. */
export function TransferStatus({ progress }: { progress: TransferProgress }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const ratio = progress.total ? progress.loaded / progress.total : 0;
  const left = progress.bytesPerSecond > 0 ? (progress.total - progress.loaded) / progress.bytesPerSecond : null;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(ratio);
  return <div className="grid min-w-36 gap-1">
    <Meter label={t('r2x_partsDone', { done: progress.partsDone, total: progress.partCount })} value={ratio * 100} customValue={percent} />
    <span className="text-xs text-kumo-subtle tabular-nums">
      {progress.bytesPerSecond > 0
        ? t('r2x_speed', { speed: `${formatBytes(progress.bytesPerSecond, locale)}/s`, left: left === null ? '—' : duration(left, locale) })
        : t('r2x_starting')}
    </span>
  </div>;
}

/** Uploads started in the bucket and neither completed nor aborted; their parts are stored, and billed, until aborted. */
export function IncompleteUploadsDialog({ accountId, bucket, canWrite, onClose }: { accountId: string; bucket: BucketRef; canWrite: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const key = r2OpsKeys.uploads(accountId, bucket);
  const uploads = useIncompleteUploads(accountId, bucket);
  const list = uploads.data?.uploads ?? [];
  const abort = (upload: R2IncompleteUpload) => deleteWithUndo<{ uploads: R2IncompleteUpload[]; truncated: boolean }>({
    queryKey: key,
    hide: (data) => ({ ...data, uploads: data.uploads.filter((entry) => entry.uploadId !== upload.uploadId) }),
    commit: () => r2OpsApi.abortUpload(accountId, bucket, upload.uploadId, upload.key),
    message: t('r2x_uploadAborted', { key: upload.key }),
    invalidate: [r2OpsKeys.usage(accountId), storageKeys.r2(accountId, 'bucket')],
  });
  return <Modal size="xl" title={t('r2x_incompleteTitle')} description={t('r2x_incompleteHint')} onClose={onClose}>
    <div className="grid gap-4">
      {uploads.isPending ? <SkeletonRows rows={3} columns={3} />
        : uploads.isError ? <PanelError error={uploads.error} retry={() => void uploads.refetch()} />
          : list.length === 0 ? <EmptyState compact icon={CheckCircleIcon} title={t('r2x_incompleteNone')} description={t('r2x_incompleteNoneHint')} />
            : <div className="overflow-hidden rounded-lg border border-kumo-hairline">
              <DataTable label={t('r2x_incompleteTitle')} minWidth="34rem" columns={[
                { header: t('sto_r2ObjectKey') }, { header: t('r2x_started'), width: '11rem' }, { header: <span className="sr-only">{t('actions')}</span>, width: '7rem' },
              ]}>
                {list.map((upload) => <Table.Row key={upload.uploadId}>
                  <Table.Cell><Truncate mono text={upload.key} /></Table.Cell>
                  <Table.Cell><IsoDate value={upload.initiated} /></Table.Cell>
                  <Table.Cell className="text-right">{canWrite && <Button size="sm" variant="secondary-destructive" icon={XCircleIcon} onClick={() => abort(upload)}>{t('r2x_abort')}</Button>}</Table.Cell>
                </Table.Row>)}
              </DataTable>
            </div>}
      {uploads.data?.truncated && <p className="text-xs text-kumo-subtle">{t('r2x_incompleteTruncated', { n: new Intl.NumberFormat(i18n.resolvedLanguage).format(list.length) })}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" icon={ArrowsClockwiseIcon} loading={uploads.isFetching} onClick={() => void uploads.refetch()}>{t('refresh')}</Button>
        <Button variant="primary" onClick={onClose}>{t('close')}</Button>
      </div>
    </div>
  </Modal>;
}

/**
 * On an account connected with a Global API Key, which has no S3 credentials: why files above the single-request
 * limit need a dedicated R2 token, and the actions that create, replace or remove it. Only people who manage
 * credentials get the buttons (it is an API token created with the account's key); others are told who can.
 */
export function UploadTokenPanel({ accountId, support, limit }: { accountId: string; support: R2MultipartSupport; limit: string }) {
  const { t } = useTranslation();
  const canManage = useCan('credential:manage');
  const [asking, setAsking] = useState<'create' | 'remove' | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: r2OpsKeys.multipart(accountId) });
  const create = useMutation({
    mutationFn: () => r2OpsApi.createUploadToken(accountId),
    onSuccess: async ({ uploadToken }) => {
      await refresh();
      setAsking(null);
      notify.success(t('r2x_tokenCreated', { name: uploadToken.name }));
    },
  });
  const remove = useMutation({
    mutationFn: () => r2OpsApi.removeUploadToken(accountId),
    onSuccess: async ({ alreadyGone }) => {
      await refresh();
      setAsking(null);
      notify.success(t(alreadyGone ? 'r2x_tokenForgotten' : 'r2x_tokenRemoved'));
    },
  });
  if (support.via === 'credential' || !support.newUploadToken) return null;
  const token = support.uploadToken;
  const planned = support.newUploadToken;
  const askAdmin = <span className="flex flex-wrap items-center gap-2 text-kumo-subtle">
    {t('r2x_tokenAskAdmin', { cap: t(CAPABILITY_LABEL_KEYS['credential:manage']) })}<ReadOnlyHint needs={['credential:manage']} />
  </span>;

  const dialogs = <>
    {asking === 'create' && <Confirm variant="primary" title={t(token ? 'r2x_tokenReplaceTitle' : 'r2x_tokenCreateTitle')}
      description={[
        t('r2x_tokenCreateIntro'),
        t('r2x_tokenCreateName', { name: planned.name }),
        t('r2x_tokenCreatePermission', { permission: planned.permission }),
        t('r2x_tokenCreateResources'),
        t('r2x_tokenCreateExpiry'),
        '',
        t('r2x_tokenCreateStorage'),
        ...(token ? ['', t('r2x_tokenCreateReplaces', { name: token.name })] : []),
      ].join('\n')}
      action={t(token ? 'r2x_tokenReplace' : 'r2x_tokenCreate')} busy={create.isPending} error={create.error}
      onClose={() => { setAsking(null); create.reset(); }} onConfirm={() => create.mutate()} />}
    {asking === 'remove' && token && <Confirm title={t('r2x_tokenRemoveTitle')} description={t('r2x_tokenRemoveBody', { name: token.name, limit })}
      action={t('r2x_tokenRemove')} busy={remove.isPending} error={remove.error}
      onClose={() => { setAsking(null); remove.reset(); }} onConfirm={() => remove.mutate()} />}
  </>;

  if (support.available && token) {
    return <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle" data-testid="r2-upload-token">
      <KeyIcon size={14} className="shrink-0" aria-hidden />
      <span>{t('r2x_tokenInUse', { name: token.name, limit })}</span>
      <span className="flex items-center gap-1">{t('r2x_tokenCreatedAt')} <DateValue value={token.createdAt} />{token.createdBy ? t('r2x_tokenCreatedBy', { name: token.createdBy }) : ''}</span>
      {canManage && <Button size="xs" variant="ghost" icon={TrashIcon} className="ml-auto" onClick={() => setAsking('remove')}>{t('r2x_tokenRemove')}</Button>}
      {dialogs}
    </div>;
  }

  const rejected = support.reason === 'upload_token_rejected' && token;
  return <>
    <Banner variant={rejected ? 'error' : 'alert'} size="sm" title={t(rejected ? 'r2x_tokenRejectedTitle' : 'r2x_tokenNeededTitle', { limit })}
      description={<div className="mt-1 grid gap-2">
        <p className="m-0">{rejected ? t('r2x_tokenRejectedHint', { name: token.name, reason: t('r2x_tokenRejection_' + (token.rejection ?? 'refused')), limit }) : t('r2x_tokenNeededHint')}</p>
        {canManage
          ? <div className="flex flex-wrap gap-2">
            <Button size="sm" icon={KeyIcon} onClick={() => setAsking('create')}>{t(rejected ? 'r2x_tokenReplace' : 'r2x_tokenCreateAction')}</Button>
            {rejected && <Button size="sm" variant="ghost" icon={TrashIcon} onClick={() => setAsking('remove')}>{t('r2x_tokenRemove')}</Button>}
          </div>
          : askAdmin}
      </div>} />
    {dialogs}
  </>;
}
