/**
 * D1 detail tabs: table browser, SQL console and Time Travel.
 */
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import {
  ArrowCounterClockwiseIcon, ArrowLeftIcon, ArrowRightIcon, ArrowsClockwiseIcon, ClockCounterClockwiseIcon, CodeIcon, EraserIcon,
  LockSimpleIcon, MagnifyingGlassIcon, PencilSimpleLineIcon, PlayIcon, TableIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DetailList, EmptyState, ListItem, Panel, PanelError, SearchField, Section, SkeletonBlock, SkeletonRows, Toolbar, TypedConfirm,
} from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { CodeField, ResultGrid, Truncate, fromLocalInput, toLocalInput, useCanWriteStorage } from '../../components/storage-ui';
import { Confirm, ErrorNotice, Select } from '../../components/ui';
import { CopyButton, JsonView, Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  D1_READ_ONLY_LEADS, storageApi, storageKeys, type D1Meta, type D1Statement, type D1Table,
} from '../../lib/api-storage';
import { notify } from '../../lib/toast';
import { Table } from '@cloudflare/kumo/components/table';
import { DataTable } from '../../components/data-table';

export function quoteIdent(name: string) {
  return '"' + name.replace(/"/g, '""') + '"';
}

/** Leading statement keyword after comments/whitespace (the server enforces the real guard). */
export function sqlLead(sql: string): string {
  const stripped = sql.replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)+/, '');
  return /^[A-Za-z]+/.exec(stripped)?.[0]?.toUpperCase() ?? '';
}

function MetaLine({ meta, rows, extra }: { meta: Partial<D1Meta>; rows?: number; extra?: string }) {
  const { t, i18n } = useTranslation();
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const parts = [
    rows != null ? t('sto_d1Rows', { count: rows, n: fmt(rows) }) : null,
    meta.duration != null ? t('sto_d1Duration', { ms: meta.duration.toFixed(2) }) : null,
    meta.rowsRead != null ? t('sto_d1RowsRead', { n: fmt(meta.rowsRead) }) : null,
    meta.rowsWritten != null ? t('sto_d1RowsWritten', { n: fmt(meta.rowsWritten) }) : null,
    meta.changes != null && meta.changes > 0 ? t('sto_d1Changes', { n: fmt(meta.changes) }) : null,
    meta.lastRowId != null && meta.changes ? t('sto_d1LastRowId', { id: meta.lastRowId }) : null,
    meta.servedByRegion ? t('sto_d1Region', { region: meta.servedByRegion }) : null,
    extra,
  ].filter(Boolean);
  return <span className="tabular-nums">{parts.join(' · ')}</span>;
}

// =======================================================================================
// Tables
// =======================================================================================

const PAGE_SIZES = [25, 50, 100, 200];

function TableRows({ accountId, databaseId, table, onQuery }: {
  accountId: string;
  databaseId: string;
  table: D1Table;
  onQuery: (sql: string) => void;
}) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  const [orderBy, setOrderBy] = useState('');
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc');
  const schema = useQuery({
    queryKey: storageKeys.d1(accountId, databaseId, 'schema', table.name),
    queryFn: ({ signal }) => storageApi.d1Schema(accountId, databaseId, table.name, signal),
  });
  const rows = useQuery({
    queryKey: storageKeys.d1(accountId, databaseId, 'rows', table.name, limit, offset, orderBy, direction),
    queryFn: ({ signal }) => storageApi.d1Rows(accountId, databaseId, table.name, { limit, offset, orderBy: orderBy || undefined, direction }, signal),
    placeholderData: (previous) => previous,
  });
  const data = rows.data;
  const columns = schema.data?.columns ?? [];
  const sql = `SELECT * FROM ${quoteIdent(table.name)}${orderBy ? ` ORDER BY ${quoteIdent(orderBy)} ${direction.toUpperCase()}` : ''} LIMIT ${limit} OFFSET ${offset};`;
  return <>
    <Toolbar end={<>
      <Button size="sm" variant="ghost" icon={CodeIcon} onClick={() => onQuery(sql)}>{t('sto_d1OpenInConsole')}</Button>
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')}
        loading={rows.isFetching} onClick={() => void rows.refetch()} />
    </>}>
      <Select size="sm" aria-label={t('sto_d1OrderBy')} className="w-44" value={orderBy}
        onChange={(value) => { setOrderBy(value); setOffset(0); }}
        options={[{ value: '', label: t('sto_d1NaturalOrder') }, ...columns.map((column) => ({ value: column.name, label: column.name }))]} />
      <Segmented label={t('sto_d1Direction')} value={direction} disabled={!orderBy}
        onChange={(value) => { setDirection(value); setOffset(0); }}
        options={[{ value: 'asc', label: t('sto_asc') }, { value: 'desc', label: t('sto_desc') }]} />
      <Select size="sm" aria-label={t('sto_pageSize')} className="w-28" value={String(limit)}
        onChange={(value) => { setLimit(Number(value)); setOffset(0); }}
        options={PAGE_SIZES.map((size) => ({ value: String(size), label: t('sto_perPage', { count: size }) }))} />
    </Toolbar>
    {rows.isPending ? <SkeletonRows rows={8} columns={5} />
      : rows.isError ? <PanelError error={rows.error} retry={() => void rows.refetch()} />
        : data && <ResultGrid label={table.name} columns={data.columns} rows={data.rows} offset={data.offset} maxHeight="32rem" />}
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-t border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">
      {data ? <MetaLine meta={data.meta} extra={data.rows.length ? t('sto_d1RowRange', { from: data.offset + 1, to: data.offset + data.rows.length }) : undefined} /> : <span />}
      <div className="flex gap-2">
        <Button size="sm" icon={ArrowLeftIcon} disabled={!offset || rows.isFetching} onClick={() => setOffset(Math.max(0, offset - limit))}>{t('sto_previous')}</Button>
        <Button size="sm" icon={ArrowRightIcon} disabled={!data?.hasMore || rows.isFetching} onClick={() => setOffset(offset + limit)}>{t('sto_next')}</Button>
      </div>
    </div>
  </>;
}

function TableSchema({ accountId, databaseId, table }: { accountId: string; databaseId: string; table: D1Table }) {
  const { t } = useTranslation();
  const schema = useQuery({
    queryKey: storageKeys.d1(accountId, databaseId, 'schema', table.name),
    queryFn: ({ signal }) => storageApi.d1Schema(accountId, databaseId, table.name, signal),
  });
  if (schema.isPending) return <SkeletonRows rows={6} columns={5} />;
  if (schema.isError) return <PanelError error={schema.error} retry={() => void schema.refetch()} />;
  const data = schema.data;
  const yes = <Badge variant="secondary">{t('yes')}</Badge>;
  return <div className="grid gap-6 p-4">
    <Section title={t('sto_d1Columns')}>
      <div className="overflow-hidden rounded-lg border border-kumo-hairline">
        <DataTable label={t('sto_d1Columns')} minWidth="36rem" columns={[
          { header: t('name') }, { header: t('sto_type'), width: '22%' }, { header: t('sto_d1PrimaryKey'), width: '7rem' },
          { header: t('sto_d1NotNull'), width: '7rem' }, { header: t('sto_d1Default'), width: '22%' },
        ]}>
          {data.columns.map((column) => <Table.Row key={column.name}>
            <Table.Cell><Truncate mono text={column.name} /></Table.Cell>
            <Table.Cell><Truncate mono text={column.type || '—'} className="text-kumo-subtle" /></Table.Cell>
            <Table.Cell>{column.primaryKey ? <Badge variant="info">PK{data.columns.filter((c) => c.primaryKey).length > 1 ? ` ${column.primaryKey}` : ''}</Badge> : null}</Table.Cell>
            <Table.Cell>{column.notNull ? yes : null}</Table.Cell>
            <Table.Cell>{column.defaultValue != null ? <Truncate mono text={column.defaultValue} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
          </Table.Row>)}
        </DataTable>
      </div>
    </Section>
    <Section title={t('sto_d1Indexes')}>
      {data.indexes.length ? <div className="overflow-hidden rounded-lg border border-kumo-hairline">
        <DataTable label={t('sto_d1Indexes')} minWidth="36rem" columns={[
          { header: t('name') }, { header: t('sto_d1Columns'), width: '30%' }, { header: t('sto_d1Unique'), width: '6.5rem' },
          { header: t('sto_d1Origin'), width: '9rem' },
        ]}>
          {data.indexes.map((index) => <Table.Row key={index.name}>
            <Table.Cell><Truncate mono text={index.name} /></Table.Cell>
            <Table.Cell><Truncate mono text={index.columns.join(', ') || '—'} /></Table.Cell>
            <Table.Cell>{index.unique ? yes : null}</Table.Cell>
            <Table.Cell className="text-kumo-subtle">{t('sto_d1Origin_' + (index.origin ?? 'c'), { defaultValue: index.origin ?? '—' })}{index.partial ? ` · ${t('sto_d1Partial')}` : ''}</Table.Cell>
          </Table.Row>)}
        </DataTable>
      </div> : <p className="text-sm text-kumo-subtle">{t('sto_d1NoIndexes')}</p>}
    </Section>
    {data.foreignKeys.length > 0 && <Section title={t('sto_d1ForeignKeys')}>
      <div className="overflow-hidden rounded-lg border border-kumo-hairline">
        <DataTable label={t('sto_d1ForeignKeys')} minWidth="36rem" columns={[
          { header: t('sto_d1FkColumn') }, { header: t('sto_d1FkReferences') }, { header: t('sto_d1FkOnUpdate'), width: '8rem' }, { header: t('sto_d1FkOnDelete'), width: '8rem' },
        ]}>
          {data.foreignKeys.map((fk, index) => <Table.Row key={index}>
            <Table.Cell><Truncate mono text={fk.from} /></Table.Cell>
            <Table.Cell><Truncate mono text={`${fk.table}(${fk.to ?? 'rowid'})`} /></Table.Cell>
            <Table.Cell className="text-xs">{fk.onUpdate ?? '—'}</Table.Cell>
            <Table.Cell className="text-xs">{fk.onDelete ?? '—'}</Table.Cell>
          </Table.Row>)}
        </DataTable>
      </div>
    </Section>}
    {data.sql && <Section title={t('sto_d1CreateStatement')} actions={<CopyButton text={data.sql} size="xs" />}>
      <JsonView value={data.sql} className="max-h-60 whitespace-pre-wrap" />
    </Section>}
  </div>;
}

export function D1TablesTab({ accountId, databaseId, selected, onSelect, onQuery }: {
  accountId: string;
  databaseId: string;
  selected: string | undefined;
  onSelect: (table: string) => void;
  onQuery: (sql: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [filter, setFilter] = useState('');
  const [view, setView] = useState<'rows' | 'schema'>('rows');
  const tables = useQuery({
    queryKey: storageKeys.d1(accountId, databaseId, 'tables'),
    queryFn: ({ signal }) => storageApi.d1Tables(accountId, databaseId, signal),
  });
  const counts = useQuery({
    queryKey: storageKeys.d1(accountId, databaseId, 'row-counts'),
    queryFn: ({ signal }) => storageApi.d1RowCounts(accountId, databaseId, signal),
    enabled: tables.isSuccess,
    retry: false,
    staleTime: 60_000,
  });
  const list = tables.data?.tables ?? [];
  const active = list.find((table) => table.name === selected) ?? list[0];
  const needle = filter.trim().toLowerCase();
  const visible = needle ? list.filter((table) => table.name.toLowerCase().includes(needle)) : list;
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);

  if (tables.isPending) return <div className="grid gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]"><SkeletonBlock className="h-72 rounded-xl" /><SkeletonBlock className="h-96 rounded-xl" /></div>;
  if (tables.isError) return <div className="panel"><PanelError error={tables.error} retry={() => void tables.refetch()} /></div>;
  if (!list.length) {
    return <div className="panel"><EmptyState icon={TableIcon} title={t('sto_d1NoTables')} description={t('sto_d1NoTablesHint')}
      action={<Button icon={CodeIcon} onClick={() => onQuery('CREATE TABLE example (\n  id INTEGER PRIMARY KEY,\n  name TEXT NOT NULL\n);')}>{t('sto_d1OpenConsole')}</Button>} /></div>;
  }
  return <div className="grid items-start gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]">
    <div className="panel overflow-clip">
      <div className="border-b border-kumo-hairline p-2.5">
        <SearchField className="w-full" value={filter} onChange={setFilter} placeholder={t('sto_d1SearchTables')} />
      </div>
      <div className="fh-list max-h-[32rem] overflow-y-auto">
        {visible.map((table) => <ListItem key={table.name} selected={table.name === active?.name} onSelect={() => onSelect(table.name)}
          title={table.name}
          meta={table.type === 'view' ? t('sto_d1View')
            : counts.data?.counts[table.name] != null ? t('sto_d1Rows', { count: counts.data.counts[table.name], n: fmt(counts.data.counts[table.name]!) })
              : counts.isPending ? <span className="fh-skeleton inline-block h-2.5 w-14" /> : '—'}
          trailing={table.type === 'view' && <Badge variant="info">{t('sto_d1View')}</Badge>} />)}
        {!visible.length && <p className="p-3 text-sm text-kumo-subtle">{t('noMatches')}</p>}
      </div>
    </div>
    {active && <Panel title={<span className="flex min-w-0 items-center gap-2"><TableIcon size={16} className="shrink-0 text-kumo-subtle" aria-hidden />
      <span className="truncate font-mono" title={active.name}>{active.name}</span></span>}
      actions={<Segmented label={t('sto_d1TableView')} value={view} onChange={setView}
        options={[{ value: 'rows', label: t('sto_d1Browse') }, { value: 'schema', label: t('sto_d1Schema') }]} />}>
      {view === 'rows'
        ? <TableRows key={active.name} accountId={accountId} databaseId={databaseId} table={active} onQuery={onQuery} />
        : <TableSchema key={active.name} accountId={accountId} databaseId={databaseId} table={active} />}
    </Panel>}
  </div>;
}

// =======================================================================================
// SQL console
// =======================================================================================

export interface HistoryEntry {
  sql: string;
  write: boolean;
  at: number;
  ok: boolean;
  summary: string;
}

interface ConsoleResult {
  write: boolean;
  statements: D1Statement[];
}

export function D1ConsoleTab({ accountId, databaseId, databaseName, sql, onSql, writeMode, onWriteMode, history, onHistory }: {
  accountId: string;
  databaseId: string;
  databaseName: string;
  sql: string;
  onSql: (sql: string) => void;
  writeMode: boolean;
  onWriteMode: (on: boolean) => void;
  history: HistoryEntry[];
  onHistory: (entry: HistoryEntry) => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const [confirmWrite, setConfirmWrite] = useState(false);
  const [statementIndex, setStatementIndex] = useState(0);
  const lead = sqlLead(sql);
  const readOnlyLead = (D1_READ_ONLY_LEADS as readonly string[]).includes(lead);
  const blocked = !writeMode && Boolean(sql.trim()) && !readOnlyLead;

  const run = useMutation({
    mutationFn: async (statement: string): Promise<ConsoleResult> => {
      if (writeMode) return { write: true, statements: (await storageApi.d1Execute(accountId, databaseId, { sql: statement })).statements };
      const result = await storageApi.d1Query(accountId, databaseId, { sql: statement });
      return {
        write: false,
        statements: [{
          columns: result.columns,
          rows: result.rows.map((row) => result.columns.map((column) => row[column])),
          rowCount: result.rowCount,
          truncated: result.truncated,
          meta: { ...result.meta, changes: null, lastRowId: null, changedDb: null, sizeAfter: null, servedByRegion: null },
        }],
      };
    },
    onSuccess: async (result, statement) => {
      setStatementIndex(Math.max(0, result.statements.length - 1));
      const last = result.statements.at(-1);
      onHistory({ sql: statement, write: result.write, at: Date.now(), ok: true, summary: last ? t('sto_d1Rows', { count: last.rowCount, n: last.rowCount }) : '' });
      if (result.write && result.statements.some((s) => s.meta.changedDb)) {
        notify.success(t('sto_d1WriteApplied'));
        await queryClient.invalidateQueries({ queryKey: storageKeys.d1(accountId, databaseId) });
        await queryClient.invalidateQueries({ queryKey: storageKeys.d1(accountId, 'list') });
      }
    },
    onError: (_, statement) => onHistory({ sql: statement, write: writeMode, at: Date.now(), ok: false, summary: t('sto_d1Failed') }),
  });

  function execute() {
    if (!sql.trim() || blocked || run.isPending) return;
    run.mutate(sql);
  }
  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      execute();
    }
  }
  const result = run.data;
  const statement = result?.statements[Math.min(statementIndex, (result?.statements.length ?? 1) - 1)];

  return <div className="grid min-w-0 gap-4">
    <Panel title={t('sto_d1Console')} description={t(writeMode ? 'sto_d1WriteModeHint' : 'sto_d1ReadModeHint')}
      actions={<Segmented label={t('sto_d1Mode')} value={writeMode ? 'write' : 'read'}
        onChange={(value) => { if (value === 'read') onWriteMode(false); else setConfirmWrite(true); }}
        disabled={!canWrite && !writeMode}
        options={[
          { value: 'read', label: <span className="flex items-center gap-1.5"><LockSimpleIcon size={13} aria-hidden />{t('sto_d1ReadOnly')}</span> },
          { value: 'write', label: <span className="flex items-center gap-1.5"><PencilSimpleLineIcon size={13} aria-hidden />{t('sto_d1WriteMode')}</span> },
        ]} />}>
      <div className="grid gap-3 p-4">
        <CodeField label={<span className="sr-only">{t('sto_d1Sql')}</span>} className="min-h-44" value={sql}
          maxLength={writeMode ? 100_000 : 10_000} onKeyDown={keys}
          placeholder={writeMode ? "UPDATE users SET name = 'Ada' WHERE id = 1;" : 'SELECT * FROM sqlite_master LIMIT 20;'}
          onChange={(event) => onSql(event.target.value)}
          error={blocked ? t('sto_d1NeedsWriteMode', { lead: lead || '?' }) : null}
          description={t('sto_d1ConsoleHint')} />
        <div className="flex flex-wrap items-center gap-2">
          {writeMode
            ? <Badge variant="warning">{t('sto_d1WriteBadge', { name: databaseName })}</Badge>
            : <span className="flex flex-wrap gap-1">{D1_READ_ONLY_LEADS.map((item) => <Badge key={item} variant={item === lead ? 'success' : 'outline'}>{item}</Badge>)}</span>}
          <div className="ml-auto flex gap-2">
            <Button variant="ghost" icon={EraserIcon} disabled={!sql} onClick={() => onSql('')}>{t('sto_clear')}</Button>
            <Button variant={writeMode ? 'destructive' : 'primary'} icon={PlayIcon} loading={run.isPending}
              disabled={!sql.trim() || blocked} onClick={execute}>{t('sto_d1Run')}</Button>
          </div>
        </div>
        <ErrorNotice error={run.error} />
      </div>
    </Panel>

    {(result || run.isPending) && <Panel title={t('sto_d1Results')}
      description={statement ? <MetaLine meta={statement.meta} rows={statement.rowCount} /> : <span className="fh-skeleton inline-block h-3 w-48" />}
      actions={result && result.statements.length > 1 && <Segmented label={t('sto_d1Statement')} value={String(statementIndex)}
        onChange={(value) => setStatementIndex(Number(value))}
        options={result.statements.map((_, index) => ({ value: String(index), label: `#${index + 1}` }))} />}>
      {run.isPending ? <SkeletonRows rows={6} columns={4} />
        : statement && <>
          {statement.truncated && <div className="px-4 pt-3"><Banner variant="alert" size="sm" description={t('sto_d1Truncated', { count: statement.rows.length })} /></div>}
          <ResultGrid label={t('sto_d1Results')} columns={statement.columns} rows={statement.rows} />
        </>}
    </Panel>}

    <Panel title={t('sto_d1History')} description={t('sto_d1HistoryHint')}>
      {history.length ? <ul className="max-h-64 divide-y divide-kumo-hairline overflow-y-auto">
        {history.map((entry) => <li key={entry.at}>
          <button type="button" className="grid w-full cursor-pointer grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 text-left hover:bg-kumo-tint"
            onClick={() => onSql(entry.sql)}>
            <Badge variant={entry.ok ? (entry.write ? 'warning' : 'secondary') : 'error'}>{entry.write ? t('sto_d1WriteShort') : t('sto_d1ReadShort')}</Badge>
            <Truncate mono text={entry.sql.replace(/\s+/g, ' ')} />
            <span className="text-xs whitespace-nowrap text-kumo-subtle tabular-nums">
              {entry.summary} · {new Date(entry.at).toLocaleTimeString()}
            </span>
          </button>
        </li>)}
      </ul> : <p className="px-4 py-3 text-sm text-kumo-subtle">{t('sto_d1NoHistory')}</p>}
    </Panel>

    {confirmWrite && <Confirm variant="destructive" title={t('sto_d1EnableWriteTitle')}
      description={t('sto_d1EnableWritePrompt', { name: databaseName })} action={t('sto_d1EnableWrite')} busy={false} error={null}
      onClose={() => setConfirmWrite(false)} onConfirm={() => { setConfirmWrite(false); onWriteMode(true); }} />}
  </div>;
}

// =======================================================================================
// Time Travel
// =======================================================================================

export function D1TimeTravelTab({ accountId, databaseId, databaseName }: { accountId: string; databaseId: string; databaseName: string }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const [lookupAt, setLookupAt] = useState(() => toLocalInput(new Date(Date.now() - 3600_000)));
  const [mode, setMode] = useState<'timestamp' | 'bookmark'>('timestamp');
  const [restoreAt, setRestoreAt] = useState(() => toLocalInput(new Date(Date.now() - 3600_000)));
  const [bookmark, setBookmark] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [restored, setRestored] = useState<{ bookmark: string | null; previousBookmark: string | null; message: string | null } | null>(null);

  const current = useQuery({
    queryKey: storageKeys.d1(accountId, databaseId, 'bookmark'),
    queryFn: ({ signal }) => storageApi.d1Bookmark(accountId, databaseId, undefined, signal),
  });
  const lookup = useMutation({
    mutationFn: (date: Date) => storageApi.d1Bookmark(accountId, databaseId, date.toISOString()),
  });
  const restoreDate = fromLocalInput(restoreAt);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the time value, not the Date object
  const target = useMemo(() => (mode === 'bookmark'
    ? (bookmark.trim() ? { bookmark: bookmark.trim() } : null)
    : (restoreDate ? { timestamp: restoreDate.toISOString() } : null)), [mode, bookmark, restoreDate?.getTime()]);
  const restore = useMutation({
    mutationFn: () => storageApi.d1Restore(accountId, databaseId, target!),
    onSuccess: async (result) => {
      setConfirming(false);
      setRestored(result);
      notify.success(t('sto_d1Restored'), databaseName);
      await queryClient.invalidateQueries({ queryKey: storageKeys.d1(accountId, databaseId) });
    },
  });
  const futureRestore = mode === 'timestamp' && restoreDate != null && restoreDate.getTime() > Date.now();

  return <div className="grid gap-4">
    <Panel title={t('sto_d1CurrentBookmark')} description={t('sto_d1TimeTravelHint')}
      actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')}
        loading={current.isFetching} onClick={() => void current.refetch()} />}>
      <div className="px-4 py-3">
        {current.isPending ? <SkeletonBlock className="h-8" />
          : current.isError ? <ErrorNotice error={current.error} retry={() => void current.refetch()} />
            : <div className="flex min-w-0 items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md bg-kumo-recessed px-2.5 py-1.5 text-xs" title={current.data.bookmark ?? ''}>{current.data.bookmark ?? '—'}</code>
              {current.data.bookmark && <CopyButton text={current.data.bookmark} size="sm" />}
            </div>}
      </div>
    </Panel>

    <Panel title={t('sto_d1FindBookmark')} description={t('sto_d1FindBookmarkHint')}>
      <form className="grid gap-3 p-4 sm:grid-cols-[minmax(0,18rem)_auto] sm:items-end"
        onSubmit={(event) => { event.preventDefault(); const date = fromLocalInput(lookupAt); if (date) lookup.mutate(date); }}>
        <Input label={t('sto_d1PointInTime')} type="datetime-local" value={lookupAt} max={toLocalInput(new Date())}
          onChange={(event) => setLookupAt(event.target.value)} />
        <Button type="submit" icon={MagnifyingGlassIcon} loading={lookup.isPending}>{t('sto_d1LookUp')}</Button>
        <div className="min-h-9 sm:col-span-2">
          {lookup.error ? <ErrorNotice error={lookup.error} />
            : lookup.data?.bookmark && <div className="flex min-w-0 items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md bg-kumo-recessed px-2.5 py-1.5 text-xs" title={lookup.data.bookmark}>{lookup.data.bookmark}</code>
              <CopyButton text={lookup.data.bookmark} size="sm" />
              {canWrite && <Button size="sm" icon={ArrowCounterClockwiseIcon}
                onClick={() => { setMode('bookmark'); setBookmark(lookup.data!.bookmark!); }}>{t('sto_d1UseForRestore')}</Button>}
            </div>}
        </div>
      </form>
    </Panel>

    {canWrite && <Panel title={t('sto_d1Restore')} description={t('sto_d1RestoreHint')}>
      <div className="grid gap-4 p-4">
        <Segmented label={t('sto_d1RestoreTarget')} value={mode} onChange={setMode}
          options={[{ value: 'timestamp', label: t('sto_d1ByTimestamp') }, { value: 'bookmark', label: t('sto_d1ByBookmark') }]} />
        <div className="min-h-[4.75rem] max-w-xl">
          {mode === 'timestamp'
            ? <Input label={t('sto_d1PointInTime')} type="datetime-local" value={restoreAt} max={toLocalInput(new Date())}
              error={futureRestore ? t('sto_d1FutureRestore') : undefined} description={t('sto_localTime')}
              onChange={(event) => setRestoreAt(event.target.value)} />
            : <Input label={t('sto_d1Bookmark')} value={bookmark} spellCheck={false} className="font-mono"
              placeholder="00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683" description={t('sto_d1BookmarkHint')}
              onChange={(event) => setBookmark(event.target.value)} />}
        </div>
        <div><Button variant="destructive" icon={ClockCounterClockwiseIcon} disabled={!target || futureRestore}
          onClick={() => { restore.reset(); setConfirming(true); }}>{t('sto_d1RestoreAction')}</Button></div>
        {restored && <Banner size="sm" description={<div className="grid gap-1">
          <span>{restored.message ?? t('sto_d1Restored')}</span>
          <DetailList items={[
            [t('sto_d1NewBookmark'), <code className="text-xs break-all">{restored.bookmark ?? '—'}</code>],
            [t('sto_d1PreviousBookmark'), <span className="flex items-center gap-2"><code className="text-xs break-all">{restored.previousBookmark ?? '—'}</code>
              {restored.previousBookmark && <Button size="xs" icon={ArrowCounterClockwiseIcon}
                onClick={() => { setMode('bookmark'); setBookmark(restored.previousBookmark!); }}>{t('sto_d1Undo')}</Button>}</span>],
          ]} />
        </div>} />}
      </div>
    </Panel>}

    {confirming && target && <TypedConfirm title={t('sto_d1RestoreTitle')} name={databaseName} action={t('sto_d1RestoreAction')}
      description={<div className="grid gap-2">
        <p>{t('sto_d1RestorePrompt', { name: databaseName })}</p>
        <code className="rounded-md bg-kumo-recessed px-2 py-1 text-xs break-all">
          {'bookmark' in target ? target.bookmark : <IsoDate value={target.timestamp} />}
        </code>
      </div>}
      busy={restore.isPending} error={restore.error} onClose={() => setConfirming(false)} onConfirm={() => restore.mutate()} />}
  </div>;
}


