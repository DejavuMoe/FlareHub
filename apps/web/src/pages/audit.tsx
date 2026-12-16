import { Table } from '@cloudflare/kumo/components/table';
import { ClipboardTextIcon } from '@phosphor-icons/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useDeferredValue } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { DateValue, StatusBadge } from '../components/ui';
import { Segmented } from '../components/workbench-ui';
import { api, type AuditEntry } from '../lib/api';
import { DataTable, PageFooter, tableColumns } from '../components/data-table';
import { useSearchState, useSearchText } from '../lib/search-state';

const pageSize = 50;
const STATUSES = ['ok', 'error', 'denied'] as const;
type StatusFilter = '' | (typeof STATUSES)[number];

/** Audit log. The action filter (`q`), the status and the page live in the URL. */
export function AuditPage() {
  const { t } = useTranslation();
  const [search, update] = useSearchState({ status: '', page: 1 });
  const [actionInput, setActionInput] = useSearchText('q', { page: undefined });
  const status: StatusFilter = STATUSES.find((value) => value === search.status) ?? '';
  const page = Math.max(1, Math.trunc(search.page));
  const action = useDeferredValue(actionInput.trim());
  const audit = useQuery({
    queryKey: ['audit', page, action, status],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      if (action) query.set('action', action);
      if (status) query.set('status', status);
      return api<{ entries: AuditEntry[]; total: number; totalPages: number }>('/audit?' + query, { signal });
    },
    placeholderData: keepPreviousData,
  });
  const logs = audit.data?.entries ?? [];
  const filtered = Boolean(action || status);

  return <>
    <PageHeader title={t('audit')} description={t('auditDescription')} />
    <section className="panel overflow-clip">
      <Toolbar end={audit.data && <span className="text-sm text-kumo-subtle tabular-nums">{t('au_total', { count: audit.data.total })}</span>}>
        <SearchField value={actionInput} placeholder={t('au_actionFilter')} className="w-full sm:w-72"
          onChange={setActionInput} />
        <Segmented label={t('status')} value={status} onChange={(value) => update({ status: value, page: undefined })} options={[
          { value: '', label: t('zn_all') }, { value: 'ok', label: t('success') },
          { value: 'error', label: t('error') }, { value: 'denied', label: t('denied') },
        ]} />
      </Toolbar>
      {audit.isPending ? <SkeletonRows rows={10} columns={6} />
        : audit.isError ? <PanelError error={audit.error} retry={() => void audit.refetch()} />
          : !logs.length ? <EmptyState icon={ClipboardTextIcon} title={t(filtered ? 'noMatches' : 'au_empty')} />
            : <div className={audit.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
              <DataTable label={t('audit')} minWidth="62rem" columns={tableColumns([t('timestamp'), t('actor'), t('action'), t('target'), t('summary'), t('status')], ['10rem', '16%', '11rem', '16%', '', '6rem'])}>
                {logs.map((entry) => {
                  const actor = entry.actorEmail ?? entry.actorUserId ?? entry.actorMcpTokenId ?? t('auditSystem');
                  return <Table.Row key={entry.id}>
                    <Table.Cell className="whitespace-nowrap text-kumo-subtle tabular-nums"><DateValue value={entry.createdAt} /></Table.Cell>
                    <Table.Cell><span className="block truncate" title={actor}>{actor}</span></Table.Cell>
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
