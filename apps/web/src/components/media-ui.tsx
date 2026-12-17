import { Button } from '@cloudflare/kumo/components/button';
import { Meter } from '@cloudflare/kumo/components/meter';
import { EyeIcon, FileArrowUpIcon, WarningIcon } from '@phosphor-icons/react';
import { type DragEvent, type ReactNode, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UploadProgress } from '../lib/api-images';
import { ErrorNotice, Modal } from './ui';
import { CopyButton, formatBytes } from './workbench-ui';

/**
 * Pieces shared by the Images and Stream pages: allowance tiles, secrets shown once or on an audited reveal, a file
 * picker that takes a dropped file, and upload progress.
 */

/** Severity of a share of the allowance: the meter's fill and its track are steps of one ramp. */
function tone(ratio: number) {
  if (ratio >= 1) return { indicator: 'from-kumo-danger via-kumo-danger to-kumo-danger', track: 'bg-kumo-danger-tint' };
  if (ratio >= 0.8) return { indicator: 'from-kumo-warning via-kumo-warning to-kumo-warning', track: 'bg-kumo-warning-tint' };
  return { indicator: '', track: '' };
}

/** A count read against the plan's allowance. Without a limit it is a plain figure. */
export function AllowanceTile({ label, used, limit, format, hint }: {
  label: string;
  used: number;
  limit: number | null;
  format: (n: number) => string;
  hint?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const ratio = limit && limit > 0 ? used / limit : null;
  const percent = (value: number) => new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'percent', maximumFractionDigits: value < 0.1 ? 1 : 0 }).format(value);
  return <div className="panel fh-stat">
    <span className="fh-stat-label">{label}</span>
    <span className="fh-stat-value tabular-nums">{format(used)}</span>
    {ratio !== null && limit !== null && <Meter label={t('media_ofLimit', { limit: format(limit) })} value={Math.min(100, ratio * 100)} customValue={percent(ratio)}
      indicatorClassName={tone(ratio).indicator} trackClassName={tone(ratio).track} />}
    {hint && <span className="text-xs text-kumo-subtle">{hint}</span>}
  </div>;
}

/** A value to copy, in a monospace row. */
export function CopyRow({ label, value, multiline }: { label: string; value: string; multiline?: boolean }) {
  return <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5">
    <span className="text-sm font-medium">{label}</span>
    <div className={'flex gap-2 rounded-lg bg-kumo-tint px-3 py-2 ' + (multiline ? 'items-start' : 'items-center')}>
      {multiline
        ? <pre className="max-h-40 min-w-0 flex-1 overflow-auto font-mono text-xs leading-5 break-all whitespace-pre-wrap">{value}</pre>
        : <code className="min-w-0 flex-1 truncate font-mono text-xs" title={value}>{value}</code>}
      <CopyButton text={value} size="xs" />
    </div>
  </div>;
}

/** A secret kept out of sight until someone with write access asks for it; each reveal is audited. */
export function HiddenSecret({ label, canReveal, onReveal, pending, error, needsHint }: {
  label: string;
  canReveal: boolean;
  onReveal: () => void;
  pending: boolean;
  error: unknown;
  needsHint: string;
}) {
  const { t } = useTranslation();
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium">{label}</span>
    <div className="flex flex-wrap items-center gap-2">
      <code className="rounded-lg bg-kumo-tint px-3 py-2 font-mono text-xs tracking-widest text-kumo-subtle">
        <span aria-hidden>••••••••••••••••</span><span className="sr-only">{t('media_hidden', { label })}</span>
      </code>
      {canReveal && <Button size="sm" icon={EyeIcon} loading={pending} onClick={onReveal}>{t('media_reveal')}</Button>}
    </div>
    <span className="text-xs text-kumo-subtle">{canReveal ? t('media_revealAudited') : needsHint}</span>
    {Boolean(error) && <ErrorNotice error={error} />}
  </div>;
}

/** Secrets Cloudflare hands out once: copy them now. */
export function OnceDialog({ title, description, onClose, children, warning }: {
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  /** Overrides the default "shown only now" warning. */
  warning?: string;
}) {
  const { t } = useTranslation();
  return <Modal title={title} description={description} onClose={onClose}>
    <div className="grid gap-4">
      {children}
      <p className="flex gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm text-kumo-default">
        <WarningIcon size={16} className="mt-0.5 flex-none text-kumo-warning" aria-hidden />{warning ?? t('media_shownOnce')}
      </p>
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t('media_saved')}</Button></div>
    </div>
  </Modal>;
}

/** Choose a file or drop one; files over `maxBytes` are refused here, before anything is sent. */
export function FileDrop({ label, accept, file, onFile, maxBytes, hint, disabled }: {
  label: string;
  accept: string;
  file: File | null;
  onFile: (file: File | null) => void;
  maxBytes: number;
  hint: string;
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [over, setOver] = useState(false);
  const tooBig = Boolean(file && file.size > maxBytes);
  const take = (files: FileList | null) => onFile(files?.[0] ?? null);
  const drop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setOver(false);
    if (!disabled) take(event.dataTransfer.files);
  };
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium">{label}</span>
    <label htmlFor={id} onDragOver={(event) => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}
      className={'flex cursor-pointer items-center gap-3 rounded-lg border border-dashed px-4 py-5 text-sm transition-colors focus-within:ring-2 focus-within:ring-kumo-brand '
        + (over ? 'border-kumo-brand bg-kumo-tint' : tooBig ? 'border-kumo-danger' : 'border-kumo-line hover:bg-kumo-tint')}>
      <FileArrowUpIcon size={22} className="flex-none text-kumo-subtle" aria-hidden />
      <span className="min-w-0 flex-1">
        {file
          ? <><span className="block truncate font-medium">{file.name}</span><span className="text-xs text-kumo-subtle tabular-nums">{formatBytes(file.size, i18n.resolvedLanguage)}</span></>
          : <><span className="block font-medium">{t('media_chooseFile')}</span><span className="text-xs text-kumo-subtle">{t('media_orDrop')}</span></>}
      </span>
      <input id={id} type="file" accept={accept} className="sr-only" disabled={disabled} onChange={(event) => take(event.target.files)} />
    </label>
    <span className={'text-xs ' + (tooBig ? 'text-kumo-danger' : 'text-kumo-subtle')}>
      {tooBig ? t('media_tooBig', { limit: formatBytes(maxBytes, i18n.resolvedLanguage) }) : hint}
    </span>
  </div>;
}

/** Bytes sent so far, with a meter. */
export function UploadMeter({ progress, label }: { progress: UploadProgress; label: string }) {
  const { i18n } = useTranslation();
  const ratio = progress.total > 0 ? progress.loaded / progress.total : 0;
  const percent = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'percent' }).format(ratio);
  return <div className="grid gap-1">
    <Meter label={label} value={ratio * 100} customValue={percent} />
    <span className="text-xs text-kumo-subtle tabular-nums">
      {formatBytes(progress.loaded, i18n.resolvedLanguage)} / {formatBytes(progress.total, i18n.resolvedLanguage)}
    </span>
  </div>;
}
