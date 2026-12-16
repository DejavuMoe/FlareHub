/**
 * Guarding unsaved work.
 *
 * - `useTypedEdits`: notices text typed into a container (a dialog body), with no wiring in each form.
 * - `useLeaveGuard`: asks before unsaved work is left behind by moving elsewhere, going back or closing the tab.
 * - `UnsavedChangesGuard`: the same for an editor on a page, which knows its own `dirty` state.
 *
 * `Modal` uses the first two, so every dialog asks before closing on Escape or a click outside once something was
 * typed into it. Forms whose work is not typed (lists built by clicking, tags, reordering) pass `dirty` as well.
 */
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { useBlocker, type ShouldBlockFn } from '@tanstack/react-router';
import { useCallback, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** Input types that hold nothing typed out: buttons, quick pickers, search boxes. */
const SKIPPED_TYPES = new Set(['button', 'submit', 'reset', 'image', 'hidden', 'file', 'range', 'color', 'search']);

function fieldOf(target: EventTarget | null): Field | null {
  let field: Field;
  if (target instanceof HTMLInputElement) {
    if (SKIPPED_TYPES.has(target.type) || target.readOnly) return null;
    field = target;
  } else if (target instanceof HTMLTextAreaElement) {
    if (target.readOnly) return null;
    field = target;
  } else if (target instanceof HTMLSelectElement) {
    field = target;
  } else {
    return null;
  }
  if (field.disabled || field.getAttribute('aria-hidden') === 'true') return null;
  // Filters and type-to-confirm fields hold nothing worth keeping.
  return field.closest('[data-search], [data-unsaved-ignore]') ? null : field;
}

function valueOf(field: Field) {
  return field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')
    ? String(field.checked)
    : field.value;
}

/**
 * Notices edits typed into the element given to `ref`. Each field's value is remembered the first time someone
 * focuses, presses on or types into it; `edited()` says whether a field still on screen now holds something else.
 * Values that code put there first (prefills, templates) are not edits, and neither is typing something and
 * deleting it again.
 */
export function useTypedEdits() {
  const seen = useRef(new Map<Field, string>());

  const ref = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    const remember = (target: EventTarget | null) => {
      const field = fieldOf(target);
      if (field && !seen.current.has(field)) seen.current.set(field, valueOf(field));
    };
    const onEvent = (event: Event) => remember(event.target);
    // A field focused before this ran (autoFocus) has not been typed into yet.
    if (document.activeElement && node.contains(document.activeElement)) remember(document.activeElement);
    const events = ['focusin', 'pointerdown', 'beforeinput'] as const;
    for (const type of events) node.addEventListener(type, onEvent, true);
    return () => { for (const type of events) node.removeEventListener(type, onEvent, true); };
  }, []);

  const edited = useCallback(() => {
    for (const [field, initial] of seen.current) {
      if (field.isConnected && valueOf(field) !== initial) return true;
    }
    return false;
  }, []);

  return { ref, edited };
}

/** How long after a save finishes its own navigation is still taken for the editor closing itself. */
const SETTLE_MS = 1500;

/** Search params that pick what a page shows: changing one replaces an editor on the page. */
export const PLACE_KEYS = ['tab', 'view', 'item', 'account', 'zone'] as const;

/**
 * Asks before unsaved work is left behind: going back or forward, closing or reloading the tab, or moving to
 * another page. `watch` names the search params whose change also leaves the editor: a dialog closes itself by
 * editing the search, so it watches none; an editor on the page is replaced when the tab or view changes, but not
 * when a sort or filter does. Moves made while `busy` (a save in flight, or one that just finished) are the
 * editor's own and pass, so saving and then opening what was saved does not ask.
 *
 * Returns the router's blocker: while `status` is `blocked`, show a prompt and call `proceed` or `reset`.
 */
export function useLeaveGuard(unsaved: () => boolean, { busy = false, watch, disabled = false }: {
  busy?: boolean;
  watch: readonly string[];
  /** Registers no blocker at all, for editors that know they hold nothing unsaved. */
  disabled?: boolean;
}) {
  const latest = useRef(unsaved);
  const saving = useRef({ busy: false, until: 0 });
  useLayoutEffect(() => { latest.current = unsaved; });
  useLayoutEffect(() => {
    if (busy) saving.current = { busy: true, until: 0 };
    else if (saving.current.busy) saving.current = { busy: false, until: Date.now() + SETTLE_MS };
  }, [busy]);

  const watched = watch.join(',');
  const check = useCallback(() => latest.current(), []);
  const shouldBlockFn = useCallback<ShouldBlockFn>(({ action, current, next }) => {
    if (!latest.current()) return false;
    if (action === 'BACK' || action === 'FORWARD' || action === 'GO') return true;
    if (saving.current.busy || Date.now() < saving.current.until) return false;
    if (current.pathname !== next.pathname) return true;
    const before = current.search as Record<string, unknown>;
    const after = next.search as Record<string, unknown>;
    return watched.split(',').some((key) => key && JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  }, [watched]);

  return useBlocker({ shouldBlockFn, enableBeforeUnload: check, disabled, withResolver: true });
}

/** "Discard unsaved changes?" Keeping is the default, so Escape or a click outside keeps the work. */
export function DiscardChanges({ leaving, onKeep, onDiscard }: {
  /** The prompt answers a move elsewhere rather than closing a dialog. */
  leaving?: boolean;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  return <Dialog.Root role="alertdialog" open onOpenChange={(open) => { if (!open) onKeep(); }}>
    <Dialog className="grid gap-4 p-6">
      <Dialog.Title className="text-base font-semibold">{t('ux_discardTitle')}</Dialog.Title>
      <Dialog.Description className="text-sm">{t(leaving ? 'ux_discardLeave' : 'ux_discardClose')}</Dialog.Description>
      <div className="flex justify-end gap-2">
        <Button onClick={onKeep}>{t('ux_keepEditing')}</Button>
        <Button variant="destructive" onClick={onDiscard}>{t('ux_discard')}</Button>
      </div>
    </Dialog>
  </Dialog.Root>;
}

/**
 * For an editor on the page (settings with a Save button): asks before its unsaved changes are lost to moving to
 * another tab or page, going back, or closing the tab. `watch` defaults to the params that pick what a page shows.
 */
export function UnsavedChangesGuard({ dirty, busy, watch = PLACE_KEYS }: { dirty: boolean; busy?: boolean; watch?: readonly string[] }) {
  const leave = useLeaveGuard(() => dirty, { busy, watch, disabled: !dirty && !busy });
  return leave.status === 'blocked' ? <DiscardChanges leaving onKeep={leave.reset} onDiscard={leave.proceed} /> : null;
}
