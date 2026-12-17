import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { niceCeil } from './workbench-ui';

/**
 * A time series as stacked columns or as lines, on one y axis. Follows the charting rules used across FlareHub:
 * columns at most 24px wide with a 2px surface gap between stacked segments and a 4px rounded top; 2px lines with an
 * 8px end dot in a 2px surface ring and the series named at its end; recessive grid and axes; a legend from two
 * series on. Hovering, or focusing the chart and using the arrow keys, moves a crosshair that lists every series at
 * that time; the same readout goes to a polite live region. Colours come from the `--fh-series-*` / `--fh-seq-*`
 * tokens (index.css), which have their own dark-mode steps.
 */

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  /** One value per timestamp; null leaves a gap (lines) or nothing (columns). */
  values: Array<number | null>;
}

export function TimeSeriesChart({ title, timestamps, series, kind, granularity, format, max: fixedMax, height = 180 }: {
  title: string;
  timestamps: number[];
  series: ChartSeries[];
  kind: 'column' | 'line';
  granularity: 'hour' | 'day';
  format: (value: number) => string;
  max?: number;
  height?: number;
}) {
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const [active, setActive] = useState<number | null>(null);
  const labelled = kind === 'line' && series.length > 1 && series.length <= 4;
  const width = 640;
  const pad = { top: 10, right: labelled ? 56 : 8, bottom: 22, left: 48 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const baseline = pad.top + innerH;
  const count = timestamps.length;
  const stackTotal = (index: number) => series.reduce((sum, s) => sum + (s.values[index] ?? 0), 0);
  const peak = kind === 'column'
    ? Math.max(0, ...timestamps.map((_, index) => stackTotal(index)))
    : Math.max(0, ...series.flatMap((s) => s.values.map((value) => value ?? 0)));
  const max = fixedMax ?? niceCeil(Math.max(peak, 1e-9) || 1);
  const band = innerW / Math.max(1, count);
  const barW = Math.min(24, Math.max(1, band - 2));
  const x = (index: number) => kind === 'column' ? pad.left + (index + 0.5) * band : pad.left + (count <= 1 ? innerW / 2 : (index / (count - 1)) * innerW);
  const y = (value: number) => baseline - (Math.min(value, max) / max) * innerH;
  // Days are UTC buckets; hours read in local time.
  const utc = granularity === 'day' ? { timeZone: 'UTC' } : {};
  const dateOf = (ts: number) => new Date(ts).toLocaleDateString(language, { month: 'short', day: 'numeric', ...utc });
  const timeOf = (ts: number) => new Date(ts).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });
  const tickLabel = (ts: number) => granularity === 'day' || count > 48 ? dateOf(ts) : timeOf(ts);
  const pointLabel = (ts: number) => granularity === 'day' ? dateOf(ts) : `${dateOf(ts)} ${timeOf(ts)}`;
  const step = Math.max(1, Math.ceil(count / 6));
  const ticks = timestamps.map((_, index) => index).filter((index) => index % step === 0);
  const shown = active === null ? null : active;

  function keys(event: KeyboardEvent<SVGSVGElement>) {
    const last = count - 1;
    const next = { ArrowRight: (active ?? -1) + 1, ArrowLeft: (active ?? last + 1) - 1, Home: 0, End: last }[event.key];
    if (next === undefined || last < 0) return;
    event.preventDefault();
    setActive(Math.min(last, Math.max(0, next)));
  }

  /** Stacked segments from the baseline up, 2px apart, the top one rounded. */
  function stack(index: number) {
    const left = x(index) - barW / 2;
    const present = series.filter((s) => (s.values[index] ?? 0) > 0);
    let cursor = baseline;
    let running = 0;
    return present.map((s, position) => {
      running += s.values[index] ?? 0;
      const top = Math.min(cursor - 0.5, y(running));
      const bottom = position === 0 ? cursor : Math.max(top + 0.5, cursor - 2);
      cursor = top;
      const radius = position === present.length - 1 ? Math.min(4, barW / 2, bottom - top) : 0;
      const d = radius > 0
        ? `M${left},${bottom}V${top + radius}Q${left},${top} ${left + radius},${top}H${left + barW - radius}Q${left + barW},${top} ${left + barW},${top + radius}V${bottom}Z`
        : `M${left},${bottom}V${top}H${left + barW}V${bottom}Z`;
      return { key: s.key, color: s.color, d };
    });
  }

  function path(values: Array<number | null>) {
    let d = '';
    let open = false;
    values.forEach((value, index) => {
      if (value === null) { open = false; return; }
      d += `${open ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
      open = true;
    });
    return d;
  }

  const lastIndex = (values: Array<number | null>) => {
    for (let index = values.length - 1; index >= 0; index--) if (values[index] !== null) return index;
    return -1;
  };
  // End labels a little apart, so two lines ending close together stay readable.
  const ends = labelled ? series.map((s) => ({ s, index: lastIndex(s.values) })).filter((end) => end.index >= 0)
    .map((end) => ({ ...end, labelY: y(end.s.values[end.index]!) })).sort((a, b) => a.labelY - b.labelY) : [];
  for (let i = 1; i < ends.length; i++) ends[i]!.labelY = Math.max(ends[i]!.labelY, ends[i - 1]!.labelY + 12);

  const readout = shown === null ? '' : `${pointLabel(timestamps[shown]!)}: ${series.map((s) => `${s.label} ${s.values[shown] === null ? '—' : format(s.values[shown]!)}`).join(', ')}`;

  return <figure className="grid gap-2">
    <figcaption className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm font-medium">{title}</span>
      {series.length > 1 && <span className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle">
        {series.map((s) => <span key={s.key} className="flex items-center gap-1.5">
          <span aria-hidden className={kind === 'column' ? 'size-2.5 rounded-[3px]' : 'h-0.5 w-3 rounded'} style={{ background: s.color }} />{s.label}
        </span>)}
      </span>}
    </figcaption>
    {count === 0 ? <div className="grid h-32 place-items-center rounded-lg border border-dashed border-kumo-line text-xs text-kumo-subtle">—</div>
      : <div className="relative">
        <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/80"
          role="img" aria-label={title} tabIndex={0} onKeyDown={keys} onFocus={() => setActive((current) => current ?? count - 1)}
          onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)}>
          <g className="chart-grid">
            {[0, 0.5, 1].map((ratio) => <line key={ratio} x1={pad.left} x2={width - pad.right} y1={y(ratio * max)} y2={y(ratio * max)} />)}
          </g>
          {[0, 0.5, 1].map((ratio) => <text key={ratio} className="chart-axis tabular-nums" x={pad.left - 6} y={y(ratio * max) + 3} textAnchor="end">{format(ratio * max)}</text>)}
          {ticks.map((index) => <text key={index} className="chart-axis" x={x(index)} y={height - 6} textAnchor="middle">{tickLabel(timestamps[index]!)}</text>)}
          {kind === 'column' && timestamps.map((ts, index) => <g key={ts}>
            {index === shown && <rect x={pad.left + index * band} y={pad.top} width={band} height={innerH} fill="var(--color-kumo-fill)" opacity={0.6} />}
            {stack(index).map((segment) => <path key={segment.key} d={segment.d} fill={segment.color} />)}
          </g>)}
          {kind === 'line' && <>
            {shown !== null && <line x1={x(shown)} x2={x(shown)} y1={pad.top} y2={baseline} stroke="var(--text-color-kumo-subtle)" strokeWidth={1} />}
            {series.map((s) => <path key={s.key} d={path(s.values)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />)}
            {series.map((s) => {
              const index = shown !== null && s.values[shown] !== null ? shown : lastIndex(s.values);
              return index >= 0 && <circle key={s.key} cx={x(index)} cy={y(s.values[index]!)} r={4} fill={s.color} stroke="var(--color-kumo-base)" strokeWidth={2} />;
            })}
            {ends.map((end) => <text key={end.s.key} className="chart-axis" x={x(end.index) + 8} y={end.labelY + 3}>{end.s.label}</text>)}
          </>}
          {/* Hit targets: the whole band of each timestamp, not just the painted mark. */}
          {timestamps.map((ts, index) => <rect key={ts} x={kind === 'column' ? pad.left + index * band : x(index) - Math.max(band, innerW / Math.max(1, count - 1)) / 2} y={pad.top}
            width={kind === 'column' ? band : Math.max(band, innerW / Math.max(1, count - 1))} height={innerH} fill="transparent" onPointerEnter={() => setActive(index)} />)}
        </svg>
        <p role="status" className="sr-only">{readout}</p>
        {shown !== null && <div aria-hidden className="pointer-events-none absolute top-0 z-10 min-w-36 -translate-x-1/2 rounded-lg border border-kumo-line bg-kumo-base px-3 py-2 text-xs shadow-md"
          style={{ left: `clamp(4.5rem, ${(x(shown) / width) * 100}%, calc(100% - 4.5rem))` }}>
          <p className="mb-1 text-kumo-subtle">{pointLabel(timestamps[shown]!)}</p>
          {series.map((s) => <p key={s.key} className="flex items-center gap-2">
            <span aria-hidden className="h-0.5 w-3 rounded" style={{ background: s.color }} />
            <strong className="tabular-nums">{s.values[shown] === null ? '—' : format(s.values[shown]!)}</strong>
            <span className="text-kumo-subtle">{s.label}</span>
          </p>)}
        </div>}
      </div>}
  </figure>;
}

/** Categorical slots in fixed order (validated pairwise for colour-vision deficiency), plus a neutral for "other". */
export const SERIES_COLORS = ['var(--fh-series-1)', 'var(--fh-series-2)'] as const;
export const OTHER_SERIES_COLOR = 'var(--fh-series-other)';
/** Two steps of one hue for ordered measures (median, then tail). */
export const ORDINAL_COLORS = { low: 'var(--fh-seq-low)', high: 'var(--fh-seq-high)' } as const;
