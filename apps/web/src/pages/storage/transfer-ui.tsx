/**
 * Widgets shared by the KV and D1 bulk transfer dialogs.
 */
import { Button } from '@cloudflare/kumo/components/button';
import { FileArrowUpIcon, FileTextIcon, XIcon } from '@phosphor-icons/react';
import { useRef, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../../components/workbench-ui';

/** A drop target with a file picker inside (the keyboard route); shows the chosen file. */
export function FileDrop({ accept, hint, file, onFile, disabled, error }: {
  accept: string;
  hint: string;
  file: File | null;
  onFile: (file: File | null) => void;
  disabled?: boolean;
  error?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const picked = event.dataTransfer.files?.[0];
    if (picked && !disabled) onFile(picked);
  };
  return <div className="grid gap-1.5">
    {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target; the button inside is the keyboard route */}
    <div onDragOver={(event) => { event.preventDefault(); if (!disabled) setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={drop}
      className={'flex flex-wrap items-center gap-3 rounded-xl border border-dashed px-4 py-4 text-sm transition-colors '
        + (dragging ? 'border-kumo-brand bg-kumo-tint' : error ? 'border-kumo-danger' : 'border-kumo-line')}>
      {file ? <FileTextIcon size={24} className="shrink-0 text-kumo-subtle" aria-hidden /> : <FileArrowUpIcon size={24} className="shrink-0 text-kumo-subtle" aria-hidden />}
      <div className="min-w-0 flex-1">
        {file ? <>
          <div className="truncate font-medium" title={file.name}>{file.name}</div>
          <div className="text-xs text-kumo-subtle tabular-nums">{formatBytes(file.size, i18n.resolvedLanguage)}</div>
        </> : <span className="text-kumo-subtle">{hint}</span>}
      </div>
      <input ref={input} type="file" accept={accept} className="sr-only" tabIndex={-1} aria-hidden
        onChange={(event) => { onFile(event.target.files?.[0] ?? null); event.target.value = ''; }} />
      <div className="flex gap-1.5">
        <Button type="button" size="sm" disabled={disabled} onClick={() => input.current?.click()}>{file ? t('xfer_replaceFile') : t('xfer_chooseFile')}</Button>
        {file && <Button type="button" size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('xfer_removeFile')} disabled={disabled}
          onClick={() => onFile(null)} />}
      </div>
    </div>
    {error && <p className="m-0 text-xs text-kumo-danger" role="alert">{error}</p>}
  </div>;
}

/** Today's date for file names (`2026-12-17`). */
export const fileDate = () => new Date().toISOString().slice(0, 10);

/** A string safe to put in a downloaded file's name. */
export const fileSafe = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'export';
