import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Table } from '@cloudflare/kumo/components/table';
import { AUDIT_EXPORT_LIMIT, AUDIT_RANGE_MS, AUDIT_RANGES, type AuditRange } from '@flarehub/shared';
import { CaretDownIcon, ClipboardTextIcon, DownloadSimpleIcon } from '@phosphor-icons/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { EmptyState, PageHeader, PanelError, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { DateValue, Select, StatusBadge } from '../components/ui';
import { downloadText, Segmented } from '../components/workbench-ui';
import { api, type AuditActor, type AuditEntry, type AuditPage as AuditPageData } from '../lib/api';
import { DataTable, PageFooter, tableColumns } from '../components/data-table';
import { useSearchState, useSearchText } from '../lib/search-state';
import { notify } from '../lib/toast';

const pageSize = 50;
const STATUSES = ['ok', 'error', 'denied'] as const;
type StatusFilter = '' | (typeof STATUSES)[number];
type RangeFilter = '' | AuditRange;

/** The filters of the page as API query parameters; the window ends now. */
function filterQuery(filters: { action: string; status: StatusFilter; range: RangeFilter; actor: string }) {
  const query = new URLSearchParams();
  if (filters.action) query.set('action', filters.action);
  if (filters.status) query.set('status', filters.status);
  if (filters.actor) query.set('actor', filters.actor);
  if (filters.range) query.set('from', String(Date.now() - AUDIT_RANGE_MS[filters.range]));
  return query;
}

/** Who did it, in words: a user's email, an MCP token by name, or a scheduled job. */
function actorLabel(entry: AuditEntry, t: TFunction) {
  if (entry.actorMcpTokenId) return t('au_mcpActor', { name: entry.actorMcpTokenName ?? entry.actorMcpTokenId });
  return entry.actorEmail ?? entry.actorUserId ?? t('auditSystem');
}

/** Audit log. The action filter (`q`), status, time range, actor and page live in the URL. */
export function AuditPage() {
  const { t } = useTranslation();
  const [search, update] = useSearchState({ status: '', range: '', actor: '', page: 1 });
  const [actionInput, setActionInput] = useSearchText('q', { page: undefined });
  const status: StatusFilter = STATUSES.find((value) => value === search.status) ?? '';
  const range: RangeFilter = AUDIT_RANGES.find((value) => value === search.range) ?? '';
  const actor = search.actor;
  const page = Math.max(1, Math.trunc(search.page));
  const action = useDeferredValue(actionInput.trim());
  const [exporting, setExporting] = useState(false);

  const audit = useQuery({
    queryKey: ['audit', page, action, status, range, actor],
    queryFn: ({ signal }) => {
      const query = filterQuery({ action, status, range, actor });
      query.set('page', String(page));
      query.set('pageSize', String(pageSize));
      return api<AuditPageData>('/audit?' + query, { signal });
    },
    placeholderData: keepPreviousData,
  });
  const actors = useQuery({
    queryKey: ['audit', 'actors'],
    queryFn: ({ signal }) => api<{ actors: AuditActor[] }>('/audit/actors', { signal }),
    staleTime: 60_000,
  });
  const logs = audit.data?.entries ?? [];
  const filtered = Boolean(action || status || range || actor);
  const actorOptions = [
    { value: '', label: t('au_allActors') },
    ...(actors.data?.actors ?? []).map((item) => ({
      value: item.id,
      label: item.kind === 'system' ? t('auditSystem') : item.kind === 'mcp' ? t('au_mcpActor', { name: item.label }) : item.label,
    })),
  ];
  // A link to an actor that has no entries in view any more still shows as selected.
  if (actor && !actorOptions.some((option) => option.value === actor)) actorOptions.push({ value: actor, label: actor });

  const exportAs = async (format: 'csv' | 'json') => {
    setExporting(true);
    try {
      const query = filterQuery({ action, status, range, actor });
      query.set('format', format);
      const content = await api<string>('/audit/export?' + query, { text: true });
      downloadText(`flarehub-audit-${new Date().toISOString().slice(0, 10)}.${format}`, content, format === 'csv' ? 'text/csv' : 'application/json');
      const total = audit.data?.total ?? 0;
      if (total > AUDIT_EXPORT_LIMIT) notify.info(t('au_exportTruncated', { count: AUDIT_EXPORT_LIMIT, total }));
      else notify.success(t('au_exported', { count: total }));
    } catch (error) {
      notify.error(t('au_exportFailed'), error instanceof Error ? error.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  return <>
    <PageHeader title={t('audit')} description={t('auditDescription')} actions={
      <DropdownMenu>
        <DropdownMenu.Trigger render={(props) => <Button {...props} icon={DownloadSimpleIcon} loading={exporting}
          disabled={!audit.data?.total}>{t('au_export')}<CaretDownIcon size={12} aria-hidden /></Button>} />
        <DropdownMenu.Content align="end">
          <DropdownMenu.Group>
            <DropdownMenu.Label>{t('au_exportHint', { count: Math.min(audit.data?.total ?? 0, AUDIT_EXPORT_LIMIT) })}</DropdownMenu.Label>
            <DropdownMenu.Item onClick={() => void exportAs('csv')}>CSV</DropdownMenu.Item>
            <DropdownMenu.Item onClick={() => void exportAs('json')}>JSON</DropdownMenu.Item>
          </DropdownMenu.Group>
        </DropdownMenu.Content>
      </DropdownMenu>
    } />
    <section className="panel overflow-clip">
      <Toolbar end={audit.data && <span className="text-sm text-kumo-subtle tabular-nums">{t('au_total', { count: audit.data.total })}</span>}>
        <SearchField value={actionInput} placeholder={t('au_actionFilter')} className="w-full sm:w-72"
          onChange={setActionInput} />
        <Select aria-label={t('au_actor')} size="sm" className="w-full sm:w-56" value={actor} options={actorOptions}
          onChange={(value) => update({ actor: value, page: undefined })} />
        <Segmented label={t('au_range')} value={range} onChange={(value) => update({ range: value, page: undefined })} options={[
          { value: '', label: t('au_rangeAll') }, ...AUDIT_RANGES.map((value) => ({ value, label: t(`au_range_${value}`) })),
        ]} />
        <Segmented label={t('status')} value={status} onChange={(value) => update({ status: value, page: undefined })} options={[
          { value: '', label: t('zn_all') }, { value: 'ok', label: t('success') },
          { value: 'error', label: t('error') }, { value: 'denied', label: t('denied') },
        ]} />
      </Toolbar>
      {audit.isPending ? <SkeletonRows rows={10} columns={6} />
        : audit.isError ? <PanelError error={audit.error} retry={() => void audit.refetch()} />
          : !logs.length ? <EmptyState icon={ClipboardTextIcon} title={t(filtered ? 'noMatches' : 'au_empty')}
            action={filtered ? <Button onClick={() => { setActionInput(''); update({ status: undefined, range: undefined, actor: undefined, page: undefined }); }}>{t('ux_clearFilters')}</Button> : undefined} />
            : <div className={audit.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
              <DataTable label={t('audit')} minWidth="62rem" columns={tableColumns([t('timestamp'), t('actor'), t('action'), t('target'), t('summary'), t('status')], ['10rem', '16%', '11rem', '16%', '', '6rem'])}>
                {logs.map((entry) => {
                  const who = actorLabel(entry, t);
                  return <Table.Row key={entry.id}>
                    <Table.Cell className="whitespace-nowrap text-kumo-subtle tabular-nums"><DateValue value={entry.createdAt} /></Table.Cell>
                    <Table.Cell><span className="block truncate" title={who}>{who}</span></Table.Cell>
                    <Table.Cell><code className="block truncate text-xs" title={entry.action}>{entry.action}</code></Table.Cell>
                    <Table.Cell><span className="block truncate font-mono text-xs text-kumo-strong" title={entry.targetScope ?? undefined}>{entry.targetScope}</span></Table.Cell>
                    <Table.Cell><span className="line-clamp-2 break-words" title={entry.summary ?? undefined}>{entry.summary}</span></Table.Cell>
                    <Table.Cell><StatusBadge value={entry.status} /></Table.Cell>
                  </Table.Row>;
                })}
              </DataTable>
            </div>}
      {audit.data && <PageFooter page={page} perPage={pageSize} totalCount={audit.data.total} onPage={(next) => update({ page: next })} />}
    </section>
  </>;
}
