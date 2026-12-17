import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CookieIcon, FileJsIcon, LockSimpleIcon, PlugsConnectedIcon, ShieldCheckIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PlanLocked, ReadOnlyNote, useCan } from '../../../components/access';
import { Trunc } from '../../../components/compute-ui';
import { DataTable, tableColumns } from '../../../components/data-table';
import { ClampedCode, EmptyState, PanelError, SearchField, SkeletonRows, Toolbar } from '../../../components/layout';
import { IsoDate } from '../../../components/platform-ui';
import { Panel, PlanBadge, Segmented } from '../../../components/workbench-ui';
import { queryClient, type PlanId } from '../../../lib/api';
import {
  clientSecurityApi, clientSecurityKey, type ClientConnection, type ClientCookie, type ClientPolicy, type ClientScript, type ClientSecurityView as ClientSecurityData,
  type ShieldList,
} from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { useSearchText } from '../../../lib/search-state';
import { sortRows, useUrlSort } from '../../../lib/table-sort';
import { notifyChange, zoneSnapshotsKey } from './change-toast';

const route = getRouteApi('/_app/zones/$zoneId');

export const CLIENT_LISTS = ['scripts', 'connections', 'cookies', 'policies'] as const;
export type ClientListName = (typeof CLIENT_LISTS)[number];

const LIST_ICONS = { scripts: FileJsIcon, connections: PlugsConnectedIcon, cookies: CookieIcon, policies: ShieldCheckIcon } as const;

/**
 * Security tab, Client-side security section (formerly Page Shield): what runs in visitors' browsers. The switch
 * (snapshotted, its toast rolls it back) and what Cloudflare has seen: scripts, the connections they open, the
 * cookies the site sets and the content security policies. `tool` picks the list; `q` filters it, `sort` orders it.
 * Malicious scripts and connections (reported with the Advanced add-on) come first and raise a banner.
 */
export function ClientSecurityView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('tweaks:write');
  const search = route.useSearch();
  const navigate = useNavigate();
  const list: ClientListName = CLIENT_LISTS.find((value) => value === search.tool) ?? 'scripts';
  const setList = (next: ClientListName) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => ({ ...prev, tab: 'security' as const, tool: next === 'scripts' ? undefined : next, q: undefined, sort: undefined }),
    replace: true,
  });
  const [text, setText] = useSearchText('q');
  const key = clientSecurityKey(zoneId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => clientSecurityApi.get(zoneId, signal) });
  const data = query.data;

  const toggle = useMutation(optimistic(key, (cached: ClientSecurityData, enabled: boolean) => cached.settings
    ? { ...cached, settings: { ...cached.settings, enabled } } : cached, {
    mutationFn: (enabled) => clientSecurityApi.setEnabled(zoneId, enabled),
    failed: t('cs_failed'),
    invalidate: [zoneSnapshotsKey(zoneId)],
    onSuccess: (result, enabled) => {
      queryClient.setQueryData<ClientSecurityData>(key, (cached) => cached?.settings ? { ...cached, settings: { ...cached.settings, enabled: result.enabled } } : cached);
      notifyChange(t, t(enabled ? 'cs_turnedOn' : 'cs_turnedOff', { zone: data?.zone.name ?? '' }), result, [key, zoneSnapshotsKey(zoneId)]);
    },
  }));

  useCommands([
    { id: 'client.refresh', title: t('cs_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh page shield client side scripts 刷新 客户端',
      run: () => void query.refetch() },
    ...CLIENT_LISTS.filter((value) => value !== list).map((value) => ({
      id: 'client.list.' + value, title: t('cs_show_' + value), icon: LIST_ICONS[value], keywords: `page shield client side ${value} 客户端安全`,
      run: () => setList(value),
    })),
  ]);

  const settings = data?.settings;
  const flagged = data ? [
    ...(data.scripts.available ? data.scripts.items : []), ...(data.connections.available ? data.connections.items : []),
  ].filter((item) => item.malicious) : [];

  return <Panel title={t('cs_title')} description={t('cs_description')} actions={<>
    {data && <PlanBadge id={data.zone.plan} />}
    {settings && <label className="flex items-center gap-2 text-sm">
      <Switch aria-label={t('cs_enabledOf', { zone: data?.zone.name ?? '' })} checked={settings.enabled} disabled={!canWrite || toggle.isPending}
        onCheckedChange={(enabled) => toggle.mutate(enabled)} />
      <span>{t(settings.enabled ? 'cs_on' : 'cs_off')}</span>
    </label>}
    <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} {...hotkey('r')}
      loading={query.isFetching} onClick={() => void query.refetch()} />
  </>}>
    {query.isPending ? <SkeletonRows rows={5} columns={4} />
      : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
        : !data || !settings ? <EmptyState icon={LockSimpleIcon} title={t('cs_unavailable')} description={t('cs_unavailableHint')} />
          : <>
            {!canWrite && <ReadOnlyNote needs="tweaks:write" className="border-b border-kumo-hairline px-4 py-2" />}
            {!settings.enabled && <div className="border-b border-kumo-hairline px-4 py-2.5">
              <Banner variant="default" size="sm" description={t('cs_offBanner')} />
            </div>}
            {flagged.length > 0 && <div className="border-b border-kumo-hairline px-4 py-2.5">
              <Banner variant="error" size="sm" title={t('cs_flaggedTitle', { count: flagged.length })}
                description={t('cs_flaggedHint', { hosts: [...new Set(flagged.map((item) => item.host))].join(', ') })} />
            </div>}
            <Toolbar end={<SettingsSummary settings={settings} />}>
              <Segmented label={t('cs_lists')} value={list} onChange={setList}
                options={CLIENT_LISTS.map((value) => ({ value, label: <ListLabel name={t('cs_list_' + value)} list={data[value]} /> }))} />
              {data[list].available && list !== 'policies' && <SearchField value={text} onChange={setText} placeholder={t('cs_search_' + list)} />}
            </Toolbar>
            <ListBody list={list} data={data} text={text} plan={data.zone.plan} />
          </>}
  </Panel>;
}

function ListLabel({ name, list }: { name: string; list: ShieldList<unknown> }) {
  return <span className="inline-flex items-center gap-1.5">
    {name}
    {list.available ? <span className="tabular-nums text-kumo-subtle">{list.total.toLocaleString()}</span> : <LockSimpleIcon size={12} aria-hidden className="text-kumo-subtle" />}
  </span>;
}

function SettingsSummary({ settings }: { settings: NonNullable<ClientSecurityData['settings']> }) {
  const { t } = useTranslation();
  return <span className="hidden text-xs text-kumo-subtle lg:inline">
    {t(settings.useCloudflareReportingEndpoint ? 'cs_reportsCloudflare' : 'cs_reportsOwn')} · {t(settings.useConnectionUrlPath ? 'cs_pathsOn' : 'cs_pathsOff')}
  </span>;
}

function ListBody({ list, data, text, plan }: { list: ClientListName; data: ClientSecurityData; text: string; plan: PlanId }) {
  const { t } = useTranslation();
  const entry = data[list];
  if (!entry.available) {
    return entry.reason === 'plan'
      ? <PlanLocked need={entry.minPlan} current={plan} description={t('cs_locked_' + list)} />
      : <EmptyState compact icon={LockSimpleIcon} title={t(list === 'policies' ? 'cs_needsAdvanced' : 'cs_notEntitled')} description={t('cs_locked_' + list)} />;
  }
  const term = text.trim().toLowerCase();
  const more = entry.total > entry.items.length
    ? <p className="m-0 border-t border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">{t('cs_newestOf', { shown: entry.items.length, total: entry.total })}</p> : null;
  switch (list) {
    case 'scripts': {
      const items = (entry.items as ClientScript[]).filter((item) => !term || item.url.toLowerCase().includes(term));
      return <><ScriptTable items={items} kind="scripts" filtered={Boolean(term)} />{more}</>;
    }
    case 'connections': {
      const items = (entry.items as ClientConnection[]).filter((item) => !term || item.url.toLowerCase().includes(term));
      return <><ScriptTable items={items} kind="connections" filtered={Boolean(term)} />{more}</>;
    }
    case 'cookies': {
      const items = (entry.items as ClientCookie[]).filter((item) => !term || item.name.toLowerCase().includes(term) || item.host.toLowerCase().includes(term));
      return <><CookieTable items={items} filtered={Boolean(term)} />{more}</>;
    }
    default:
      return <PolicyList items={entry.items as ClientPolicy[]} />;
  }
}

/** Scripts and connections: the URL, where it was first seen, and when. Malicious ones carry their categories. */
function ScriptTable({ items, kind, filtered }: { items: Array<ClientScript | ClientConnection>; kind: 'scripts' | 'connections'; filtered: boolean }) {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const rows = sortRows(items, sort, {
    url: (item) => item.url, host: (item) => item.host, first: (item) => item.firstSeenAt, last: (item) => item.lastSeenAt,
  }, i18n.resolvedLanguage);
  const empty = items.length ? undefined : filtered ? t('cmp_noMatches') : <EmptyState compact icon={kind === 'scripts' ? FileJsIcon : PlugsConnectedIcon}
    title={t('cs_empty_' + kind)} description={t('cs_emptyHint_' + kind)} />;
  return <DataTable label={t('cs_list_' + kind)} sort={sort} onSort={toggleSort} empty={empty}
    columns={tableColumns([t(kind === 'scripts' ? 'cs_col_script' : 'cs_col_connection'), t('cs_col_host'), t('cs_col_firstSeen'), t('cs_col_lastSeen')],
      ['', '15rem', '11rem', '11rem'], ['url', 'host', 'first', 'last'])}>
    {rows.map((item) => <Table.Row key={item.id} data-kb-row>
      <Table.Cell>
        <div className="grid min-w-0 gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            {item.malicious && <Badge variant="error">{t('cs_malicious')}</Badge>}
            <Trunc mono title={item.url}>{item.url}</Trunc>
          </div>
          <span className="truncate text-xs text-kumo-subtle">
            {item.malicious?.length ? item.malicious.join(', ') + ' · ' : ''}
            {'score' in item && item.score !== null && item.malicious ? t('cs_score', { score: item.score }) + ' · ' : ''}
            {item.firstPageUrl ? t('cs_firstOn', { page: pagePath(item.firstPageUrl) }) : ''}
            {item.pageCount > 1 ? ' · ' + t('cs_pages', { count: item.pageCount }) : ''}
          </span>
        </div>
      </Table.Cell>
      <Table.Cell><Trunc mono>{item.host}</Trunc></Table.Cell>
      <Table.Cell><IsoDate value={item.firstSeenAt} /></Table.Cell>
      <Table.Cell><IsoDate value={item.lastSeenAt} /></Table.Cell>
    </Table.Row>)}
  </DataTable>;
}

/** Path of a page URL, or the URL when it does not parse. */
function pagePath(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.pathname + parsed.search;
  } catch {
    return url;
  }
}

function CookieTable({ items, filtered }: { items: ClientCookie[]; filtered: boolean }) {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const rows = sortRows(items, sort, { name: (item) => item.name, host: (item) => item.host, last: (item) => item.lastSeenAt }, i18n.resolvedLanguage);
  const empty = items.length ? undefined : filtered ? t('cmp_noMatches') : <EmptyState compact icon={CookieIcon} title={t('cs_empty_cookies')} description={t('cs_emptyHint_cookies')} />;
  return <DataTable label={t('cs_list_cookies')} sort={sort} onSort={toggleSort} empty={empty}
    columns={tableColumns([t('cs_col_cookie'), t('cs_col_host'), t('cs_col_attributes'), t('cs_col_lifetime'), t('cs_col_lastSeen')],
      ['', '13rem', '16rem', '9rem', '11rem'], ['name', 'host', undefined, undefined, 'last'])}>
    {rows.map((item) => <Table.Row key={item.id} data-kb-row>
      <Table.Cell>
        <div className="flex min-w-0 items-center gap-2">
          <Trunc mono>{item.name}</Trunc>
          <Badge variant={item.type === 'first_party' ? 'neutral' : 'outline'}>{t(item.type === 'first_party' ? 'cs_firstParty' : 'cs_unknownParty')}</Badge>
        </div>
      </Table.Cell>
      <Table.Cell><Trunc mono>{item.domain || item.host}</Trunc></Table.Cell>
      <Table.Cell><CookieAttributes cookie={item} /></Table.Cell>
      <Table.Cell className="text-kumo-subtle">{lifetime(t, item)}</Table.Cell>
      <Table.Cell><IsoDate value={item.lastSeenAt} /></Table.Cell>
    </Table.Row>)}
  </DataTable>;
}

/** Secure, HttpOnly and SameSite; a missing Secure or HttpOnly is what a reviewer looks for, so it stands out. */
function CookieAttributes({ cookie }: { cookie: ClientCookie }) {
  const { t } = useTranslation();
  const flag = (value: boolean | null, label: string): ReactNode => value === null ? null
    : value ? <Badge variant="neutral">{label}</Badge> : <Badge variant="warning">{t('cs_without', { attribute: label })}</Badge>;
  return <div className="flex flex-wrap gap-1">
    {flag(cookie.secure, 'Secure')}
    {flag(cookie.httpOnly, 'HttpOnly')}
    {cookie.sameSite && <Badge variant="outline">SameSite={cookie.sameSite[0]!.toUpperCase() + cookie.sameSite.slice(1)}</Badge>}
  </div>;
}

function lifetime(t: TFunction, cookie: ClientCookie) {
  if (cookie.maxAge !== null) {
    const days = cookie.maxAge / 86_400;
    return days >= 1 ? t('cs_days', { count: Math.round(days) }) : t('cs_minutes', { count: Math.max(1, Math.round(cookie.maxAge / 60)) });
  }
  if (cookie.expires) {
    const days = (Date.parse(cookie.expires) - Date.now()) / 86_400_000;
    return Number.isFinite(days) ? t('cs_days', { count: Math.max(0, Math.round(days)) }) : '—';
  }
  return t('cs_session');
}

function PolicyList({ items }: { items: ClientPolicy[] }) {
  const { t } = useTranslation();
  if (!items.length) return <EmptyState compact icon={ShieldCheckIcon} title={t('cs_empty_policies')} description={t('cs_emptyHint_policies')} />;
  return <ul className="m-0 grid list-none p-0">
    {items.map((policy) => <li key={policy.id} data-kb-row className="grid gap-1.5 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{policy.description || t('cs_untitledPolicy')}</span>
        <Badge variant={policy.action === 'allow' ? 'info' : 'neutral'}>{t('cs_action_' + policy.action, { defaultValue: policy.action })}</Badge>
        <Badge variant={policy.enabled ? 'success' : 'neutral'}>{t(policy.enabled ? 'cs_policyOn' : 'cs_policyOff')}</Badge>
      </div>
      <div className="grid gap-1 text-xs sm:grid-cols-[6rem_minmax(0,1fr)] sm:items-baseline">
        <span className="text-kumo-subtle">{t('cs_policyWhen')}</span><ClampedCode text={policy.expression} lines={2} />
        <span className="text-kumo-subtle">{t('cs_policyValue')}</span><ClampedCode text={policy.value} lines={3} />
      </div>
    </li>)}
  </ul>;
}

