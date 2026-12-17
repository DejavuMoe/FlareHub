import { Button } from '@cloudflare/kumo/components/button';
import { Pagination } from '@cloudflare/kumo/components/pagination';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CaretDownIcon, CaretUpDownIcon, CaretUpIcon } from '@phosphor-icons/react';
import {
  elementScroll, observeElementOffset, observeElementRect, observeWindowOffset, observeWindowRect, useVirtualizer, windowScroll,
} from '@tanstack/react-virtual';
import { cloneElement, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useDensity } from '../lib/preferences';
import type { SortState } from '../lib/table-sort';
import { SkeletonRows } from './layout';

export interface TableColumn {
  header: ReactNode;
  /** CSS width of the column (`7rem`, `22%`). Columns without one share what is left. */
  width?: string;
  className?: string;
  /** Makes the header a sort control. The key is what `sort` and `onSort` speak; needs a text `header` or `sortLabel`. */
  sortKey?: string;
  /** Name of the column for assistive technology when `header` is not text. */
  sortLabel?: string;
}

/** Zips header cells with column widths (an empty width leaves the column flexible) and sort keys. */
export function tableColumns(headers: ReactNode[], widths: string[] = [], sortKeys: Array<string | undefined> = []): TableColumn[] {
  return headers.map((header, index) => ({ header, width: widths[index] || undefined, sortKey: sortKeys[index] }));
}

/**
 * The app's one table. With the default fixed layout the declared column plan holds: long values truncate inside
 * their cell instead of widening a column or growing a row, and narrow screens scroll the table sideways. When the
 * table fits, its header row stays under the top bar while the page scrolls.
 * `layout="auto"` lets columns size to their content, for small result tables without a plan.
 *
 * Rows are `Table.Row` / `Table.Cell` children. `empty` replaces them when there are none: a string is centred,
 * an element (an empty state with its own layout) fills the table edge to edge.
 */
export function DataTable({ label, columns, children, empty, loading, minWidth = '48rem', layout = 'fixed', sort, onSort }: {
  label: string;
  columns: TableColumn[];
  children?: ReactNode;
  empty?: ReactNode;
  /** Shows skeleton rows in place of the table. */
  loading?: boolean;
  minWidth?: string;
  layout?: 'fixed' | 'auto';
  /** Current order, shown on the headers of columns that have a `sortKey`. */
  sort?: SortState;
  /** Called with a column's `sortKey` when its header is activated. Without it no header is sortable. */
  onSort?: (key: string) => void;
}) {
  const { density } = useDensity();
  const wrapper = useRef<HTMLDivElement>(null);
  const [sideways, setSideways] = useState(false);
  // A table wider than its place scrolls sideways; one that fits keeps its header row in view instead (CSS
  // `position: sticky` stops working inside a scroll container). Comparing widths does not depend on which of the
  // two the wrapper currently is, so switching never oscillates.
  // biome-ignore lint/correctness/useExhaustiveDependencies: remeasure when rows replace the skeleton
  useLayoutEffect(() => {
    const node = wrapper.current;
    const table = node?.firstElementChild as HTMLElement | null | undefined;
    if (!node || !table) return;
    const measure = () => setSideways(table.offsetWidth > node.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(table);
    return () => observer.disconnect();
  }, [loading]);
  if (loading) return <SkeletonRows rows={4} columns={Math.min(columns.length, 5)} />;
  const fixed = layout === 'fixed';
  return <div ref={wrapper} className={sideways ? 'overflow-x-auto' : 'fh-table-sticky'}>
    <Table layout={fixed ? 'fixed' : 'auto'} className="data-table w-full text-sm" style={fixed ? { minWidth } : undefined} aria-label={label}>
      {fixed && <colgroup>
        {columns.map((column, index) => <col key={index} style={column.width ? { width: column.width } : undefined} />)}
      </colgroup>}
      <Table.Header variant={density === 'compact' ? 'compact' : 'default'}>
        <Table.Row>
          {columns.map((column, index) => {
            const key = onSort ? column.sortKey : undefined;
            if (!key) return <Table.Head key={index} className={column.className}>{column.header}</Table.Head>;
            const dir = sort?.key === key ? sort.dir : undefined;
            return <Table.Head key={index} className={column.className}
              aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
              <SortButton dir={dir} name={column.sortLabel ?? (typeof column.header === 'string' ? column.header : key)}
                onClick={() => onSort!(key)}>{column.header}</SortButton>
            </Table.Head>;
          })}
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {children}
        {empty != null && empty !== false && <Table.Row>
          <Table.Cell colSpan={columns.length} className={typeof empty === 'string' ? 'py-10 text-center text-kumo-subtle' : 'p-0'}>
            {empty}
          </Table.Cell>
        </Table.Row>}
      </Table.Body>
    </Table>
  </div>;
}

function SortButton({ dir, name, onClick, children }: { dir?: 'asc' | 'desc'; name: string; onClick: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  const Icon = dir === 'asc' ? CaretUpIcon : dir === 'desc' ? CaretDownIcon : CaretUpDownIcon;
  // The title says what a click does next, not what the order is now: aria-sort on the header carries the state.
  const next = dir === 'asc' ? t('ux_sortDescending', { column: name }) : dir === 'desc' ? t('ux_sortClear', { column: name }) : t('ux_sortAscending', { column: name });
  return <button type="button" className="fh-sort" data-active={dir ? '' : undefined} title={next} onClick={onClick}>
    <span className="truncate">{children}</span>
    <Icon size={12} weight={dir ? 'bold' : 'regular'} aria-hidden className="fh-sort-icon" />
  </button>;
}

/**
 * Nearest ancestor that really scrolls vertically, or the window. Computed `overflow-y` alone is not enough: the
 * table's own sideways-scrolling wrapper reports `auto` for it without ever scrolling up and down.
 */
function scrollParent(node: HTMLElement): HTMLElement | Window {
  for (let element = node.parentElement; element && element !== document.body && element !== document.documentElement; element = element.parentElement) {
    const overflow = getComputedStyle(element).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && element.scrollHeight > element.clientHeight + 1) return element;
  }
  return window;
}

/**
 * Rows of a long list, rendered only around what is on screen. Place it as the child of `DataTable`.
 *
 * Short lists render in full, so find-in-page and keyboard row navigation behave exactly as before; windowing only
 * starts above `threshold` rows, where rendering every row is what makes the page slow. Row heights are measured,
 * so rows that wrap to two lines are fine. `row` must return a `Table.Row`.
 */
export function VirtualRows<T>({ items, row, colSpan, estimate = 46, threshold = 120 }: {
  items: T[];
  row: (item: T, index: number) => ReactElement;
  colSpan: number;
  /** Expected row height in px before a row has been measured. */
  estimate?: number;
  threshold?: number;
}) {
  const anchor = useRef<HTMLTableRowElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | Window | null>(null);
  const [margin, setMargin] = useState(0);
  const windowed = items.length > threshold;

  useLayoutEffect(() => {
    const first = anchor.current;
    if (!windowed || !first) return;
    const parent = scrollParent(first);
    setScroller(parent);
    // Distance from the top of the scrolling content to the first row, so offsets line up with scroll positions.
    const measure = () => setMargin(Math.round(parent instanceof Window
      ? first.getBoundingClientRect().top + parent.scrollY
      : first.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop));
    measure();
    // Anything that moves the table (a banner appearing, the toolbar wrapping) changes the size of what holds it.
    const observer = new ResizeObserver(measure);
    observer.observe(parent instanceof Window ? document.body : parent);
    return () => observer.disconnect();
  }, [windowed]);

  const inWindow = scroller instanceof Window;
  const virtualizer = useVirtualizer<HTMLElement, HTMLTableRowElement>({
    count: windowed ? items.length : 0,
    getScrollElement: () => scroller as HTMLElement | null,
    estimateSize: () => estimate,
    overscan: 12,
    scrollMargin: margin,
    // One hook for both cases: the page scrolls the window, a dialog or panel scrolls an element.
    observeElementRect: (inWindow ? observeWindowRect : observeElementRect) as never,
    observeElementOffset: (inWindow ? observeWindowOffset : observeElementOffset) as never,
    scrollToFn: (inWindow ? windowScroll : elementScroll) as never,
  });

  if (!windowed) return <>{items.map(row)}</>;
  const visible = virtualizer.getVirtualItems();
  const before = visible.length ? visible[0]!.start - margin : 0;
  const after = visible.length ? virtualizer.getTotalSize() - (visible.at(-1)!.end - margin) : virtualizer.getTotalSize();
  const spacer = (height: number, ref?: typeof anchor) => <tr ref={ref} aria-hidden style={{ height }} className="fh-virtual-spacer">
    <td colSpan={colSpan} style={{ padding: 0, border: 0, height }} />
  </tr>;
  return <>
    {spacer(Math.max(0, before), anchor)}
    {/* Keeps the zebra striping still while scrolling: every row stays at the child position it has unwindowed. */}
    {visible.length > 0 && visible[0]!.index % 2 === 0 && <tr hidden aria-hidden className="fh-virtual-spacer" />}
    {visible.map((entry) => cloneElement(row(items[entry.index]!, entry.index) as ReactElement<Record<string, unknown>>, {
      key: entry.key, ref: virtualizer.measureElement, 'data-index': entry.index,
    }))}
    {spacer(Math.max(0, after))}
  </>;
}

// ---- Paging ----------------------------------------------------------------------------------------------------
//
// A list takes one of three forms, after what its source can do:
//   - complete lists (most Cloudflare collections, fetched whole): no pager; `VirtualRows` keeps long ones fast and
//     search and sort work on every row;
//   - numbered pages when the total is known (Cloudflare `total_count`, FlareHub's audit log): `PageFooter`;
//   - cursor lists without a total (KV keys, R2 buckets and objects): `LoadMore`.

/** Numbered pages under a table whose total is known. Renders nothing when everything fits on one page. */
export function PageFooter({ page, perPage, totalCount, onPage }: {
  page: number;
  perPage: number;
  totalCount: number;
  onPage: (page: number) => void;
}) {
  const { t } = useTranslation();
  if (totalCount <= perPage) return null;
  return <div className="flex items-center justify-end border-t border-kumo-hairline px-4 py-2.5">
    <Pagination page={page} setPage={onPage} perPage={perPage} totalCount={totalCount}
      labels={{ previousPage: t('previous'), nextPage: t('next'), firstPage: t('cmp_firstPage'), lastPage: t('cmp_lastPage'), pageNumber: t('cmp_pageNumber') }}>
      <Pagination.Info>{({ pageShowingRange }) => <span className="tabular text-xs text-kumo-subtle">
        {t('cmp_showingRange', { range: pageShowingRange, total: totalCount })}</span>}</Pagination.Info>
      <Pagination.Controls />
    </Pagination>
  </div>;
}

/** "Load more" under a cursor list; keeps its height while loading. */
export function LoadMore({ hasMore, loading, onLoad, summary }: {
  hasMore: boolean;
  loading: boolean;
  onLoad: () => void;
  summary?: ReactNode;
}) {
  const { t } = useTranslation();
  if (!hasMore && !summary) return null;
  return <div className="flex min-h-12 items-center justify-between gap-3 border-t border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">
    <span className="tabular-nums">{summary}</span>
    {hasMore && <Button size="sm" icon={ArrowsClockwiseIcon} loading={loading} onClick={onLoad}>{t('loadMore')}</Button>}
  </div>;
}
