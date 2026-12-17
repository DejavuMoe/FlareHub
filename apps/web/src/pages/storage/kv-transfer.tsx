/**
 * KV bulk transfers in the JSON format Wrangler uses (`[{ key, value, expiration?, expiration_ttl?, metadata?,
 * base64? }]`): import with a preview of new and overwritten keys, export of a namespace or a prefix, and bulk
 * delete of the keys under a prefix or of a key list (with undo).
 */
import {
  KV_BULK_MAX_PAIRS, KV_BULK_MAX_REQUEST_BYTES, KV_EXPORT_MAX_BYTES, KV_EXPORT_MAX_KEYS, KvBulkEntrySchema, KvKeyNameSchema, fieldIssues, utf8Bytes,
  type KvBulkEntry,
} from '@flarehub/shared';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { DownloadSimpleIcon, ListChecksIcon, TrashIcon, UploadSimpleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, type InfiniteData } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RowActions, SkeletonBlock } from '../../components/layout';
import { CodeField } from '../../components/storage-ui';
import { ErrorNotice, FormActions, Modal } from '../../components/ui';
import { Segmented, downloadText, formatBytes } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { storageApi, storageKeys, type KvKey, type KvNamespace } from '../../lib/api-storage';
import { transferApi } from '../../lib/api-storage-transfer';
import { issueText } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { FileDrop, fileDate, fileSafe } from './transfer-ui';

const MAX_SHOWN_PROBLEMS = 8;

interface Problem {
  row: number;
  key: string | null;
  message: string;
}

type Parsed = { entries: KvBulkEntry[]; problems: Problem[]; bytes: number } | { error: string };

/** Reads a Wrangler bulk file and checks every pair the way the server will. */
function parseBulkFile(text: string, t: TFunction): Parsed {
  const bytes = utf8Bytes(text);
  if (bytes > KV_BULK_MAX_REQUEST_BYTES) return { error: t('kvx_fileTooLarge') };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { error: t('kvx_notJson') };
  }
  if (!Array.isArray(data)) return { error: t('kvx_notArray') };
  if (!data.length) return { error: t('kvx_empty') };
  if (data.length > KV_BULK_MAX_PAIRS) return { error: t('kvx_tooMany', { count: data.length, max: KV_BULK_MAX_PAIRS.toLocaleString() }) };
  const entries: KvBulkEntry[] = [];
  const problems: Problem[] = [];
  const seen = new Set<string>();
  data.forEach((raw, index) => {
    const key = raw && typeof raw === 'object' && typeof (raw as { key?: unknown }).key === 'string' ? (raw as { key: string }).key : null;
    const parsed = KvBulkEntrySchema.safeParse(raw);
    if (!parsed.success) {
      const issue = fieldIssues(parsed.error.issues)[0]!;
      const text = issueText(t, issue);
      problems.push({ row: index + 1, key, message: issue.path ? `${issue.path}: ${text}` : text });
      return;
    }
    if (seen.has(parsed.data.key)) {
      problems.push({ row: index + 1, key, message: t('kvx_duplicate') });
      return;
    }
    seen.add(parsed.data.key);
    entries.push(parsed.data);
  });
  return { entries, problems, bytes };
}

// =======================================================================================
// Import
// =======================================================================================

function ImportDialog({ accountId, namespace, onClose }: { accountId: string; namespace: KvNamespace; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [file, setFile] = useState<File | null>(null);
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState('');
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (pasting) return;
    if (!file) {
      setText(null);
      return;
    }
    let live = true;
    void file.text().then((content) => { if (live) setText(content); });
    return () => { live = false; };
  }, [file, pasting]);
  const source = pasting ? (pasted.trim() ? pasted : null) : text;
  const parsed = useMemo(() => (source === null ? null : parseBulkFile(source, t)), [source, t]);
  const entries = parsed && 'entries' in parsed ? parsed.entries : [];
  const problems = parsed && 'problems' in parsed ? parsed.problems : [];
  const keys = useMemo(() => entries.map((entry) => entry.key), [entries]);
  const preview = useQuery({
    queryKey: ['kv-bulk-preview', accountId, namespace.id, keys],
    queryFn: () => transferApi.kvPreview(accountId, namespace.id, keys),
    enabled: keys.length > 0 && problems.length === 0,
    staleTime: 30_000,
    retry: false,
  });
  const write = useMutation({
    mutationFn: () => transferApi.kvWrite(accountId, namespace.id, entries),
    onSuccess: async (result) => {
      if (result.unsuccessfulKeys.length) {
        notify.warning(t('kvx_writePartial', { written: result.written, count: result.requested }), result.unsuccessfulKeys.slice(0, 5).join(', '));
      } else {
        notify.success(t('kvx_written', { count: result.written, n: fmt(result.written) }), namespace.title);
      }
      await queryClient.invalidateQueries({ queryKey: storageKeys.kv(accountId, namespace.id) });
      onClose();
    },
  });
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const ready = entries.length > 0 && problems.length === 0 && preview.isSuccess;
  const p = preview.data;
  return <Modal size="xl" title={t('kvx_importTitle', { namespace: namespace.title })} description={t('kvx_importHint')} busy={write.isPending}
    dirty={Boolean(source)} onClose={onClose}>
    <form className="grid gap-5" noValidate onSubmit={(event) => { event.preventDefault(); if (ready) write.mutate(); }}>
      <div className="flex justify-end">
        <Segmented label={t('kvx_source')} value={pasting ? 'paste' : 'file'} onChange={(next) => setPasting(next === 'paste')}
          options={[{ value: 'file', label: t('kvx_sourceFile') }, { value: 'paste', label: t('kvx_sourcePaste') }]} />
      </div>
      {pasting
        ? <CodeField label={t('kvx_pasteLabel')} className="min-h-48" value={pasted} autoFocus
          placeholder={'[\n  { "key": "user:1", "value": "Ada" },\n  { "key": "flag", "value": "on", "expiration_ttl": 3600 }\n]'}
          onChange={(event) => setPasted(event.target.value)} />
        : <FileDrop accept="application/json,.json" hint={t('kvx_dropHint')} file={file} onFile={setFile} disabled={write.isPending} />}

      {parsed && 'error' in parsed && <Banner variant="error" size="sm" description={parsed.error} />}
      {problems.length > 0 && <div className="grid gap-2 rounded-lg border border-kumo-danger/40 p-3">
        <span className="text-sm font-medium text-kumo-danger">{t('kvx_problems', { count: problems.length })}</span>
        <ul className="m-0 grid gap-1 p-0 text-xs">
          {problems.slice(0, MAX_SHOWN_PROBLEMS).map((problem) => <li key={problem.row} className="list-none">
            <span className="mr-1.5 tabular-nums text-kumo-subtle">{t('kvx_row', { row: problem.row })}</span>
            {problem.key && <code className="mx-1.5 break-all">{problem.key}</code>}
            <span>{problem.message}</span>
          </li>)}
        </ul>
        {problems.length > MAX_SHOWN_PROBLEMS && <span className="text-xs text-kumo-subtle">{t('kvx_moreProblems', { count: problems.length - MAX_SHOWN_PROBLEMS })}</span>}
      </div>}

      {entries.length > 0 && problems.length === 0 && <div className="grid gap-2 rounded-lg bg-kumo-elevated p-4" aria-live="polite">
        {preview.isPending ? <SkeletonBlock className="h-12" />
          : preview.isError ? <ErrorNotice error={preview.error} retry={() => void preview.refetch()} />
            : p && <>
              <div className="grid grid-cols-3 gap-3 text-center">
                <div><div className="text-2xl font-semibold tabular-nums">{fmt(p.total)}</div><div className="text-xs text-kumo-subtle">{t('kvx_total')}</div></div>
                <div><div className="text-2xl font-semibold tabular-nums text-kumo-success">{fmt(p.fresh)}</div><div className="text-xs text-kumo-subtle">{t('kvx_new')}</div></div>
                <div><div className="text-2xl font-semibold tabular-nums text-kumo-warning">{p.exact ? '' : '≥ '}{fmt(p.existing)}</div><div className="text-xs text-kumo-subtle">{t('kvx_overwritten')}</div></div>
              </div>
              <p className="m-0 text-xs text-kumo-subtle">
                {t('kvx_previewSize', { size: formatBytes(parsed && 'bytes' in parsed ? parsed.bytes : 0, i18n.resolvedLanguage) })}
                {!p.exact && ' ' + t('kvx_previewInexact')}
              </p>
            </>}
      </div>}
      {p && p.existing > 0 && <Banner variant="alert" size="sm" description={t('kvx_overwriteWarning')} />}
      <ErrorNotice error={write.error} />
      <FormActions submit={p ? t('kvx_writeCount', { count: p.total, n: fmt(p.total) }) : t('kvx_write')} onClose={onClose} busy={write.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Bulk delete
// =======================================================================================

/** Key names from a pasted list (one per line) or a JSON file (names, or bulk entries). */
function parseKeyList(text: string): { names: string[]; invalid: number } {
  const trimmed = text.trim();
  let candidates: unknown[];
  if (trimmed.startsWith('[')) {
    try {
      const data = JSON.parse(trimmed);
      candidates = Array.isArray(data) ? data.map((item) => (item && typeof item === 'object' ? (item as { key?: unknown; name?: unknown }).key ?? (item as { name?: unknown }).name : item)) : [];
    } catch {
      candidates = trimmed.split('\n');
    }
  } else {
    candidates = trimmed.split('\n').map((line) => line.replace(/\r$/, ''));
  }
  const names = new Set<string>();
  let invalid = 0;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (KvKeyNameSchema.safeParse(candidate).success) names.add(candidate);
    else invalid++;
  }
  return { names: [...names], invalid };
}

function BulkDeleteDialog({ accountId, namespace, prefix, onClose }: {
  accountId: string;
  namespace: KvNamespace;
  prefix: string;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [mode, setMode] = useState<'prefix' | 'list'>(prefix ? 'prefix' : 'list');
  const [list, setList] = useState('');
  const [file, setFile] = useState<File | null>(null);
  useEffect(() => {
    if (!file) return;
    void file.text().then(setList);
  }, [file]);
  const matching = useQuery({
    queryKey: storageKeys.kv(accountId, namespace.id, 'key-names', prefix),
    queryFn: ({ signal }) => transferApi.kvKeyNames(accountId, namespace.id, prefix, signal),
    enabled: mode === 'prefix' && Boolean(prefix),
    staleTime: 0,
  });
  const fromList = useMemo(() => parseKeyList(list), [list]);
  const names = mode === 'prefix' ? matching.data?.names ?? [] : fromList.names;
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const tooMany = mode === 'list' && names.length > KV_BULK_MAX_PAIRS;

  /** Undo instead of confirm: the keys leave the list now and the request goes out when the undo window has passed. */
  const remove = () => {
    const doomed = names.slice(0, KV_BULK_MAX_PAIRS);
    const gone = new Set(doomed);
    onClose();
    deleteWithUndo<InfiniteData<{ keys: KvKey[]; cursor: string | null }>>({
      queryKey: storageKeys.kv(accountId, namespace.id, 'keys', prefix),
      hide: (data) => ({ ...data, pages: data.pages.map((page) => ({ ...page, keys: page.keys.filter((key) => !gone.has(key.name)) })) }),
      message: t('ux_deletedCount', { count: doomed.length }),
      large: utf8Bytes(JSON.stringify(doomed)) > 60_000,
      commit: async () => {
        const result = await storageApi.kvBulkDelete(accountId, namespace.id, doomed);
        if (result.unsuccessfulKeys.length) notify.warning(t('sto_kvKeysFailed', { count: result.unsuccessfulKeys.length }), result.unsuccessfulKeys.slice(0, 5).join(', '));
      },
      invalidate: [storageKeys.kv(accountId, namespace.id)],
    });
  };

  return <Modal title={t('kvx_deleteTitle', { namespace: namespace.title })} description={t('kvx_deleteHint')} onClose={onClose}
    dirty={mode === 'list' && Boolean(list.trim())}>
    <form className="grid gap-4" noValidate onSubmit={(event) => { event.preventDefault(); if (names.length && !tooMany) remove(); }}>
      {prefix ? <Segmented label={t('kvx_deleteWhich')} value={mode} onChange={setMode} options={[
        { value: 'prefix', label: t('kvx_deleteByPrefix', { prefix }) },
        { value: 'list', label: t('kvx_deleteByList') },
      ]} /> : <p className="m-0 text-xs text-kumo-subtle">{t('kvx_deleteNoPrefix')}</p>}
      {mode === 'prefix'
        ? (matching.isPending ? <SkeletonBlock className="h-10" />
            : matching.isError ? <ErrorNotice error={matching.error} retry={() => void matching.refetch()} />
              : <div className="grid gap-2">
                <p className="m-0 text-sm">{t('kvx_deletePrefixCount', { count: names.length, n: fmt(names.length), prefix })}</p>
                {matching.data?.capped && <Banner variant="alert" size="sm" description={t('kvx_deleteCapped', { max: fmt(KV_BULK_MAX_PAIRS) })} />}
              </div>)
        : <div className="grid gap-3">
          <CodeField label={t('kvx_keyList')} className="min-h-36" value={list} autoFocus placeholder={'user:1\nuser:2'}
            description={t('kvx_keyListHint', { max: fmt(KV_BULK_MAX_PAIRS) })} error={tooMany ? t('kvx_tooManyKeys', { max: fmt(KV_BULK_MAX_PAIRS) }) : null}
            onChange={(event) => { setList(event.target.value); setFile(null); }} />
          <FileDrop accept="application/json,.json,text/plain,.txt" hint={t('kvx_keyListFileHint')} file={file} onFile={setFile} />
          {list.trim() && <p className="m-0 text-xs text-kumo-subtle tabular-nums">
            {t('kvx_keyListCount', { count: names.length, n: fmt(names.length) })}{fromList.invalid ? ' · ' + t('kvx_keyListInvalid', { count: fromList.invalid }) : ''}
          </p>}
        </div>}
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose}>{t('cancel')}</Button>
        <Button type="submit" variant="destructive" icon={TrashIcon} disabled={!names.length || tooMany}>
          {names.length ? t('kvx_deleteCount', { count: names.length, n: fmt(names.length) }) : t('delete')}
        </Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// Export + entry point
// =======================================================================================

export function KvTransferActions({ accountId, namespace, prefix, canWrite }: {
  accountId: string;
  namespace: KvNamespace;
  prefix: string;
  canWrite: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [dialog, setDialog] = useState<'import' | 'delete' | null>(null);
  const exporting = useMutation({
    mutationFn: () => transferApi.kvExport(accountId, namespace.id, prefix || undefined),
    onMutate: () => notify.info(t('kvx_exportStarted')),
    onSuccess: (result) => {
      const name = `kv-${fileSafe(namespace.title)}${prefix ? '-' + fileSafe(prefix) : ''}-${fileDate()}.json`;
      downloadText(name, JSON.stringify(result.entries, null, 2), 'application/json');
      const count = new Intl.NumberFormat(i18n.resolvedLanguage).format(result.count);
      if (result.truncated) {
        notify.warning(t('kvx_exportTruncated', { count: result.count, n: count }),
          result.truncated === 'keys' ? t('kvx_truncatedKeys', { max: KV_EXPORT_MAX_KEYS.toLocaleString(i18n.resolvedLanguage) })
            : t('kvx_truncatedBytes', { max: formatBytes(KV_EXPORT_MAX_BYTES, i18n.resolvedLanguage) }));
      } else {
        notify.success(t('kvx_exported', { count: result.count, n: count }), name);
      }
    },
    onError: (error) => notify.error(t('kvx_exportFailed'), error instanceof Error ? error.message : undefined),
  });
  return <>
    {canWrite && <Button size="sm" icon={UploadSimpleIcon} onClick={() => setDialog('import')}>{t('kvx_import')}</Button>}
    <RowActions label={t('kvx_moreActions')} actions={[
      { label: prefix ? t('kvx_exportPrefix', { prefix }) : t('kvx_exportAll'), icon: DownloadSimpleIcon, disabled: exporting.isPending, onSelect: () => exporting.mutate() },
      canWrite && { label: t('kvx_bulkDelete'), icon: ListChecksIcon, danger: true, separated: true, onSelect: () => setDialog('delete') },
    ]} />
    {dialog === 'import' && <ImportDialog accountId={accountId} namespace={namespace} onClose={() => setDialog(null)} />}
    {dialog === 'delete' && <BulkDeleteDialog accountId={accountId} namespace={namespace} prefix={prefix} onClose={() => setDialog(null)} />}
  </>;
}
