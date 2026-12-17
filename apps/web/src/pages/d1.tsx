/**
 * D1 console: databases (create / delete / read replication), table browser, SQL console with an explicit write
 * mode, Time Travel, and import / export.
 */
import { FORMATS, type D1CreateInput } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  CalendarBlankIcon, CodeIcon, DatabaseIcon, GlobeHemisphereWestIcon, HardDrivesIcon, PlusIcon, TableIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DetailList, EmptyState, ListItem, Panel, PanelError, RowActions, SearchField, SkeletonBlock, SplitView, Stat, TypedConfirm,
} from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { Bytes, Num, useCanWriteStorage, useJurisdictionLabel, useLocationLabel } from '../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, JsonView, SettingRow, formatBytes } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import {
  D1_JURISDICTIONS, D1_LOCATION_HINTS, storageApi, storageKeys, type D1Database,
} from '../lib/api-storage';
import { notify } from '../lib/toast';
import { D1ConsoleTab, D1TablesTab, D1TimeTravelTab, type HistoryEntry } from './storage/d1-tools';
import { D1TransferTab } from './storage/d1-transfer';

const route = getRouteApi('/_app/d1');
const VIEWS = ['overview', 'tables', 'console', 'time-travel', 'transfer', 'settings'] as const;
type D1View = (typeof VIEWS)[number];
const HISTORY_LIMIT = 20;

// =======================================================================================
// Create
// =======================================================================================

function CreateDatabaseDialog({ accountId, onClose, onCreated }: {
  accountId: string;
  onClose: () => void;
  onCreated: (database: { uuid: string; name: string }) => void;
}) {
  const { t } = useTranslation();
  const locationLabel = useLocationLabel();
  const jurisdictionLabel = useJurisdictionLabel();
  const [name, setName] = useState('');
  const [hint, setHint] = useState('');
  const [jurisdiction, setJurisdiction] = useState('');
  const [touched, setTouched] = useState(false);
  const nameError = !name ? t('sto_required') : !FORMATS.d1Name.test(name) ? t('sto_d1NameInvalid') : null;
  const create = useMutation({
    mutationFn: () => storageApi.d1Create(accountId, {
      name,
      primaryLocationHint: !jurisdiction && hint ? hint as D1CreateInput['primaryLocationHint'] : undefined,
      jurisdiction: (jurisdiction || undefined) as D1CreateInput['jurisdiction'],
    }),
    onSuccess: async ({ database }) => {
      notify.success(t('sto_d1Created'), database.name);
      await queryClient.invalidateQueries({ queryKey: storageKeys.d1(accountId, 'list') });
      onCreated(database);
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!nameError) create.mutate();
  }
  return <Modal title={t('sto_d1CreateDatabase')} description={t('sto_d1CreateHint')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('name')} value={name} autoFocus autoComplete="off" spellCheck={false} maxLength={64} placeholder="production-db"
        onChange={(event) => setName(event.target.value.trim())} error={touched ? nameError ?? undefined : undefined}
        description={t('sto_d1NameHint')} />
      <Select label={t('sto_jurisdiction')} value={jurisdiction} onChange={setJurisdiction}
        description={t('sto_d1JurisdictionHint')}
        options={[{ value: '', label: t('sto_jur_none') }, ...D1_JURISDICTIONS.map((value) => ({ value, label: jurisdictionLabel(value) }))]} />
      <Select label={t('sto_locationHint')} value={jurisdiction ? '' : hint} onChange={setHint} disabled={Boolean(jurisdiction)}
        description={t(jurisdiction ? 'sto_d1HintOverridden' : 'sto_d1LocationHintHint')}
        options={[{ value: '', label: t('sto_loc_auto') }, ...D1_LOCATION_HINTS.map((value) => ({ value, label: locationLabel(value) }))]} />
      <ErrorNotice error={create.error} />
      <FormActions submit={t('sto_create')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Detail tabs
// =======================================================================================

function OverviewTab({ accountId, database }: { accountId: string; database: D1Database }) {
  const { t } = useTranslation();
  const jurisdictionLabel = useJurisdictionLabel();
  const detail = useQuery({
    queryKey: storageKeys.d1(accountId, database.uuid, 'detail'),
    queryFn: ({ signal }) => storageApi.d1Database(accountId, database.uuid, signal),
  });
  const counts = useQuery({
    queryKey: storageKeys.d1(accountId, database.uuid, 'row-counts'),
    queryFn: ({ signal }) => storageApi.d1RowCounts(accountId, database.uuid, signal),
    retry: false,
    staleTime: 60_000,
  });
  const data = detail.data?.database;
  const size = data?.fileSize ?? database.fileSize;
  const tables = data?.numTables ?? database.numTables;
  const totalRows = counts.data ? Object.values(counts.data.counts).reduce((sum, n) => sum + n, 0) : null;
  const binding = `[[d1_databases]]\nbinding = "DB"\ndatabase_name = "${database.name}"\ndatabase_id = "${database.uuid}"`;
  return <div className="grid gap-4">
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Stat label={t('sto_size')} icon={HardDrivesIcon} value={<Bytes value={size} />} />
      <Stat label={t('sto_d1Tables')} icon={TableIcon} value={<Num value={tables} />}
        hint={counts.isPending ? <span className="fh-skeleton inline-block h-3 w-24" /> : totalRows != null ? t('sto_d1TotalRows', { count: totalRows, n: totalRows.toLocaleString() }) : '—'} />
      <Stat label={t('sto_d1PrimaryRegion')} icon={GlobeHemisphereWestIcon}
        value={counts.isPending ? <span className="fh-skeleton inline-block h-6 w-16" /> : counts.data?.servedByRegion ?? '—'}
        hint={t('sto_d1RegionHint')} />
      <Stat label={t('sto_created')} icon={CalendarBlankIcon} value={<span className="text-base"><IsoDate value={data?.createdAt ?? database.createdAt} /></span>} />
    </div>
    <Panel title={t('sto_details')}>
      {detail.isError ? <PanelError error={detail.error} retry={() => void detail.refetch()} /> : <div className="px-4 py-3">
        <DetailList items={[
          [t('sto_d1DatabaseId'), <span className="flex min-w-0 items-center gap-1.5"><code className="truncate text-xs">{database.uuid}</code><CopyButton text={database.uuid} size="xs" /></span>],
          [t('name'), database.name],
          [t('sto_d1Version'), data ? data.version ?? '—' : <span className="fh-skeleton inline-block h-3 w-20" />],
          [t('sto_jurisdiction'), data ? (data.jurisdiction ? jurisdictionLabel(data.jurisdiction) : t('sto_jur_none')) : <span className="fh-skeleton inline-block h-3 w-20" />],
          [t('sto_d1ReadReplication'), data ? t(data.readReplicationMode === 'auto' ? 'sto_enabled' : 'sto_disabled') : <span className="fh-skeleton inline-block h-3 w-20" />],
        ]} />
      </div>}
    </Panel>
    <Panel title={t('sto_d1Binding')} description={t('sto_d1BindingHint')} actions={<CopyButton text={binding} size="sm" />}>
      <div className="p-4"><JsonView value={binding} className="whitespace-pre" /></div>
    </Panel>
  </div>;
}

function SettingsTab({ accountId, database, onDelete }: { accountId: string; database: D1Database; onDelete: () => void }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const detail = useQuery({
    queryKey: storageKeys.d1(accountId, database.uuid, 'detail'),
    queryFn: ({ signal }) => storageApi.d1Database(accountId, database.uuid, signal),
  });
  const update = useMutation({
    mutationFn: (enabled: boolean) => storageApi.d1Update(accountId, database.uuid, { readReplicationMode: enabled ? 'auto' : 'disabled' }),
    onSuccess: (result) => {
      queryClient.setQueryData(storageKeys.d1(accountId, database.uuid, 'detail'), result);
      notify.success(t(result.database.readReplicationMode === 'auto' ? 'sto_d1ReplicationOn' : 'sto_d1ReplicationOff'), database.name);
    },
    onError: (error) => notify.error(t('sto_d1ReplicationFailed'), error instanceof Error ? error.message : undefined),
  });
  const mode = update.isPending ? (update.variables ? 'auto' : 'disabled') : detail.data?.database.readReplicationMode;
  return <div className="grid gap-4">
    <Panel title={t('sto_settings')}>
      {detail.isError ? <PanelError error={detail.error} retry={() => void detail.refetch()} />
        : <SettingRow label={t('sto_d1ReadReplication')} description={t('sto_d1ReadReplicationHint')}>
          {detail.isPending ? <SkeletonBlock className="h-5 w-9 rounded-full" />
            : <Switch aria-label={t('sto_d1ReadReplication')} checked={mode === 'auto'} disabled={!canWrite || update.isPending}
              onCheckedChange={(checked) => update.mutate(checked)} />}
        </SettingRow>}
    </Panel>
    {canWrite && <Panel title={t('sto_dangerZone')}>
      <SettingRow label={t('sto_d1DeleteDatabase')} description={t('sto_d1DeleteHint')}>
        <Button variant="destructive" icon={TrashIcon} onClick={onDelete}>{t('sto_d1DeleteDatabase')}</Button>
      </SettingRow>
    </Panel>}
  </div>;
}

function DatabaseDetail({ accountId, database, view, table, onView, onTable, onDelete, history, onHistory }: {
  accountId: string;
  database: D1Database;
  view: D1View;
  table: string | undefined;
  onView: (view: D1View) => void;
  onTable: (table: string) => void;
  onDelete: () => void;
  history: HistoryEntry[];
  onHistory: (entry: HistoryEntry) => void;
}) {
  const { t, i18n } = useTranslation();
  const canWrite = useCanWriteStorage();
  const jurisdictionLabel = useJurisdictionLabel();
  const [sql, setSql] = useState('');
  const [writeMode, setWriteMode] = useState(false);
  const openInConsole = (statement: string) => {
    setSql(statement);
    onView('console');
  };
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><DatabaseIcon size={16} className="shrink-0 text-kumo-subtle" aria-hidden />
      <span className="truncate" title={database.name}>{database.name}</span>
      {database.jurisdiction && <Badge variant="outline">{jurisdictionLabel(database.jurisdiction)}</Badge>}</span>}
      description={<span className="flex min-w-0 items-center gap-1.5 tabular-nums">
        <code className="truncate text-xs">{database.uuid}</code>
        <span className="shrink-0">· {database.fileSize != null ? formatBytes(database.fileSize, i18n.resolvedLanguage) : '—'}</span>
      </span>}
      actions={<>
        <CopyButton text={database.uuid} size="sm" label={t('sto_copyId')} />
        <RowActions actions={[
          { label: t('sto_d1OpenConsole'), icon: CodeIcon, onSelect: () => onView('console') },
          canWrite && { label: t('sto_d1DeleteDatabase'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
        ]} />
      </>}>
      <div className="px-3">
        <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as D1View)} tabs={[
          { value: 'overview', label: t('sto_overview') },
          { value: 'tables', label: t('sto_d1Tables') },
          { value: 'console', label: t('sto_d1Console') },
          { value: 'time-travel', label: t('sto_d1TimeTravel') },
          { value: 'transfer', label: t('d1x_tab') },
          { value: 'settings', label: t('sto_settings') },
        ]} />
      </div>
    </Panel>
    {view === 'overview' && <OverviewTab accountId={accountId} database={database} />}
    {view === 'tables' && <D1TablesTab accountId={accountId} databaseId={database.uuid} selected={table} onSelect={onTable} onQuery={openInConsole} />}
    {view === 'console' && <D1ConsoleTab accountId={accountId} databaseId={database.uuid} databaseName={database.name}
      sql={sql} onSql={setSql} writeMode={writeMode} onWriteMode={setWriteMode} history={history} onHistory={onHistory} />}
    {view === 'time-travel' && <D1TimeTravelTab accountId={accountId} databaseId={database.uuid} databaseName={database.name} />}
    {view === 'transfer' && <D1TransferTab accountId={accountId} databaseId={database.uuid} databaseName={database.name} />}
    {view === 'settings' && <SettingsTab accountId={accountId} database={database} onDelete={onDelete} />}
  </>;
}

// =======================================================================================
// Console (list + detail)
// =======================================================================================

function D1Console({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const search = route.useSearch();
  const canWrite = useCanWriteStorage();
  const [filter, setFilter] = useState('');
  const [deleting, setDeleting] = useState<D1Database | null>(null);
  const [histories, setHistories] = useState<Record<string, HistoryEntry[]>>({});

  const databases = useQuery({
    queryKey: storageKeys.d1(accountId, 'list'),
    queryFn: ({ signal }) => storageApi.d1Databases(accountId, signal),
  });
  const list = useMemo(() => [...(databases.data?.databases ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [databases.data]);
  const selected = list.find((item) => item.uuid === search.item) ?? list[0];
  const needle = filter.trim().toLowerCase();
  const visible = needle ? list.filter((item) => item.name.toLowerCase().includes(needle) || item.uuid.includes(needle)) : list;
  const view: D1View = (VIEWS as readonly string[]).includes(search.view ?? '') ? search.view as D1View : 'overview';

  const select = (uuid: string | undefined) => void navigate({ to: '/d1', search: (prev) => ({ account: prev.account, item: uuid }) });
  const setView = (next: D1View) => void navigate({
    to: '/d1', search: (prev) => ({ ...prev, item: selected?.uuid, view: next === 'overview' ? undefined : next }),
  });
  const setTable = (name: string) => void navigate({ to: '/d1', search: (prev) => ({ ...prev, item: selected?.uuid, q: name }), replace: true });

  const remove = useMutation({
    mutationFn: (database: D1Database) => storageApi.d1Delete(accountId, database.uuid),
    onSuccess: async (_, database) => {
      setDeleting(null);
      notify.success(t('sto_d1Deleted'), database.name);
      select(undefined);
      await queryClient.invalidateQueries({ queryKey: storageKeys.d1(accountId, 'list') });
    },
  });

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('sto_d1CreateDatabase')}</Button>;
  const fmtBytes = (n: number | null) => (n == null ? '—' : formatBytes(n, i18n.resolvedLanguage));

  return <>
    {databases.isPending ? <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-28 rounded-xl" /><SkeletonBlock className="h-96 rounded-xl" /></SplitView>
      : databases.isError ? <ErrorNotice error={databases.error} retry={() => void databases.refetch()} />
        : !list.length ? <div className="panel"><EmptyState primary icon={DatabaseIcon} title={t('sto_d1NoDatabases')} description={t('sto_d1NoDatabasesHint')} action={createButton} /></div>
          : <SplitView list={<div className="panel overflow-clip">
            <div className="border-b border-kumo-hairline p-2.5">
              <SearchField className="w-full" value={filter} onChange={setFilter} placeholder={t('sto_d1SearchDatabases')} />
            </div>
            <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
              {visible.map((item) => <ListItem key={item.uuid} selected={item.uuid === selected?.uuid} onSelect={() => select(item.uuid)}
                title={item.name}
                meta={<span className="tabular-nums">{fmtBytes(item.fileSize)} · {t('sto_d1TableCount', { count: item.numTables ?? 0 })}</span>}
                trailing={item.jurisdiction && <Badge variant="outline">{item.jurisdiction.toUpperCase()}</Badge>} />)}
              {!visible.length && <p className="p-3 text-sm text-kumo-subtle">{t('noMatches')}</p>}
            </div>
            <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('sto_d1DatabaseCount', { count: list.length })}</div>
          </div>}>
            {selected && <DatabaseDetail key={selected.uuid} accountId={accountId} database={selected} view={view}
              table={selected.uuid === search.item || !search.item ? search.q : undefined}
              onView={setView} onTable={setTable} onDelete={() => { remove.reset(); setDeleting(selected); }}
              history={histories[selected.uuid] ?? []}
              onHistory={(entry) => setHistories((prev) => ({
                ...prev, [selected.uuid]: [entry, ...(prev[selected.uuid] ?? []).filter((item) => item.sql !== entry.sql)].slice(0, HISTORY_LIMIT),
              }))} />}
          </SplitView>}
    {creating && <CreateDatabaseDialog accountId={accountId} onClose={() => onCreating(false)}
      onCreated={(database) => { onCreating(false); select(database.uuid); }} />}
    {deleting && <TypedConfirm title={t('sto_d1DeleteDatabase')} name={deleting.name} action={t('sto_d1DeleteDatabase')}
      description={t('sto_d1DeletePrompt', { name: deleting.name })}
      busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
  </>;
}

export function D1Page() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_d1')} description={t('d1PageDescription')} account={search.account} needs={['platform:write']}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('sto_d1CreateDatabase')}</Button>}>
    {(accountId) => <D1Console accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
