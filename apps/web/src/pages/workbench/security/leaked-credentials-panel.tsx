import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { planAllows } from '@flarehub/shared';
import { ArrowsClockwiseIcon, FloppyDiskIcon, KeyIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useIsFetching, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PanelError, SkeletonRows } from '../../../components/layout';
import { DialogActions } from '../../../components/network-ui';
import { ErrorNotice, Modal } from '../../../components/ui';
import { CopyButton, Panel } from '../../../components/workbench-ui';
import { queryClient } from '../../../lib/api';
import {
  leakedCredentialsApi, leakedCredentialsKey, type CredentialDetection, type CredentialDetectionInput, type LeakedCredentialsView,
} from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { rowAction } from '../../../lib/hotkeys';
import { describeError, optimistic } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { notifyChange, zoneSnapshotsKey } from './change-toast';
import { PlanLocked, PlanNeedBadge, ReadOnlyNote, useCan } from '../../../components/access';

const route = getRouteApi('/_app/zones/$zoneId');
/** `item` values: the panel itself (brought into view), a new location, or `credentials-<id>`. */
export const CREDENTIALS_ITEM = 'credentials';
const NEW_ITEM = CREDENTIALS_ITEM + '-new';
const EDIT_PREFIX = CREDENTIALS_ITEM + '-';
const tweaksKey = (zoneId: string) => ['zone', zoneId, 'tweaks'] as const;

/** Starting points for the two body formats logins come in. */
const EXAMPLES = {
  json: { username: 'lookup_json_string(http.request.body.raw, "username")', password: 'lookup_json_string(http.request.body.raw, "password")' },
  form: { username: 'http.request.body.form["username"][0]', password: 'http.request.body.form["password"][0]' },
} as const;

/**
 * Leaked credentials detection in the Security tab: the switch, the request fields it sets for rules (with the plan
 * each needs) and where it finds credentials, the built-in locations and, on Enterprise, custom ones. The switch is
 * snapshotted and its toast rolls it back; adding, editing and removing a location offer Undo. `item=credentials`
 * brings the panel into view, `credentials-new` / `credentials-<id>` open the location dialog.
 */
export function LeakedCredentialsPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('tweaks:write');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const key = leakedCredentialsKey(zoneId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => leakedCredentialsApi.get(zoneId, signal) });
  const data = query.data;
  const zoneName = data?.zone.name ?? '';
  const detections = data?.detections ?? null;

  const setItem = (next: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, item: next }), replace: !next,
  });

  // Opened from the command palette or a link: scroll here once this panel has loaded and the panels above it have
  // stopped loading (they change height when they do), so it stays put.
  const anchor = useRef<HTMLDivElement>(null);
  const focused = item === CREDENTIALS_ITEM;
  const fetching = useIsFetching({ queryKey: ['zone', zoneId] });
  const settled = Boolean(data) && fetching === 0;
  const scrolled = useRef(false);
  useEffect(() => {
    if (!focused) scrolled.current = false;
    else if (settled && !scrolled.current) {
      scrolled.current = true;
      anchor.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }, [focused, settled]);

  const refreshRelated = [key, zoneSnapshotsKey(zoneId), tweaksKey(zoneId)];
  const toggle = useMutation(optimistic(key, (cached: LeakedCredentialsView, enabled: boolean) => ({ ...cached, enabled }), {
    mutationFn: (enabled) => leakedCredentialsApi.setEnabled(zoneId, enabled),
    failed: t('lc_failed'),
    // The Tweaks tab shows the same switch.
    invalidate: [zoneSnapshotsKey(zoneId), tweaksKey(zoneId)],
    onSuccess: (result, enabled) => {
      queryClient.setQueryData<LeakedCredentialsView>(key, (cached) => cached && { ...cached, enabled: result.enabled });
      notifyChange(t, t(enabled ? 'lc_turnedOn' : 'lc_turnedOff', { zone: zoneName }), result, refreshRelated);
    },
  }));

  const setDetections = (update: (list: CredentialDetection[]) => CredentialDetection[]) =>
    queryClient.setQueryData<LeakedCredentialsView>(key, (cached) => cached?.detections ? { ...cached, detections: update(cached.detections) } : cached);

  const undoFailed = (error: unknown) => {
    notify.error(t('waf_undoFailed'), describeError(error));
    void query.refetch();
  };
  /** Undo of an add: removes it again at once. */
  const removeNow = useMutation({
    mutationFn: (id: string) => leakedCredentialsApi.remove(zoneId, id),
    onSuccess: (_result, id) => { setDetections((list) => list.filter((entry) => entry.id !== id)); notify.info(t('ux_undone')); },
    onError: undoFailed,
  });
  /** Undo of an edit: puts the earlier expressions back. */
  const restore = useMutation({
    mutationFn: (previous: CredentialDetection) => leakedCredentialsApi.update(zoneId, previous.id, inputOf(previous)),
    onSuccess: ({ detection }) => { setDetections((list) => list.map((entry) => entry.id === detection.id ? detection : entry)); notify.info(t('ux_undone')); },
    onError: undoFailed,
  });

  const editing = item?.startsWith(EDIT_PREFIX) && item !== NEW_ITEM ? detections?.find((entry) => EDIT_PREFIX + entry.id === item) : undefined;
  const save = useMutation({
    mutationFn: (input: CredentialDetectionInput) => editing
      ? leakedCredentialsApi.update(zoneId, editing.id, input)
      : leakedCredentialsApi.create(zoneId, input),
    onSuccess: ({ detection }) => {
      const previous = editing;
      setDetections((list) => previous ? list.map((entry) => entry.id === previous.id ? detection : entry) : [...list, detection]);
      setItem(undefined);
      if (previous) notifyWithUndo(t('lc_saved'), () => restore.mutate(previous));
      else notifyWithUndo(t('lc_added', { zone: zoneName }), () => removeNow.mutate(detection.id));
    },
  });

  const remove = (detection: CredentialDetection) => deleteWithUndo<LeakedCredentialsView>({
    queryKey: key,
    hide: (cached) => ({ ...cached, detections: cached.detections?.filter((entry) => entry.id !== detection.id) ?? null }),
    commit: () => leakedCredentialsApi.remove(zoneId, detection.id),
    message: t('lc_deleted', { zone: zoneName }),
  });

  useCommands([
    canWrite && detections && { id: 'lc.add', title: t('lc_addTitle'), icon: PlusIcon,
      keywords: 'leaked credentials detection location username password login 凭据 泄露 检测 位置 登录', run: () => setItem(NEW_ITEM) },
    { id: 'lc.refresh', title: t('lc_refresh'), icon: ArrowsClockwiseIcon, keywords: 'refresh leaked credentials 刷新 凭据', run: () => void query.refetch() },
  ]);

  const plan = data?.zone.plan ?? 'free';
  const dialogOpen = canWrite && detections && (item === NEW_ITEM || editing);

  return <div ref={anchor} className="scroll-mt-4">
    <Panel title={<span className="inline-flex items-center gap-2"><KeyIcon size={16} aria-hidden />{t('lc_title')}</span>}
      description={t('lc_description')}
      actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('lc_refresh')}
        loading={query.isFetching && !query.isPending} onClick={() => void query.refetch()} />}>
      {query.isPending ? <div className="p-4"><SkeletonRows rows={4} columns={2} /></div>
        : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
          : data && <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-kumo-hairline px-4 py-3">
              <div className="grid min-w-0 flex-1 basis-80 gap-0.5">
                <Switch label={t('lc_switch')} checked={data.enabled} disabled={!canWrite || toggle.isPending} onCheckedChange={(enabled) => toggle.mutate(enabled)} />
                <span className="text-xs text-kumo-subtle">{t(data.enabled ? 'lc_onHint' : 'lc_offHint')}</span>
              </div>
              <Badge appearance="dot" variant={data.enabled ? 'success' : 'neutral'}>{t(data.enabled ? 'lc_state_on' : 'lc_state_off')}</Badge>
            </div>

            <section className="border-b border-kumo-hairline">
              <h3 className="fh-section-title m-0 px-4 pt-3">{t('lc_fieldsTitle')}</h3>
              <p className="m-0 px-4 pt-1 text-xs text-kumo-subtle">{t('lc_fieldsHint')}</p>
              {/* Two columns shared by every row, so the descriptions line up next to the field names. */}
              <ul className="m-0 grid list-none gap-x-6 p-0 pt-1 sm:grid-cols-[max-content_minmax(0,1fr)]">
                {data.fields.map(({ field, minPlan }) => {
                  const available = planAllows(plan, minPlan);
                  return <li key={field}
                    className="grid items-center gap-y-1 border-b border-kumo-hairline px-4 py-2 last:border-b-0 sm:col-span-2 sm:grid-cols-subgrid">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <code className={'fh-mono text-xs [overflow-wrap:anywhere] ' + (available ? '' : 'text-kumo-subtle')}>{field}</code>
                      <CopyButton text={field} size="xs" />
                      {!available && <PlanNeedBadge need={minPlan} />}
                    </span>
                    <span className="min-w-0 text-xs text-kumo-subtle">{t('lc_field_' + field.split('.').at(-1))}</span>
                  </li>;
                })}
              </ul>
            </section>

            <section>
              <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 pt-3">
                <div className="grid min-w-0 flex-1 basis-80 gap-1">
                  <h3 className="fh-section-title m-0">{t('lc_locationsTitle')}</h3>
                  <p className="m-0 text-xs text-kumo-subtle">{t('lc_defaultLocations')}</p>
                  {data.customAvailable && <p className="m-0 text-xs text-kumo-subtle">{t('lc_customHint')}</p>}
                </div>
                {canWrite && detections && <Button size="sm" icon={PlusIcon} onClick={() => setItem(NEW_ITEM)}>{t('lc_add')}</Button>}
              </div>
              {!data.customAvailable
                ? <PlanLocked need="enterprise" current={plan} title={t('lc_enterpriseTitle')} description={t('lc_enterpriseDescription')} />
                : !detections ? <div className="px-4 py-3"><Banner variant="default" size="sm" description={t('lc_customUnreadable')} /></div>
                  : detections.length === 0
                    ? <EmptyState compact icon={KeyIcon} title={t('lc_noCustom')} description={t(canWrite ? 'lc_noCustomHint' : 'lc_noCustomReadOnly')} />
                    : <ul className="m-0 mt-2 grid list-none border-t border-kumo-hairline p-0">
                      {detections.map((detection) => <DetectionRow key={detection.id} detection={detection} canWrite={canWrite}
                        onEdit={() => setItem(EDIT_PREFIX + detection.id)} onDelete={() => remove(detection)} />)}
                    </ul>}
            </section>
            {!canWrite && <div className="border-t border-kumo-hairline px-4 py-2.5"><ReadOnlyNote needs="tweaks:write" /></div>}
          </>}
      {dialogOpen && <DetectionDialog key={item} detection={editing ?? null} busy={save.isPending} error={save.error}
        onClose={() => { save.reset(); setItem(undefined); }} onSubmit={(input) => save.mutate(input)} />}
    </Panel>
  </div>;
}

const inputOf = (detection: Pick<CredentialDetection, 'username' | 'password'>): CredentialDetectionInput =>
  detection.password ? { username: detection.username, password: detection.password } : { username: detection.username };

function DetectionRow({ detection, canWrite, onEdit, onDelete }: {
  detection: CredentialDetection;
  canWrite: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  return <li data-kb-row className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
    <dl className="m-0 grid min-w-0 flex-1 basis-80 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-xs">
      <dt className="text-kumo-subtle">{t('lc_username')}</dt>
      <dd className="m-0 fh-mono [overflow-wrap:anywhere]">{detection.username}</dd>
      <dt className="text-kumo-subtle">{t('lc_password')}</dt>
      <dd className={'m-0 [overflow-wrap:anywhere] ' + (detection.password ? 'fh-mono' : 'text-kumo-subtle')}>{detection.password ?? t('lc_noPassword')}</dd>
    </dl>
    {canWrite && <div className="flex items-center gap-1">
      <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('lc_editLocation')} {...rowAction('edit')} onClick={onEdit} />
      <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('lc_deleteLocation')} {...rowAction('delete')} onClick={onDelete} />
    </div>}
  </li>;
}

function DetectionDialog({ detection, busy, error, onClose, onSubmit }: {
  detection: CredentialDetection | null;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onSubmit: (input: CredentialDetectionInput) => void;
}) {
  const { t } = useTranslation();
  const [username, setUsername] = useState(detection?.username ?? '');
  const [password, setPassword] = useState(detection?.password ?? '');
  const [touched, setTouched] = useState(false);

  const draft = inputOf({ username: username.trim(), password: password.trim() || null });
  const issues: Partial<Record<'username' | 'password', string>> = {};
  if (!draft.username) issues.username = t('lc_usernameRequired');
  else if (/[\r\n]/.test(draft.username)) issues.username = t('lc_oneLine');
  if (draft.password && /[\r\n]/.test(draft.password)) issues.password = t('lc_oneLine');
  const invalid = Object.keys(issues).length > 0;
  const changed = detection ? JSON.stringify(draft) !== JSON.stringify(inputOf(detection)) : Boolean(username.trim() || password.trim());

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (invalid || (detection && !changed)) return;
    onSubmit(draft);
  }

  return <Modal size="lg" title={t(detection ? 'lc_editTitle' : 'lc_addTitle')} busy={busy} dirty={changed} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-kumo-subtle">
        <span>{t('lc_examples')}</span>
        {(Object.keys(EXAMPLES) as Array<keyof typeof EXAMPLES>).map((kind) => <Button key={kind} type="button" size="xs" variant="secondary"
          onClick={() => { setUsername(EXAMPLES[kind].username); setPassword(EXAMPLES[kind].password); }}>{t('lc_example_' + kind)}</Button>)}
      </div>
      <Input label={t('lc_username')} value={username} className="fh-mono" spellCheck={false} autoComplete="off" autoFocus
        placeholder={EXAMPLES.json.username} description={t('lc_usernameHint')} error={touched ? issues.username : undefined}
        onChange={(event) => setUsername(event.target.value)} />
      <Input label={t('lc_password')} value={password} className="fh-mono" spellCheck={false} autoComplete="off"
        placeholder={EXAMPLES.json.password} description={t('lc_passwordHint')} error={touched ? issues.password : undefined}
        onChange={(event) => setPassword(event.target.value)} />
      {error != null && <ErrorNotice error={error} />}
      <div className="flex justify-end">
        <DialogActions submit={detection ? t('save') : t('lc_add')} icon={detection ? FloppyDiskIcon : PlusIcon} onClose={onClose} busy={busy}
          disabled={detection ? !changed || (touched && invalid) : touched && invalid} />
      </div>
    </form>
  </Modal>;
}
