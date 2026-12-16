import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { CaretLeftIcon, CaretRightIcon, ClipboardTextIcon } from '@phosphor-icons/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { DateValue, StatusBadge } from '../components/ui';
import { Segmented } from '../components/workbench-ui';
import { api, type AuditEntry } from '../lib/api';
import { DataTable, tableColumns } from '../components/data-table';

const pageSize = 50;
type StatusFilter = '' | 'ok' | 'error' | 'denied';

export function AuditPage() {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const [actionInput, setActionInput] = useState('');
  const [status, setStatus] = useState<StatusFilter>('');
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
  const totalPages = audit.data?.totalPages ?? 1;
  const filtered = Boolean(action || status);

  return <>
    <PageHeader title={t('audit')} description={t('auditDescription')} />
    <section className="panel overflow-hidden">
      <Toolbar end={audit.data && <span className="text-sm text-kumo-subtle tabular-nums">{t('au_total', { count: audit.data.total })}</span>}>
        <SearchField value={actionInput} placeholder={t('au_actionFilter')} className="w-full sm:w-72"
          onChange={(value) => { setActionInput(value); setPage(1); }} />
        <Segmented label={t('status')} value={status} onChange={(value) => { setStatus(value); setPage(1); }} options={[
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
      <nav className="flex items-center justify-end gap-3 border-t border-kumo-line px-4 py-2.5" aria-label={t('pagination')}>
        <Button shape="square" size="sm" icon={CaretLeftIcon} aria-label={t('previous')}
          disabled={page === 1} onClick={() => setPage(page - 1)} />
        <span className="min-w-24 text-center text-sm text-kumo-subtle tabular-nums" aria-live="polite">
          {t('au_pageOf', { page, total: totalPages })}
        </span>
        <Button shape="square" size="sm" icon={CaretRightIcon} aria-label={t('next')}
          disabled={page >= totalPages || audit.isPlaceholderData} onClick={() => setPage(page + 1)} />
      </nav>
    </section>
  </>;
}
