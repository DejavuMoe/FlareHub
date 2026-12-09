import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowRightIcon, MagnifyingGlassIcon, SwapIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ClampedCode, PageHeader, SkeletonRows, Stat } from '../components/layout';
import { Confirm, DataTable, ErrorNotice } from '../components/ui';
import { JobStatusBadge, Panel, Segmented } from '../components/workbench-ui';
import {
  accountsQuery, dnsApi, hasCapability, queryClient, type BulkReplaceExecution, type BulkReplacePreview, type MatchMode,
} from '../lib/api';
import { usePrincipal } from './auth';

const route = getRouteApi('/_app/dns/reverse-search');
const SEARCH_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS', 'SRV', 'CAA'];
const key = (zoneId: string, recordId: string) => zoneId + '|' + recordId;

type BulkInput = { find: string; replace: string; mode: MatchMode; types?: string[]; zoneIds: string[] };
/** A dry-run result pinned to the exact input and selection it was computed for. */
type PinnedPreview = { data: BulkReplacePreview; input: BulkInput; selection: string[]; signature: string };

export function DnsReverseSearchPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canExecute = hasCapability(user, 'bulk:execute') && hasCapability(user, 'dns:write');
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
  const [confirming, setConfirming] = useState(false);
  const accounts = useQuery(accountsQuery);
  const accountName = (id: string) => accounts.data?.accounts.find((account) => account.cfAccountId === id)?.name ?? id;
  const q = search.q?.trim() ?? '';
  const results = useQuery({
    queryKey: ['dns', 'reverse', q, search.mode ?? 'contains', types.join(',')],
    queryFn: ({ signal }) => dnsApi.reverseSearch({ q, mode: search.mode ?? 'contains', types: types.length ? types : undefined, limit: 1000 }, signal),
    enabled: q.length > 0,
  });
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
      setConfirming(false);
      setResult(data);
      setPinned(null);
      setSelected(new Set());
      return queryClient.invalidateQueries({ queryKey: ['dns', 'reverse'] });
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setSelected(new Set());
    setPinned(null);
    setResult(null);
    void navigate({ to: '/dns/reverse-search', search: { q: input.trim() || undefined, mode }, replace: true });
  }

  const rows = results.data?.results ?? [];
  const allSelected = rows.length > 0 && rows.every((row) => selected.has(key(row.cfZoneId, row.record.id)));
  const previewKeys = new Set(preview?.selection ?? []);
  const previewSelected = (preview?.data.changes ?? []).filter((change) => previewKeys.has(key(change.cfZoneId, change.recordId)));
  const executable = previewSelected.filter((change) => change.writable);

  return <>
    <PageHeader title={t('reverseSearch')} description={t('reverseSearchDescription')} />
    <Panel>
      <form className="grid gap-3 p-3 sm:p-4" onSubmit={submit}>
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-56 flex-1">
            <Input label={t('searchValue')} className="w-full" value={input} required maxLength={255}
              placeholder="192.0.2.10 / old.example.net / v=spf1" onChange={(event) => setInput(event.target.value)} />
          </div>
          <Segmented label={t('matchMode')} value={mode} onChange={setMode}
            options={[{ value: 'contains', label: t('match_contains') }, { value: 'exact', label: t('match_exact') }]} />
          <Button type="submit" variant="primary" icon={MagnifyingGlassIcon} loading={results.isFetching}>{t('search')}</Button>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="text-xs text-kumo-subtle">{t('recordTypes')}:</span>
          {SEARCH_TYPES.map((type) => <Checkbox key={type} label={type} checked={types.includes(type)}
            onCheckedChange={(checked) => setTypes(checked ? [...types, type] : types.filter((item) => item !== type))} />)}
        </div>
      </form>
    </Panel>
    {q && (results.isPending ? <section className="panel overflow-hidden"><SkeletonRows rows={6} columns={6} /></section> : results.isError ? <ErrorNotice error={results.error} retry={() => void results.refetch()} /> : <>
      <div className="grid grid-cols-3 gap-3">
        {([['matches', results.data.total], ['zones', results.data.zones.length], ['accounts', results.data.accounts.length]] as const).map(([label, value]) =>
          <Stat key={label} label={t(label)} value={value.toLocaleString()} />)}
      </div>
      <p className="text-xs text-kumo-subtle">{t('reverseSearchCacheNote')}</p>
      <Panel title={t('searchResults')} actions={selected.size > 0 && <span className="text-sm text-kumo-subtle">{t('selectedCount', { count: selected.size })}</span>}>
        <DataTable
          title={t('searchResults')}
          minWidth="60rem"
          columns={['w-11', 'w-[14%]', 'w-[16%]', 'w-24', 'w-[22%]', '', 'w-20']}
          headers={[
            <Checkbox key="all" aria-label={t('selectAll')} checked={allSelected} indeterminate={selected.size > 0 && !allSelected}
              onCheckedChange={(checked) => setSelected(checked ? new Set(rows.map((row) => key(row.cfZoneId, row.record.id))) : new Set())} />,
            t('account'), t('zone'), t('recordType'), t('recordName'), t('recordContent'), t('proxied'),
          ]}
          empty={rows.length ? undefined : t('noMatches')}
        >
          {rows.map((row) => {
            const id = key(row.cfZoneId, row.record.id);
            return <Table.Row key={id}>
              <Table.Cell><Checkbox aria-label={t('selectRecord', { name: row.record.name })} checked={selected.has(id)}
                onCheckedChange={(checked) => setSelected((current) => {
                  const next = new Set(current);
                  if (checked) next.add(id);
                  else next.delete(id);
                  return next;
                })} /></Table.Cell>
              <Table.Cell><span className="block truncate text-xs text-kumo-strong" title={accountName(row.cfAccountId)}>{accountName(row.cfAccountId)}</span></Table.Cell>
              <Table.Cell><Link to="/zones/$zoneId" params={{ zoneId: row.cfZoneId }} search={{ tab: 'dns' }} className="block truncate text-kumo-link" title={row.zoneName}>{row.zoneName}</Link></Table.Cell>
              <Table.Cell><Badge variant="outline" className="font-mono">{row.record.type}</Badge></Table.Cell>
              <Table.Cell><span className="block truncate" title={row.record.name}>{row.record.name}</span></Table.Cell>
              <Table.Cell><ClampedCode text={row.record.content} lines={2} className="text-xs" /></Table.Cell>
              <Table.Cell>{row.record.proxied ? t('yes') : t('no')}</Table.Cell>
            </Table.Row>;
          })}
        </DataTable>
      </Panel>
      <Panel title={t('bulkReplace')} description={t('bulkReplaceDescription')}>
        <div className="grid gap-3 p-3 sm:p-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-56 flex-1">
              <Input label={t('replacementValue')} className="w-full" value={replace} maxLength={4096}
                onChange={(event) => setReplace(event.target.value)} />
            </div>
            <Button icon={SwapIcon} disabled={!replace.trim() || !selected.size} loading={dryRun.isPending}
              onClick={() => dryRun.mutate()}>{t('dryRunDiff')}</Button>
          </div>
          {!selected.size && <p className="text-xs text-kumo-subtle">{t('selectRecordsFirst')}</p>}
          <ErrorNotice error={dryRun.error ?? (confirming ? null : execute.error)} />
          {pinned && !preview && !dryRun.isPending && <Banner variant="secondary" size="sm" description={t('dryRunStale')} />}
          {preview && <>
            <div className="max-h-96 overflow-auto rounded-lg border border-kumo-line">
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm text-kumo-subtle">{t('dryRunSummary', { count: executable.length, zones: new Set(executable.map((c) => c.cfZoneId)).size })}</span>
              {canExecute && <Button variant="primary" disabled={!executable.length} onClick={() => { execute.reset(); setConfirming(true); }}>
                {t('executeReplace', { count: executable.length })}
              </Button>}
            </div>
            {!canExecute && <Banner variant="secondary" size="sm" description={t('bulkExecuteForbidden')} />}
          </>}
        </div>
      </Panel>
    </>)}
    {result && <Panel title={t('bulkResult')} actions={<JobStatusBadge value={result.status} />}>
      <div className="flex flex-wrap gap-4 p-3 text-sm sm:px-4">
        <span>{t('total')}: <strong>{result.report.total}</strong></span>
        <span className="text-kumo-success">{t('st_ok')}: <strong>{result.report.ok}</strong></span>
        <span className="text-kumo-warning">{t('st_skipped')}: <strong>{result.report.skipped}</strong></span>
        <span className="text-kumo-danger">{t('st_failed')}: <strong>{result.report.failed}</strong></span>
        <span className="text-kumo-subtle">{t('jobId')}: <code className="text-xs">{result.jobId}</code></span>
      </div>
      <DataTable title={t('bulkResult')} minWidth="56rem" columns={['w-[16%]', 'w-28', '', '', 'w-36', 'w-32']}
        headers={[t('zone'), t('recordId'), t('before'), t('after'), t('status'), t('rollbackSnapshot')]}>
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
    {confirming && preview && <Confirm
      title={t('executeReplaceTitle')}
      description={t('executeReplacePrompt', { count: executable.length, find: preview.input.find, replace: preview.input.replace })}
      action={t('executeReplace', { count: executable.length })}
      busy={execute.isPending}
      error={execute.error}
      onClose={() => setConfirming(false)}
      onConfirm={() => execute.mutate(preview)}
    />}
  </>;
}
