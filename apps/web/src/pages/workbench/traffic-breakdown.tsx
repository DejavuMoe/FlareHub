import { Button } from '@cloudflare/kumo/components/button';
import { FunnelSimpleIcon, XIcon } from '@phosphor-icons/react';
import {
  BREAKDOWN_DIMENSIONS, parseBreakdownFilter, formatBreakdownFilter, type BreakdownDimension, type BreakdownFilter, type BreakdownRange,
} from '@flarehub/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { EmptyState, SkeletonBlock } from '../../components/layout';
import { ErrorNotice } from '../../components/ui';
import { Panel, compactNumber, formatBytes } from '../../components/workbench-ui';
import { breakdownApi, breakdownKeys, type BreakdownRow } from '../../lib/api-http-breakdown';

const route = getRouteApi('/_app/zones/$zoneId');

/** A country code as a name in the person's language (`T1` is Tor, `XX` unknown). */
function useValueLabel() {
  const { t, i18n } = useTranslation();
  let regions: Intl.DisplayNames | null = null;
  try {
    regions = new Intl.DisplayNames([i18n.resolvedLanguage ?? 'en'], { type: 'region' });
  } catch {
    regions = null;
  }
  return (dimension: BreakdownDimension, value: string) => {
    if (dimension === 'country') {
      if (value === 'T1') return t('hb_tor');
      if (value === 'XX' || !value) return t('hb_unknown');
      try {
        return regions?.of(value) ?? value;
      } catch {
        return value;
      }
    }
    if (dimension === 'cache') return t('hb_cache_' + value, { defaultValue: value });
    return value;
  };
}

/** Values shown in a fixed-width font: they are codes or paths, not words. */
const MONO: ReadonlySet<BreakdownDimension> = new Set(['host', 'path', 'status', 'colo']);

function DimensionCard({ dimension, rows, total, filter, onFilter }: {
  dimension: BreakdownDimension;
  rows: BreakdownRow[];
  total: number;
  filter: BreakdownFilter | null;
  onFilter: (filter: BreakdownFilter | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const label = useValueLabel();
  const locale = i18n.resolvedLanguage;
  const max = Math.max(1, ...rows.map((row) => row.requests));
  const share = (requests: number) => (total ? (requests / total) * 100 : 0);
  const percent = (value: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: value < 10 ? 1 : 0 }).format(value) + '%';

  return <section className="panel grid content-start overflow-clip" aria-labelledby={`hb-${dimension}`}>
    <h3 id={`hb-${dimension}`} className="border-b border-kumo-hairline px-4 py-2.5 text-sm font-medium">{t('hb_dim_' + dimension)}</h3>
    {!rows.length ? <p className="px-4 py-6 text-center text-xs text-kumo-subtle">{t('hb_noRows')}</p>
      : <ol className="grid gap-0.5 p-1.5">
        {rows.map((row) => {
          const active = filter?.dimension === dimension && filter.value === row.value;
          const name = label(dimension, row.value);
          const details = t('hb_rowDetail', {
            name, requests: compactNumber(row.requests, locale), share: percent(share(row.requests)),
            visits: compactNumber(row.visits, locale), bytes: formatBytes(row.bytes, locale),
          });
          return <li key={row.value}>
            <button type="button" aria-pressed={active} title={details}
              aria-label={(active ? t('hb_clearFilterFor', { name }) : t('hb_filterBy', { name })) + ' · ' + details}
              onClick={() => onFilter(active ? null : { dimension, value: row.value })}
              className={'group grid w-full gap-1 rounded-md px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring '
                + (active ? 'bg-kumo-tint' : '')}>
              <span className="flex min-w-0 items-baseline gap-2 text-sm">
                <span className={'min-w-0 flex-1 truncate ' + (MONO.has(dimension) ? 'font-mono text-xs' : '')}>
                  {name}{dimension === 'country' && row.value !== name && <span className="ml-1.5 font-mono text-xs text-kumo-subtle">{row.value}</span>}
                </span>
                <span className="shrink-0 tabular-nums">{compactNumber(row.requests, locale)}</span>
                <span className="w-12 shrink-0 text-right text-xs tabular-nums text-kumo-subtle">{percent(share(row.requests))}</span>
              </span>
              <span className="block h-1.5 overflow-hidden rounded-full bg-kumo-recessed" aria-hidden>
                <span className={'block h-full rounded-full transition-[width] ' + (active ? 'bg-kumo-brand' : 'bg-kumo-brand/70 group-hover:bg-kumo-brand')}
                  style={{ width: `${Math.max(1.5, (row.requests / max) * 100)}%` }} />
              </span>
            </button>
          </li>;
        })}
      </ol>}
  </section>;
}

/**
 * Where the zone's requests come from and go to: the top countries, hosts, paths, status codes, cache statuses and
 * data centers. A row narrows every breakdown to its value (kept in the link as `q=dimension:value`).
 */
export function TrafficBreakdown({ zoneId, range }: { zoneId: string; range: BreakdownRange }) {
  const { t, i18n } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const label = useValueLabel();
  const locale = i18n.resolvedLanguage;
  const filter = search.q ? parseBreakdownFilter(search.q) : null;
  const setFilter = (next: BreakdownFilter | null) => void navigate({
    search: (prev) => ({ ...prev, q: next ? formatBreakdownFilter(next) : undefined }), replace: true,
  });
  const breakdown = useQuery({
    queryKey: breakdownKeys.get(zoneId, range, filter),
    queryFn: ({ signal }) => breakdownApi.get(zoneId, range, filter, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const data = breakdown.data;

  const chip = filter && <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-kumo-line py-0.5 pr-1 pl-2.5 text-xs">
    <FunnelSimpleIcon size={12} aria-hidden className="shrink-0 text-kumo-subtle" />
    <span className="truncate">{t('hb_filterChip', { dimension: t('hb_dim_' + filter.dimension), value: label(filter.dimension, filter.value) })}</span>
    <button type="button" className="grid size-5 shrink-0 place-items-center rounded-full hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring"
      aria-label={t('hb_clearFilter')} onClick={() => setFilter(null)}><XIcon size={11} aria-hidden /></button>
  </span>;

  return <Panel title={t('hb_title')} description={range === '7d' ? t('hb_description7d') : t('hb_description24h')}
    actions={chip || undefined}>
    <div className="grid gap-3 p-3 sm:p-4">
      {breakdown.isPending ? <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {BREAKDOWN_DIMENSIONS.map((dimension) => <SkeletonBlock key={dimension} className="h-72 rounded-xl" />)}
      </div>
        : breakdown.isError ? <ErrorNotice error={breakdown.error} retry={() => void breakdown.refetch()} />
          : data && (!data.total.requests
            ? filter
              ? <EmptyState compact icon={FunnelSimpleIcon} title={t('hb_noneFiltered')} description={t('hb_noneFilteredHint')}
                action={<Button size="sm" icon={XIcon} onClick={() => setFilter(null)}>{t('hb_clearFilter')}</Button>} />
              : <EmptyState compact icon={FunnelSimpleIcon} title={t('hb_none')} description={t('hb_noneHint')} />
            : <>
              <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle tabular-nums">
                <span>{t('hb_totalRequests', { value: compactNumber(data.total.requests, locale) })}</span>
                <span>{t('hb_totalVisits', { value: compactNumber(data.total.visits, locale) })}</span>
                <span>{t('hb_totalBytes', { value: formatBytes(data.total.bytes, locale) })}</span>
                <span>{t('hb_sampled')}</span>
              </p>
              <div className={'grid gap-3 transition-opacity md:grid-cols-2 xl:grid-cols-3 ' + (breakdown.isPlaceholderData ? 'opacity-60' : '')}>
                {BREAKDOWN_DIMENSIONS.map((dimension) => <DimensionCard key={dimension} dimension={dimension} rows={data.breakdowns[dimension]}
                  total={data.total.requests} filter={filter} onFilter={setFilter} />)}
              </div>
            </>)}
    </div>
  </Panel>;
}
