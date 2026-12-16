import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, CheckIcon, EyeIcon, FunnelIcon, FunnelXIcon, ProhibitIcon, PuzzlePieceIcon, ShieldWarningIcon, XIcon, type Icon,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { useId, useMemo, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../../components/data-table';
import { DetailList, EmptyState, PanelError, SkeletonBlock, SkeletonRows, Stat } from '../../../components/layout';
import { ErrorNotice, Modal } from '../../../components/ui';
import { CopyButton, Panel, PlanBadge, Segmented, compactNumber, niceCeil } from '../../../components/workbench-ui';
import {
  securityEventsApi, securityEventsKey, type EventFilterKey, type EventFilters, type EventRange, type SecurityEvent,
  type SecurityEventsOverview, type TopEntry, type TopList,
} from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey, rowAction } from '../../../lib/hotkeys';
import {
  FILTER_KEYS, TOP_LIST_FILTER, WRITTEN_KEYS, actionLabel, axisTicks, classifyAction, countryLabel, filterValueLabel, formatEventQuery, parseEventQuery,
  sourceLabel, totalsByClass, withFilter, type ActionClass,
} from './events-model';

const route = getRouteApi('/_app/zones/$zoneId');
export const EVENT_RANGES: readonly EventRange[] = ['1h', '24h', '7d', '30d'];
const DEFAULT_RANGE: EventRange = '24h';
/** `item` of an open event: `event-<Ray ID>`. */
const EVENT = 'event-';
const TOP_ORDER: readonly TopList[] = ['actions', 'sources', 'rules', 'countries', 'paths', 'hosts', 'ips', 'asns', 'userAgents'];
const CLASSES: readonly ActionClass[] = ['block', 'challenge', 'other'];
const CLASS_COLOR: Record<ActionClass, string> = {
  block: 'var(--color-kumo-danger)', challenge: 'var(--color-kumo-warning)', other: 'var(--color-kumo-badge-neutral)',
};
const CLASS_ICON: Record<ActionClass, Icon> = { block: ProhibitIcon, challenge: PuzzlePieceIcon, other: EyeIcon };
const CLASS_BADGE: Record<ActionClass, BadgeVariant> = { block: 'error', challenge: 'warning', other: 'neutral' };
/** Values Cloudflare compares without regard to case. */
const CASELESS: ReadonlySet<EventFilterKey> = new Set(['action', 'source', 'country', 'host', 'method', 'ray']);

const sameValue = (key: EventFilterKey, a: string | undefined, b: string) =>
  a !== undefined && (CASELESS.has(key) ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * Zone → Security → Events: what the WAF, rate limiting, bot and DDoS protection did, counted by action over time,
 * the most frequent values of each field, and the newest single events. Every value can be clicked to filter by
 * it; the filters, the time range and an open event (`item=event-<ray>`) live in the URL.
 */
export function SecurityEventsView({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const search = route.useSearch();
  const navigate = useNavigate();
  const range: EventRange = (EVENT_RANGES as readonly string[]).includes(search.range ?? '') ? search.range as EventRange : DEFAULT_RANGE;
  const query = search.q ?? '';
  const filters = useMemo(() => parseEventQuery(query).filters, [query]);
  const openRay = search.item?.startsWith(EVENT) ? search.item.slice(EVENT.length) : undefined;

  /** Range and filter changes are steps the Back button undoes; they close an open event. */
  const go = (next: { range?: EventRange; filters?: EventFilters }) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => {
      const nextRange = next.range ?? range;
      return {
        ...prev, tab: 'security' as const, view: 'events', item: undefined,
        range: nextRange === DEFAULT_RANGE ? undefined : nextRange, q: formatEventQuery(next.filters ?? filters) || undefined,
      };
    },
  });
  const setFilters = (next: EventFilters) => go({ filters: next });
  const setItem = (ray: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => ({ ...prev, tab: 'security' as const, view: 'events', item: ray ? EVENT + ray : undefined }), replace: !ray,
  });

  const overview = useQuery({
    queryKey: securityEventsKey(zoneId, range, filters),
    queryFn: ({ signal }) => securityEventsApi.overview(zoneId, range, filters, signal),
    // Keep the last answer on screen while a new range or filter loads, but never another zone's.
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[1] === zoneId ? previous : undefined,
  });
  const data = overview.data;

  // The search box holds what was typed until it is applied; a filter set elsewhere (a click on a value, Back)
  // replaces it.
  const [draft, setDraft] = useState(query);
  const [shown, setShown] = useState(query);
  const [unknown, setUnknown] = useState<string[]>([]);
  if (shown !== query) {
    setShown(query);
    setDraft(query);
    setUnknown([]);
  }
  const errorId = useId();

  function apply(event: FormEvent) {
    event.preventDefault();
    const parsed = parseEventQuery(draft);
    setUnknown(parsed.unknown);
    if (parsed.unknown.length) return;
    const normalized = formatEventQuery(parsed.filters);
    if (normalized === query) setDraft(query);
    else setFilters(parsed.filters);
  }

  function inputKeys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Escape' || draft === query) return;
    event.stopPropagation();
    setDraft(query);
    setUnknown([]);
  }

  const refresh = () => void overview.refetch();
  useCommands([
    { id: 'events.refresh', title: t('refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh reload security events 刷新 安全事件', run: refresh },
  ]);

  const active = FILTER_KEYS.filter((key) => filters[key]);
  const labels = useMemo(() => knownLabels(data), [data]);
  const toggle = (key: EventFilterKey, value: string) => setFilters(withFilter(filters, key, sameValue(key, filters[key], value) ? undefined : value));

  return <div className="grid gap-4">
    <Panel title={t('sev_title')} description={t('sev_description')} actions={<>
      {data && <PlanBadge id={data.zone.plan} />}
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} {...hotkey('r')}
        loading={overview.isFetching} onClick={refresh} />
    </>}>
      <div className="grid gap-3 p-4">
        <div className="flex flex-wrap items-start gap-2">
          <Segmented label={t('sev_range')} value={range} onChange={(next) => go({ range: next })}
            options={EVENT_RANGES.map((value) => ({ value, label: t('sev_range_' + value) }))} />
          <form role="search" className="flex min-w-[16rem] flex-1 gap-2" onSubmit={apply}>
            <Input size="sm" className="w-full fh-mono" aria-label={t('sev_filterLabel')} placeholder={t('sev_filterPlaceholder')}
              value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={inputKeys} spellCheck={false} autoComplete="off"
              aria-invalid={unknown.length > 0 || undefined} aria-describedby={unknown.length ? errorId : undefined} />
            <Button size="sm" type="submit" icon={FunnelIcon} disabled={draft.trim() === query && !unknown.length}>{t('sev_filterApply')}</Button>
          </form>
        </div>
        {unknown.length > 0 && <p id={errorId} role="alert" className="text-xs text-kumo-danger">
          {t('sev_filterUnknown', { tokens: unknown.join(' '), keys: WRITTEN_KEYS.join(', ') })}
        </p>}
        {active.length > 0 && <ul className="flex flex-wrap items-center gap-1.5" aria-label={t('sev_filterLabel')}>
          {active.map((key) => {
            const value = filterValueLabel(t, key, filters[key]!, language, labels[key]?.get(filters[key]!.toLowerCase().replace(key === 'asn' ? /^as/ : /^$/, '')));
            return <li key={key} className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-kumo-line bg-kumo-recessed pl-2 pr-0.5 text-xs">
              <span className="shrink-0 text-kumo-subtle">{t('sev_key_' + key)}</span>
              <span className="min-w-0 truncate font-medium" title={filters[key]}>{value}</span>
              <button type="button" className="grid size-6 shrink-0 cursor-pointer place-items-center rounded text-kumo-subtle hover:bg-kumo-fill hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/80"
                aria-label={t('sev_removeFilter', { name: `${t('sev_key_' + key)} ${value}` })} onClick={() => setFilters(withFilter(filters, key, undefined))}>
                <XIcon size={12} aria-hidden />
              </button>
            </li>;
          })}
          {active.length > 1 && <li><Button size="xs" variant="ghost" icon={FunnelXIcon} onClick={() => setFilters({})}>{t('sev_clearFilters')}</Button></li>}
        </ul>}
      </div>
    </Panel>

    {overview.isPending ? <EventsSkeleton />
      : !data ? <Panel><PanelError error={overview.error} retry={refresh} /></Panel>
        : <div className={'grid gap-4 transition-opacity' + (overview.isPlaceholderData ? ' opacity-60' : '')} aria-busy={overview.isFetching || undefined}>
          {overview.isError && <ErrorNotice error={overview.error} retry={refresh} />}
          {results(data)}
        </div>}

    {openRay && <EventDialog zoneId={zoneId} ray={openRay} listed={data?.events.find((event) => event.ray === openRay)}
      waiting={!data || overview.isPlaceholderData} onClose={() => setItem(undefined)}
      onFilter={(key, value) => setFilters(withFilter(filters, key, value))} />}
  </div>;

  function results(data: SecurityEventsOverview) {
    if (!data.available) {
      return <Panel><EmptyState icon={ShieldWarningIcon} title={t('sev_unavailable')} description={t('sev_unavailableDescription')} /></Panel>;
    }
    if (data.total === 0) {
      return <Panel>{active.length
        ? <EmptyState icon={FunnelIcon} title={t('sev_noMatches')} description={t('sev_noMatchesDescription')}
          action={<Button size="sm" icon={FunnelXIcon} onClick={() => setFilters({})}>{t('sev_clearFilters')}</Button>} />
        : <EmptyState icon={ShieldWarningIcon} title={t('sev_noEvents')} description={t('sev_noEventsDescription')} />}
        {data.clamped && <p className="px-4 pb-4 text-center text-xs text-kumo-subtle">{t('sev_clamped', { since: formatTime(data.since, language) })}</p>}
      </Panel>;
    }
    const totals = totalsByClass(data.series);
    const estimated = data.basis === 'sample';
    const share = (value: number) => new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: value / data.total < 0.01 ? 1 : 0 })
      .format(data.total ? value / data.total : 0);
    return <>
      {(estimated || data.clamped) && <div className="grid gap-2">
        {estimated && <Banner variant="default" size="sm"
          description={t('sev_sampleNote', { n: data.sampleSize ?? data.events.length }) + (data.sampleComplete === false ? ' ' + t('sev_sampleIncomplete') : '')} />}
        {data.clamped && <Banner variant="default" size="sm" description={t('sev_clamped', { since: formatTime(data.since, language) })} />}
      </div>}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat icon={ShieldWarningIcon} value={formatCount(data.total, language, estimated)}
          label={<>{t('sev_total')}{estimated && <Badge variant="outline" className="ml-1.5">{t('sev_estimated')}</Badge>}</>} />
        {CLASSES.map((name) => <Stat key={name} icon={CLASS_ICON[name]} label={t('sev_class_' + name)}
          value={formatCount(totals[name], language, estimated)} hint={t('sev_share', { share: share(totals[name]) })} />)}
      </div>
      <Panel><div className="p-3 sm:p-4">
        <EventsChart title={t('sev_chart')} points={data.series} bucket={data.bucket} />
      </div></Panel>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {TOP_ORDER.filter((list) => data.top[list]).map((list) => <TopListPanel key={list} list={list} entries={data.top[list]!}
          total={data.total} estimated={estimated} selected={filters[TOP_LIST_FILTER[list]]} onSelect={(value) => toggle(TOP_LIST_FILTER[list], value)} />)}
      </div>
      <EventsTable data={data} onOpen={setItem} />
    </>;
  }
}

function EventsSkeleton() {
  return <>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {[0, 1, 2, 3].map((index) => <SkeletonBlock key={index} className="h-[5.5rem] rounded-xl" />)}
    </div>
    <div className="panel p-4"><SkeletonBlock className="h-48" /></div>
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {[0, 1, 2].map((index) => <div key={index} className="panel"><SkeletonRows rows={5} columns={2} /></div>)}
    </div>
  </>;
}

/** Rule descriptions and ASN names the answer carries, to label filter chips. */
function knownLabels(data: SecurityEventsOverview | undefined): Partial<Record<EventFilterKey, Map<string, string>>> {
  const rules = new Map<string, string>();
  const asns = new Map<string, string>();
  for (const entry of data?.top.rules ?? []) if (entry.label) rules.set(entry.value.toLowerCase(), entry.label);
  for (const entry of data?.top.asns ?? []) if (entry.label) asns.set(entry.value.toLowerCase(), entry.label);
  for (const event of data?.events ?? []) {
    if (event.ruleId && event.description) rules.set(event.ruleId.toLowerCase(), event.description);
    if (event.asn && event.asnName) asns.set(event.asn.toLowerCase(), event.asnName);
  }
  return { ruleId: rules, asn: asns };
}

function formatCount(value: number, language: string | undefined, estimated: boolean) {
  const text = new Intl.NumberFormat(language).format(Math.round(value));
  return estimated && value > 0 ? '≈ ' + text : text;
}

function formatTime(at: string, language: string | undefined, seconds = false) {
  return new Date(at).toLocaleString(language, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}),
  });
}

// ---- Chart ------------------------------------------------------------------------------------------------

/**
 * Stacked columns, one per minute, hour or day: blocked at the base, then challenged, then the rest. Hover or
 * focus (then the arrow keys) shows all three counts of a column.
 */
function EventsChart({ title, points, bucket }: { title: string; points: SecurityEventsOverview['series']; bucket: SecurityEventsOverview['bucket'] }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const [active, setActive] = useState<number | null>(null);
  const width = 960;
  const height = 200;
  const pad = { top: 10, right: 8, bottom: 22, left: 44 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const baseline = pad.top + innerH;
  const max = niceCeil(Math.max(1, ...points.map((point) => point.block + point.challenge + point.other)));
  const band = innerW / Math.max(1, points.length);
  const barW = Math.min(24, Math.max(1, band - 2));
  const x = (index: number) => pad.left + (index + 0.5) * band;
  const y = (value: number) => baseline - (value / max) * innerH;
  // Day buckets start at midnight UTC; minutes and hours read in local time.
  const utc = bucket === 'day' ? { timeZone: 'UTC' } : {};
  const dateOf = (ts: number) => new Date(ts).toLocaleDateString(language, { month: 'short', day: 'numeric', ...utc });
  const timeOf = (ts: number) => new Date(ts).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });
  const ticks = axisTicks(points, bucket);
  const tickLabel = (ts: number) => bucket === 'day' || (bucket === 'hour' && points.length > 48) ? dateOf(ts) : timeOf(ts);
  const pointLabel = (ts: number) => bucket === 'day' ? dateOf(ts) : `${dateOf(ts)} ${timeOf(ts)}`;
  const shown = active === null ? undefined : points[active];

  function keys(event: KeyboardEvent<SVGSVGElement>) {
    const last = points.length - 1;
    const next = { ArrowRight: (active ?? -1) + 1, ArrowLeft: (active ?? last + 1) - 1, Home: 0, End: last }[event.key];
    if (next === undefined || last < 0) return;
    event.preventDefault();
    setActive(Math.min(last, Math.max(0, next)));
  }

  return <figure className="grid gap-2">
    <figcaption className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm font-medium">{title}</span>
      <span className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle">
        {CLASSES.map((name) => <span key={name} className="flex items-center gap-1.5">
          <span aria-hidden className="size-2.5 rounded-[3px]" style={{ background: CLASS_COLOR[name] }} />{t('sev_class_' + name)}
        </span>)}
      </span>
    </figcaption>
    <div className="relative">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/80"
        role="img" aria-label={title} tabIndex={0} onKeyDown={keys} onFocus={() => setActive((current) => current ?? points.length - 1)}
        onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)}>
        <g className="chart-grid">
          {[0, 0.5, 1].map((ratio) => <line key={ratio} x1={pad.left} x2={width - pad.right} y1={y(ratio * max)} y2={y(ratio * max)} strokeDasharray="3 3" />)}
        </g>
        {[0, 0.5, 1].map((ratio) => <text key={ratio} className="chart-axis" x={pad.left - 6} y={y(ratio * max) + 3} textAnchor="end">
          {compactNumber(ratio * max, language)}
        </text>)}
        {ticks.map((index) => <text key={index} className="chart-axis" x={x(index)} y={height - 6} textAnchor="middle">{tickLabel(points[index]!.ts)}</text>)}
        {points.map((point, index) => <g key={point.ts} onPointerEnter={() => setActive(index)}>
          <rect x={pad.left + index * band} y={pad.top} width={band} height={innerH} fill={index === active ? 'var(--color-kumo-fill)' : 'transparent'} opacity={0.6} />
          {stack(point, index).map((segment) => <path key={segment.name} d={segment.d} fill={CLASS_COLOR[segment.name]} />)}
        </g>)}
      </svg>
      <p role="status" className="sr-only">{shown ? `${pointLabel(shown.ts)}: ${CLASSES.map((name) => `${t('sev_class_' + name)} ${Math.round(shown[name])}`).join(', ')}` : ''}</p>
      {shown && <div aria-hidden className="pointer-events-none absolute top-0 z-10 min-w-36 -translate-x-1/2 rounded-lg border border-kumo-line bg-kumo-base px-3 py-2 text-xs shadow-md"
        style={{ left: `clamp(4.5rem, ${(x(active!) / width) * 100}%, calc(100% - 4.5rem))` }}>
        <p className="mb-1 text-kumo-subtle">{pointLabel(shown.ts)}</p>
        {CLASSES.map((name) => <p key={name} className="flex items-center gap-2">
          <span aria-hidden className="h-0.5 w-3 rounded" style={{ background: CLASS_COLOR[name] }} />
          <strong className="tabular-nums">{new Intl.NumberFormat(language).format(Math.round(shown[name]))}</strong>
          <span className="text-kumo-subtle">{t('sev_class_' + name)}</span>
        </p>)}
      </div>}
    </div>
  </figure>;

  /** The column's segments from the baseline up, a 2px gap between them, the top one rounded. */
  function stack(point: SecurityEventsOverview['series'][number], index: number) {
    const left = x(index) - barW / 2;
    const present = CLASSES.filter((name) => point[name] > 0);
    let cursor = baseline;
    return present.map((name, position) => {
      const top = Math.min(cursor - 0.5, y(totalUpTo(point, name)));
      const bottom = position === 0 ? cursor : Math.max(top + 0.5, cursor - 2);
      cursor = top;
      const radius = position === present.length - 1 ? Math.min(4, barW / 2, bottom - top) : 0;
      const d = radius > 0
        ? `M${left},${bottom}V${top + radius}Q${left},${top} ${left + radius},${top}H${left + barW - radius}Q${left + barW},${top} ${left + barW},${top + radius}V${bottom}Z`
        : `M${left},${bottom}V${top}H${left + barW}V${bottom}Z`;
      return { name, d };
    });
  }
}

function totalUpTo(point: Record<ActionClass, number>, name: ActionClass) {
  let sum = 0;
  for (const current of CLASSES) {
    sum += point[current];
    if (current === name) break;
  }
  return sum;
}

// ---- Top lists --------------------------------------------------------------------------------------------

function TopListPanel({ list, entries, total, estimated, selected, onSelect }: {
  list: TopList;
  entries: TopEntry[];
  total: number;
  estimated: boolean;
  selected: string | undefined;
  onSelect: (value: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const key = TOP_LIST_FILTER[list];
  const mono = list === 'ips' || list === 'paths' || list === 'userAgents' || list === 'hosts';
  return <Panel title={t('sev_top_' + list)} className="min-w-0">
    {entries.length === 0 ? <p className="px-4 pb-4 text-sm text-kumo-subtle">{t('sev_topEmpty')}</p>
      : <ul className="grid px-2 pb-2">
        {entries.map((entry) => {
          const label = topLabel(t, list, entry, language);
          const pressed = sameValue(key, selected, entry.value);
          const ratio = total ? Math.min(1, entry.count / total) : 0;
          return <li key={entry.value}>
            <button type="button" aria-pressed={pressed} title={t('sev_filterBy', { value: label })} onClick={() => onSelect(entry.value)}
              className={'group grid w-full cursor-pointer gap-1 rounded-md px-2 py-1.5 text-left text-sm hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/80'
                + (pressed ? ' bg-kumo-tint' : '')}>
              <span className="flex min-w-0 items-center gap-2">
                {list === 'actions' && <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: CLASS_COLOR[classifyAction(entry.value)] }} />}
                <span className={'min-w-0 flex-1 truncate' + (mono ? ' fh-mono text-[0.8125rem]' : '')}>{label}</span>
                {pressed && <CheckIcon size={14} className="shrink-0 text-kumo-brand" aria-hidden />}
                <span className="shrink-0 tabular-nums text-kumo-subtle">{formatCount(entry.count, language, estimated)}</span>
              </span>
              {list === 'rules' && entry.source && <span className="truncate text-xs text-kumo-subtle">{sourceLabel(t, entry.source)}</span>}
              <span aria-hidden className="h-1 overflow-hidden rounded-full bg-kumo-fill">
                <span className="block h-full rounded-full bg-kumo-badge-neutral" style={{ width: `${Math.max(ratio * 100, 1)}%` }} />
              </span>
            </button>
          </li>;
        })}
      </ul>}
  </Panel>;
}

function topLabel(t: TFunction, list: TopList, entry: TopEntry, language: string | undefined) {
  if (list === 'rules') return entry.label || entry.value;
  return filterValueLabel(t, TOP_LIST_FILTER[list], entry.value, language, entry.label) || '—';
}

// ---- Events -----------------------------------------------------------------------------------------------

function ActionBadge({ action }: { action: string }) {
  const { t } = useTranslation();
  return <Badge variant={CLASS_BADGE[classifyAction(action)]}>{actionLabel(t, action)}</Badge>;
}

function EventsTable({ data, onOpen }: { data: SecurityEventsOverview; onOpen: (ray: string) => void }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const columns: TableColumn[] = [
    { header: t('sev_col_time'), width: '10.5rem' },
    { header: t('sev_col_action'), width: '10rem' },
    { header: t('sev_col_service') },
    { header: t('sev_col_client'), width: '14rem' },
    { header: t('sev_col_request') },
  ];
  const description = t('sev_eventsDescription') + (data.eventsSince > data.since ? ' ' + t('sev_eventsSince', { since: formatTime(data.eventsSince, language) }) : '');
  return <Panel title={t('sev_events')} description={description}>
    <DataTable label={t('sev_events')} columns={columns} minWidth="62rem" empty={data.events.length ? undefined : t('sev_topEmpty')}>
      {data.events.map((event) => <Table.Row key={event.ray}>
        <Table.Cell>
          <button type="button" className="cursor-pointer whitespace-nowrap text-kumo-link hover:underline" {...rowAction('open')}
            aria-label={t('sev_viewEvent', { ray: event.ray })} onClick={() => onOpen(event.ray)}>
            {formatTime(event.at, language, true)}
          </button>
        </Table.Cell>
        <Table.Cell><ActionBadge action={event.action} /></Table.Cell>
        <Table.Cell>
          <span className="block truncate">{sourceLabel(t, event.source)}</span>
          {event.description && <span className="block truncate text-xs text-kumo-subtle" title={event.description}>{event.description}</span>}
        </Table.Cell>
        <Table.Cell>
          <span className="block truncate fh-mono text-[0.8125rem]" title={event.ip}>{event.ip}</span>
          <span className="block truncate text-xs text-kumo-subtle">{[event.country, event.asn && `AS${event.asn}`].filter(Boolean).join(' · ')}</span>
        </Table.Cell>
        <Table.Cell>
          <span className="block truncate text-xs text-kumo-subtle">{event.method} {event.host}</span>
          <span className="block truncate fh-mono text-[0.8125rem]" title={event.path + event.query}>{event.path}{event.query}</span>
        </Table.Cell>
      </Table.Row>)}
    </DataTable>
  </Panel>;
}

/**
 * One event. It comes from the list on screen; a link to an event that is not there (shared, or older than the
 * range) looks it up by Ray ID over everything Cloudflare keeps.
 */
function EventDialog({ zoneId, ray, listed, waiting, onClose, onFilter }: {
  zoneId: string;
  ray: string;
  listed: SecurityEvent | undefined;
  /** The list is still loading: wait before looking the event up on its own. */
  waiting: boolean;
  onClose: () => void;
  onFilter: (key: EventFilterKey, value: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const filters = { ray };
  const lookup = useQuery({
    queryKey: securityEventsKey(zoneId, '30d', filters),
    queryFn: ({ signal }) => securityEventsApi.overview(zoneId, '30d', filters, signal),
    enabled: !listed && !waiting,
  });
  const event = listed ?? lookup.data?.events[0];

  const filterButton = (key: EventFilterKey, value: string, shown?: string) => value
    ? <Button size="xs" variant="ghost" shape="square" icon={FunnelIcon} className="shrink-0"
      aria-label={t('sev_filterBy', { value: shown ?? filterValueLabel(t, key, value, language) })} title={t('sev_filterBy', { value: shown ?? value })}
      onClick={() => onFilter(key, value)} />
    : null;
  const line = (content: ReactNode, filter?: ReactNode, mono = false) => <span className="flex min-w-0 items-center gap-1">
    <span className={'min-w-0 [overflow-wrap:anywhere]' + (mono ? ' fh-mono text-[0.8125rem]' : '')}>{content}</span>{filter}
  </span>;

  return <Modal title={t('sev_eventTitle', { ray })} size="lg" onClose={onClose}
    description={event ? formatTime(event.at, language, true) : undefined}>
    {event ? <div className="grid gap-4">
      <DetailList items={[
        [t('sev_col_action'), line(<ActionBadge action={event.action} />, filterButton('action', event.action, actionLabel(t, event.action)))],
        [t('sev_col_service'), line(sourceLabel(t, event.source), filterButton('source', event.source, sourceLabel(t, event.source)))],
        Boolean(event.description || event.ruleId) && [t('sev_detail_rule'), line(event.description || event.ruleId, filterButton('ruleId', event.ruleId, event.description || undefined))],
        Boolean(event.ruleId) && [t('sev_detail_ruleId'), line(event.ruleId, undefined, true)],
        Boolean(event.rulesetId) && [t('sev_detail_ruleset'), line(event.rulesetId, undefined, true)],
        [t('sev_detail_client'), <span className="grid gap-0.5">
          {line(event.ip, filterButton('ip', event.ip), true)}
          {event.country && line(countryLabel(t, event.country, language), filterButton('country', event.country))}
          {event.asn && line(`AS${event.asn}${event.asnName ? ` ${event.asnName}` : ''}`, filterButton('asn', event.asn, `AS${event.asn}`))}
        </span>],
        [t('sev_detail_request'), <span className="grid gap-0.5">
          {line(`${event.method} ${event.protocol}`.trim(), filterButton('method', event.method))}
          {line(event.host, filterButton('host', event.host), true)}
          {line(event.path + event.query, filterButton('path', event.path), true)}
        </span>],
        Boolean(event.userAgent) && [t('sev_key_userAgent'), line(event.userAgent, filterButton('userAgent', event.userAgent, event.userAgent.slice(0, 40)), true)],
        Boolean(event.referer) && [t('sev_detail_referer'), line(event.referer, undefined, true)],
        Boolean(event.colo) && [t('sev_detail_colo'), event.colo],
        event.edgeStatus ? [t('sev_detail_status'), String(event.edgeStatus)] : null,
        event.originStatus ? [t('sev_detail_origin'), String(event.originStatus)] : null,
        event.sampleInterval > 1 && [t('sev_detail_sample'), t('sev_detail_requests', { n: event.sampleInterval })],
      ]} />
      <div className="flex justify-end"><CopyButton text={event.ray} label={t('sev_copyRay')} /></div>
    </div>
      : lookup.isError ? <ErrorNotice error={lookup.error} retry={() => void lookup.refetch()} />
        : lookup.data ? <p className="text-sm text-kumo-subtle">{t('sev_eventNotFound')}</p>
          : <SkeletonRows rows={6} columns={2} />}
  </Modal>;
}
