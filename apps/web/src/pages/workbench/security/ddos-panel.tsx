import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowLineUpIcon, PencilSimpleIcon, PlusIcon, ShieldCheckIcon, SlidersHorizontalIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ClampedCode, EmptyState, PanelError, SkeletonRows } from '../../../components/layout';
import { Panel } from '../../../components/workbench-ui';
import { queryClient } from '../../../lib/api';
import { ddosApi, ddosKey, type DdosOverride, type DdosOverview, type DdosWriteResult } from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { rowAction } from '../../../lib/hotkeys';
import { describeError } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { notifyChange, zoneSnapshotsKey } from './change-toast';
import { DdosEditor } from './ddos-editor';
import { ddosSummary, isAllRequests } from './ddos-model';

const DDOS = 'ddos-';
const NEW_DDOS = DDOS + 'new';

/**
 * HTTP DDoS Attack Protection in the Security tab. Cloudflare's protection always runs; the overrides listed here only
 * tune its sensitivity and action. `item` = `ddos-<rule id>` (edit) or `ddos-new`.
 */
export function DdosPanel({ zoneId, item, setItem, canWrite }: {
  zoneId: string;
  item: string | undefined;
  setItem: (next: string | undefined) => void;
  canWrite: boolean;
}) {
  const { t } = useTranslation();
  const query = useQuery({ queryKey: ddosKey(zoneId), queryFn: ({ signal }) => ddosApi.overview(zoneId, signal) });
  const data = query.data;
  const refresh = [ddosKey(zoneId), zoneSnapshotsKey(zoneId)];
  const nameOf = (override: DdosOverride) => override.description || t('ddos_untitled');

  function apply(result: DdosWriteResult) {
    queryClient.setQueryData<DdosOverview>(ddosKey(zoneId), (cached) => cached && { ...cached, ...result.overview });
    void queryClient.invalidateQueries({ queryKey: zoneSnapshotsKey(zoneId) });
  }

  /** Optimistic on/off switch; the toast's Undo flips it back. */
  const toggle = useMutation({
    mutationFn: ({ override, enabled }: { override: DdosOverride; enabled: boolean }) => ddosApi.update(zoneId, override.ruleId, { enabled }),
    onMutate: ({ override, enabled }) => {
      const previous = queryClient.getQueryData<DdosOverview>(ddosKey(zoneId));
      queryClient.setQueryData<DdosOverview>(ddosKey(zoneId), (cached) => cached && {
        ...cached, overrides: cached.overrides.map((entry) => entry.ruleId === override.ruleId ? { ...entry, enabled } : entry),
      });
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(ddosKey(zoneId), context.previous);
      notify.error(t('ddos_toggleFailed'), describeError(error));
    },
    onSuccess: (result, vars) => {
      apply(result);
      notifyWithUndo(t(vars.enabled ? 'ddos_turnedOn' : 'ddos_turnedOff', { name: nameOf(vars.override) }),
        () => toggle.mutate({ ...vars, enabled: !vars.enabled }));
    },
  });

  const moveFirst = useMutation({
    mutationFn: (override: DdosOverride) => ddosApi.update(zoneId, override.ruleId, { first: true }),
    onSuccess: (result, override) => { apply(result); notifyChange(t, t('ddos_moved', { name: nameOf(override) }), result, refresh); },
    onError: (error) => notify.error(t('ddos_moveFailed'), describeError(error)),
  });

  function remove(override: DdosOverride) {
    deleteWithUndo<DdosOverview>({
      queryKey: ddosKey(zoneId),
      hide: (cached) => ({ ...cached, overrides: cached.overrides.filter((entry) => entry.ruleId !== override.ruleId) }),
      commit: () => ddosApi.remove(zoneId, override.ruleId),
      message: t('ddos_removed', { name: nameOf(override) }),
      invalidate: [zoneSnapshotsKey(zoneId)],
    });
  }

  const canAdd = canWrite && Boolean(data) && data!.overrides.length < data!.maxOverrides;
  useCommands([
    canAdd && { id: 'ddos.add', title: t('ddos_add'), icon: PlusIcon, keywords: 'ddos http override sensitivity attack 覆盖 敏感度 攻击',
      run: () => setItem(NEW_DDOS) },
  ]);

  const editing = data && item?.startsWith(DDOS) && item !== NEW_DDOS
    ? data.overrides.find((override) => override.ruleId === item.slice(DDOS.length)) : undefined;
  const creating = item === NEW_DDOS && canAdd;
  const ineffective = data?.overrides.filter((override) => override.ineffective).length ?? 0;
  const numbered = (data?.overrides.length ?? 0) > 1;

  return <>
    <Panel title={t('ddos_title')} description={t('ddos_description')}
      actions={canAdd && data!.overrides.length > 0 && <Button size="sm" icon={PlusIcon} onClick={() => setItem(NEW_DDOS)}>{t('ddos_add')}</Button>}>
      {query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
        : !data ? <div className="p-4"><SkeletonRows rows={2} columns={3} /></div>
          : <>
            {data.otherRules > 0 && <div className="border-b border-kumo-hairline px-4 py-2.5">
              <Banner variant="default" size="sm" description={t('ddos_otherRules', { count: data.otherRules })} />
            </div>}
            {ineffective > 0 && <div className="border-b border-kumo-hairline px-4 py-2.5">
              <Banner variant="alert" size="sm" description={t('ddos_ineffectiveBanner', { count: ineffective })} />
            </div>}
            {data.overrides.length === 0
              ? <EmptyState compact icon={ShieldCheckIcon} title={t('ddos_noOverrides')} description={t('ddos_noOverridesHint')}
                action={canWrite && <Button size="sm" icon={SlidersHorizontalIcon} onClick={() => setItem(NEW_DDOS)}>{t('ddos_tune')}</Button>} />
              : <ul className="m-0 grid list-none p-0">
                {data.overrides.map((override) => <OverrideRow key={override.ruleId} override={override} name={nameOf(override)} numbered={numbered}
                  canWrite={canWrite} toggling={toggle.isPending && toggle.variables?.override.ruleId === override.ruleId}
                  moving={moveFirst.isPending && moveFirst.variables?.ruleId === override.ruleId}
                  onOpen={() => setItem(DDOS + override.ruleId)} onMove={() => moveFirst.mutate(override)} onDelete={() => remove(override)}
                  onToggle={(enabled) => toggle.mutate({ override, enabled })} />)}
              </ul>}
            <p className="m-0 border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
              {data.advanced
                ? t('ddos_limitAdvanced', { count: data.overrides.length, max: data.maxOverrides })
                : t(data.overrides.length ? 'ddos_limitBasicUsed' : 'ddos_limitBasic')}
            </p>
          </>}
    </Panel>

    {data && (creating || editing) && <DdosEditor key={item} zoneId={zoneId} override={editing ?? null} overview={data} canWrite={canWrite}
      onClose={() => setItem(undefined)}
      onSaved={(result, created, description) => {
        apply(result);
        setItem(undefined);
        notifyChange(t, t(created ? 'ddos_added' : 'ddos_saved', { name: description || t('ddos_untitled') }), result, refresh);
      }} />}
  </>;
}

function OverrideRow({ override, name, numbered, canWrite, toggling, moving, onOpen, onMove, onDelete, onToggle }: {
  override: DdosOverride;
  name: string;
  numbered: boolean;
  canWrite: boolean;
  toggling: boolean;
  moving: boolean;
  onOpen: () => void;
  onMove: () => void;
  onDelete: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const all = isAllRequests(override.expression);
  return <li data-kb-row className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
    <div className="grid min-w-0 flex-1 basis-80 gap-1">
      <div className="flex flex-wrap items-center gap-2">
        {numbered && <span className="text-xs tabular-nums text-kumo-subtle" title={t('ddos_positionHint')}>#{override.position}</span>}
        <button type="button" className="truncate text-left text-sm font-medium hover:underline" {...rowAction('open')} onClick={onOpen}>{name}</button>
        {!override.enabled && <Badge variant="neutral">{t('waf_paused')}</Badge>}
        {override.ineffective && <Badge variant="warning">{t('waf_noEffect')}</Badge>}
      </div>
      {all ? <p className="m-0 text-xs text-kumo-subtle">{t('waf_scopeAllShort')}</p> : <ClampedCode text={override.expression} lines={2} />}
      <p className="m-0 text-xs">{ddosSummary(t, override.overrides)}</p>
      {override.ineffective && <p className="m-0 text-xs text-kumo-warning">{t('ddos_noEffectHint')}</p>}
    </div>
    <div className="flex items-center gap-2">
      {override.ineffective && canWrite && <Button size="sm" icon={ArrowLineUpIcon} loading={moving} onClick={onMove}>{t('waf_moveFirst')}</Button>}
      <Switch aria-label={t('waf_enabledOf', { name })} checked={override.enabled} disabled={!canWrite || toggling} onCheckedChange={onToggle} />
      <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t(canWrite ? 'waf_editOf' : 'waf_viewOf', { name })}
        {...rowAction('edit')} onClick={onOpen} />
      {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('waf_deleteOf', { name })}
        {...rowAction('delete')} onClick={onDelete} />}
    </div>
  </li>;
}
