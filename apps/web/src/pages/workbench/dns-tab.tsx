import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, CloudArrowDownIcon, DownloadSimpleIcon, FileTextIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UploadSimpleIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { ClampedCode, PanelError, SearchField, SkeletonRows, Toolbar } from '../../components/layout';
import { Confirm, DataTable, DateValue, Select } from '../../components/ui';
import { Panel, SuccessNote, downloadText, ttlLabel } from '../../components/workbench-ui';
import {
  ApiError, dnsApi, hasCapability, queryClient, type DnsBatchInput, type DnsRecord, type DnsRecordInput,
} from '../../lib/api';
import { usePrincipal } from '../auth';
import { ImportDialog } from './dns-import';

export const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS', 'SRV', 'CAA', 'PTR', 'HTTPS', 'SVCB', 'TLSA', 'URI'];
export const TTL_OPTIONS = [1, 60, 120, 300, 600, 900, 1800, 3600, 7200, 18000, 43200, 86400];
const PROXIABLE = new Set(['A', 'AAAA', 'CNAME']);

export const dnsKey = (zoneId: string) => ['zone', zoneId, 'dns'] as const;

type Draft = { type: string; name: string; content: string; proxied: boolean; ttl: number; priority: string; comment: string };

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

function EditRow({ draft, setDraft, onSave, onCancel, busy, selectable }: {
  draft: Draft;
  setDraft: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
  busy: boolean;
  selectable: boolean;
}) {
  const { t } = useTranslation();
  const keys = (event: KeyboardEvent) => {
    // Keys pressed inside an open Select popup (portaled, but bubbling through React) belong to the popup.
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('[role="listbox"]'))) return;
    if (event.key === 'Enter') { event.preventDefault(); onSave(); }
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
  };
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft({ ...draft, [key]: value });
  return <Table.Row className="bg-kumo-tint" onKeyDown={keys}>
    {selectable && <Table.Cell />}
    <Table.Cell>
      <Select aria-label={t('recordType')} value={draft.type} size="sm" className="min-w-24" onChange={(value) => set('type', value)}
        options={RECORD_TYPES.map((type) => ({ value: type, label: type }))} />
    </Table.Cell>
    <Table.Cell><Input size="sm" className="w-full min-w-24" aria-label={t('recordName')} value={draft.name} autoFocus
      placeholder="@" onChange={(e) => set('name', e.target.value)} /></Table.Cell>
    <Table.Cell>
      <div className="grid gap-1">
        <Input size="sm" className="w-full min-w-48" aria-label={t('recordContent')} value={draft.content}
          onChange={(e) => set('content', e.target.value)} />
        {['MX', 'SRV', 'URI'].includes(draft.type) && <Input size="sm" className="w-full" type="number" min={0} max={65535}
          aria-label={t('priority')} placeholder={t('priority')} value={draft.priority} onChange={(e) => set('priority', e.target.value)} />}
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
    <Table.Cell><Input size="sm" className="w-full min-w-24" aria-label={t('comment')} value={draft.comment} maxLength={500}
      onChange={(e) => set('comment', e.target.value)} /></Table.Cell>
    <Table.Cell>
      <div className="flex justify-end gap-1.5">
        <Button size="sm" onClick={onCancel} disabled={busy}>{t('cancel')}</Button>
        <Button size="sm" variant="primary" onClick={onSave} loading={busy}>{t('save')}</Button>
      </div>
    </Table.Cell>
  </Table.Row>;
}

export function DnsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'dns:write');
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(toDraft());
  const [deleting, setDeleting] = useState<DnsRecord[] | null>(null);
  const [importing, setImporting] = useState(false);
  const [batchTtl, setBatchTtl] = useState(1);
  const [notice, setNotice] = useState('');

  const list = useQuery({
    queryKey: dnsKey(zoneId),
    queryFn: ({ signal }) => dnsApi.list(zoneId, {}, signal),
    refetchInterval: (query) => (query.state.data?.revalidating ? 5_000 : false),
  });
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
      if (!draft.name.trim() || !draft.content.trim()) throw new ApiError(400);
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

  const batch = useMutation({
    mutationFn: (input: DnsBatchInput) => dnsApi.batch(zoneId, input),
    onSuccess: (result) => {
      setSelected(new Set());
      setDeleting(null);
      return afterWrite(t('batchResult', {
        updated: result.updated, deleted: result.deleted, skipped: result.skipped.length,
      }) + (result.snapshotId ? ' · ' + t('snapshotRef', { id: result.snapshotId }) : ''));
    },
  });
  const removeOne = useMutation({
    mutationFn: (id: string) => dnsApi.remove(zoneId, id),
    onSuccess: (result) => {
      setDeleting(null);
      setSelected((current) => {
        const next = new Set(current);
        for (const id of result.deleted) next.delete(id);
        return next;
      });
      return afterWrite(t('removed') + (result.snapshotId ? ' · ' + t('snapshotRef', { id: result.snapshotId }) : ''));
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

  function startEdit(record?: DnsRecord) {
    save.reset();
    setEditing(record?.id ?? 'new');
    setDraft(toDraft(record));
  }

  const busy = batch.isPending || removeOne.isPending;
  const writeError = save.error ?? batch.error ?? removeOne.error ?? exporter.error ?? refresh.error;
  const headers = [
    ...(canWrite ? [<Checkbox key="all" aria-label={t('selectAll')} checked={allSelected} indeterminate={someSelected && !allSelected}
      onCheckedChange={(checked) => toggleAll(Boolean(checked))} />] : []), t('recordType'), t('recordName'), t('recordContent'), t('proxied'), t('ttl'), t('comment'),
    ...(canWrite ? [t('actions')] : []),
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
          aria-label={t('refreshLive')} title={t('refreshLive')} onClick={() => refresh.mutate()} />
        <DropdownMenu>
          <DropdownMenu.Trigger render={(props) => <Button {...props} size="sm" icon={DownloadSimpleIcon}
            loading={exporter.isPending}>{t('export')}</Button>} />
          <DropdownMenu.Content align="end">
            <DropdownMenu.Item icon={FileTextIcon} onClick={() => exporter.mutate('bind')}>{t('exportBind')}</DropdownMenu.Item>
            <DropdownMenu.Item icon={CloudArrowDownIcon} onClick={() => exporter.mutate('json')}>{t('exportJson')}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu>
        <Button size="sm" icon={UploadSimpleIcon} onClick={() => setImporting(true)}>{t('import')}</Button>
        {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} disabled={editing === 'new'}
          onClick={() => startEdit()}>{t('addRecord')}</Button>}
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
          onClick={() => { batch.reset(); setDeleting(records.filter((record) => selected.has(record.id))); }}>
          {t('delete')}
        </Button>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSelected(new Set())}>{t('clearSelection')}</Button>
      </div> : <Toolbar end={list.data && <span className="text-sm text-kumo-subtle tabular-nums">{t('recordCount', { count: filtered.length })}</span>}>
        <SearchField value={search} onChange={setSearch} placeholder={t('searchRecords')} className="w-full sm:w-80" />
        <Select aria-label={t('recordType')} value={type} onChange={setType} size="sm" className="w-36"
          options={[{ value: '', label: t('allTypes') }, ...types.map((item) => ({ value: item, label: item }))]} />
      </Toolbar>}
      <SuccessNote>{notice}</SuccessNote>
      {!deleting && writeError && <PanelError error={writeError} />}
      {list.isPending ? <SkeletonRows rows={8} columns={6} /> : list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
        : <DataTable
        title={t('dnsRecords')}
        headers={headers}
        minWidth="60rem"
        columns={[...(canWrite ? ['w-11'] : []), 'w-24', 'w-[24%]', '', 'w-24', 'w-24', 'w-[13%]', ...(canWrite ? ['w-24'] : [])]}
        empty={filtered.length || editing === 'new' ? undefined : t(records.length ? 'noMatches' : 'dnsEmpty')}
      >
        {editing === 'new' && <EditRow draft={draft} setDraft={setDraft} busy={save.isPending} selectable={canWrite}
          onSave={() => save.mutate()} onCancel={() => setEditing(null)} />}
        {filtered.map((record) => editing === record.id
          ? <EditRow key={record.id} draft={draft} setDraft={setDraft} busy={save.isPending} selectable={canWrite}
            onSave={() => save.mutate()} onCancel={() => setEditing(null)} />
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
                  disabled={!canWrite || batch.isPending}
                  onCheckedChange={(value) => batch.mutate({ action: 'set_proxied', recordIds: [record.id], proxied: value })} />
                : <span className="text-xs text-kumo-subtle">{t('dnsOnly')}</span>}
            </Table.Cell>
            <Table.Cell className="whitespace-nowrap">{ttlLabel(record.ttl, t('auto'))}</Table.Cell>
            <Table.Cell><span className="block truncate text-xs text-kumo-subtle" title={record.comment ?? undefined}>{record.comment}</span></Table.Cell>
            {canWrite && <Table.Cell>
              <div className="flex justify-end gap-1">
                <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('editRecord', { name: record.name })}
                  onClick={() => startEdit(record)} />
                <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('deleteRecord', { name: record.name })}
                  onClick={() => { removeOne.reset(); setDeleting([record]); }} />
              </div>
            </Table.Cell>}
          </Table.Row>)}
      </DataTable>}
      {canWrite && filtered.length > 0 && <div className="flex items-center gap-2 border-t border-kumo-line p-2.5 text-sm sm:px-4">
        <span className="text-xs text-kumo-subtle">{t('dnsKeyboardHint')}</span>
      </div>}
    </Panel>
    {deleting && <Confirm
      title={t('deleteRecords', { count: deleting.length })}
      description={deleting.length === 1
        ? t('deleteRecordPrompt', { name: `${deleting[0]!.type} ${deleting[0]!.name}` })
        : t('deleteRecordsPrompt', { count: deleting.length })}
      action={t('delete')}
      busy={busy}
      error={batch.error ?? removeOne.error}
      onClose={() => setDeleting(null)}
      onConfirm={() => deleting.length === 1
        ? removeOne.mutate(deleting[0]!.id)
        : batch.mutate({ action: 'delete', recordIds: deleting.map((record) => record.id) })}
    />}
    {importing && <ImportDialog zoneId={zoneId} canWrite={canWrite} onClose={() => setImporting(false)}
      onApplied={(message) => { setImporting(false); void afterWrite(message); }} />}
  </>;
}
