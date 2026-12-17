import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, FileCodeIcon, ListMagnifyingGlassIcon, LockSimpleIcon, PathIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Trunc } from '../../../components/compute-ui';
import { DataTable, tableColumns } from '../../../components/data-table';
import { EmptyState, PanelError, SearchField, SkeletonRows, Toolbar } from '../../../components/layout';
import { IsoDate } from '../../../components/platform-ui';
import { Panel, PlanBadge, Segmented } from '../../../components/workbench-ui';
import {
  apiShieldApi, apiShieldKey, type ApiOperation, type ApiSchema, type ApiShieldView as ApiShieldData, type DiscoveredOperation, type MitigationAction, type ShieldList,
} from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey } from '../../../lib/hotkeys';
import { useSearchText } from '../../../lib/search-state';
import { sortRows, useUrlSort } from '../../../lib/table-sort';

const route = getRouteApi('/_app/zones/$zoneId');

export const API_LISTS = ['endpoints', 'discovery', 'schemas'] as const;
export type ApiListName = (typeof API_LISTS)[number];

const LIST_ICONS = { endpoints: PathIcon, discovery: ListMagnifyingGlassIcon, schemas: FileCodeIcon } as const;
const ACTION_VARIANTS: Record<MitigationAction, 'error' | 'warning' | 'neutral'> = { block: 'error', log: 'warning', none: 'neutral' };

/**
 * Security tab, API Shield section, read-only: the zone's API at a glance (saved endpoints against the plan's limit,
 * endpoints waiting for review, schemas, what happens to requests that fail validation, the session identifiers),
 * then one list: saved endpoints, discovered endpoints or schemas. `tool` picks the list, `q` filters, `sort` orders.
 */
export function ApiShieldView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const list: ApiListName = API_LISTS.find((value) => value === search.tool) ?? 'endpoints';
  const setList = (next: ApiListName) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => ({ ...prev, tab: 'security' as const, tool: next === 'endpoints' ? undefined : next, q: undefined, sort: undefined }),
    replace: true,
  });
  const [text, setText] = useSearchText('q');
  const query = useQuery({ queryKey: apiShieldKey(zoneId), queryFn: ({ signal }) => apiShieldApi.get(zoneId, signal) });
  const data = query.data;

  useCommands([
    { id: 'api.refresh', title: t('as_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh api shield endpoints schema 刷新',
      run: () => void query.refetch() },
    ...API_LISTS.filter((value) => value !== list).map((value) => ({
      id: 'api.list.' + value, title: t('as_show_' + value), icon: LIST_ICONS[value], keywords: `api shield ${value} endpoint schema discovery 端点`,
      run: () => setList(value),
    })),
  ]);

  return <Panel title={t('as_title')} description={t('as_description')} actions={<>
    {data && <PlanBadge id={data.zone.plan} />}
    <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} {...hotkey('r')}
      loading={query.isFetching} onClick={() => void query.refetch()} />
  </>}>
    {query.isPending ? <SkeletonRows rows={5} columns={4} />
      : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
        : data && <>
          <Summary data={data} />
          <Toolbar>
            <Segmented label={t('as_lists')} value={list} onChange={setList}
              options={API_LISTS.map((value) => ({ value, label: <ListLabel name={t('as_list_' + value)} list={data[listKey(value)]} /> }))} />
            {data[listKey(list)].available && <SearchField value={text} onChange={setText} placeholder={t('as_search_' + list)} />}
          </Toolbar>
          <ListBody list={list} data={data} text={text} />
        </>}
  </Panel>;
}

const listKey = (list: ApiListName) => (list === 'endpoints' ? 'operations' : list);

function ListLabel({ name, list }: { name: string; list: ShieldList<unknown> }) {
  return <span className="inline-flex items-center gap-1.5">
    {name}
    {list.available ? <span className="tabular-nums text-kumo-subtle">{list.total.toLocaleString()}</span> : <LockSimpleIcon size={12} aria-hidden className="text-kumo-subtle" />}
  </span>;
}

/** The API at a glance; each figure says what it is measured against or why it is missing. */
function Summary({ data }: { data: ApiShieldData }) {
  const { t } = useTranslation();
  const { operations, discovery, schemas, validation, sessionIdentifiers, limits } = data;
  const enabled = schemas.available ? schemas.items.filter((schema) => schema.validationEnabled).length : 0;
  const cells: Array<[string, ReactNode, ReactNode?]> = [
    [t('as_savedEndpoints'), operations.available ? t('as_ofLimit', { count: operations.total, limit: limits.endpoints.toLocaleString() }) : '—',
      operations.available && operations.total >= limits.endpoints * 0.8 ? <span className="text-kumo-warning">{t('as_nearLimit')}</span> : null],
    [t('as_toReview'), discovery.available ? discovery.total.toLocaleString() : '—', discovery.available ? null : t('as_needsAddon')],
    [t('as_schemas'), schemas.available ? t('as_schemasEnabled', { count: schemas.total, enabled, limit: limits.schemas }) : '—'],
    [t('as_failedValidation'), validation ? <Badge variant={ACTION_VARIANTS[validation.defaultAction]}>{t('as_action_' + validation.defaultAction)}</Badge> : '—',
      validation?.override === 'none' ? t('as_overrideOff') : null],
    [t('as_sessionIds'), sessionIdentifiers === null ? '—' : sessionIdentifiers.length
      ? <span className="flex flex-wrap gap-1">{sessionIdentifiers.map((item) => <Badge key={item.type + item.name} variant="outline">
        <span className="fh-mono">{item.name}</span>&nbsp;{t('as_idType_' + item.type, { defaultValue: item.type })}</Badge>)}</span>
      : t('as_noSessionIds'), sessionIdentifiers && !sessionIdentifiers.length ? t('as_noSessionIdsHint') : null],
  ];
  return <dl className="m-0 grid gap-x-6 gap-y-3 border-b border-kumo-hairline px-4 py-3 text-sm sm:grid-cols-2 xl:grid-cols-5">
    {cells.map(([label, value, hint]) => <div key={label} className="grid min-w-0 content-start gap-1">
      <dt className="text-xs text-kumo-subtle">{label}</dt>
      <dd className="m-0 min-w-0 font-medium">{value}</dd>
      {hint && <dd className="m-0 text-xs text-kumo-subtle">{hint}</dd>}
    </div>)}
  </dl>;
}

function ListBody({ list, data, text }: { list: ApiListName; data: ApiShieldData; text: string }) {
  const { t } = useTranslation();
  const entry = data[listKey(list)];
  if (!entry.available) {
    return <EmptyState compact icon={LockSimpleIcon} title={t('as_notEntitled')} description={t('as_locked_' + list)} />;
  }
  const term = text.trim().toLowerCase();
  const more = entry.total > entry.items.length
    ? <p className="m-0 border-t border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">{t('as_firstOf', { shown: entry.items.length, total: entry.total })}</p> : null;
  if (list === 'schemas') {
    const items = (entry.items as ApiSchema[]).filter((item) => !term || item.name.toLowerCase().includes(term));
    return <><SchemaTable items={items} filtered={Boolean(term)} />{more}</>;
  }
  const items = (entry.items as Array<ApiOperation | DiscoveredOperation>)
    .filter((item) => !term || (item.host + item.endpoint).toLowerCase().includes(term) || item.method.toLowerCase() === term);
  return <>{list === 'endpoints'
    ? <EndpointTable items={items as ApiOperation[]} filtered={Boolean(term)} />
    : <DiscoveryTable items={items as DiscoveredOperation[]} filtered={Boolean(term)} />}{more}</>;
}

function Endpoint({ item }: { item: { method: string; host: string; endpoint: string } }) {
  return <div className="flex min-w-0 items-center gap-2">
    <Badge variant="outline"><span className="fh-mono">{item.method}</span></Badge>
    <Trunc mono title={item.host + item.endpoint}><span className="text-kumo-subtle">{item.host}</span>{item.endpoint}</Trunc>
  </div>;
}

function EndpointTable({ items, filtered }: { items: ApiOperation[]; filtered: boolean }) {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const rows = sortRows(items, sort, {
    endpoint: (item) => item.host + item.endpoint, schema: (item) => item.schema?.action ?? null, updated: (item) => item.lastUpdated,
  }, i18n.resolvedLanguage);
  const empty = items.length ? undefined : filtered ? t('cmp_noMatches')
    : <EmptyState compact icon={PathIcon} title={t('as_empty_endpoints')} description={t('as_emptyHint_endpoints')} />;
  return <DataTable label={t('as_list_endpoints')} sort={sort} onSort={toggleSort} empty={empty}
    columns={tableColumns([t('as_col_endpoint'), t('as_col_validation'), t('as_col_updated')], ['', '16rem', '11rem'], ['endpoint', 'schema', 'updated'])}>
    {rows.map((item) => <Table.Row key={item.id} data-kb-row>
      <Table.Cell><Endpoint item={item} /></Table.Cell>
      <Table.Cell>{item.schema
        ? <div className="flex min-w-0 items-center gap-2">
          {item.schema.action && <Badge variant={ACTION_VARIANTS[item.schema.action]}>{t('as_action_' + item.schema.action)}</Badge>}
          <Trunc className="text-xs text-kumo-subtle">{item.schema.name ?? ''}</Trunc>
        </div>
        : <span className="text-kumo-subtle">{t('as_noSchema')}</span>}</Table.Cell>
      <Table.Cell><IsoDate value={item.lastUpdated} /></Table.Cell>
    </Table.Row>)}
  </DataTable>;
}

function DiscoveryTable({ items, filtered }: { items: DiscoveredOperation[]; filtered: boolean }) {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const rows = sortRows(items, sort, {
    endpoint: (item) => item.host + item.endpoint, traffic: (item) => item.traffic ? perHour(item.traffic) : null, updated: (item) => item.lastUpdated,
  }, i18n.resolvedLanguage);
  const empty = items.length ? undefined : filtered ? t('cmp_noMatches')
    : <EmptyState compact icon={ListMagnifyingGlassIcon} title={t('as_empty_discovery')} description={t('as_emptyHint_discovery')} />;
  return <DataTable label={t('as_list_discovery')} sort={sort} onSort={toggleSort} empty={empty}
    columns={tableColumns([t('as_col_endpoint'), t('as_col_foundBy'), t('as_col_traffic'), t('as_col_updated')],
      ['', '14rem', '9rem', '11rem'], ['endpoint', undefined, 'traffic', 'updated'])}>
    {rows.map((item) => <Table.Row key={item.id} data-kb-row>
      <Table.Cell><Endpoint item={item} /></Table.Cell>
      <Table.Cell><div className="flex flex-wrap gap-1">
        {item.origin.map((origin) => <Badge key={origin} variant="neutral">{t('as_origin_' + origin, { defaultValue: origin })}</Badge>)}
      </div></Table.Cell>
      <Table.Cell className="tabular-nums">{item.traffic
        ? t('as_perHour', { count: Math.round(perHour(item.traffic)), formatted: Math.round(perHour(item.traffic)).toLocaleString(i18n.resolvedLanguage) })
        : '—'}</Table.Cell>
      <Table.Cell><IsoDate value={item.lastUpdated} /></Table.Cell>
    </Table.Row>)}
  </DataTable>;
}

/** Requests per hour from Cloudflare's average over its period. */
const perHour = (traffic: { requests: number; periodSeconds: number }) =>
  traffic.periodSeconds > 0 ? traffic.requests * 3600 / traffic.periodSeconds : traffic.requests;

function SchemaTable({ items, filtered }: { items: ApiSchema[]; filtered: boolean }) {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const rows = sortRows(items, sort, { name: (item) => item.name, enabled: (item) => item.validationEnabled, created: (item) => item.createdAt }, i18n.resolvedLanguage);
  const empty = items.length ? undefined : filtered ? t('cmp_noMatches')
    : <EmptyState compact icon={FileCodeIcon} title={t('as_empty_schemas')} description={t('as_emptyHint_schemas')} />;
  return <DataTable label={t('as_list_schemas')} sort={sort} onSort={toggleSort} empty={empty}
    columns={tableColumns([t('as_col_schema'), t('as_col_kind'), t('as_col_validation'), t('as_col_uploaded')], ['', '9rem', '10rem', '11rem'],
      ['name', undefined, 'enabled', 'created'])}>
    {rows.map((item) => <Table.Row key={item.id} data-kb-row>
      <Table.Cell><Trunc mono>{item.name}</Trunc></Table.Cell>
      <Table.Cell className="text-kumo-subtle">{item.kind === 'openapi_v3' ? 'OpenAPI 3' : item.kind}</Table.Cell>
      <Table.Cell><Badge variant={item.validationEnabled ? 'success' : 'neutral'}>{t(item.validationEnabled ? 'as_validating' : 'as_notValidating')}</Badge></Table.Cell>
      <Table.Cell><IsoDate value={item.createdAt} /></Table.Cell>
    </Table.Row>)}
  </DataTable>;
}
