import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, CalendarPlusIcon, CaretDownIcon, FileTextIcon, FloppyDiskIcon, PencilSimpleIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, PanelError, SkeletonRows } from '../../../components/layout';
import { DialogActions } from '../../../components/network-ui';
import { ErrorNotice, Modal } from '../../../components/ui';
import { CopyButton, Panel } from '../../../components/workbench-ui';
import { hasCapability, queryClient } from '../../../lib/api';
import { securityTxtApi, securityTxtKey, type SecurityTxt, type SecurityTxtView } from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { usePrincipal } from '../../auth';
import {
  FIELD_SCHEMES, URI_FIELDS, expiresState, fromDateInput, invalidUri, languagesValid, monthsAhead, readUriLines, renderSecurityTxt, toDateInput,
  type UriField,
} from './protection-model';

const route = getRouteApi('/_app/zones/$zoneId');
const EDIT_ITEM = 'securitytxt-edit';
/** Shown under "more fields" unless they already hold something. */
const OPTIONAL_FIELDS: UriField[] = ['encryption', 'acknowledgments', 'hiring', 'canonical'];

/**
 * security.txt (RFC 9116): who researchers contact and until when the file holds. Serving it, extending it and
 * edits show at once and offer Undo; deleting waits out the undo window. `item=securitytxt-edit` opens the editor.
 */
export function SecurityTxtPanel({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = hasCapability(usePrincipal(), 'tweaks:write');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const key = securityTxtKey(zoneId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => securityTxtApi.get(zoneId, signal) });
  const data = query.data;
  const file = data?.securityTxt ?? null;
  const zoneName = data?.zone.name ?? '';
  const date = (iso: string) => new Date(iso).toLocaleDateString(i18n.resolvedLanguage, { dateStyle: 'medium', timeZone: 'UTC' });

  const setItem = (next: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, item: next }), replace: !next,
  });

  /** `previous` is what Undo puts back: the earlier file, or none. */
  type Change = { next: SecurityTxt; previous: SecurityTxt | null; message: string; undo?: boolean };
  const change = useMutation(optimistic(key, (cached: SecurityTxtView, { next }: Change) => ({ ...cached, securityTxt: next }), {
    mutationFn: ({ next }) => securityTxtApi.save(zoneId, next),
    failed: t('stx_failed'),
    onSuccess: (result, vars) => {
      queryClient.setQueryData<SecurityTxtView>(key, (cached) => cached && { ...cached, securityTxt: result.securityTxt });
      if (vars.undo) {
        notify.info(t('ux_undone'));
        return;
      }
      const restored = result.securityTxt;
      notifyWithUndo(vars.message, () => (vars.previous
        ? change.mutate({ next: vars.previous, previous: restored, message: '', undo: true })
        : removeNow.mutate()));
    },
  }));
  const removeNow = useMutation(optimistic(key, (cached: SecurityTxtView) => ({ ...cached, securityTxt: null }), {
    mutationFn: () => securityTxtApi.remove(zoneId),
    onSuccess: () => notify.info(t('ux_undone')),
  }));
  const save = useMutation({
    mutationFn: (next: SecurityTxt) => securityTxtApi.save(zoneId, next),
    onSuccess: (result) => {
      const previous = file;
      queryClient.setQueryData<SecurityTxtView>(key, (cached) => cached && { ...cached, securityTxt: result.securityTxt });
      setItem(undefined);
      notifyWithUndo(t('stx_saved', { zone: zoneName }), () => (previous
        ? change.mutate({ next: previous, previous: result.securityTxt, message: '', undo: true })
        : removeNow.mutate()));
    },
  });

  const remove = () => {
    if (!file) return;
    if (item === EDIT_ITEM) setItem(undefined);
    deleteWithUndo<SecurityTxtView>({
      queryKey: key,
      hide: (cached) => ({ ...cached, securityTxt: null }),
      commit: () => securityTxtApi.remove(zoneId),
      message: t('stx_deleted', { zone: zoneName }),
    });
  };
  const serve = (enabled: boolean) => file && change.mutate({
    next: { ...file, enabled }, previous: file, message: t(enabled ? 'stx_servedOn' : 'stx_servedOff', { zone: zoneName }),
  });
  const extendTo = fromDateInput(monthsAhead(12));
  const extend = () => file && change.mutate({ next: { ...file, expires: extendTo }, previous: file, message: t('stx_extended', { date: date(extendTo) }) });

  useCommands([
    canWrite && data && { id: 'stx.edit', title: t(file ? 'stx_editTitle' : 'stx_createTitle'), icon: file ? PencilSimpleIcon : PlusIcon, shortcut: file ? 'e' : 'c',
      keywords: 'security.txt vulnerability disclosure contact researcher 漏洞 披露 联系', run: () => setItem(EDIT_ITEM) },
    { id: 'stx.refresh', title: t('stx_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh security.txt 刷新', run: () => void query.refetch() },
  ]);

  const expiry = file ? expiresState(file.expires) : 'ok';
  const text = file ? renderSecurityTxt(file) : '';

  return <Panel title={<span className="inline-flex items-center gap-2"><FileTextIcon size={16} aria-hidden />{t('stx_title')}</span>}
    description={t('stx_description')}
    actions={<>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={query.isFetching && !query.isPending} onClick={() => void query.refetch()} {...hotkey('r')}>{t('refresh')}</Button>
      {canWrite && file && <Button size="sm" icon={PencilSimpleIcon} onClick={() => setItem(EDIT_ITEM)} {...hotkey('e')}>{t('edit')}</Button>}
    </>}>
    {query.isPending ? <SkeletonRows rows={4} columns={2} />
      : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
        : !file ? <EmptyState icon={FileTextIcon} title={t('stx_emptyTitle')} description={t('stx_emptyDescription')}
          action={canWrite ? <Button variant="primary" icon={PlusIcon} onClick={() => setItem(EDIT_ITEM)} {...hotkey('c')}>{t('stx_create')}</Button> : undefined} />
          : <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-kumo-hairline px-4 py-3">
              <Switch label={t('stx_serve')} checked={file.enabled} disabled={!canWrite} onCheckedChange={serve} />
              {file.enabled && data && <a href={data.url} target="_blank" rel="noopener noreferrer"
                className="inline-flex min-w-0 items-center gap-1 truncate text-xs text-kumo-link hover:underline">
                {data.url}<ArrowSquareOutIcon size={12} aria-hidden />
              </a>}
              <Badge appearance="dot" variant={!file.enabled ? 'neutral' : expiry === 'expired' ? 'error' : 'success'} className="ml-auto">
                {t(!file.enabled ? 'stx_state_notServed' : expiry === 'expired' ? 'stx_state_stale' : 'stx_state_served')}
              </Badge>
            </div>
            {expiry !== 'ok' && <div className="border-b border-kumo-hairline px-4 py-3">
              <Banner variant={expiry === 'long' ? 'default' : 'alert'} size="sm"
                description={<span className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span>{expiry === 'expired' ? t('stx_expired', { date: date(file.expires) })
                    : expiry === 'soon' ? t('stx_expiresSoon', { date: date(file.expires) }) : t('stx_expiresLong', { date: date(file.expires) })}</span>
                  {canWrite && expiry !== 'long' && <Button size="sm" icon={CalendarPlusIcon} onClick={extend}>{t('stx_extend', { date: date(extendTo) })}</Button>}
                </span>} />
            </div>}
            <div className="grid gap-5 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <DetailList items={[
                [t('stx_contact'), <UriList values={file.contact} />],
                [t('stx_expires'), date(file.expires)],
                ...URI_FIELDS.filter((field) => field !== 'contact' && file[field].length > 0)
                  .map((field): [string, ReactNode] => [t('stx_' + field), <UriList values={file[field]} />]),
                ...(file.preferredLanguages ? [[t('stx_languages'), file.preferredLanguages] as [string, ReactNode]] : []),
              ]} />
              <div className="grid content-start gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-kumo-subtle">{t('stx_preview')}</span>
                  <CopyButton text={text} size="xs" />
                </div>
                <pre className="overflow-x-auto rounded-md bg-kumo-recessed p-3 fh-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</pre>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-kumo-hairline px-4 py-2.5">
              {canWrite ? <Button size="sm" variant="ghost" icon={TrashIcon} className="text-kumo-danger" onClick={remove}>{t('stx_delete')}</Button>
                : <span className="text-xs text-kumo-subtle">{t('stx_readOnly', { cap: t('capTweaks') })}</span>}
            </div>
          </>}
    {item === EDIT_ITEM && canWrite && data && <SecurityTxtDialog key={file ? 'edit' : 'new'} zone={zoneName} url={data.url} file={file}
      busy={save.isPending} error={save.error} onClose={() => { save.reset(); setItem(undefined); }} onSubmit={(next) => save.mutate(next)} />}
  </Panel>;
}

function UriList({ values }: { values: string[] }) {
  return <span className="grid gap-0.5">
    {values.map((value) => value.startsWith('https://')
      ? <a key={value} href={value} target="_blank" rel="noopener noreferrer" className="fh-mono text-xs text-kumo-link [overflow-wrap:anywhere] hover:underline">{value}</a>
      : <span key={value} className="fh-mono text-xs [overflow-wrap:anywhere]">{value}</span>)}
  </span>;
}

function SecurityTxtDialog({ zone, url, file, busy, error, onClose, onSubmit }: {
  zone: string;
  url: string;
  file: SecurityTxt | null;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onSubmit: (file: SecurityTxt) => void;
}) {
  const { t } = useTranslation();
  const [texts, setTexts] = useState<Record<UriField, string>>(() =>
    Object.fromEntries(URI_FIELDS.map((field) => [field, file?.[field].join('\n') ?? ''])) as Record<UriField, string>);
  const [expires, setExpires] = useState(file ? toDateInput(file.expires) : monthsAhead(12));
  const [languages, setLanguages] = useState(file?.preferredLanguages ?? '');
  const [enabled, setEnabled] = useState(file?.enabled ?? true);
  const [more, setMore] = useState(() => OPTIONAL_FIELDS.some((field) => (file?.[field].length ?? 0) > 0));
  const [touched, setTouched] = useState(false);

  const lists = Object.fromEntries(URI_FIELDS.map((field) => [field, readUriLines(texts[field], field)])) as Record<UriField, string[]>;
  const draft: SecurityTxt = { enabled, ...lists, expires: fromDateInput(expires), preferredLanguages: languages.trim() };
  const issues: Partial<Record<UriField | 'expires' | 'languages', string>> = {};
  for (const field of URI_FIELDS) {
    const bad = invalidUri(lists[field], field);
    if (bad) issues[field] = t('stx_invalid', { value: bad, schemes: FIELD_SCHEMES[field].map((scheme) => scheme + ':').join(' / ') });
  }
  if (!lists.contact.length) issues.contact = t('stx_contactRequired');
  if (!draft.expires) issues.expires = t('stx_expiresRequired');
  else if (enabled && expiresState(draft.expires) === 'expired') issues.expires = t('stx_expiresPast');
  if (!languagesValid(languages)) issues.languages = t('stx_languagesInvalid');
  const invalid = Object.keys(issues).length > 0;
  const changed = file ? JSON.stringify(draft) !== JSON.stringify({ ...file, expires: fromDateInput(toDateInput(file.expires)) })
    : Boolean(URI_FIELDS.some((field) => texts[field].trim()) || languages.trim());
  // Hidden fields with an error open so it can be seen.
  const showMore = more || OPTIONAL_FIELDS.some((field) => touched && issues[field]);
  const preview = renderSecurityTxt(draft);

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (invalid || (file && !changed)) return;
    onSubmit(draft);
  }

  const field = (name: UriField, rows = 2, extra?: ReactNode) => <div key={name} className="grid gap-1.5">
    <InputArea label={t('stx_' + name)} value={texts[name]} rows={rows} spellCheck={false} className="fh-mono"
      description={t('stx_' + name + 'Hint')} error={touched && issues[name] ? issues[name] : undefined}
      placeholder={t('stx_' + name + 'Placeholder', { zone })}
      onChange={(event) => setTexts((current) => ({ ...current, [name]: event.target.value }))} />
    {extra}
  </div>;

  return <Modal size="xl" title={t(file ? 'stx_editTitle' : 'stx_createTitle')} busy={busy} dirty={changed} onClose={onClose}>
    <form className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]" onSubmit={submit} noValidate>
      <div className="grid content-start gap-4">
        {field('contact', 3)}
        <div className="grid gap-1.5">
          <Input label={t('stx_expires')} type="date" value={expires} min={new Date().toISOString().slice(0, 10)} className="w-full sm:w-52"
            description={t('stx_expiresHint')} error={touched && issues.expires ? issues.expires : undefined}
            onChange={(event) => setExpires(event.target.value)} />
          <span className="flex flex-wrap gap-1.5">
            {([3, 6, 12] as const).map((months) => <Button key={months} type="button" size="xs" variant="secondary"
              onClick={() => setExpires(monthsAhead(months))}>{t('stx_in' + months + 'm')}</Button>)}
          </span>
        </div>
        {field('policy')}
        <Input label={t('stx_languages')} value={languages} placeholder="en, zh" className="w-full sm:w-52"
          description={t('stx_languagesHint')} error={touched && issues.languages ? issues.languages : undefined}
          onChange={(event) => setLanguages(event.target.value)} />
        <button type="button" aria-expanded={showMore} onClick={() => setMore(!showMore)}
          className="inline-flex cursor-pointer items-center gap-1 justify-self-start text-sm text-kumo-link hover:underline">
          <CaretDownIcon size={14} aria-hidden className={'transition-transform ' + (showMore ? 'rotate-180' : '')} />
          {t(showMore ? 'stx_fewer' : 'stx_more')}
        </button>
        {showMore && <>
          {field('encryption')}
          {field('acknowledgments')}
          {field('hiring')}
          {field('canonical', 2, !lists.canonical.includes(url) && <button type="button"
            className="justify-self-start cursor-pointer text-xs text-kumo-link hover:underline"
            onClick={() => setTexts((current) => ({ ...current, canonical: [current.canonical.trim(), url].filter(Boolean).join('\n') }))}>
            {t('stx_useCanonical', { url })}
          </button>)}
        </>}
        <div className="grid gap-1">
          <Switch label={t('stx_serveAfterSave')} checked={enabled} onCheckedChange={setEnabled} />
          <span className="text-xs text-kumo-subtle">{t('stx_serveHint')}</span>
        </div>
      </div>
      <div className="grid content-start gap-1.5 lg:sticky lg:top-0">
        <span className="text-xs font-medium text-kumo-subtle">{t('stx_preview')}</span>
        <pre className="min-h-32 overflow-x-auto rounded-md bg-kumo-recessed p-3 fh-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
          {preview || <span className="font-sans text-kumo-subtle">{t('stx_previewEmpty')}</span>}
        </pre>
        <span className="text-xs text-kumo-subtle">{t('stx_previewHint', { url })}</span>
      </div>
      {error != null && <div className="lg:col-span-2"><ErrorNotice error={error} /></div>}
      <div className="flex justify-end lg:col-span-2">
        <DialogActions submit={file ? t('save') : t('stx_create')} icon={file ? FloppyDiskIcon : PlusIcon} onClose={onClose} busy={busy}
          disabled={file ? !changed || (touched && invalid) : touched && invalid} />
      </div>
    </form>
  </Modal>;
}
