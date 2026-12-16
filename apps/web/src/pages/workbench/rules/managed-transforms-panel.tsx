import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import type { ManagedTransformDirection } from '@flarehub/shared';
import { ArrowsClockwiseIcon, SlidersHorizontalIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useCan } from '../../../components/access';
import { EmptyState, Panel, SkeletonRows } from '../../../components/layout';
import { ErrorNotice } from '../../../components/ui';
import { SettingRow } from '../../../components/workbench-ui';
import { ruleSettingKeys, ruleSettingsApi, type ManagedTransform, type ManagedTransforms } from '../../../lib/api-rule-settings';
import { optimistic } from '../../../lib/optimistic';
import { notifyWithUndo } from '../../../lib/undo';

/** i18n key part of a transform id (`remove_x-powered-by_header` → `remove_x_powered_by_header`). */
const keyOf = (id: string) => id.replace(/\W/g, '_');

/** The transforms with one turned on or off, and the conflicts that follow from it. */
function withToggle(data: ManagedTransforms, id: string, enabled: boolean): ManagedTransforms {
  const transforms = data.transforms.map((item) => item.id === id ? { ...item, enabled } : item);
  const on = new Set(transforms.filter((item) => item.enabled).map((item) => item.id));
  return {
    ...data,
    transforms: transforms.map((item) => ({
      ...item,
      has_conflict: item.conflicts_with.some((other) => on.has(other))
        || transforms.some((other) => other.id !== item.id && on.has(other.id) && other.conflicts_with.includes(item.id)),
    })),
  };
}

/**
 * Managed Transforms: header changes Cloudflare offers ready-made, each a switch. With `direction` only the request
 * or response ones show (under the matching header rules); without it both, in the rules settings.
 */
export function ManagedTransformsPanel({ zoneId, direction }: { zoneId: string; direction?: ManagedTransformDirection }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const key = ruleSettingKeys.transforms(zoneId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => ruleSettingsApi.transforms(zoneId, signal) });
  const name = (id: string) => t('mt_name_' + keyOf(id), { defaultValue: id });

  const toggle = useMutation(optimistic(key, (data: ManagedTransforms, { item, enabled }: { item: ManagedTransform; enabled: boolean }) =>
    withToggle(data, item.id, enabled), {
    mutationFn: ({ item, enabled }) => ruleSettingsApi.updateTransforms(zoneId, {
      [item.direction === 'request' ? 'managed_request_headers' : 'managed_response_headers']: [{ id: item.id, enabled }],
    }),
    failed: t('mt_toggleFailed'),
    onSuccess: (_, { item, enabled }) => notifyWithUndo(t(enabled ? 'mt_turnedOn' : 'mt_turnedOff', { name: name(item.id) }),
      () => toggle.mutate({ item: { ...item, enabled }, enabled: !enabled })),
  }));

  const shown = (query.data?.transforms ?? []).filter((item) => !direction || item.direction === direction);
  // Under a header rules phase the panel only appears when the plan offers transforms for that direction.
  if (direction && query.isSuccess && !shown.length) return null;

  const row = (item: ManagedTransform) => {
    const blocked = item.has_conflict && !item.enabled;
    const others = item.conflicts_with.map((id) => t('mt_quoted', { name: name(id) }));
    return <SettingRow key={item.id} label={name(item.id)} description={t('mt_desc_' + keyOf(item.id), { defaultValue: '' }) || undefined}
      warning={blocked ? t('mt_conflict', { names: new Intl.ListFormat(i18n.resolvedLanguage, { type: 'disjunction' }).format(others) }) : undefined}>
      <Switch aria-label={name(item.id)} checked={item.enabled} disabled={!canWrite || blocked}
        onCheckedChange={(enabled) => toggle.mutate({ item, enabled })} />
    </SettingRow>;
  };
  const group = (side: ManagedTransformDirection) => {
    const items = shown.filter((item) => item.direction === side);
    if (!items.length) return null;
    return <div key={side} role="group" aria-label={t(side === 'request' ? 'mt_request' : 'mt_response')}>
      {!direction && <div className="border-b border-kumo-hairline bg-kumo-elevated px-4 py-1.5 text-xs font-medium text-kumo-subtle">
        {t(side === 'request' ? 'mt_request' : 'mt_response')}
      </div>}
      {items.map(row)}
    </div>;
  };

  const title = direction ? t(direction === 'request' ? 'mt_titleRequest' : 'mt_titleResponse') : t('mt_title');
  const description = direction ? t(direction === 'request' ? 'mt_descriptionRequest' : 'mt_descriptionResponse') : t('mt_description');
  return <Panel title={title} description={description}
    actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
      loading={query.isFetching} onClick={() => void query.refetch()} />}>
    {query.isPending ? <SkeletonRows rows={3} columns={2} />
      : query.isError ? <div className="p-4"><ErrorNotice error={query.error} retry={() => void query.refetch()} /></div>
        : !shown.length ? <EmptyState compact icon={SlidersHorizontalIcon} title={t('mt_empty')} description={t('mt_emptyHint')} />
          : <>{group('request')}{group('response')}</>}
  </Panel>;
}
