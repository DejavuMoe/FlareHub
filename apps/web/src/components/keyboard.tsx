/**
 * Keyboard layer of the shell.
 *
 * - `useGlobalKeys`: one key handler for the whole app. Single keys act on the topmost layer (an open dialog,
 *   else the page): `/` focuses its search field, `J`/`K` walk table rows and list items, `Enter` opens or
 *   edits the active row, `X` selects it, `Delete` removes it, `1`–`9` and `[` `]` switch tabs, and any other
 *   letter clicks the control that declared it with `hotkey()`. `G` followed by a letter jumps to a section.
 * - `Hints`: one delegated tooltip for every control that has something to say — icon-only buttons (their
 *   accessible name), controls with a shortcut (the key) and `data-tip` explanations (why it is disabled …).
 * - `ShortcutSheet`: the `?` reference, including the shortcuts the current page declares.
 */
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { Principal } from '../lib/api';
import { can } from '../lib/permissions';
import { accountSearch } from '../lib/account-context';
import { GO_KEYS } from '../lib/hotkeys';
import { NAV_GROUPS, NAV_ICONS, type NavItem } from '../lib/navigation';
import { Modal } from './ui';

const TYPING = 'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"], [role="listbox"], [role="menu"], [role="option"], [role="menuitem"]';
/** Rows `J`/`K` walk: table rows, master-list items, and list rows that opt in with `data-kb-row`. */
const ROWS = 'table tbody tr, .fh-list-item, [data-kb-row]';

function isVisible(element: Element) {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** The surface single-key shortcuts act on: the topmost open dialog, else the page. */
function topLayer(): HTMLElement {
  const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')].filter(isVisible);
  return dialogs[dialogs.length - 1] ?? document.getElementById('main') ?? document.body;
}

function popupOpen() {
  return [...document.querySelectorAll('[role="menu"], [role="listbox"]')].some(isVisible);
}

function rowsOf(layer: HTMLElement) {
  return [...layer.querySelectorAll<HTMLElement>(ROWS)]
    .filter((row) => isVisible(row) && !(row.matches('tr') && row.querySelector('td[colspan]') && row.children.length === 1));
}

let activeRow: HTMLElement | null = null;
let activeIndex = -1;

function setActiveRow(row: HTMLElement | null, index = -1) {
  if (activeRow && activeRow !== row) activeRow.removeAttribute('data-kb-active');
  activeRow = row;
  activeIndex = index;
  if (!row) return;
  row.setAttribute('data-kb-active', 'true');
  row.scrollIntoView({ block: 'nearest' });
}

function moveRow(step: 1 | -1) {
  const rows = rowsOf(topLayer());
  if (!rows.length) return false;
  const current = activeRow ? rows.indexOf(activeRow) : -1;
  let next: number;
  if (current >= 0) next = current + step;
  // The active row was removed (deleted): its old position now holds the row that followed it.
  else if (activeRow && activeIndex >= 0) next = step === 1 ? activeIndex : activeIndex - 1;
  else next = step === 1 ? 0 : rows.length - 1;
  next = Math.max(0, Math.min(rows.length - 1, next));
  setActiveRow(rows[next]!, next);
  return true;
}

function clickIn(row: HTMLElement, selector: string) {
  const target = [...row.querySelectorAll<HTMLElement>(selector)].find((item) => isVisible(item) && !item.matches(':disabled, [aria-disabled="true"]'));
  if (!target) return false;
  target.click();
  return true;
}

function currentRow() {
  if (activeRow?.isConnected && isVisible(activeRow)) return activeRow;
  return null;
}

function openRow(row: HTMLElement) {
  if (row.matches('.fh-list-item')) { row.click(); return true; }
  return clickIn(row, '[data-row-action="open"]') || clickIn(row, 'a[href]') || clickIn(row, '[data-row-action="edit"]')
    || clickIn(row, 'button[aria-haspopup="menu"]');
}

function switchTab(layer: HTMLElement, pick: (tabs: HTMLElement[], current: number) => number) {
  const list = [...layer.querySelectorAll<HTMLElement>('[role="tablist"]')].find(isVisible);
  if (!list) return false;
  const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')].filter((tab) => !tab.matches(':disabled, [aria-disabled="true"]'));
  const current = tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
  const next = pick(tabs, current);
  if (next < 0 || next >= tabs.length || next === current) return next === current;
  tabs[next]!.click();
  return true;
}

function visibleItems(user: Principal): NavItem[] {
  return NAV_GROUPS.flatMap((group) => group.items).filter((item) => !item.capability || can(user, item.capability));
}

export function useGlobalKeys({ user, pathname, account, openPalette, openHelp, enabled }: {
  user: Principal;
  pathname: string;
  /** The context account, carried to account pages by `G` shortcuts. */
  account: string | undefined;
  openPalette: () => void;
  openHelp: () => void;
  /** False while the palette or the shortcut sheet owns the keyboard. */
  enabled: boolean;
}) {
  const navigate = useNavigate();
  // Row focus belongs to one page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear row focus on every route change
  useEffect(() => () => setActiveRow(null), [pathname]);
  const [goPending, setGoPending] = useState(false);
  const goTimer = useRef<number>(undefined);
  const state = useRef({ enabled, goPending, account });
  state.current = { enabled, goPending, account };

  useEffect(() => {
    const stopGo = () => { window.clearTimeout(goTimer.current); setGoPending(false); };

    function onKey(event: KeyboardEvent) {
      const key = event.key;
      if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'k') {
        event.preventDefault();
        stopGo();
        openPalette();
        return;
      }
      if (!state.current.enabled || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      const typing = Boolean(target?.closest(TYPING));
      if (key === 'Escape') {
        if (state.current.goPending) stopGo();
        // Leave a search field with Escape, back to row navigation.
        if (target instanceof HTMLInputElement && target.type === 'search' && !target.value) target.blur();
        else if (!typing && activeRow) setActiveRow(null);
        return;
      }
      if (typing || popupOpen()) return;
      const layer = topLayer();

      if (state.current.goPending) {
        stopGo();
        const destination = GO_KEYS[key.toLowerCase()];
        const item = destination && visibleItems(user).find((entry) => entry.key === destination);
        if (item) {
          event.preventDefault();
          void navigate({ to: item.to, search: accountSearch(item.to, state.current.account) as never });
        }
        return;
      }

      // Buttons and links keep their own Enter / Space behaviour.
      const onControl = Boolean(target?.closest('button, a[href], [role="tab"], [role="radio"], [role="switch"], [role="checkbox"], summary'));
      const row = currentRow();
      const lower = key.length === 1 ? key.toLowerCase() : key;
      let handled = true;

      if (key === '?') openHelp();
      else if (key === '/') {
        const field = [...layer.querySelectorAll<HTMLInputElement>('input[type="search"], input[data-search]')].find(isVisible);
        if (field) { field.focus(); field.select(); } else openPalette();
      } else if (lower === 'g' && layer.id === 'main') {
        setGoPending(true);
        goTimer.current = window.setTimeout(() => setGoPending(false), 1600);
      } else if (lower === 'j') handled = moveRow(1);
      else if (lower === 'k') handled = moveRow(-1);
      else if (key === 'Enter' && row && !onControl) handled = openRow(row);
      else if (lower === 'o' && row) handled = openRow(row);
      else if (lower === 'e' && row) handled = clickIn(row, '[data-row-action="edit"]') || openRow(row);
      else if (lower === 'x' && row) handled = clickIn(row, '[role="checkbox"], input[type="checkbox"]');
      else if ((key === 'Delete' || key === '#') && row) handled = clickIn(row, '[data-row-action="delete"]') || clickIn(row, 'button[aria-haspopup="menu"]');
      else if (key === '.' && row) handled = clickIn(row, 'button[aria-haspopup="menu"]');
      else if (/^[1-9]$/.test(key)) handled = switchTab(layer, () => Number(key) - 1);
      else if (key === '[') handled = switchTab(layer, (tabs, current) => (current - 1 + tabs.length) % tabs.length);
      else if (key === ']') handled = switchTab(layer, (tabs, current) => (current + 1) % tabs.length);
      else if (/^[a-z]$/.test(lower) && !event.shiftKey) {
        const control = [...layer.querySelectorAll<HTMLElement>(`[data-hotkey="${lower}"]`)]
          .find((item) => isVisible(item) && !item.matches(':disabled, [aria-disabled="true"]'));
        if (control) { control.focus({ preventScroll: true }); control.click(); } else handled = false;
      } else handled = false;

      if (handled) event.preventDefault();
    }

    // A mouse click hands the active row back to the pointer.
    const onPointer = () => { if (activeRow) setActiveRow(null); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
      window.clearTimeout(goTimer.current);
    };
  }, [navigate, openHelp, openPalette, user]);

  return { goPending };
}

/** Shown while `G` waits for its second key: the destinations and their letters. */
export function GoHud({ user }: { user: Principal }) {
  const { t } = useTranslation();
  const items = visibleItems(user);
  return createPortal(<div className="fh-go-hud" role="status" aria-live="polite">
    <span className="fh-go-hud-title"><kbd>G</kbd>{t('ux_goThen')}</span>
    <div className="fh-go-hud-grid">
      {Object.entries(GO_KEYS).map(([key, destination]) => {
        const item = items.find((entry) => entry.key === destination);
        if (!item) return null;
        const Icon = NAV_ICONS[item.key];
        return <span key={key} className="fh-go-hud-item"><kbd>{key.toUpperCase()}</kbd><Icon size={14} aria-hidden />{t(item.label)}</span>;
      })}
    </div>
  </div>, document.body);
}

type PageShortcut = { key: string; label: string };

function pageShortcuts(): PageShortcut[] {
  const seen = new Set<string>();
  const list: PageShortcut[] = [];
  for (const element of document.querySelectorAll<HTMLElement>('#main [data-hotkey]')) {
    const key = element.dataset.hotkey ?? '';
    const label = (element.getAttribute('aria-label') || element.innerText || element.dataset.tip || '').trim().replace(/\s+/g, ' ');
    if (!key || !label || seen.has(key) || !isVisible(element)) continue;
    seen.add(key);
    list.push({ key, label });
  }
  return list;
}

function Keys({ children }: { children: string }) {
  return <span className="flex shrink-0 items-center gap-1">
    {children.split(' ').map((part, index) => part === 'then'
      ? <span key={index} className="text-xs text-kumo-subtle">→</span>
      : part === '/' && index > 0 ? <span key={index} className="text-xs text-kumo-subtle">/</span>
        : <kbd key={index}>{part}</kbd>)}
  </span>;
}

function ShortcutGroup({ title, rows }: { title: string; rows: Array<[keys: string, label: ReactNode]> }) {
  if (!rows.length) return null;
  return <section className="min-w-0">
    <h3 className="fh-section-title mb-1.5">{title}</h3>
    <dl className="grid">
      {rows.map(([keys, label], index) => <div key={index} className="flex min-h-8 items-center justify-between gap-4 border-b border-kumo-hairline py-1 last:border-b-0">
        <dt className="min-w-0 truncate text-sm">{label}</dt>
        <dd><Keys>{keys}</Keys></dd>
      </div>)}
    </dl>
  </section>;
}

export function ShortcutSheet({ user, onClose }: { user: Principal; onClose: () => void }) {
  const { t } = useTranslation();
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  const mod = apple ? '⌘' : 'Ctrl';
  // Read once on open: the sheet describes the page as it was when `?` was pressed.
  const [page] = useState(pageShortcuts);
  const items = visibleItems(user);
  return <Modal title={t('ux_shortcuts')} description={t('ux_shortcutsDescription')} size="xl" onClose={onClose}>
    <div className="grid gap-x-10 gap-y-6 sm:grid-cols-2">
      <div className="grid content-start gap-6">
        <ShortcutGroup title={t('ux_keysGeneral')} rows={[
          [`${mod} K`, t('ux_keyPalette')],
          ['/', t('ux_keySearch')],
          ['?', t('ux_keyHelp')],
          [`${mod} Z`, t('ux_keyUndo')],
          ['Esc', t('ux_keyEscape')],
        ]} />
        <ShortcutGroup title={t('ux_keysLists')} rows={[
          ['J / K', t('ux_keyRows')],
          ['Enter', t('ux_keyOpen')],
          ['E', t('ux_keyEdit')],
          ['X', t('ux_keySelect')],
          ['Del', t('ux_keyDelete')],
          ['.', t('ux_keyRowMenu')],
          ['1 – 9', t('ux_keyTabs')],
          ['[ / ]', t('ux_keyTabStep')],
        ]} />
        <ShortcutGroup title={t('ux_keysPage')} rows={page.map((item): [string, ReactNode] => [item.key.toUpperCase(), item.label])} />
      </div>
      <ShortcutGroup title={t('ux_keysGo')} rows={Object.entries(GO_KEYS).flatMap(([key, destination]): Array<[string, ReactNode]> => {
        const item = items.find((entry) => entry.key === destination);
        return item ? [[`G then ${key.toUpperCase()}`, t(item.label)]] : [];
      })} />
    </div>
  </Modal>;
}

/* ---- Delegated hints ------------------------------------------------------------------------------ */

type Hint = { text: string; keys?: string; rect: DOMRect };

const HINT_TARGET = '[data-tip], [data-hotkey], button[aria-label], a[aria-label], [role="switch"][aria-label]';

function hintFor(element: Element | null): { target: HTMLElement; hint: Omit<Hint, 'rect'> } | null {
  const target = element?.closest<HTMLElement>(HINT_TARGET);
  if (!target || target.closest('[data-no-hint]')) return null;
  const iconOnly = !(target.innerText || '').trim();
  const text = target.dataset.tip || (iconOnly ? target.getAttribute('aria-label') ?? '' : '');
  const keys = target.dataset.hotkey?.toUpperCase();
  if (!text && !keys) return null;
  // A popup that is already open explains itself.
  if (target.getAttribute('aria-expanded') === 'true') return null;
  return { target, hint: { text, keys } };
}

/** One tooltip for the whole app; mounted once in the shell. */
export function Hints() {
  const [hint, setHint] = useState<Hint | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(undefined);
  const current = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const hide = () => {
      window.clearTimeout(timer.current);
      current.current = null;
      setHint(null);
    };
    const show = (target: HTMLElement, next: Omit<Hint, 'rect'>, delay: number) => {
      if (current.current === target) return;
      window.clearTimeout(timer.current);
      current.current = target;
      // The native title would open a second, unstyled tooltip on top of this one.
      if (target.title && (target.title === next.text || target.title === target.getAttribute('aria-label'))) target.removeAttribute('title');
      timer.current = window.setTimeout(() => {
        if (current.current === target && target.isConnected) setHint({ ...next, rect: target.getBoundingClientRect() });
      }, delay);
    };
    const over = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const found = hintFor(event.target as Element | null);
      if (found) show(found.target, found.hint, 450);
      else if (current.current) hide();
    };
    const focus = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.matches?.(':focus-visible')) return;
      const found = hintFor(target);
      if (found && found.target === target) show(found.target, found.hint, 150);
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerdown', hide);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', hide);
    document.addEventListener('keydown', hide);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('blur', hide);
    return () => {
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('keydown', hide);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('blur', hide);
      window.clearTimeout(timer.current);
    };
  }, []);

  useLayoutEffect(() => {
    const node = box.current;
    if (!hint || !node) { setPosition(null); return; }
    const size = node.getBoundingClientRect();
    const gap = 8;
    const above = hint.rect.top - size.height - gap;
    const top = above >= 4 ? above : hint.rect.bottom + gap;
    const left = Math.max(6, Math.min(window.innerWidth - size.width - 6, hint.rect.left + hint.rect.width / 2 - size.width / 2));
    setPosition({ left: Math.round(left), top: Math.round(top) });
  }, [hint]);

  if (!hint) return null;
  return createPortal(<div ref={box} role="tooltip" className="fh-hint" data-ready={position ? '' : undefined}
    style={{ left: position?.left ?? 0, top: position?.top ?? 0 }}>
    {hint.text && <span>{hint.text}</span>}
    {hint.keys && <kbd>{hint.keys}</kbd>}
  </div>, document.body);
}
