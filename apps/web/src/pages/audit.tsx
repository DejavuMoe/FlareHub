import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, DateValue, ErrorNotice, Loading, PageHeading, StatusBadge } from '../components/ui';
import { api, type AuditEntry } from '../lib/api';

const pageSize = 25;

export function AuditPage() {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const audit = useQuery({
    queryKey: ['audit', page],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      return api<{ entries: AuditEntry[]; totalPages: number }>('/audit?' + query, { signal });
    },
  });
  const logs = audit.data?.entries ?? [];
  return <>
    <PageHeading title={t('audit')} description={t('auditDescription')} />
    <section className="panel overflow-hidden">
      {audit.isPending ? <Loading /> : audit.isError ? (
        <div className="p-4"><ErrorNotice error={audit.error} retry={() => void audit.refetch()} /></div>
      ) : <DataTable
        title={t('audit')}
        headers={[t('timestamp'), t('actor'), t('action'), t('target'), t('summary'), t('status')]}
        empty={logs.length ? undefined : t('auditEmpty')}
      >
        {logs.map((entry) => <Table.Row key={entry.id}>
          <Table.Cell><DateValue value={entry.createdAt} /></Table.Cell>
          <Table.Cell className="min-w-32 break-all">{entry.actorEmail ?? entry.actorUserId ?? entry.actorMcpTokenId ?? t('auditSystem')}</Table.Cell>
          <Table.Cell><code className="text-xs">{entry.action}</code></Table.Cell>
          <Table.Cell className="min-w-28 break-all">{entry.targetScope}</Table.Cell>
          <Table.Cell className="min-w-44 break-words">{entry.summary}</Table.Cell>
          <Table.Cell><StatusBadge value={entry.status} /></Table.Cell>
        </Table.Row>)}
      </DataTable>}
      <nav className="flex items-center justify-end gap-3 border-t border-kumo-line p-3" aria-label={t('pagination')}>
        <Button shape="square" size="sm" icon={CaretLeftIcon} aria-label={t('previous')}
          disabled={page === 1} onClick={() => setPage(page - 1)} />
        <span className="text-sm text-kumo-subtle" aria-live="polite">{t('page', { page })}</span>
        <Button shape="square" size="sm" icon={CaretRightIcon} aria-label={t('next')}
          disabled={page >= (audit.data?.totalPages ?? 0)} onClick={() => setPage(page + 1)} />
      </nav>
    </section>
  </>;
}
