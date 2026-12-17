import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, BinocularsIcon, CloudArrowDownIcon, DownloadSimpleIcon, FileTextIcon, GlobeHemisphereWestIcon, ListMagnifyingGlassIcon,
  MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UploadSimpleIcon,
} from '@phosphor-icons/react';
import { DnsRecordSchema } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { ClampedCode, EmptyState, PanelError, SearchField, SkeletonRows, Toolbar } from '../../components/layout';
import { DateValue, Select } from '../../components/ui';
import { UnsavedChangesGuard } from '../../components/unsaved';
import { DnsSettingsView } from './dns-settings-panel';
import { Panel, Segmented, SuccessNote, downloadText, ttlLabel } from '../../components/workbench-ui';
import { ApiError, dnsApi, queryClient, type DnsBatchInput, type DnsRecord, type DnsRecordInput } from '../../lib/api';
import { useCommands } from '../../lib/commands';
import { useFormCheck, type FormCheck } from '../../lib/form-check';
import { hotkey, rowAction } from '../../lib/hotkeys';
import { decodeQuickRecord, inferRecordType, isHostname, isIp, parseQuickRecord, type QuickRecord } from '../../lib/intents';
import { describeError, optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../lib/undo';
import { ImportDialog } from './dns-import';
import { ScanDialog, usePendingScan } from './dns-scan';
import { DataTable, VirtualRows, type TableColumn } from '../../components/data-table';
import { sortRows, useUrlSort } from '../../lib/table-sort';
import { useCan } from '../../components/access';

const route = getRouteApi('/_app/zones/$zoneId');

export const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS', 'SRV', 'CAA', 'PTR', 'HTTPS', 'SVCB', 'TLSA', 'URI'];
export const TTL_OPTIONS = [1, 60, 120, 300, 600, 900, 1800, 3600, 7200, 18000, 43200, 86400];
const PROXIABLE = new Set(['A', 'AAAA', 'CNAME']);

export const dnsKey = (zoneId: string) => ['zone', zoneId, 'dns'] as const;

type Draft = { type: string; name: string; content: string; proxied: boolean; ttl: number; priority: string; comment: string };
type DnsList = Awaited<ReturnType<typeof dnsApi.list>>;

function quickToDraft(quick: QuickRecord): Draft {
  return {
    type: quick.type, name: quick.name, content: quick.content, proxied: quick.proxied, ttl: quick.ttl,
    priority: quick.priority === undefined ? '' : String(quick.priority), comment: '',
  };
}

/** Sorting, filtering and dialogs keep the table and its open row; another tab or view replaces them. */
const DNS_PLACE = ['tab', 'view'] as const;

function toDraft(record?: DnsRecord): Draft {
  return {
    type: record?.type ?? 'A',
    name: record?.name ?? '',
    content: record?.content ?? '',
    proxied: record?.proxied ?? false,
    ttl: record?.ttl ?? 1,
    priority: record?.priority === undefined ? '' : String(record.priority),
    comment: record?.comment ?? '',
  };
}

function draftToInput(draft: Draft): DnsRecordInput {
  const input: DnsRecordInput = {
    type: draft.type,
    name: draft.name.trim(),
    content: draft.content.trim(),
    ttl: draft.ttl,
    comment: draft.comment.trim() || null,
  };
  if (PROXIABLE.has(draft.type)) input.proxied = draft.proxied;
  if (draft.priority.trim() !== '' && ['MX', 'SRV', 'URI'].includes(draft.type)) input.priority = Number(draft.priority);
  return input;
}

function diffDraft(record: DnsRecord, draft: Draft): Partial<DnsRecordInput> {
  const next = draftToInput(draft);
  const patch: Partial<DnsRecordInput> = {};
  if (next.type !== record.type) patch.type = next.type;
  if (next.name !== record.name) patch.name = next.name;
  if (next.content !== record.content) patch.content = next.content;
  if (next.ttl !== record.ttl) patch.ttl = next.ttl;
  if (next.proxied !== undefined && next.proxied !== Boolean(record.proxied)) patch.proxied = next.proxied;
  if ((next.comment ?? null) !== (record.comment ?? null)) patch.comment = next.comment;
  if (next.priority !== undefined && next.priority !== record.priority) patch.priority = next.priority;
  return patch;
}

function EditRow({ draft, setDraft, onSave, onCancel, busy, selectable, isNew, field, rowRef }: {
  draft: Draft;
  setDraft: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
  busy: boolean;
  selectable: boolean;
  /** New rows follow the value: the type is inferred from it until the user picks one. */
  isNew: boolean;
  /** Error and aria-invalid for a field (see `useFormCheck`). */
  field: FormCheck<unknown>['field'];
  rowRef: RefObject<HTMLTableRowElement | null>;
}) {
  const { t } = useTranslation();
  const [typePicked, setTypePicked] = useState(!isNew);
  const setContent = (content: string) => {
    const inferred = typePicked ? undefined : inferRecordType(content);
    setDraft({ ...draft, content, ...(inferred && inferred !== draft.type ? { type: inferred } : {}) });
  };
  // Pasting a whole record ("www 203.0.113.10", "txt _dmarc v=DMARC1; p=none") fills every field at once.
  const pasteRecord = (event: ClipboardEvent<HTMLInputElement>) => {
    if (draft.name || draft.content) return;
    const quick = parseQuickRecord(event.clipboardData.getData('text'));
    if (!quick) return;
    event.preventDefault();
    setTypePicked(true);
    setDraft({ ...quickToDraft(quick), comment: draft.comment });
  };
  const keys = (event: KeyboardEvent) => {
    // Keys pressed inside an open Select popup (portaled, but bubbling through React) belong to the popup.
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('[role="listbox"]'))) return;
    if (event.key === 'Enter') { event.preventDefault(); onSave(); }
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
  };
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft({ ...draft, [key]: value });
  return <Table.Row ref={rowRef} className="bg-kumo-tint align-top" onKeyDown={keys}>
    {selectable && <Table.Cell />}
    <Table.Cell>
      <Select aria-label={t('recordType')} value={draft.type} size="sm" className="min-w-24"
        onChange={(value) => { setTypePicked(true); set('type', value); }}
        options={RECORD_TYPES.map((type) => ({ value: type, label: type }))} />
    </Table.Cell>
    <Table.Cell><Input size="sm" className="w-full min-w-24" aria-label={t('recordName')} value={draft.name} autoFocus
      placeholder="@" onPaste={pasteRecord} onChange={(e) => set('name', e.target.value)} {...field('name')} /></Table.Cell>
    <Table.Cell>
      <div className="grid gap-1">
        <Input size="sm" className="w-full min-w-48" aria-label={t('recordContent')} value={draft.content}
          placeholder="203.0.113.10" onChange={(e) => setContent(e.target.value)} {...field('content')} />
        {['MX', 'SRV', 'URI'].includes(draft.type) && <Input size="sm" className="w-full" type="number" min={0} max={65535}
          aria-label={t('priority')} placeholder={t('priority')} value={draft.priority} onChange={(e) => set('priority', e.target.value)}
          {...field('priority')} />}
      </div>
    </Table.Cell>
    <Table.Cell>
      {PROXIABLE.has(draft.type)
        ? <Switch size="sm" aria-label={t('proxied')} checked={draft.proxied} onCheckedChange={(value) => set('proxied', value)} />
        : <span className="text-xs text-kumo-subtle">{t('dnsOnly')}</span>}
    </Table.Cell>
    <Table.Cell>
      <Select aria-label={t('ttl')} value={String(draft.ttl)} size="sm" className="min-w-20" onChange={(value) => set('ttl', Number(value))}
        options={TTL_OPTIONS.map((ttl) => ({ value: String(ttl), label: ttlLabel(ttl, t('auto')) }))} />
    </Table.Cell>
    {/* Comment and actions share the last two columns: the action column is only two icons wide. */}
    <Table.Cell colSpan={2}>
      <div className="flex items-center gap-2">
        <Input size="sm" className="min-w-0 flex-1" aria-label={t('comment')} placeholder={t('comment')} value={draft.comment} maxLength={500}
          onChange={(e) => set('comment', e.target.value)} {...field('comment')} />
        <Button size="sm" onClick={onCancel} disabled={busy}>{t('cancel')}</Button>
        <Button size="sm" variant="primary" onClick={onSave} loading={busy}>{t('save')}</Button>
      </div>
    </Table.Cell>
  </Table.Row>;
}

function DnsRecordsView({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const canWrite = useCan('dns:write');
  const navigate = useNavigate();
  const urlSearch = route.useSearch();
  const [search, setSearch] = useState(urlSearch.q ?? '');
  const [type, setType] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(toDraft());
  // What the open row started from; a record typed into the palette arrives as a draft that is already unsaved work.
  const [origin, setOrigin] = useState<Draft>(toDraft());
  const [importing, setImporting] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [batchTtl, setBatchTtl] = useState(1);
  const [notice, setNotice] = useState('');

  const list = useQuery({
    queryKey: dnsKey(zoneId),
    queryFn: ({ signal }) => dnsApi.list(zoneId, {}, signal),
    refetchInterval: (query) => (query.state.data?.revalidating ? 5_000 : false),
  });
  // Records a scan found that nobody has added or discarded yet (usually right after the zone was added).
  const pendingScan = usePendingScan(zoneId, canWrite);
  const pendingCount = pendingScan.data?.records.length ?? 0;
  const refresh = useMutation({
    mutationFn: () => dnsApi.list(zoneId, { refresh: true }),
    onSuccess: (data) => queryClient.setQueryData(dnsKey(zoneId), data),
  });

  const afterWrite = (message: string) => {
    setNotice(message);
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: dnsKey(zoneId) }),
      queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] }),
    ]);
  };

  const save = useMutation({
    mutationFn: async () => {
      if (editing === 'new') return dnsApi.create(zoneId, draftToInput(draft));
      const record = list.data?.records.find((item) => item.id === editing);
      if (!record) throw new ApiError(404);
      const patch = diffDraft(record, draft);
      if (!Object.keys(patch).length) return { record, snapshotId: null };
      return dnsApi.update(zoneId, record.id, patch);
    },
    onSuccess: ({ snapshotId }) => {
      setEditing(null);
      return afterWrite(snapshotId ? t('savedWithSnapshot', { id: snapshotId }) : t('saved'));
    },
  });

  // The open row is checked like the server checks it; problems show under their fields, focus moves to the first.
  const editRow = useRef<HTMLTableRowElement | null>(null);
  const check = useFormCheck(DnsRecordSchema, draftToInput(draft), save.error,
    { fields: ['type', 'name', 'content', 'priority', 'comment'], container: editRow });
  const saveRow = check.submit(() => save.mutate());

  const batch = useMutation({
    mutationFn: (input: DnsBatchInput) => dnsApi.batch(zoneId, input),
    onSuccess: (result) => {
      setSelected(new Set());
      return afterWrite(t('batchResult', {
        updated: result.updated, deleted: result.deleted, skipped: result.skipped.length,
      }) + (result.snapshotId ? ' · ' + t('snapshotRef', { id: result.snapshotId }) : ''));
    },
  });
  // The switch flips at once; the request follows and a failure flips it back.
  const proxy = useMutation(optimistic(dnsKey(zoneId), (data: DnsList, input: { id: string; proxied: boolean }) => ({
    ...data, records: data.records.map((record) => record.id === input.id ? { ...record, proxied: input.proxied } : record),
  }), {
    mutationFn: (input) => dnsApi.batch(zoneId, { action: 'set_proxied', recordIds: [input.id], proxied: input.proxied }),
    invalidate: [['zone', zoneId, 'snapshots']],
  }));

  /** Deletes without asking: the rows leave at once and can be brought back until the request is sent. */
  function remove(targets: DnsRecord[]) {
    if (!targets.length) return;
    const ids = new Set(targets.map((record) => record.id));
    setSelected((current) => new Set([...current].filter((id) => !ids.has(id))));
    if (editing && ids.has(editing)) setEditing(null);
    deleteWithUndo<DnsList>({
      queryKey: dnsKey(zoneId),
      hide: (data) => ({ ...data, records: data.records.filter((record) => !ids.has(record.id)) }),
      commit: () => targets.length === 1
        ? dnsApi.remove(zoneId, targets[0]!.id)
        : dnsApi.batch(zoneId, { action: 'delete', recordIds: [...ids] }),
      message: targets.length === 1
        ? t('ux_deleted', { name: `${targets[0]!.type} ${targets[0]!.name}` })
        : t('ux_deletedCount', { count: targets.length }),
      invalidate: [['zone', zoneId, 'snapshots']],
    });
  }

  /** "a www 203.0.113.10" typed into the search field: created on Enter, and one click takes it back. */
  const quickAdd = useMutation({
    mutationFn: (quick: QuickRecord) => dnsApi.create(zoneId, draftToInput(quickToDraft(quick))),
    onSuccess: ({ record }, quick) => {
      setSearch('');
      void afterWrite('');
      const message = t('ux_recordAdded', { type: quick.type, name: record?.name ?? quick.name });
      if (!record) { notify.success(message); return; }
      notifyWithUndo(message, () => void dnsApi.remove(zoneId, record.id)
        .then(() => { notify.info(t('ux_undone')); return afterWrite(''); })
        .catch((error: unknown) => notify.error(t('ux_changeReverted'), describeError(error))));
    },
  });
  const exporter = useMutation({
    mutationFn: async (format: 'bind' | 'json') => {
      const zoneName = list.data?.zone.name ?? zoneId;
      if (format === 'bind') downloadText(zoneName + '.zone', await dnsApi.exportBind(zoneId), 'text/dns');
      else downloadText(zoneName + '.dns.json', JSON.stringify(await dnsApi.exportJson(zoneId), null, 2), 'application/json');
    },
  });

  const records = list.data?.records ?? [];
  const types = useMemo(() => [...new Set(records.map((record) => record.type))].sort(), [records]);
  const needle = search.trim().toLowerCase();
  const filtered = records.filter((record) => (!type || record.type === type) && (!needle ||
    record.name.toLowerCase().includes(needle) || record.content.toLowerCase().includes(needle) ||
    (record.comment ?? '').toLowerCase().includes(needle)));
  const sorted = sortRows(filtered, sort, {
    type: (record) => record.type,
    name: (record) => record.name,
    content: (record) => record.content,
    proxied: (record) => (PROXIABLE.has(record.type) ? Number(Boolean(record.proxied)) : null),
    // "Auto" is TTL 1 on the wire; it reads as the shortest.
    ttl: (record) => record.ttl,
    comment: (record) => record.comment,
  }, i18n.resolvedLanguage);
  const allSelected = filtered.length > 0 && filtered.every((record) => selected.has(record.id));
  const someSelected = filtered.some((record) => selected.has(record.id));
  const selectedIds = [...selected].filter((id) => records.some((record) => record.id === id));

  function toggleAll(checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      for (const record of filtered) {
        if (checked) next.add(record.id);
        else next.delete(record.id);
      }
      return next;
    });
  }

  function startEdit(record?: DnsRecord, preset?: Draft) {
    save.reset();
    check.reset();
    setEditing(record?.id ?? 'new');
    setOrigin(toDraft(record));
    setDraft(preset ?? toDraft(record));
  }

  // A record typed into the command palette arrives in the URL: open it as a prefilled row, then drop the param.
  // biome-ignore lint/correctness/useExhaustiveDependencies: act once per palette hand-off in the URL
  useEffect(() => {
    if (urlSearch.q !== undefined) setSearch(urlSearch.q);
    const quick = canWrite ? decodeQuickRecord(urlSearch.add) : null;
    if (quick) startEdit(undefined, quickToDraft(quick));
    if (urlSearch.add !== undefined) void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'dns', q: urlSearch.q }, replace: true });
  }, [urlSearch.add, urlSearch.q]);

  const term = search.trim();
  // What the search text asks for besides filtering: create this record, or look the value up everywhere.
  const quick = canWrite && editing === null ? parseQuickRecord(term) : null;
  const lookup = term && (isIp(term) || isHostname(term)) ? term : null;
  const clearFilters = () => { setSearch(''); setType(''); };

  useCommands([
    canWrite && { id: 'dns.add', title: t('addRecord'), icon: PlusIcon, shortcut: 'c', keywords: 'new create dns record 新建', run: () => startEdit() },
    { id: 'dns.import', title: t('import'), icon: UploadSimpleIcon, shortcut: 'i', keywords: 'import bind zone file 导入', run: () => setImporting(true) },
    { id: 'dns.scan', title: t('dscan_command'), icon: BinocularsIcon, keywords: 'scan discover find records quick scan 扫描 发现', run: () => setScanOpen(true) },
    { id: 'dns.exportBind', title: t('exportBind'), icon: FileTextIcon, keywords: 'export bind download 导出', run: () => exporter.mutate('bind') },
    { id: 'dns.exportJson', title: t('exportJson'), icon: CloudArrowDownIcon, keywords: 'export json download 导出', run: () => exporter.mutate('json') },
    { id: 'dns.refresh', title: t('refreshLive'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh reload sync 刷新', run: () => refresh.mutate() },
  ]);

  const busy = batch.isPending;
  const writeError = save.error ?? batch.error ?? quickAdd.error ?? exporter.error ?? refresh.error;
  const columns: TableColumn[] = [
    ...(canWrite ? [{ width: '2.75rem', header: <Checkbox aria-label={t('selectAll')} checked={allSelected} indeterminate={someSelected && !allSelected}
      onCheckedChange={(checked) => toggleAll(Boolean(checked))} /> }] : []),
    { header: t('recordType'), width: '6rem', sortKey: 'type' },
    { header: t('recordName'), width: '24%', sortKey: 'name' },
    { header: t('recordContent'), sortKey: 'content' },
    { header: t('proxied'), width: '6rem', sortKey: 'proxied' },
    { header: t('ttl'), width: '6rem', sortKey: 'ttl' },
    { header: t('comment'), width: '13%', sortKey: 'comment' },
    ...(canWrite ? [{ header: t('actions'), width: '6rem' }] : []),
  ];

  return <>
    <Panel
      title={t('dnsRecords')}
      description={list.data && <span className="flex flex-wrap items-center gap-x-2">
        {t('dnsSource_' + list.data.source)} · {t('lastSynced')} <DateValue value={list.data.syncedAt} />
        {list.data.revalidating && <Badge variant="info">{t('revalidating')}</Badge>}
      </span>}
      actions={<>
        <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} loading={refresh.isPending}
          aria-label={t('refreshLive')} {...hotkey('r')} onClick={() => refresh.mutate()} />
        {/* An empty zone has nothing to export, and its empty state already offers the import. */}
        {records.length > 0 && <>
          <DropdownMenu>
            <DropdownMenu.Trigger render={(props) => <Button {...props} size="sm" icon={DownloadSimpleIcon}
              loading={exporter.isPending}>{t('export')}</Button>} />
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item icon={FileTextIcon} onClick={() => exporter.mutate('bind')}>{t('exportBind')}</DropdownMenu.Item>
              <DropdownMenu.Item icon={CloudArrowDownIcon} onClick={() => exporter.mutate('json')}>{t('exportJson')}</DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
          <Button size="sm" icon={UploadSimpleIcon} {...hotkey('i')} onClick={() => setImporting(true)}>{t('import')}</Button>
        </>}
        {canWrite && records.length > 0 && <Button size="sm" variant="primary" icon={PlusIcon} disabled={editing === 'new'}
          {...hotkey('c')} onClick={() => startEdit()}>{t('addRecord')}</Button>}
      </>}
    >
      {canWrite && selectedIds.length > 0 ? <div
        className="fh-toolbar bg-kumo-info-tint"
        role="toolbar" aria-label={t('batchActions')}
      >
        <span className="text-sm font-medium tabular-nums">{t('selectedCount', { count: selectedIds.length })}</span>
        <Button size="sm" disabled={busy} onClick={() => batch.mutate({ action: 'set_proxied', recordIds: selectedIds, proxied: true })}>
          {t('proxyOn')}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => batch.mutate({ action: 'set_proxied', recordIds: selectedIds, proxied: false })}>
          {t('proxyOff')}
        </Button>
        <span className="flex items-center gap-1.5">
          <Select aria-label={t('ttl')} value={String(batchTtl)} size="sm" className="min-w-20" onChange={(value) => setBatchTtl(Number(value))}
            options={TTL_OPTIONS.map((ttl) => ({ value: String(ttl), label: ttlLabel(ttl, t('auto')) }))} />
          <Button size="sm" disabled={busy} onClick={() => batch.mutate({ action: 'set_ttl', recordIds: selectedIds, ttl: batchTtl })}>
            {t('setTtl')}
          </Button>
        </span>
        <Button size="sm" variant="secondary-destructive" icon={TrashIcon} disabled={busy}
          onClick={() => remove(records.filter((record) => selected.has(record.id)))}>
          {t('delete')}
        </Button>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSelected(new Set())}>{t('clearSelection')}</Button>
      </div> : <Toolbar end={quick
        // The typed text is a record: offer to create it right here (Enter in the field does the same).
        ? <Button size="sm" variant="primary" icon={PlusIcon} loading={quickAdd.isPending} onClick={() => quickAdd.mutate(quick)}>
          <span className="max-w-[26rem] truncate">{t('ux_intentRecord', { type: quick.type, name: quick.name, content: quick.content })}</span>
          <kbd className="ml-1.5">↵</kbd>
        </Button>
        : list.data && <span className="text-sm text-kumo-subtle tabular-nums">{t('recordCount', { count: filtered.length })}</span>}>
        <form className="contents" onSubmit={(event) => { event.preventDefault(); if (quick && !quickAdd.isPending) quickAdd.mutate(quick); }}>
          <SearchField value={search} onChange={setSearch} placeholder={t(canWrite ? 'ux_dnsSearchOrAdd' : 'searchRecords')} className="w-full sm:w-96" />
        </form>
        <Select aria-label={t('recordType')} value={type} onChange={setType} size="sm" className="w-36"
          options={[{ value: '', label: t('allTypes') }, ...types.map((item) => ({ value: item, label: item }))]} />
      </Toolbar>}
      {pendingCount > 0 && <div className="fh-toolbar bg-kumo-info-tint" role="status">
        <BinocularsIcon size={16} aria-hidden className="text-kumo-subtle" />
        <span className="text-sm">{t('dscan_pending', { count: pendingCount })}</span>
        <Button size="sm" className="ml-auto" onClick={() => setScanOpen(true)}>{t('dscan_review')}</Button>
      </div>}
      <SuccessNote>{notice}</SuccessNote>
      <UnsavedChangesGuard watch={DNS_PLACE} busy={save.isPending}
        dirty={editing !== null && JSON.stringify(draft) !== JSON.stringify(origin)} />
      {writeError && <PanelError error={writeError} fields={writeError === save.error ? check.shownAt : undefined} />}
      {list.isPending ? <SkeletonRows rows={8} columns={6} /> : list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
        : (filtered.length > 0 || editing === 'new') && <DataTable label={t('dnsRecords')} minWidth="60rem" columns={columns} sort={sort} onSort={toggleSort}>
        {editing === 'new' && <EditRow isNew draft={draft} setDraft={setDraft} busy={save.isPending} selectable={canWrite}
          field={check.field} rowRef={editRow} onSave={() => saveRow()} onCancel={() => setEditing(null)} />}
        <VirtualRows items={sorted} colSpan={columns.length} estimate={52} row={(record) => editing === record.id
          ? <EditRow key={record.id} isNew={false} draft={draft} setDraft={setDraft} busy={save.isPending} selectable={canWrite}
            field={check.field} rowRef={editRow} onSave={() => saveRow()} onCancel={() => setEditing(null)} />
          : <Table.Row key={record.id} onDoubleClick={() => canWrite && startEdit(record)}>
            {canWrite && <Table.Cell className="w-8">
              <Checkbox aria-label={t('selectRecord', { name: record.name })} checked={selected.has(record.id)}
                onCheckedChange={(checked) => setSelected((current) => {
                  const next = new Set(current);
                  if (checked) next.add(record.id);
                  else next.delete(record.id);
                  return next;
                })} />
            </Table.Cell>}
            <Table.Cell><Badge variant="outline" className="font-mono">{record.type}</Badge></Table.Cell>
            <Table.Cell><span className="block truncate font-medium" title={record.name}>{record.name}</span></Table.Cell>
            <Table.Cell>
              <ClampedCode text={record.content} lines={2} className="text-xs" />
              {record.priority !== undefined && <span className="text-xs text-kumo-subtle">{t('priority')} {record.priority}</span>}
            </Table.Cell>
            <Table.Cell>
              {PROXIABLE.has(record.type)
                ? <Switch size="sm" aria-label={t('proxiedFor', { name: record.name })} checked={Boolean(record.proxied)}
                  disabled={!canWrite} data-tip={canWrite ? undefined : t('ux_readOnlyReason')}
                  onCheckedChange={(value) => proxy.mutate({ id: record.id, proxied: value })} />
                : <span className="text-xs text-kumo-subtle">{t('dnsOnly')}</span>}
            </Table.Cell>
            <Table.Cell className="whitespace-nowrap">{ttlLabel(record.ttl, t('auto'))}</Table.Cell>
            <Table.Cell><span className="block truncate text-xs text-kumo-subtle" title={record.comment ?? undefined}>{record.comment}</span></Table.Cell>
            {canWrite && <Table.Cell>
              <div className="flex justify-end gap-1">
                <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('editRecord', { name: record.name })}
                  {...rowAction('edit')} onClick={() => startEdit(record)} />
                <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('deleteRecord', { name: record.name })}
                  {...rowAction('delete')} onClick={() => remove([record])} />
              </div>
            </Table.Cell>}
          </Table.Row>} />
      </DataTable>}
      {list.isSuccess && !filtered.length && editing !== 'new' && (records.length
        // Filtered to nothing: say what was searched and offer the next step instead of a dead end.
        ? <EmptyState compact icon={MagnifyingGlassIcon} title={term ? t('ux_noMatchesFor', { query: term }) : t('noMatches')}
          description={quick ? t('ux_quickAddHint') : t('ux_noMatchesHint')}
          action={<>
            {lookup && <Button icon={ListMagnifyingGlassIcon}
              onClick={() => void navigate({ to: '/dns/reverse-search', search: { q: lookup } })}>{t('ux_searchAllAccounts', { value: lookup })}</Button>}
            <Button onClick={clearFilters}>{t('ux_clearFilters')}</Button>
          </>} />
        : <EmptyState icon={GlobeHemisphereWestIcon} title={t('dnsEmpty')} description={canWrite ? t('ux_dnsEmptyHint') : undefined}
          action={canWrite && <>
            <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => startEdit()}>{t('addRecord')}</Button>
            <Button icon={UploadSimpleIcon} {...hotkey('i')} onClick={() => setImporting(true)}>{t('import')}</Button>
            <Button icon={BinocularsIcon} onClick={() => setScanOpen(true)}>{t('dscan_title')}</Button>
          </>} />)}
      {canWrite && filtered.length > 0 && <div className="fh-key-legend">
        <span><kbd>J</kbd><kbd>K</kbd>{t('ux_keyRows')}</span>
        <span><kbd>E</kbd>{t('edit')}</span>
        <span><kbd>X</kbd>{t('ux_keySelect')}</span>
        <span><kbd>Del</kbd>{t('delete')}</span>
        <span><kbd>↵</kbd>{t('save')}</span>
        <span><kbd>Esc</kbd>{t('cancel')}</span>
      </div>}
    </Panel>
    {importing && <ImportDialog zoneId={zoneId} canWrite={canWrite} onClose={() => setImporting(false)}
      onScan={() => { setImporting(false); setScanOpen(true); }}
      onApplied={(message) => { setImporting(false); void afterWrite(message); }} />}
    {scanOpen && <ScanDialog zoneId={zoneId} canWrite={canWrite} onClose={() => setScanOpen(false)} onChanged={() => void afterWrite('')} />}
  </>;
}

const DNS_VIEWS = ['records', 'settings'] as const;
type DnsView = (typeof DNS_VIEWS)[number];

/** `view` = section: the records (default) or the zone's DNS settings. */
export function DnsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const view: DnsView = search.view === 'settings' ? 'settings' : 'records';
  const setView = (next: DnsView) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => ({ ...prev, tab: 'dns' as const, view: next === 'records' ? undefined : next, item: undefined }),
    replace: true,
  });
  return <div className="grid gap-4">
    <Segmented label={t('dns_sections')} value={view} onChange={setView} size="base" className="justify-self-start"
      options={DNS_VIEWS.map((value) => ({ value, label: t('dns_view_' + value) }))} />
    {view === 'records' ? <DnsRecordsView zoneId={zoneId} /> : <DnsSettingsView zoneId={zoneId} />}
  </div>;
}
