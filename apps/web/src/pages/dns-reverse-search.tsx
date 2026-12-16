import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowRightIcon, ArrowsClockwiseIcon, CaretRightIcon, ListMagnifyingGlassIcon, MagnifyingGlassIcon, SwapIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ClampedCode, EmptyState, PageHeader, PanelError, SkeletonRows, Stat } from '../components/layout';
import { DateValue, ErrorNotice } from '../components/ui';
import { JobStatusBadge, Panel, Segmented } from '../components/workbench-ui';
import {
  accountsQuery, dnsApi, queryClient, snapshotsApi, type BulkReplaceExecution, type BulkReplacePreview, type DnsIndexCoverage,
  type MatchMode, type ReverseSearchResult,
} from '../lib/api';
import { useCommands } from '../lib/commands';
import { hotkey } from '../lib/hotkeys';
import { describeError } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { notifyWithUndo } from '../lib/undo';
import { usePrincipal } from './auth';
import { DataTable, VirtualRows, tableColumns } from '../components/data-table';
import { sortRows, useUrlSort } from '../lib/table-sort';
import { can } from '../lib/permissions';
import { ReadOnlyHint } from '../components/access';

const route = getRouteApi('/_app/dns/reverse-search');
const SEARCH_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS', 'SRV', 'CAA'];
const key = (zoneId: string, recordId: string) => zoneId + '|' + recordId;
/** Shown on the empty page: one click runs a typical search. Documentation ranges, never real data. */
const EXAMPLES = ['203.0.113.10', 'v=spf1', 'cdn.'];

type BulkInput = { find: string; replace: string; mode: MatchMode; types?: string[]; zoneIds: string[] };
/** A dry-run result pinned to the exact input and selection it was computed for. */
type PinnedPreview = { data: BulkReplacePreview; input: BulkInput; selection: string[]; signature: string };

export function DnsReverseSearchPage() {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const user = usePrincipal();
  const canExecute = can(user, 'bulk:execute') && can(user, 'dns:write');
  const navigate = useNavigate();
  const search = route.useSearch();
  const [input, setInput] = useState(search.q ?? '');
  const [mode, setMode] = useState<MatchMode>(search.mode ?? 'contains');
  const [types, setTypes] = useState<string[]>([]);
  const [replace, setReplace] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pinned, setPinned] = useState<PinnedPreview | null>(null);
  const previewRequest = useRef(0);
  const [result, setResult] = useState<BulkReplaceExecution | null>(null);
  // Rarely needed: the type filter stays folded away until it is used.
  const [showTypes, setShowTypes] = useState(false);
  const accounts = useQuery(accountsQuery);
  const accountName = (id: string) => accounts.data?.accounts.find((account) => account.cfAccountId === id)?.name ?? id;
  const q = search.q?.trim() ?? '';
  useEffect(() => {
    setInput(search.q ?? '');
    if (search.mode) setMode(search.mode);
  }, [search.q, search.mode]);
  const searchParams = { q, mode: search.mode ?? 'contains', types: types.length ? types : undefined, limit: 1000 };
  const resultsKey = ['dns', 'reverse', q, search.mode ?? 'contains', types.join(',')];
  const results = useQuery({
    queryKey: resultsKey,
    queryFn: ({ signal }) => dnsApi.reverseSearch(searchParams, signal),
    enabled: q.length > 0,
    // Zones still syncing into the index: poll until they are in, so the results complete themselves.
    refetchInterval: (query) => (query.state.data?.coverage.syncing ? 2_000 : false),
  });
  const resync = useMutation({
    mutationFn: () => dnsApi.reverseSearch({ ...searchParams, refresh: true }),
    onSuccess: (data) => queryClient.setQueryData<ReverseSearchResult>(resultsKey, data),
    onError: (error) => notify.error(t('ux_indexRefreshFailed'), describeError(error)),
  });
  useCommands([
    q.length > 0 && { id: 'dns.reverse.resync', title: t('ux_indexRefresh'), icon: ArrowsClockwiseIcon, shortcut: 'r',
      keywords: 'refresh reload sync resync 刷新 同步', run: () => resync.mutate() },
  ]);
  const selection = [...selected].sort();
  const bulkInput = (): BulkInput => ({
    find: q, replace: replace.trim(), mode: search.mode ?? 'contains',
    types: types.length ? [...types].sort() : undefined,
    zoneIds: [...new Set(selection.map((item) => item.split('|')[0]!))],
  });
  const signature = JSON.stringify({ input: bulkInput(), selection });
  // A preview is only shown (and executable) while the inputs still match what it was computed for.
  const preview = pinned && pinned.signature === signature ? pinned : null;
  const dryRun = useMutation({
    mutationFn: async () => {
      const id = ++previewRequest.current;
      const input = bulkInput();
      const pinnedSelection = selection;
      const data = await dnsApi.bulkReplacePreview(input);
      return { id, preview: { data, input, selection: pinnedSelection, signature: JSON.stringify({ input, selection: pinnedSelection }) } };
    },
    onMutate: () => { setResult(null); setPinned(null); },
    onSuccess: ({ id, preview: next }) => {
      // Ignore responses that were overtaken by a newer dry-run.
      if (id === previewRequest.current) setPinned(next);
    },
  });
  const execute = useMutation({
    mutationFn: (target: PinnedPreview) => {
      const keys = new Set(target.selection);
      return dnsApi.bulkReplaceExecute({
        ...target.input,
        selection: target.data.changes.filter((change) => change.writable && keys.has(key(change.cfZoneId, change.recordId)))
          .map((change) => ({ zoneId: change.cfZoneId, recordId: change.recordId })),
      });
    },
    onSuccess: (data) => {
      setResult(data);
      setPinned(null);
      setSelected(new Set());
      setReplace('');
      // Every zone was snapshotted before the write, so the whole replace can be taken back in one click.
      const snapshots = [...new Set(data.items.filter((item) => item.status === 'ok' && item.snapshotId).map((item) => item.snapshotId!))];
      if (data.report.ok > 0) {
        const message = t('ux_replaceDone', { count: data.report.ok });
        if (snapshots.length) notifyWithUndo(message, () => rollback.mutate(snapshots));
        else notify.success(message);
      }
      return queryClient.invalidateQueries({ queryKey: ['dns', 'reverse'] });
    },
  });
  const rollback = useMutation({
    mutationFn: (snapshots: string[]) => Promise.all(snapshots.map((id) => snapshotsApi.rollback(id))),
    onSuccess: () => {
      setResult(null);
      notify.info(t('ux_replaceUndone'));
    },
    onError: (error) => notify.error(t('ux_changeReverted'), describeError(error)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['dns', 'reverse'] }),
  });

  function run(value: string, nextMode: MatchMode = mode) {
    setSelected(new Set());
    setPinned(null);
    setResult(null);
    void navigate({ to: '/dns/reverse-search', search: { q: value.trim() || undefined, mode: nextMode }, replace: true });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    run(input);
  }

  const rows = results.data?.results ?? [];
  const sorted = sortRows(rows, sort, {
    account: (row) => accountName(row.cfAccountId),
    zone: (row) => row.zoneName,
    type: (row) => row.record.type,
    name: (row) => row.record.name,
    content: (row) => row.record.content,
    proxied: (row) => Number(Boolean(row.record.proxied)),
  }, i18n.resolvedLanguage);
  const allSelected = rows.length > 0 && rows.every((row) => selected.has(key(row.cfZoneId, row.record.id)));
  const previewKeys = new Set(preview?.selection ?? []);
  const previewSelected = (preview?.data.changes ?? []).filter((change) => previewKeys.has(key(change.cfZoneId, change.recordId)));
  const executable = previewSelected.filter((change) => change.writable);

  const selecting = selected.size > 0;

  return <>
    <PageHeader title={t('reverseSearch')} description={t('reverseSearchDescription')} meta={<ReadOnlyHint needs={['bulk:execute', 'dns:write']} />} />
    <Panel>
      <form className="grid gap-2 p-3 sm:p-4" onSubmit={submit}>
        {/* One row, one height: field, match mode and submit are all default-size controls. */}
        <div className="flex flex-wrap items-center gap-2">
          <Input type="search" aria-label={t('searchValue')} className="min-w-56 flex-1" value={input} required maxLength={255} autoFocus={!q}
            placeholder="203.0.113.10 · old.example.net · v=spf1" onChange={(event) => setInput(event.target.value)} />
          <Segmented size="base" label={t('matchMode')} value={mode} onChange={setMode}
            options={[{ value: 'contains', label: t('match_contains') }, { value: 'exact', label: t('match_exact') }]} />
          <Button type="submit" variant="primary" icon={MagnifyingGlassIcon} loading={results.isFetching}>{t('search')}</Button>
        </div>
        <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2">
          <button type="button" className="fh-disclosure -ml-2" aria-expanded={showTypes || types.length > 0}
            onClick={() => setShowTypes(!showTypes)} disabled={types.length > 0}>
            <CaretRightIcon size={12} aria-hidden />
            {t('recordTypes')}
            <span className="text-kumo-subtle">· {types.length ? types.join(', ') : t('ux_recordTypesAll')}</span>
          </button>
          {(showTypes || types.length > 0) && SEARCH_TYPES.map((type) => <Checkbox key={type} label={type} checked={types.includes(type)}
            onCheckedChange={(checked) => setTypes(checked ? [...types, type] : types.filter((item) => item !== type))} />)}
          {types.length > 0 && <button type="button" className="text-xs text-kumo-link hover:underline"
            onClick={() => { setTypes([]); setShowTypes(false); }}>{t('ux_clearFilters')}</button>}
          {results.data && <IndexCoverage coverage={results.data.coverage} resyncing={resync.isPending} onResync={() => resync.mutate()} />}
        </div>
      </form>
    </Panel>
    {!q && <section className="panel">
      <EmptyState icon={ListMagnifyingGlassIcon} title={t('ux_reverseEmptyTitle')} description={t('ux_reverseEmptyHint')}
        action={EXAMPLES.map((example) => <button key={example} type="button" className="fh-chip font-mono" onClick={() => run(example, 'contains')}>{example}</button>)} />
    </section>}
    {q && (results.isPending ? <section className="panel overflow-clip"><SkeletonRows rows={6} columns={6} /></section>
      : results.isError ? <section className="panel"><PanelError error={results.error} retry={() => void results.refetch()} /></section>
        : !rows.length ? <section className="panel">
          <EmptyState icon={MagnifyingGlassIcon} title={t('ux_reverseNoMatchTitle', { query: q })} description={noMatchHint(t, results.data.coverage)}
            action={<>
              {(search.mode ?? 'contains') === 'exact' && <Button variant="primary" onClick={() => { setMode('contains'); run(q, 'contains'); }}>{t('ux_tryContains')}</Button>}
              {types.length > 0 && <Button onClick={() => { setTypes([]); setShowTypes(false); }}>{t('ux_clearFilters')}</Button>}
            </>} />
        </section> : <>
          <div className="grid grid-cols-3 gap-3">
            {([['matches', results.data.total], ['zones', results.data.zones.length], ['accounts', results.data.accounts.length]] as const).map(([label, value]) =>
              <Stat key={label} label={t(label)} value={value.toLocaleString()} />)}
          </div>
          <Panel title={t('searchResults')}>
            {/*
              Constant-height bar: a hint until something is selected, then the replace controls. Selecting
              rows therefore reveals the next step without moving the table.
            */}
            <div className={'fh-toolbar' + (selecting ? ' bg-kumo-info-tint' : '')} role="toolbar" aria-label={t('bulkReplace')}>
              {selecting ? <>
                <span className="text-sm font-medium tabular-nums">{t('selectedCount', { count: selected.size })}</span>
                <SwapIcon size={15} aria-hidden className="text-kumo-subtle" />
                <Input size="sm" aria-label={t('replacementValue')} placeholder={t('ux_replaceWith', { value: q })} className="w-full sm:w-72"
                  value={replace} maxLength={4096} onChange={(event) => setReplace(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter' && replace.trim()) { event.preventDefault(); dryRun.mutate(); } }} />
                <Button size="sm" variant="primary" disabled={!replace.trim()} loading={dryRun.isPending}
                  data-tip={replace.trim() ? undefined : t('ux_replaceNeedsValue')} onClick={() => dryRun.mutate()}>{t('dryRunDiff')}</Button>
                <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSelected(new Set())}>{t('clearSelection')}</Button>
              </> : <span className="flex h-8 items-center gap-2 text-sm text-kumo-subtle">
                <SwapIcon size={15} aria-hidden />{t('ux_replaceHint')}
              </span>}
            </div>
            <DataTable label={t('searchResults')} minWidth="60rem" sort={sort} onSort={toggleSort} columns={[
              { width: '2.75rem', header: <Checkbox aria-label={t('selectAll')} checked={allSelected} indeterminate={selected.size > 0 && !allSelected}
                onCheckedChange={(checked) => setSelected(checked ? new Set(rows.map((row) => key(row.cfZoneId, row.record.id))) : new Set())} /> },
              { header: t('account'), width: '14%', sortKey: 'account' },
              { header: t('zone'), width: '16%', sortKey: 'zone' },
              { header: t('recordType'), width: '6rem', sortKey: 'type' },
              { header: t('recordName'), width: '22%', sortKey: 'name' },
              { header: t('recordContent'), sortKey: 'content' },
              { header: t('proxied'), width: '6rem', sortKey: 'proxied' },
            ]}>
              <VirtualRows items={sorted} colSpan={7} estimate={52} row={(row) => {
                const id = key(row.cfZoneId, row.record.id);
                return <Table.Row key={id} data-selected={selected.has(id) || undefined}>
                  <Table.Cell><Checkbox aria-label={t('selectRecord', { name: row.record.name })} checked={selected.has(id)}
                    onCheckedChange={(checked) => setSelected((current) => {
                      const next = new Set(current);
                      if (checked) next.add(id);
                      else next.delete(id);
                      return next;
                    })} /></Table.Cell>
                  <Table.Cell><span className="block truncate text-xs text-kumo-strong" title={accountName(row.cfAccountId)}>{accountName(row.cfAccountId)}</span></Table.Cell>
                  <Table.Cell><Link to="/zones/$zoneId" params={{ zoneId: row.cfZoneId }} search={{ tab: 'dns', q: row.record.name }} className="block truncate text-kumo-link" title={row.zoneName}>{row.zoneName}</Link></Table.Cell>
                  <Table.Cell><Badge variant="outline" className="font-mono">{row.record.type}</Badge></Table.Cell>
                  <Table.Cell><span className="block truncate" title={row.record.name}>{row.record.name}</span></Table.Cell>
                  <Table.Cell><ClampedCode text={row.record.content} lines={2} className="text-xs" /></Table.Cell>
                  <Table.Cell>{row.record.proxied ? t('yes') : t('no')}</Table.Cell>
                </Table.Row>;
              }} />
            </DataTable>
          </Panel>
          {(dryRun.error || execute.error) && <ErrorNotice error={dryRun.error ?? execute.error} />}
          {pinned && !preview && !dryRun.isPending && <Banner variant="secondary" size="sm" description={t('dryRunStale')} />}
          {preview && <Panel title={t('dryRunDiff')}
            description={t('dryRunSummary', { count: executable.length, zones: new Set(executable.map((c) => c.cfZoneId)).size })}
            actions={canExecute && <Button size="sm" variant="primary" disabled={!executable.length} loading={execute.isPending}
              onClick={() => execute.mutate(preview)}>{t('executeReplace', { count: executable.length })}</Button>}>
            <div className="max-h-96 overflow-auto">
              <table className="diff-table w-full text-sm">
                <thead><tr><th>{t('zone')}</th><th>{t('recordName')}</th><th>{t('before')}</th><th /><th>{t('after')}</th><th>{t('status')}</th></tr></thead>
                <tbody>
                  {previewSelected.map((change) => <tr key={key(change.cfZoneId, change.recordId)} className={change.writable ? 'diff-modified' : 'diff-unchanged'}>
                    <td>{change.zoneName}</td>
                    <td className="wrap-anywhere">{change.type} {change.name}</td>
                    <td><code className="line-clamp-3 text-xs wrap-anywhere line-through decoration-kumo-danger">{change.before}</code></td>
                    <td><ArrowRightIcon aria-hidden /></td>
                    <td><code className="line-clamp-3 text-xs wrap-anywhere">{change.after}</code></td>
                    <td>{change.writable ? <Badge variant="success">{t('writable')}</Badge> : <Badge variant="secondary">{t('readOnly')}</Badge>}</td>
                  </tr>)}
                  {!previewSelected.length && <tr><td colSpan={6} className="text-center text-kumo-subtle">{t('noChangesForSelection')}</td></tr>}
                </tbody>
              </table>
            </div>
            <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
              {canExecute ? t('ux_replaceSafety') : t('bulkExecuteForbidden')}
            </p>
          </Panel>}
        </>)}
    {result && <Panel title={t('bulkResult')} actions={<JobStatusBadge value={result.status} />}>
      <div className="flex flex-wrap gap-4 p-3 text-sm sm:px-4">
        <span>{t('total')}: <strong>{result.report.total}</strong></span>
        <span className="text-kumo-success">{t('st_ok')}: <strong>{result.report.ok}</strong></span>
        <span className="text-kumo-warning">{t('st_skipped')}: <strong>{result.report.skipped}</strong></span>
        <span className="text-kumo-danger">{t('st_failed')}: <strong>{result.report.failed}</strong></span>
        <span className="text-kumo-subtle">{t('jobId')}: <code className="text-xs">{result.jobId}</code></span>
      </div>
      <DataTable label={t('bulkResult')} minWidth="56rem" columns={tableColumns([t('zone'), t('recordId'), t('before'), t('after'), t('status'), t('rollbackSnapshot')], ['16%', '7rem', '', '', '9rem', '8rem'])}>
        {result.items.map((item) => <Table.Row key={item.cfZoneId + item.recordId}>
          <Table.Cell><Link to="/zones/$zoneId" params={{ zoneId: item.cfZoneId }} search={{ tab: 'snapshots' }} className="text-kumo-link">{item.zoneName}</Link></Table.Cell>
          <Table.Cell><code className="text-xs">{item.recordId.slice(0, 12)}</code></Table.Cell>
          <Table.Cell><ClampedCode text={item.before} lines={2} className="text-xs" /></Table.Cell>
          <Table.Cell><ClampedCode text={item.after} lines={2} className="text-xs" /></Table.Cell>
          <Table.Cell>
            <JobStatusBadge value={item.status} />
            {item.error && <div className="mt-1 line-clamp-2 text-xs wrap-anywhere text-kumo-danger" title={item.error}>{item.error}</div>}
          </Table.Cell>
          <Table.Cell>{item.snapshotId ? <code className="block truncate text-xs" title={item.snapshotId}>{item.snapshotId}</code> : '—'}</Table.Cell>
        </Table.Row>)}
      </DataTable>
    </Panel>}
  </>;
}

type Translate = ReturnType<typeof useTranslation>['t'];

/** Why nothing matched, given how much of the DNS the search could actually see. */
function noMatchHint(t: Translate, coverage: DnsIndexCoverage): string {
  if (coverage.syncing) return t('ux_reverseNoMatchSyncing', { count: coverage.syncing });
  if (coverage.failed.length) {
    const names = coverage.failed.slice(0, 3).map((zone) => zone.zoneName).join(', ') + (coverage.failed.length > 3 ? ' …' : '');
    return t('ux_reverseNoMatchFailed', { count: coverage.failed.length, zones: names });
  }
  return t('ux_reverseNoMatchHint', { count: coverage.zones });
}

/**
 * What the search covered: how many zones are in the index and how fresh they are, zones still
 * syncing or failing, and a re-sync of every zone. Sits in the search form so it stays put
 * between the empty and the results state.
 */
function IndexCoverage({ coverage, resyncing, onResync }: { coverage: DnsIndexCoverage; resyncing: boolean; onResync: () => void }) {
  const { t } = useTranslation();
  const failedTip = coverage.failed.map((zone) => `${zone.zoneName}: ${zone.error}`).join(' · ');
  // The text wraps inside its own box; the re-sync button stays beside it on every width.
  return <div className="ml-auto flex min-w-0 items-center gap-2 text-xs text-kumo-subtle">
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
      <span className="tabular-nums">{coverage.indexed >= coverage.zones
        ? t('ux_indexComplete', { count: coverage.zones })
        : t('ux_indexPartial', { indexed: coverage.indexed, count: coverage.zones })}</span>
      {coverage.oldestSyncAt !== null && <>
        <span aria-hidden>·</span>
        <span className="flex items-center gap-1">{t('ux_indexAsOf')} <DateValue value={coverage.oldestSyncAt} /></span>
      </>}
      {coverage.syncing > 0 && <Badge variant="info">{t('ux_indexSyncing', { count: coverage.syncing })}</Badge>}
      {coverage.failed.length > 0 && <span tabIndex={0} data-tip={failedTip} className="rounded-sm">
        <Badge variant="warning">{t('ux_indexFailed', { count: coverage.failed.length })}</Badge>
      </span>}
    </div>
    <Button className="shrink-0" size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} loading={resyncing || coverage.syncing > 0}
      aria-label={t('ux_indexRefresh')} {...hotkey('r')} onClick={onResync} />
  </div>;
}
