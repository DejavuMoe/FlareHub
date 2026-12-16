import { Table } from '@cloudflare/kumo/components/table';
import type { ReactNode } from 'react';
import { useDensity } from '../lib/preferences';
import { SkeletonRows } from './layout';

export interface TableColumn {
  header: ReactNode;
  /** CSS width of the column (`7rem`, `22%`). Columns without one share what is left. */
  width?: string;
  className?: string;
}

/** Zips header cells with column widths; an empty width leaves the column flexible. */
export function tableColumns(headers: ReactNode[], widths: string[] = []): TableColumn[] {
  return headers.map((header, index) => ({ header, width: widths[index] || undefined }));
}

/**
 * The app's one table. With the default fixed layout the declared column plan holds: long values truncate inside
 * their cell instead of widening a column or growing a row, and narrow screens scroll the table sideways.
 * `layout="auto"` lets columns size to their content, for small result tables without a plan.
 *
 * Rows are `Table.Row` / `Table.Cell` children. `empty` replaces them when there are none: a string is centred,
 * an element (an empty state with its own layout) fills the table edge to edge.
 */
export function DataTable({ label, columns, children, empty, loading, minWidth = '48rem', layout = 'fixed' }: {
  label: string;
  columns: TableColumn[];
  children?: ReactNode;
  empty?: ReactNode;
  /** Shows skeleton rows in place of the table. */
  loading?: boolean;
  minWidth?: string;
  layout?: 'fixed' | 'auto';
}) {
  const { density } = useDensity();
  if (loading) return <SkeletonRows rows={4} columns={Math.min(columns.length, 5)} />;
  const fixed = layout === 'fixed';
  return <div className="overflow-x-auto">
    <Table layout={fixed ? 'fixed' : 'auto'} className="data-table w-full text-sm" style={fixed ? { minWidth } : undefined} aria-label={label}>
      {fixed && <colgroup>
        {columns.map((column, index) => <col key={index} style={column.width ? { width: column.width } : undefined} />)}
      </colgroup>}
      <Table.Header variant={density === 'compact' ? 'compact' : 'default'}>
        <Table.Row>
          {columns.map((column, index) => <Table.Head key={index} className={column.className}>{column.header}</Table.Head>)}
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
