import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import {
  ArrowsClockwiseIcon, DownloadSimpleIcon, EyeIcon, KeyIcon, PencilSimpleIcon, PlusIcon, TextAlignLeftIcon, TrashIcon, TreeStructureIcon,
} from '@phosphor-icons/react';
import { useInfiniteQuery, useMutation, useQuery, type InfiniteData } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DetailList, EmptyState, ListItem, Panel, PanelError, RowActions, SearchField, Section, SkeletonBlock, SkeletonRows, SplitView, Toolbar,
  TypedConfirm,
} from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { Bytes, CodeField, DURATION_FACTORS, DurationInput, SelectAll, Truncate, byteLength, fromLocalInput, parseJsonObject, toLocalInput, triggerDownload, useCanWriteStorage, useDebounced, type DurationUnit } from '../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, JsonView, Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import {
  KV_BULK_DELETE_MAX, KV_JURISDICTIONS, KV_METADATA_LIMIT_BYTES, KV_WRITE_LIMIT_BYTES, storageApi, storageKeys,
  type KvKey, type KvNamespace, type KvPutInput,
} from '../lib/api-storage';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';
import { Table } from '@cloudflare/kumo/components/table';
import { DataTable, LoadMore } from '../components/data-table';
import { KvTransferActions } from './storage/kv-transfer';

const route = getRouteApi('/_app/kv');
const KEY_PAGE_SIZE = 100;

function expiryIso(expiration: number | null) {
  return expiration ? new Date(expiration * 1000).toISOString() : null;
}

function metadataText(metadata: unknown) {
  return metadata === null || metadata === undefined ? '' : JSON.stringify(metadata);
}

/** Debounced mirror of a value (filters that navigate). */
// =======================================================================================
// Namespace dialogs
// =======================================================================================

function NamespaceDialog({ accountId, namespace, onClose, onSaved }: {
  accountId: string;
  /** Rename when set, create otherwise. */
  namespace?: KvNamespace;
  onClose: () => void;
  onSaved: (namespace: { id: string; title: string }) => void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(namespace?.title ?? '');
  const [jurisdiction, setJurisdiction] = useState('');
  const save = useMutation({
    mutationFn: async () => {
      if (namespace) return storageApi.kvRenameNamespace(accountId, namespace.id, title.trim());
      const result = await storageApi.kvCreateNamespace(accountId, {
        title: title.trim(),
        jurisdiction: (jurisdiction || undefined) as (typeof KV_JURISDICTIONS)[number] | undefined,
      });
      return result.namespace;
    },
    onSuccess: async (result) => {
      notify.success(t(namespace ? 'sto_kvNamespaceRenamed' : 'sto_kvNamespaceCreated'), result.title);
      await queryClient.invalidateQueries({ queryKey: storageKeys.kv(accountId, 'namespaces') });
      onSaved(result);
    },
  });
  const tooLong = byteLength(title) > 512;
  return <Modal title={t(namespace ? 'sto_kvRenameNamespace' : 'sto_kvCreateNamespace')} busy={save.isPending} onClose={onClose}
    description={namespace ? undefined : t('sto_kvCreateNamespaceHint')}>
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); if (title.trim() && !tooLong) save.mutate(); }}>
      <Input label={t('sto_kvNamespaceTitle')} required autoFocus value={title} placeholder="MY_NAMESPACE"
        error={tooLong ? t('sto_tooLong', { max: 512 }) : undefined} description={t('sto_kvNamespaceTitleHint')}
        onChange={(event) => setTitle(event.target.value)} />
      {!namespace && <Select label={t('sto_jurisdiction')} value={jurisdiction} onChange={setJurisdiction}
        description={t('sto_kvJurisdictionHint')}
        options={[{ value: '', label: t('sto_jur_none') }, ...KV_JURISDICTIONS.map((value) => ({ value, label: t('sto_jur_' + value) }))]} />}
      <ErrorNotice error={save.error} />
      <FormActions submit={t(namespace ? 'sto_rename' : 'sto_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Key editor
// =======================================================================================

type ExpiryMode = 'never' | 'ttl' | 'at';

interface KeyDraft {
  key: string;
  value: string;
  format: 'text' | 'json';
  expiry: ExpiryMode;
  ttlAmount: string;
  ttlUnit: DurationUnit;
  at: string;
  metadata: string;
}

function draftFor(key?: KvKey, value?: string): KeyDraft {
  const isJson = (() => {
    if (!value) return false;
    try { JSON.parse(value); return /^\s*[[{]/.test(value); } catch { return false; }
  })();
  return {
    key: key?.name ?? '',
    value: isJson ? JSON.stringify(JSON.parse(value!), null, 2) : value ?? '',
    format: isJson ? 'json' : 'text',
    expiry: key?.expiration ? 'at' : 'never',
    ttlAmount: '1',
    ttlUnit: 'hours',
    at: key?.expiration ? toLocalInput(new Date(key.expiration * 1000)) : toLocalInput(new Date(Date.now() + 86400_000)),
    metadata: key?.metadata != null ? JSON.stringify(key.metadata, null, 2) : '',
  };
}

function validateDraft(draft: KeyDraft) {
  const errors: Partial<Record<'key' | 'value' | 'ttl' | 'at' | 'metadata', string>> = {};
  let input: KvPutInput | null = null;
  if (!draft.key) errors.key = 'sto_required';
  else if (byteLength(draft.key) > 512) errors.key = 'sto_kvKeyTooLong';
  if (byteLength(draft.value) > KV_WRITE_LIMIT_BYTES) errors.value = 'sto_kvValueTooLarge';
  else if (draft.format === 'json') {
    try { JSON.parse(draft.value); } catch { errors.value = 'sto_jsonInvalid'; }
  }
  let expirationTtl: number | undefined;
  let expiration: number | undefined;
  if (draft.expiry === 'ttl') {
    const seconds = Number(draft.ttlAmount) * DURATION_FACTORS[draft.ttlUnit];
    if (!Number.isInteger(Number(draft.ttlAmount)) || seconds < 60) errors.ttl = 'sto_kvTtlMin';
    else expirationTtl = seconds;
  } else if (draft.expiry === 'at') {
    const date = fromLocalInput(draft.at);
    if (!date || date.getTime() < Date.now() + 60_000) errors.at = 'sto_kvAtFuture';
    else expiration = Math.floor(date.getTime() / 1000);
  }
  const meta = parseJsonObject(draft.metadata);
  if (meta.error) errors.metadata = meta.error;
  else if (meta.value && byteLength(JSON.stringify(meta.value)) > KV_METADATA_LIMIT_BYTES) errors.metadata = 'sto_kvMetadataTooLarge';
  if (!Object.keys(errors).length) {
    input = { value: draft.value };
    if (expirationTtl) input.expirationTtl = expirationTtl;
    if (expiration) input.expiration = expiration;
    if (meta.value) input.metadata = meta.value;
  }
  return { errors, input };
}

function KeyEditor({ accountId, namespace, initial, editing, onClose, onSaved }: {
  accountId: string;
  namespace: KvNamespace;
  initial: KeyDraft;
  editing: boolean;
  onClose: () => void;
  onSaved: (key: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [touched, setTouched] = useState(false);
  const { errors, input } = validateDraft(draft);
  const shown = touched ? errors : {};
  const set = (patch: Partial<KeyDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const save = useMutation({
    mutationFn: (body: KvPutInput) => storageApi.kvPut(accountId, namespace.id, draft.key, body),
    onSuccess: async (result) => {
      notify.success(t('sto_kvSaved'), result.key);
      await queryClient.invalidateQueries({ queryKey: storageKeys.kv(accountId, namespace.id) });
      onSaved(result.key);
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTouched(true);
    if (input) save.mutate(input);
  }
  function formatJson() {
    try { set({ value: JSON.stringify(JSON.parse(draft.value), null, 2) }); } catch { setTouched(true); }
  }
  const size = byteLength(draft.value);
  return <Modal size="xl" title={t(editing ? 'sto_kvEditKey' : 'sto_kvAddKey')} busy={save.isPending} onClose={onClose}
    description={t('sto_kvEditorHint', { namespace: namespace.title })}>
    <form className="grid gap-6" onSubmit={submit} noValidate>
      <Input label={t('sto_kvKey')} required value={draft.key} disabled={editing} autoFocus={!editing} spellCheck={false}
        className="font-mono" placeholder="user:1234" error={shown.key ? t(shown.key) : undefined}
        description={t('sto_kvKeyHint')} onChange={(event) => set({ key: event.target.value })} />

      <Section title={t('value')} description={t('sto_kvValueHint', { max: '1 MiB' })}
        actions={<>
          {draft.format === 'json' && <Button type="button" size="sm" variant="ghost" icon={TextAlignLeftIcon} onClick={formatJson}>{t('sto_formatJson')}</Button>}
          <Segmented label={t('sto_kvValueFormat')} value={draft.format} onChange={(format) => set({ format })}
            options={[{ value: 'text', label: t('sto_formatText') }, { value: 'json', label: 'JSON' }]} />
        </>}>
        <CodeField label={<span className="sr-only">{t('value')}</span>} className="min-h-56" value={draft.value}
          error={shown.value ? t(shown.value) : null}
          description={<span className="tabular-nums">{t('sto_byteCount', { size: new Intl.NumberFormat(i18n.resolvedLanguage).format(size) })}</span>}
          placeholder={draft.format === 'json' ? '{\n  "enabled": true\n}' : ''}
          onChange={(event) => set({ value: event.target.value })} />
      </Section>

      <Section title={t('sto_kvExpiration')} description={t('sto_kvExpirationHint')}>
        <Segmented label={t('sto_kvExpiration')} value={draft.expiry} onChange={(expiry) => set({ expiry })}
          options={[
            { value: 'never', label: t('sto_kvNeverExpires') },
            { value: 'ttl', label: t('sto_kvExpireAfter') },
            { value: 'at', label: t('sto_kvExpireAt') },
          ]} />
        <div className="min-h-[4.75rem]">
          {draft.expiry === 'ttl' && <DurationInput label={t('sto_kvTtl')} amount={draft.ttlAmount} unit={draft.ttlUnit}
            units={['seconds', 'minutes', 'hours', 'days']} error={shown.ttl ? t(shown.ttl) : null} description={t('sto_kvTtlHint')}
            onAmount={(ttlAmount) => set({ ttlAmount })} onUnit={(ttlUnit) => set({ ttlUnit })} />}
          {draft.expiry === 'at' && <Input label={t('sto_kvExpiresAt')} type="datetime-local" value={draft.at}
            error={shown.at ? t(shown.at) : undefined} description={t('sto_localTime')} onChange={(event) => set({ at: event.target.value })} />}
          {draft.expiry === 'never' && <p className="text-sm text-kumo-subtle">{t('sto_kvNeverHint')}</p>}
        </div>
      </Section>

      <Section title={t('sto_metadata')} description={t('sto_kvMetadataHint', { max: KV_METADATA_LIMIT_BYTES })}>
        <CodeField label={<span className="sr-only">{t('sto_metadata')}</span>} className="min-h-24" value={draft.metadata}
          placeholder='{ "source": "flarehub" }' error={shown.metadata ? t(shown.metadata, { max: KV_METADATA_LIMIT_BYTES }) : null}
          onChange={(event) => set({ metadata: event.target.value })} />
      </Section>

      {editing && <Banner variant="alert" size="sm" description={t('sto_kvReplaceWarning')} />}
      <ErrorNotice error={save.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Key detail
// =======================================================================================

function KeyDetail({ accountId, namespace, keyItem, canWrite, onClose, onEdit, onDelete }: {
  accountId: string;
  namespace: KvNamespace;
  keyItem: KvKey;
  canWrite: boolean;
  onClose: () => void;
  onEdit: (value: string) => void;
  onDelete: () => void;
}) {
  const { t, i18n } = useTranslation();
  const value = useQuery({
    queryKey: storageKeys.kv(accountId, namespace.id, 'value', keyItem.name),
    queryFn: ({ signal }) => storageApi.kvValue(accountId, namespace.id, keyItem.name, signal),
  });
  const data = value.data;
  const pretty = useMemo(() => {
    if (data?.encoding !== 'utf8' || data.truncated) return null;
    try { return JSON.stringify(JSON.parse(data.value), null, 2); } catch { return null; }
  }, [data]);
  const [mode, setMode] = useState<'pretty' | 'raw'>('pretty');
  const editable = data?.encoding === 'utf8' && !data.truncated;
  const downloadUrl = storageApi.kvDownloadUrl(accountId, namespace.id, keyItem.name);
  return <Modal size="xl" title={t('sto_kvKeyDetail')} onClose={onClose}>
    <div className="grid gap-5">
      <DetailList items={[
        [t('sto_kvKey'), <span className="flex min-w-0 items-start gap-2">
          <code className="min-w-0 flex-1 text-xs break-all">{keyItem.name}</code>
          <CopyButton text={keyItem.name} size="xs" />
        </span>],
        [t('sto_size'), data ? <Bytes value={data.size} /> : <span className="fh-skeleton inline-block h-3 w-16 align-middle" />],
        [t('sto_kvEncoding'), data ? (data.encoding === 'utf8' ? (pretty ? 'JSON (UTF-8)' : 'UTF-8') : t('sto_binary')) : '—'],
        [t('sto_kvExpiration'), keyItem.expiration ? <IsoDate value={expiryIso(keyItem.expiration)} /> : t('never')],
      ]} />
      {keyItem.metadata != null && <Section title={t('sto_metadata')}><JsonView value={keyItem.metadata} className="max-h-40" /></Section>}
      <Section title={t('value')} actions={pretty && <Segmented label={t('sto_kvValueFormat')} value={mode} onChange={setMode}
        options={[{ value: 'pretty', label: 'JSON' }, { value: 'raw', label: t('sto_formatRaw') }]} />}>
        {value.isPending ? <SkeletonBlock className="h-48" />
          : value.isError ? <ErrorNotice error={value.error} retry={() => void value.refetch()} />
            : data && (data.encoding === 'base64'
              ? <div className="grid place-items-center gap-2 rounded-lg border border-kumo-hairline bg-kumo-elevated px-4 py-8 text-center text-sm text-kumo-subtle">
                <span>{t('sto_kvBinaryValue', { size: data.size != null ? new Intl.NumberFormat(i18n.resolvedLanguage).format(data.size) : '?' })}</span>
                <Button type="button" size="sm" icon={DownloadSimpleIcon} onClick={() => triggerDownload(downloadUrl)}>{t('sto_download')}</Button>
              </div>
              : <>
                {data.truncated && <Banner variant="alert" size="sm" description={t('sto_kvTruncated', { size: '64 KB' })} />}
                <JsonView value={pretty && mode === 'pretty' ? pretty : data.value} className="max-h-[22rem]" />
              </>)}
      </Section>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-hairline pt-4">
        <div className="flex gap-2">
          <Button type="button" icon={DownloadSimpleIcon} onClick={() => triggerDownload(downloadUrl)}>{t('sto_download')}</Button>
          {data?.encoding === 'utf8' && <CopyButton text={data.value} label={t('sto_copyValue')} size="base" />}
        </div>
        <div className="flex gap-2">
          {canWrite && <Button variant="destructive" icon={TrashIcon} onClick={onDelete}>{t('delete')}</Button>}
          {canWrite && <Button variant="primary" icon={PencilSimpleIcon} disabled={!editable}
            title={data && !editable ? t('sto_kvNotEditable') : undefined} onClick={() => data && onEdit(data.value)}>{t('edit')}</Button>}
        </div>
      </div>
    </div>
  </Modal>;
}

// =======================================================================================
// Keys panel
// =======================================================================================

type KeyDialog =
  | { kind: 'view'; key: KvKey }
  | { kind: 'edit'; key: KvKey; value: string }
  | { kind: 'add' };

function KeysPanel({ accountId, namespace, prefix, onPrefix, canWrite }: {
  accountId: string;
  namespace: KvNamespace;
  prefix: string;
  onPrefix: (prefix: string) => void;
  canWrite: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [input, setInput] = useState(prefix);
  const debounced = useDebounced(input);
  // biome-ignore lint/correctness/useExhaustiveDependencies: react to the debounced input only
  useEffect(() => { if (debounced !== prefix) onPrefix(debounced); }, [debounced]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<KeyDialog | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear the selection when the listing changes
  useEffect(() => setSelected(new Set()), [prefix, namespace.id]);

  const keys = useInfiniteQuery({
    queryKey: storageKeys.kv(accountId, namespace.id, 'keys', prefix),
    queryFn: ({ pageParam, signal }) => storageApi.kvKeys(accountId, namespace.id, { prefix: prefix || undefined, cursor: pageParam, limit: KEY_PAGE_SIZE }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
  });
  const list = keys.data?.pages.flatMap((page) => page.keys) ?? [];

  /**
   * Undo instead of confirm: the keys leave the list at once and the request is only sent when the undo
   * window has passed, so "Undo" never has to restore a value.
   */
  const removeKeys = (names: string[]) => {
    const gone = new Set(names);
    setDialog(null);
    setSelected((current) => { const next = new Set(current); for (const name of names) next.delete(name); return next; });
    deleteWithUndo<InfiniteData<{ keys: KvKey[]; cursor: string | null }>>({
      queryKey: storageKeys.kv(accountId, namespace.id, 'keys', prefix),
      hide: (data) => ({ ...data, pages: data.pages.map((page) => ({ ...page, keys: page.keys.filter((key) => !gone.has(key.name)) })) }),
      message: names.length === 1 ? t('ux_deleted', { name: names[0] }) : t('ux_deletedCount', { count: names.length }),
      commit: async () => {
        if (names.length === 1) return storageApi.kvDelete(accountId, namespace.id, names[0]!);
        const result = await storageApi.kvBulkDelete(accountId, namespace.id, names);
        if (result.unsuccessfulKeys.length) notify.warning(t('sto_kvKeysFailed', { count: result.unsuccessfulKeys.length }), result.unsuccessfulKeys.slice(0, 5).join(', '));
      },
      invalidate: [storageKeys.kv(accountId, namespace.id)],
    });
  };

  const toggle = (name: string, on: boolean) => setSelected((current) => {
    const next = new Set(current);
    if (on) next.add(name); else next.delete(name);
    return next;
  });
  const count = selected.size;
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);

  return <Panel title={t('sto_kvKeys')} description={t('sto_kvKeysHint')}
    actions={<>
      <KvTransferActions accountId={accountId} namespace={namespace} prefix={prefix} canWrite={canWrite} />
      {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('sto_kvAddKey')}</Button>}
    </>}>
    <Toolbar end={<>
      {/* Appears with a selection; the toolbar's right edge (refresh) never moves. */}
      {canWrite && count > 0 && <>
        <span className="text-sm text-kumo-subtle">{t('selectedCount', { count })}</span>
        <Button size="sm" variant="secondary-destructive" icon={TrashIcon} onClick={() => removeKeys([...selected])}>{t('delete')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>{t('clearSelection')}</Button>
      </>}
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} loading={keys.isFetching && !keys.isFetchingNextPage}
        onClick={() => void keys.refetch()} />
    </>}>
      <SearchField value={input} onChange={setInput} placeholder={t('sto_kvPrefixPlaceholder')} label={t('sto_kvPrefix')} className="w-full sm:w-80" />
    </Toolbar>
    {keys.isPending ? <SkeletonRows rows={8} columns={4} />
      : keys.isError ? <PanelError error={keys.error} retry={() => void keys.refetch()} />
        : <DataTable label={t('sto_kvKeys')} columns={[
          { header: canWrite ? <SelectAll label={t('selectAll')} total={list.length} selected={count}
            onChange={(all) => setSelected(all ? new Set(list.slice(0, KV_BULK_DELETE_MAX).map((k) => k.name)) : new Set())} /> : null, width: '2.75rem' },
          { header: t('sto_kvKey') },
          { header: t('sto_kvExpiration'), width: '11.5rem' },
          { header: t('sto_metadata'), width: '28%' },
          { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={list.length ? undefined : <EmptyState compact icon={KeyIcon}
          title={t(prefix ? 'sto_kvNoKeysPrefix' : 'sto_kvNoKeys')} description={prefix ? t('sto_kvNoKeysPrefixHint', { prefix }) : t('ux_kvNoKeysHint')}
          action={prefix ? <Button size="sm" onClick={() => setInput('')}>{t('ux_clearFilters')}</Button> : undefined} />}>
          {list.map((item) => {
            const meta = metadataText(item.metadata);
            return <Table.Row key={item.name} data-selected={selected.has(item.name) || undefined}>
              <Table.Cell>{canWrite && <Checkbox aria-label={t('sto_selectItem', { name: item.name })} checked={selected.has(item.name)}
                disabled={!selected.has(item.name) && count >= KV_BULK_DELETE_MAX} onCheckedChange={(on) => toggle(item.name, Boolean(on))} />}</Table.Cell>
              <Table.Cell>
                <button type="button" className="block w-full min-w-0 cursor-pointer text-left text-kumo-link hover:underline"
                  onClick={() => setDialog({ kind: 'view', key: item })}>
                  <Truncate mono text={item.name} />
                </button>
              </Table.Cell>
              <Table.Cell>{item.expiration ? <IsoDate value={expiryIso(item.expiration)} /> : <span className="text-kumo-subtle">{t('never')}</span>}</Table.Cell>
              <Table.Cell>{meta ? <Truncate mono text={meta} className="text-kumo-subtle" /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
              <Table.Cell className="text-right">
                <RowActions actions={[
                  { label: t('view'), icon: EyeIcon, onSelect: () => setDialog({ kind: 'view', key: item }) },
                  { label: t('sto_download'), icon: DownloadSimpleIcon, onSelect: () => triggerDownload(storageApi.kvDownloadUrl(accountId, namespace.id, item.name)) },
                  canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => removeKeys([item.name]) },
                ]} />
              </Table.Cell>
            </Table.Row>;
          })}
        </DataTable>}
    {!keys.isPending && !keys.isError && <LoadMore hasMore={Boolean(keys.hasNextPage)} loading={keys.isFetchingNextPage}
      onLoad={() => void keys.fetchNextPage()} summary={list.length ? t('sto_loadedCount', { count: list.length, n: fmt(list.length) }) : undefined} />}

    {dialog?.kind === 'view' && <KeyDetail accountId={accountId} namespace={namespace} keyItem={dialog.key} canWrite={canWrite}
      onClose={() => setDialog(null)}
      onEdit={(value) => setDialog({ kind: 'edit', key: dialog.key, value })}
      onDelete={() => removeKeys([dialog.key.name])} />}
    {(dialog?.kind === 'add' || dialog?.kind === 'edit') && <KeyEditor accountId={accountId} namespace={namespace}
      editing={dialog.kind === 'edit'}
      initial={dialog.kind === 'edit' ? draftFor(dialog.key, dialog.value) : { ...draftFor(), key: prefix }}
      onClose={() => setDialog(null)} onSaved={() => setDialog(null)} />}
  </Panel>;
}

// =======================================================================================
// Namespace detail + console
// =======================================================================================

function NamespaceDetail({ accountId, namespace, prefix, onPrefix, canWrite, onRename, onDelete }: {
  accountId: string;
  namespace: KvNamespace;
  prefix: string;
  onPrefix: (prefix: string) => void;
  canWrite: boolean;
  onRename: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate" title={namespace.title}>{namespace.title}</span>
      {namespace.jurisdiction && <Badge variant="outline">{t('sto_jur_' + namespace.jurisdiction, { defaultValue: namespace.jurisdiction })}</Badge>}</span>}
      description={<span className="flex min-w-0 items-center gap-1.5"><span className="shrink-0">{t('sto_namespaceId')}</span><code className="truncate text-xs">{namespace.id}</code></span>}
      actions={<>
        <CopyButton text={namespace.id} size="sm" label={t('sto_copyId')} />
        <RowActions actions={[
          canWrite && { label: t('sto_rename'), icon: PencilSimpleIcon, onSelect: onRename },
          canWrite && { label: t('sto_kvDeleteNamespace'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
        ]} />
      </>}>
      <div className="px-4 py-3 text-xs text-kumo-subtle">{t('sto_kvBindingHint')}</div>
    </Panel>
    <KeysPanel key={namespace.id} accountId={accountId} namespace={namespace} prefix={prefix} onPrefix={onPrefix} canWrite={canWrite} />
  </>;
}

function KvConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const search = route.useSearch();
  const canWrite = useCanWriteStorage();
  const [filter, setFilter] = useState('');
  const [renaming, setRenaming] = useState<KvNamespace | null>(null);
  const [deleting, setDeleting] = useState<KvNamespace | null>(null);

  const namespaces = useQuery({
    queryKey: storageKeys.kv(accountId, 'namespaces'),
    queryFn: ({ signal }) => storageApi.kvNamespaces(accountId, signal),
  });
  const list = useMemo(() => [...(namespaces.data?.namespaces ?? [])].sort((a, b) => a.title.localeCompare(b.title)), [namespaces.data]);
  const selected = list.find((item) => item.id === search.item) ?? list[0];
  const needle = filter.trim().toLowerCase();
  const visible = needle ? list.filter((item) => item.title.toLowerCase().includes(needle) || item.id.includes(needle)) : list;

  const select = (id: string | undefined) => void navigate({ to: '/kv', search: (prev) => ({ account: prev.account, item: id }) });
  const setPrefix = (q: string) => void navigate({ to: '/kv', search: (prev) => ({ ...prev, item: selected?.id, q: q || undefined }), replace: true });

  const remove = useMutation({
    mutationFn: (namespace: KvNamespace) => storageApi.kvDeleteNamespace(accountId, namespace.id),
    onSuccess: async (_, namespace) => {
      setDeleting(null);
      notify.success(t('sto_kvNamespaceDeleted'), namespace.title);
      select(undefined);
      await queryClient.invalidateQueries({ queryKey: storageKeys.kv(accountId, 'namespaces') });
    },
  });

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('sto_kvCreateNamespace')}</Button>;

  return <>
    {namespaces.isPending ? <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-24 rounded-xl" /><SkeletonBlock className="h-96 rounded-xl" /></SplitView>
      : namespaces.isError ? <ErrorNotice error={namespaces.error} retry={() => void namespaces.refetch()} />
        : !list.length ? <div className="panel"><EmptyState primary icon={TreeStructureIcon} title={t('sto_kvNoNamespaces')} description={t('sto_kvNoNamespacesHint')} action={createButton} /></div>
          : <SplitView list={<div className="panel overflow-clip">
            <div className="border-b border-kumo-hairline p-2.5">
              <SearchField className="w-full" value={filter} onChange={setFilter} placeholder={t('sto_kvSearchNamespaces')} />
            </div>
            <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
              {visible.map((item) => <ListItem key={item.id} selected={item.id === selected?.id} onSelect={() => select(item.id)}
                title={item.title} meta={<code className="truncate text-[0.6875rem]">{item.id}</code>}
                trailing={item.jurisdiction && <Badge variant="outline">{item.jurisdiction.toUpperCase()}</Badge>} />)}
              {!visible.length && <p className="p-3 text-sm text-kumo-subtle">{t('noMatches')}</p>}
            </div>
            <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('sto_kvNamespaceCount', { count: list.length })}</div>
          </div>}>
            {selected && <NamespaceDetail key={selected.id} accountId={accountId} namespace={selected} canWrite={canWrite}
              prefix={selected.id === search.item || !search.item ? search.q ?? '' : ''} onPrefix={setPrefix}
              onRename={() => setRenaming(selected)} onDelete={() => { remove.reset(); setDeleting(selected); }} />}
          </SplitView>}
    {creating && <NamespaceDialog accountId={accountId} onClose={() => onCreating(false)}
      onSaved={(namespace) => { onCreating(false); select(namespace.id); }} />}
    {renaming && <NamespaceDialog accountId={accountId} namespace={renaming} onClose={() => setRenaming(null)} onSaved={() => setRenaming(null)} />}
    {deleting && <TypedConfirm title={t('sto_kvDeleteNamespace')} name={deleting.title} action={t('sto_kvDeleteNamespace')}
      description={t('sto_kvDeleteNamespacePrompt', { name: deleting.title })} busy={remove.isPending} error={remove.error}
      onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
  </>;
}

export function KvPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_kv')} description={t('kvPageDescription')} account={search.account} needs={['platform:write']}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('sto_kvCreateNamespace')}</Button>}>
    {(accountId) => <KvConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
