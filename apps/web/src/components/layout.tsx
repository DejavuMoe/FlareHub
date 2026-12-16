/**
 * FlareHub layout primitives. Every page composes these instead of ad-hoc markup so spacing, type scale and
 * state styling stay identical across the app.
 *
 * Layout rules (see index.css):
 * - Selection / active states change colour only — never font weight, padding or border width (no jitter).
 * - Loading states keep the footprint of the content they replace (`SkeletonRows`, `SkeletonBlock`).
 * - Success feedback goes to a toast (`notify` in lib/toast), not an inline banner that pushes content down.
 */
import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowLeftIcon, DotsThreeIcon, type Icon } from '@phosphor-icons/react';
import { Link, type LinkProps } from '@tanstack/react-router';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from './ui';
import { ErrorNotice } from './ui';
import { allShownAtFields } from '../lib/form-check';

export { Panel } from './workbench-ui';

/*
 * One call to action at a time. While a page-level empty state offers the page's primary action ("Create
 * namespace" in the middle of an empty page), the header hides its copy of that action instead of showing
 * the same button twice. `EmptyState primary` announces itself here; `PageHeader primaryAction` listens.
 */
const emptyCta = { count: 0, listeners: new Set<() => void>() };
function changeEmptyCta(delta: number) {
  emptyCta.count += delta;
  for (const listener of emptyCta.listeners) listener();
}
function useEmptyCta() {
  return useSyncExternalStore((listener) => {
    emptyCta.listeners.add(listener);
    return () => { emptyCta.listeners.delete(listener); };
  }, () => emptyCta.count > 0);
}

/** Page title block: optional back link, title (+ inline badges), description, right-aligned actions. */
export function PageHeader({ title, description, actions, primaryAction, meta, back }: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** The page's main "create" action. Hidden while an empty state on the page offers it (`EmptyState primary`). */
  primaryAction?: ReactNode;
  /** Badges shown on the title line (plan, status …). */
  meta?: ReactNode;
  back?: { label: string } & Pick<LinkProps, 'to' | 'params' | 'search'>;
}) {
  const offeredBelow = useEmptyCta();
  const primary = offeredBelow ? null : primaryAction;
  return <header className="fh-page-header">
    <div className="min-w-0">
      {back && <Link to={back.to} params={back.params as never} search={back.search as never} className="fh-back-link">
        <ArrowLeftIcon size={13} aria-hidden />{back.label}
      </Link>}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <h1 className="fh-page-title break-words">{title}</h1>
        {meta}
      </div>
      {description && <p className="fh-page-description">{description}</p>}
    </div>
    {(actions || primary) && <div className="flex flex-wrap items-center gap-2">{actions}{primary}</div>}
  </header>;
}

/** Search / filter row at the top of a panel. Children are laid out left → right; `end` is pushed right. */
export function Toolbar({ children, end, className = '' }: { children?: ReactNode; end?: ReactNode; className?: string }) {
  return <div className={'fh-toolbar ' + className}>
    {children}
    {end && <div className="ml-auto flex flex-wrap items-center gap-2">{end}</div>}
  </div>;
}

/** Text filter for toolbars: fixed width so typing never reflows the row. */
export function SearchField({ value, onChange, placeholder, label, className = 'w-full sm:w-64' }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label?: string;
  className?: string;
}) {
  return <Input type="search" size="sm" className={className} aria-label={label ?? placeholder} placeholder={placeholder}
    value={value} onChange={(event) => onChange(event.target.value)} />;
}

/**
 * Empty / zero state inside a panel or page.
 *
 * `action` must not repeat a button that is visible right above it (a panel header's "Add"): say what the
 * panel is for and let that button do the work. A page-level empty state is the exception — pass `primary`
 * and the page header gives up its copy of the action while this one is on screen.
 */
export function EmptyState({ icon: IconComponent, title, description, action, compact, primary }: {
  icon?: Icon;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  /** This empty state carries the page's primary action (see `PageHeader primaryAction`). */
  primary?: boolean;
}) {
  const offers = Boolean(primary && action);
  useEffect(() => {
    if (!offers) return;
    changeEmptyCta(1);
    return () => changeEmptyCta(-1);
  }, [offers]);
  return <div className={'fh-empty' + (compact ? ' py-8' : '')}>
    {IconComponent && <span className="fh-empty-icon"><IconComponent size={20} aria-hidden /></span>}
    <p className="fh-empty-title">{title}</p>
    {description && <p className="fh-empty-description">{description}</p>}
    {action && <div className="mt-3 flex flex-wrap justify-center gap-2">{action}</div>}
  </div>;
}

/** Placeholder rows with the footprint of a table while it loads. */
export function SkeletonRows({ rows = 6, columns = 4, className = '' }: { rows?: number; columns?: number; className?: string }) {
  const { t } = useTranslation();
  return <div role="status" aria-label={t('loading')} className={'grid ' + className}>
    {Array.from({ length: rows }, (_, row) => <div key={row}
      className="grid items-center gap-4 border-b border-kumo-hairline px-4 py-3.5 last:border-b-0"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
      {Array.from({ length: columns }, (_, col) => <span key={col} className="fh-skeleton h-3.5"
        style={{ width: `${[72, 48, 60, 36, 54][(row + col) % 5]}%` }} />)}
    </div>)}
  </div>;
}

/** Generic placeholder block (cards, editors). */
export function SkeletonBlock({ className = 'h-32' }: { className?: string }) {
  const { t } = useTranslation();
  return <div role="status" aria-label={t('loading')} className={'fh-skeleton ' + className} />;
}

/** Inline error inside a panel body, padded like panel content; `fields` as in `ErrorNotice`. */
export function PanelError({ error, retry, fields }: { error: unknown; retry?: () => void; fields?: (path: string) => boolean }) {
  if (fields && allShownAtFields(error, fields)) return null;
  return <div className="p-4"><ErrorNotice error={error} retry={retry} fields={fields} /></div>;
}

/** One selectable row of a master list (namespaces, databases, blueprints …). */
export function ListItem({ selected, onSelect, title, meta, trailing }: {
  selected: boolean;
  onSelect: () => void;
  title: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
}) {
  return <button type="button" className="fh-list-item" aria-current={selected || undefined} onClick={onSelect}>
    <span className="fh-list-title"><span className="truncate">{title}</span>{trailing && <span className="ml-auto flex shrink-0 items-center gap-1.5">{trailing}</span>}</span>
    {meta && <span className="fh-list-meta">{meta}</span>}
  </button>;
}

/** Two-column master/detail layout; stacks on small screens. */
export function SplitView({ list, children, listWidth = '18rem' }: { list: ReactNode; children: ReactNode; listWidth?: string }) {
  return <div className="grid items-start gap-4 lg:grid-cols-[var(--fh-split)_minmax(0,1fr)]" style={{ ['--fh-split' as string]: listWidth }}>
    <div className="min-w-0 lg:sticky lg:top-[calc(var(--fh-topbar-height)+1rem)]">{list}</div>
    <div className="grid min-w-0 content-start gap-4">{children}</div>
  </div>;
}

/** Key/value description list for resource details. */
export function DetailList({ items }: { items: Array<[ReactNode, ReactNode] | false | null | undefined> }) {
  return <dl className="fh-kv">
    {items.filter((item): item is [ReactNode, ReactNode] => Boolean(item)).map(([label, value], index) => <div key={index} className="contents">
      <dt>{label}</dt><dd>{value ?? '—'}</dd>
    </div>)}
  </dl>;
}

/** Metric tile. */
export function Stat({ label, value, icon: IconComponent, hint }: { label: ReactNode; value: ReactNode; icon?: Icon; hint?: ReactNode }) {
  return <div className="panel fh-stat">
    <span className="fh-stat-label">{IconComponent && <IconComponent size={14} aria-hidden />}{label}</span>
    <span className="fh-stat-value">{value}</span>
    {hint && <span className="text-xs text-kumo-subtle">{hint}</span>}
  </div>;
}

export type RowAction = {
  label: string;
  icon?: Icon;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Draw a separator above this item. */
  separated?: boolean;
};

/** Kebab menu for per-row actions. Keeps every row the same width regardless of how many actions apply. */
export function RowActions({ actions, label, size = 'sm' }: { actions: Array<RowAction | false | null | undefined>; label?: string; size?: 'sm' | 'base' }) {
  const { t } = useTranslation();
  const list = actions.filter((action): action is RowAction => Boolean(action));
  if (!list.length) return <span className="inline-block size-8" aria-hidden />;
  return <DropdownMenu>
    <DropdownMenu.Trigger render={(props) => <Button {...props} size={size} variant={size === 'base' ? 'secondary' : 'ghost'} shape="square" icon={DotsThreeIcon}
      aria-label={label ?? t('moreActions')} onClick={(event) => { event.stopPropagation(); props.onClick?.(event); }} />} />
    <DropdownMenu.Content align="end">
      {list.map((action, index) => <div key={action.label + index} className="contents">
        {action.separated && index > 0 && <DropdownMenu.Separator />}
        <DropdownMenu.Item icon={action.icon} variant={action.danger ? 'danger' : undefined} disabled={action.disabled}
          onClick={(event) => { event.stopPropagation(); action.onSelect(); }}>{action.label}</DropdownMenu.Item>
      </div>)}
    </DropdownMenu.Content>
  </DropdownMenu>;
}

/**
 * Destructive confirmation that requires typing the resource name (buckets, databases, projects, tunnels …).
 */
export function TypedConfirm({ title, description, name, action, busy, error, onClose, onConfirm }: {
  title: string;
  description: ReactNode;
  /** Text the user must type to enable the button. */
  name: string;
  action: string;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  return <Modal title={title} busy={busy} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); if (typed === name) onConfirm(); }}>
      <div className="text-sm text-kumo-default">{description}</div>
      <Input label={t('typeToConfirm', { name })} value={typed} autoComplete="off" spellCheck={false} data-unsaved-ignore
        onChange={(event) => setTyped(event.target.value)} />
      <ErrorNotice error={error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button type="submit" variant="destructive" loading={busy} disabled={typed !== name}>{action}</Button>
      </div>
    </form>
  </Modal>;
}

/** Monospace expression clamped to `lines`, with an inline expand toggle that only grows its own cell. */
export function ClampedCode({ text, lines = 2, className = '' }: { text: string; lines?: number; className?: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const long = text.length > lines * 70 || text.split('\n').length > lines;
  return <div className={'min-w-0 ' + className}>
    <code className="fh-code-clamp" style={{ ['--fh-lines' as string]: lines }} data-expanded={expanded || undefined} title={expanded ? undefined : text}>{text}</code>
    {long && <button type="button" className="mt-0.5 cursor-pointer text-xs text-kumo-link hover:underline"
      onClick={(event) => { event.stopPropagation(); setExpanded(!expanded); }}>{t(expanded ? 'showLess' : 'showMore')}</button>}
  </div>;
}

/** Section inside a panel or dialog: small heading + optional description, content below. */
export function Section({ title, description, actions, children, className = '' }: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return <section className={'grid gap-3 ' + className}>
    <div className="flex flex-wrap items-end justify-between gap-2">
      <div className="min-w-0">
        <h3 className="fh-section-title">{title}</h3>
        {description && <p className="mt-0.5 text-xs text-kumo-subtle">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
    {children}
  </section>;
}
