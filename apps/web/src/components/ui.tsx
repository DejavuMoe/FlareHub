import { Banner } from '@cloudflare/kumo/components/banner';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Input } from '@cloudflare/kumo/components/input';
import { Select as KumoSelect } from '@cloudflare/kumo/components/select';
import { Table } from '@cloudflare/kumo/components/table';
import { CloudIcon, SpinnerGapIcon } from '@phosphor-icons/react';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../lib/api';
import { useDensity } from '../lib/preferences';

export function Brand() {
  return (
    <div className="inline-flex items-center gap-2.5 whitespace-nowrap font-semibold tracking-tight">
      <span className="grid size-8 place-items-center rounded-lg bg-orange-500 text-white">
        <CloudIcon size={21} weight="fill" aria-hidden />
      </span>
      <span className="text-[1.05rem]">FlareHub</span>
    </div>
  );
}

export function PageHeading({ title, description, actions }: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-[1.9rem] leading-tight font-semibold tracking-tight">{title}</h1>
        <p className="mt-2 text-sm text-kumo-subtle">{description}</p>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function ErrorNotice({ error, retry }: { error: unknown; retry?: () => void }) {
  const { t } = useTranslation();
  if (!error) return null;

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
  } else if (error instanceof Error && error.message === 'passkeyFailed') {
    message = 'passkeyFailed';
  }
  const detail = error instanceof ApiError ? error.detail : undefined;
  return (
    <Banner
      role="alert"
      variant="error"
      size="sm"
      description={detail ? <>
        {t(message)}
        <span className="mt-1 block text-xs break-words opacity-80">{detail}</span>
      </> : t(message)}
      action={retry && <Button size="sm" onClick={retry}>{t('retry')}</Button>}
    />
  );
}

export function Loading() {
  const { t } = useTranslation();
  return <p role="status" className="flex items-center gap-2 p-4 text-sm text-kumo-subtle">
    <SpinnerGapIcon className="animate-spin" size={17} aria-hidden />{t('loading')}
  </p>;
}

export function DataTable({ title, headers, children, empty }: {
  title: string;
  headers: ReactNode[];
  children?: ReactNode;
  empty?: string;
}) {
  const { density } = useDensity();
  return (
    <div className="overflow-x-auto">
      <Table className="data-table text-sm" aria-label={title}>
        <Table.Header variant={density === 'compact' ? 'compact' : 'default'}>
          <Table.Row>
            {headers.map((header, index) => <Table.Head key={index}>{header}</Table.Head>)}
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {children}
          {empty && <Table.Row>
            <Table.Cell colSpan={headers.length} className="text-center text-kumo-subtle">
              {empty}
            </Table.Cell>
          </Table.Row>}
        </Table.Body>
      </Table>
    </div>
  );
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

export function StatusBadge({ value }: { value: string }) {
  const { t } = useTranslation();
  const status = statusLabels[value];
  return <Badge appearance="dot" variant={status?.[1] ?? 'neutral'}>
    {status ? t(status[0]) : value}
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
  size = 'base', className, description, 'aria-label': ariaLabel,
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
    {name && <input
      className="sr-only" tabIndex={-1} aria-hidden
      name={name} value={current} required={required} disabled={disabled}
      onChange={() => undefined}
      onFocus={() => document.getElementById(triggerId)?.focus()}
    />}
  </>;
}

export function TotpInput({ required = false }: { required?: boolean }) {
  const { t } = useTranslation();
  return <Input
    label={t(required ? 'totpCode' : 'optionalTotp')}
    name="code"
    type="text"
    inputMode="numeric"
    autoComplete="one-time-code"
    pattern="[0-9]{6}"
    maxLength={6}
    required={required}
  />;
}

export function Modal({ title, children, onClose, busy, wide }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
  wide?: boolean;
}) {
  return <Dialog.Root open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <Dialog size={wide ? 'lg' : 'base'} className="max-h-[90dvh] overflow-y-auto p-5">
      <Dialog.Title className="mb-4 text-lg font-semibold">{title}</Dialog.Title>
      {children}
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

export function Confirm({ title, description, action, onClose, onConfirm, busy, error }: {
  title: string;
  description: string;
  action: string;
  onClose: () => void;
  onConfirm: () => void;
  busy: boolean;
  error: unknown;
}) {
  const { t } = useTranslation();
  return <Dialog.Root role="alertdialog" open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <Dialog className="grid gap-4 p-5">
      <Dialog.Title className="text-lg font-semibold">{title}</Dialog.Title>
      <Dialog.Description className="whitespace-pre-line break-words">{description}</Dialog.Description>
      <ErrorNotice error={error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant="destructive" onClick={onConfirm} loading={busy}>{action}</Button>
      </div>
    </Dialog>
  </Dialog.Root>;
}

export function formText(form: FormData, name: string) {
  return String(form.get(name) ?? '');
}
