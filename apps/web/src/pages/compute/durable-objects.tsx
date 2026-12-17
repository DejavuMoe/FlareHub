import type { DurableObjectNamespace } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CubeIcon } from '@phosphor-icons/react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trunc } from '../../components/compute-ui';
import { DataTable } from '../../components/data-table';
import { DetailList, EmptyState, ListItem, Panel, PanelError, SearchField, SkeletonRows, SplitView } from '../../components/layout';
import { CopyButton } from '../../components/workbench-ui';
import { workerBindingApi, workerBindingKeys } from '../../lib/api-worker-bindings';

/**
 * The account's Durable Object namespaces (class, Worker, storage backend) and the objects of one namespace, read-only.
 * Namespaces are paged by number, objects by Cloudflare's cursor; both load more on request.
 */

function StorageBadge({ ns }: { ns: DurableObjectNamespace }) {
  const { t } = useTranslation();
  if (ns.useSqlite === null) return null;
  return <Badge variant={ns.useSqlite ? 'info' : 'outline'}>{t(ns.useSqlite ? 'do_sqlite' : 'do_kv')}</Badge>;
}

function NamespaceObjects({ accountId, ns }: { accountId: string; ns: DurableObjectNamespace }) {
  const { t, i18n } = useTranslation();
  const [filter, setFilter] = useState('');
  const objects = useInfiniteQuery({
    queryKey: workerBindingKeys.objects(accountId, ns.id),
    queryFn: ({ pageParam, signal }) => workerBindingApi.objects(accountId, ns.id, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.cursor ?? undefined,
  });
  const all = useMemo(() => objects.data?.pages.flatMap((page) => page.objects) ?? [], [objects.data]);
  const needle = filter.trim().toLowerCase();
  const shown = needle ? all.filter((object) => object.id.includes(needle)) : all;
  const count = new Intl.NumberFormat(i18n.resolvedLanguage).format(all.length);
  return <Panel title={t('do_objects')} description={t('do_objectsHelp')}
    actions={<Button size="sm" icon={ArrowsClockwiseIcon} loading={objects.isFetching && !objects.isFetchingNextPage} onClick={() => void objects.refetch()}>{t('refresh')}</Button>}>
    {objects.isPending ? <SkeletonRows rows={6} columns={2} />
      : objects.isError ? <PanelError error={objects.error} retry={() => void objects.refetch()} />
        : !all.length ? <EmptyState compact icon={CubeIcon} title={t('do_noObjects')} description={t('do_noObjectsHint')} />
          : <>
            <div className="flex flex-wrap items-center gap-3 px-4 py-3">
              <SearchField value={filter} onChange={setFilter} placeholder={t('do_filterObjects')} />
              <span className="tabular text-xs text-kumo-subtle">{t(objects.hasNextPage ? 'do_loadedMore' : 'do_loadedAll', { count: all.length, shown: count })}</span>
            </div>
            <DataTable label={t('do_objects')} minWidth="36rem" columns={[
              { header: t('do_objectId') },
              { header: t('do_storedData'), width: '9rem' },
              { header: <span className="sr-only">{t('actions')}</span>, width: '6rem' },
            ]} empty={shown.length ? undefined : t('cmp_noMatches')}>
              {shown.map((object) => <Table.Row key={object.id}>
                <Table.Cell><Trunc mono>{object.id}</Trunc></Table.Cell>
                <Table.Cell>{object.hasStoredData === null ? '—'
                  : <Badge variant={object.hasStoredData ? 'secondary' : 'outline'}>{t(object.hasStoredData ? 'do_hasData' : 'do_noData')}</Badge>}</Table.Cell>
                <Table.Cell className="text-right"><CopyButton text={object.id} /></Table.Cell>
              </Table.Row>)}
            </DataTable>
            {objects.hasNextPage && <div className="flex justify-center p-3">
              <Button size="sm" loading={objects.isFetchingNextPage} onClick={() => void objects.fetchNextPage()}>{t('do_loadMore')}</Button>
            </div>}
          </>}
  </Panel>;
}

export function DurableObjectsView({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const namespaces = useInfiniteQuery({
    queryKey: workerBindingKeys.namespaces(accountId),
    queryFn: ({ pageParam, signal }) => workerBindingApi.namespaces(accountId, pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
  });
  const list = useMemo(() => namespaces.data?.pages.flatMap((page) => page.namespaces) ?? [], [namespaces.data]);
  const selected = list.find((ns) => ns.id === selectedId) ?? list[0];

  if (namespaces.isPending) return <Panel><SkeletonRows rows={4} columns={3} /></Panel>;
  if (namespaces.isError) return <Panel><PanelError error={namespaces.error} retry={() => void namespaces.refetch()} /></Panel>;
  if (!list.length) {
    return <div className="panel"><EmptyState primary icon={CubeIcon} title={t('do_noNamespaces')} description={t('do_noNamespacesHint')} /></div>;
  }
  return <SplitView listWidth="20rem" list={<Panel title={t('do_namespaces')} description={t('do_namespacesHelp')}>
    <div className="grid gap-0.5 p-2">
      {list.map((ns) => <ListItem key={ns.id} selected={ns.id === selected?.id} onSelect={() => setSelectedId(ns.id)}
        title={<span className="font-mono">{ns.className ?? ns.name}</span>} trailing={<StorageBadge ns={ns} />}
        meta={ns.scriptName ?? t('do_noScript')} />)}
      {namespaces.hasNextPage && <Button size="sm" variant="ghost" loading={namespaces.isFetchingNextPage} onClick={() => void namespaces.fetchNextPage()}>{t('do_loadMore')}</Button>}
    </div>
  </Panel>}>
    {selected && <>
      <Panel title={<span className="font-mono">{selected.className ?? selected.name}</span>}>
        <div className="p-4">
          <DetailList items={[
            [t('name'), <span className="fh-mono break-all">{selected.name}</span>],
            [t('do_class'), <span className="fh-mono">{selected.className ?? '—'}</span>],
            [t('do_worker'), selected.scriptName
              ? <Link to="/workers" search={{ account: accountId, item: selected.scriptName }} className="fh-mono text-kumo-link hover:underline">{selected.scriptName}</Link> : '—'],
            [t('do_storage'), selected.useSqlite === null ? '—' : <span className="flex items-center gap-2"><StorageBadge ns={selected} />
              <span className="text-xs text-kumo-subtle">{t(selected.useSqlite ? 'do_sqliteHelp' : 'do_kvHelp')}</span></span>],
            [t('do_namespaceId'), <span className="flex items-center gap-1"><span className="fh-mono break-all">{selected.id}</span><CopyButton text={selected.id} /></span>],
          ]} />
        </div>
      </Panel>
      <NamespaceObjects key={selected.id} accountId={accountId} ns={selected} />
    </>}
  </SplitView>;
}
