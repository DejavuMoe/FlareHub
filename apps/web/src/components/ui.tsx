import { Banner } from '@cloudflare/kumo/components/banner';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Input } from '@cloudflare/kumo/components/input';
import { Select as KumoSelect } from '@cloudflare/kumo/components/select';
import { useId, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../lib/api';
import { allShownAtFields, issueText, serverIssues } from '../lib/form-check';
import { DiscardChanges, useLeaveGuard, useTypedEdits } from './unsaved';

/** Page title block. Same markup as `PageHeader` in components/layout (kept here for existing pages). */
export function PageHeading({ title, description, actions, meta }: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <header className="fh-page-header">
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <h1 className="fh-page-title break-words">{title}</h1>
          {meta}
        </div>
        {description && <p className="fh-page-description">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/**
 * A failed request, in words. A 400 with field problems lists each one; pass `fields` (from `useFormCheck`) and the
 * problems already shown next to their fields are left out, so nothing is said twice (and nothing at all when
 * every problem is at a field).
 */
export function ErrorNotice({ error, retry, fields }: { error: unknown; retry?: () => void; fields?: (path: string) => boolean }) {
  const { t } = useTranslation();
  if (!error) return null;
  if (fields && allShownAtFields(error, fields)) return null;
  const listed = serverIssues(error).filter((issue) => !fields?.(issue.path));

  let message = 'networkError';
  if (error instanceof ApiError) {
    message = ({
      400: 'invalidRequest', 401: 'unauthorized', 403: 'forbidden',
      404: 'missing', 409: 'conflict', 422: 'invalidRequest', 429: 'tooMany', 502: 'upstreamError',
    } as Record<number, string>)[error.status] ?? 'serverError';
    if (error.code === 'totp_required') message = 'totpRequired';
    if (error.code === 'invalid_totp') message = 'invalidTotp';
    if (error.code === 'verify_failed') message = 'verifyFailed';
    if (error.code === 'sync_failed') message = 'syncFailed';
    if (error.code === 'no_credentials') message = 'credentialEmpty';
    if (error.code === 'setup_token_required') message = 'setupTokenInvalid';
    if (error.code === 'too_many_attempts') message = 'tooManyAttempts';
    if (error.code === 'cross_origin') message = 'crossOrigin';
    if (error.code === 'sso_only') message = 'sso_onlyRefused';
  } else if (error instanceof Error && error.message === 'passkeyFailed') {
    message = 'passkeyFailed';
  }
  // An unexpected server failure has nothing to show but the id that finds it in the server log.
  const requestId = error instanceof ApiError && typeof error.details.requestId === 'string' ? error.details.requestId : undefined;
  // With the problems listed, the server's one-line summary ("Invalid request") adds nothing.
  const detail = listed.length ? undefined
    : error instanceof ApiError ? error.detail ?? (requestId && t('requestIdNote', { id: requestId })) : undefined;
  return (
    <Banner
      role="alert"
      variant="error"
      size="sm"
      description={detail || listed.length ? <>
        {t(message)}
        {detail && <span className="mt-1 block text-xs break-words opacity-80">{detail}</span>}
        {listed.length > 0 && <ul className="mt-1 grid gap-0.5 text-xs">
          {listed.map((issue, index) => <li key={index} className="break-words">
            {issue.path && <code className="mr-1.5 font-mono opacity-80">{issue.path}</code>}{issueText(t, issue)}
          </li>)}
        </ul>}
      </> : t(message)}
      action={retry && <Button size="sm" onClick={retry}>{t('retry')}</Button>}
    />
  );
}

/**
 * Loading placeholder: skeleton lines with a stable minimum height (no spinner), so content does not collapse
 * and spring back, and every loading state across the app looks the same.
 */
export function Loading({ className = 'min-h-32' }: { className?: string }) {
  const { t } = useTranslation();
  return <div role="status" aria-label={t('loading')} className={'grid content-start gap-3 p-4 ' + className}>
    {[68, 92, 54].map((width, index) => <span key={index} className="fh-skeleton h-3.5" style={{ width: `${width}%` }} />)}
  </div>;
}

const statusLabels: Record<string, [string, 'success' | 'warning' | 'error' | 'neutral']> = {
  active: ['active', 'success'],
  pending: ['pending', 'warning'],
  initializing: ['initializing', 'neutral'],
  inactive: ['inactive', 'neutral'],
  moved: ['moved', 'neutral'],
  deleted: ['deleted', 'neutral'],
  paused: ['paused', 'warning'],
  disabled: ['disabled', 'neutral'],
  unverified: ['unverified', 'neutral'],
  invalid: ['invalid', 'error'],
  expired: ['expired', 'error'],
  ok: ['success', 'success'],
  error: ['error', 'error'],
  denied: ['denied', 'error'],
};

/** `kind="zone"` uses the zone wording for `pending` (waiting for nameservers), not the approval one. */
export function StatusBadge({ value, kind }: { value: string; kind?: 'zone' }) {
  const { t } = useTranslation();
  const status = statusLabels[value];
  return <Badge appearance="dot" variant={status?.[1] ?? 'neutral'}>
    {kind === 'zone' && value === 'pending' ? t('zn_pending') : status ? t(status[0]) : value}
  </Badge>;
}

export function DateValue({ value }: { value: number | null | undefined }) {
  const { t, i18n } = useTranslation();
  if (value == null) return <span className="text-kumo-subtle">{t('never')}</span>;
  const date = new Date(value);
  return <time dateTime={date.toISOString()} className="whitespace-nowrap text-kumo-subtle">
    {date.toLocaleString(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' })}
  </time>;
}

export type SelectOption = { value: string; label: ReactNode; disabled?: boolean };

/** Internal stand-in for an option whose public value is the empty string ("All …"). */
const EMPTY_OPTION = '__flarehub_empty__';

/**
 * Kumo `Select` with a string-valued, form-friendly API. Never renders a native select element.
 *
 * - `''` is a normal value: when an option has value `''` (e.g. "All accounts") it stays selectable;
 *   otherwise `''` means "nothing selected" and the `placeholder` is shown.
 * - `name` submits the current value with the surrounding form (FormData), `required` blocks empty submits.
 * - Works controlled (`value` + `onChange`) or uncontrolled (`defaultValue`).
 */
export function Select({
  label, options, value, defaultValue = '', onChange, placeholder, name, required, disabled,
  size = 'base', className, description, error, 'aria-label': ariaLabel,
}: {
  label?: string;
  'aria-label'?: string;
  options: ReadonlyArray<SelectOption>;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  name?: string;
  required?: boolean;
  disabled?: boolean;
  size?: 'xs' | 'sm' | 'base' | 'lg';
  className?: string;
  description?: ReactNode;
  /** Shown under the select in place of the description (see `useFormCheck`). */
  error?: string;
}) {
  const triggerId = useId();
  const [inner, setInner] = useState(defaultValue);
  const current = value ?? inner;
  const hasEmpty = options.some((option) => option.value === '');
  const toInternal = (next: string) => next === '' ? EMPTY_OPTION : next;
  const items = options.map((option) => ({ value: toInternal(option.value), label: option.label }));
  const selected = current === '' && !hasEmpty ? null : toInternal(current);
  return <>
    <KumoSelect<string | null>
      label={label}
      aria-label={label ? undefined : ariaLabel}
      description={description}
      error={error}
      placeholder={placeholder}
      size={size}
      className={className ?? (label ? 'w-full' : 'min-w-32')}
      id={triggerId}
      disabled={disabled}
      required={required || undefined}
      items={items}
      value={selected}
      onValueChange={(next) => {
        const plain = next == null || next === EMPTY_OPTION ? '' : next;
        setInner(plain);
        onChange?.(plain);
      }}
    >
      {options.map((option) => <KumoSelect.Option key={option.value || EMPTY_OPTION}
        value={toInternal(option.value)} disabled={option.disabled}>{option.label}</KumoSelect.Option>)}
    </KumoSelect>
    {/*
      Form value carrier: disabled selects are left out of FormData, and `required` blocks submitting an empty
      value through native constraint validation (a visually hidden, non-readonly input so it is validated);
      when the browser focuses it as the first invalid control, focus moves to the Select trigger.
    */}
    {/* The trigger cannot carry aria-invalid; this marks it for `useFormCheck`, which moves focus to the first problem. */}
    {error && <span hidden data-fh-invalid-target={triggerId} />}
    {name && <input
      className="sr-only" tabIndex={-1} aria-hidden
      name={name} value={current} required={required} disabled={disabled}
      onChange={() => undefined}
      onFocus={() => document.getElementById(triggerId)?.focus()}
    />}
  </>;
}

/** A 6-digit authenticator code. Uncontrolled (`name="code"`) unless given `value` and `onChange`. */
export function TotpInput({ required = false, ...control }: { required?: boolean } & Pick<ComponentProps<typeof Input>,
  'value' | 'onChange' | 'error' | 'aria-invalid'>) {
  const { t } = useTranslation();
  return <Input
    label={t(required ? 'totpCode' : 'optionalTotp')}
    name="code"
    type="text"
    inputMode="numeric"
    autoComplete="one-time-code"
    pattern="[0-9]{6}"
    maxLength={6}
    // The optional label already says when to fill it in; `false` would add Kumo's "(optional)" mark as well.
    required={required || undefined}
    {...control}
  />;
}

/**
 * Dialog sizes: `lg` 512px (default, simple forms), `xl` 768px (multi-section forms), `full` up to 72rem
 * (editors, pickers with a preview pane). `wide` is kept as an alias of `xl`.
 */
export type ModalSize = 'base' | 'lg' | 'xl' | 'full';

/** A dialog closes itself by editing the URL's search, so only a move to another page leaves it. */
const NO_KEYS: readonly string[] = [];

/**
 * A dialog that keeps what was typed into it: once a field holds something new, Escape, a click outside, the
 * browser's back button, moving to another page or closing the tab ask before discarding it. Its own buttons
 * (Cancel, a save that closes it) are not asked about. Pass `dirty` for work that is not typed: items picked or
 * reordered, tags.
 */
export function Modal({ title, description, children, onClose, busy, wide, size, dirty }: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
  wide?: boolean;
  size?: ModalSize;
  dirty?: boolean;
}) {
  const resolved = size ?? (wide ? 'xl' : 'lg');
  const typed = useTypedEdits();
  const unsaved = () => Boolean(dirty) || typed.edited();
  const leave = useLeaveGuard(unsaved, { busy, watch: NO_KEYS });
  const [asking, setAsking] = useState(false);
  const blocked = leave.status === 'blocked';
  return <Dialog.Root open onOpenChange={(open) => {
    if (open || busy) return;
    if (unsaved()) setAsking(true);
    else onClose();
  }}>
    <Dialog size={resolved === 'full' ? 'xl' : resolved}
      className={'max-h-[90dvh] overflow-y-auto p-6' + (resolved === 'full' ? ' sm:w-[min(72rem,calc(100vw-4rem))]' : '')}>
      <Dialog.Title className="text-base font-semibold">{title}</Dialog.Title>
      {description ? <Dialog.Description className="mt-1 text-sm text-kumo-subtle">{description}</Dialog.Description> : null}
      <div className="mt-5" ref={typed.ref}>{children}</div>
      {(asking || blocked) && <DiscardChanges leaving={blocked}
        onKeep={() => { setAsking(false); leave.reset?.(); }}
        onDiscard={() => {
          setAsking(false);
          if (blocked) leave.proceed();
          else onClose();
        }} />}
    </Dialog>
  </Dialog.Root>;
}

export function FormActions({ submit, onClose, busy }: {
  submit: string;
  onClose: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  return <div className="flex justify-end gap-2">
    <Button type="button" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
    <Button type="submit" variant="primary" loading={busy}>{submit}</Button>
  </div>;
}

export function Confirm({ title, description, action, onClose, onConfirm, busy, error, variant = 'destructive' }: {
  title: string;
  description: string;
  action: string;
  /** `primary` for confirmations that are not destructive (e.g. enabling a feature). */
  variant?: 'destructive' | 'primary';
  onClose: () => void;
  onConfirm: () => void;
  busy: boolean;
  error: unknown;
}) {
  const { t } = useTranslation();
  return <Dialog.Root role="alertdialog" open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <Dialog className="grid gap-4 p-6">
      <Dialog.Title className="text-base font-semibold">{title}</Dialog.Title>
      <Dialog.Description className="text-sm whitespace-pre-line break-words">{description}</Dialog.Description>
      <ErrorNotice error={error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant={variant} onClick={onConfirm} loading={busy}>{action}</Button>
      </div>
    </Dialog>
  </Dialog.Root>;
}

export function formText(form: FormData, name: string) {
  return String(form.get(name) ?? '');
}
