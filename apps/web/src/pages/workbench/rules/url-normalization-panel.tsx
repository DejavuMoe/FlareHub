import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import type { UrlNormalizationScope, UrlNormalizationType } from '@flarehub/shared';
import { ArrowsClockwiseIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useCan } from '../../../components/access';
import { Panel, SkeletonRows } from '../../../components/layout';
import { ErrorNotice, Select } from '../../../components/ui';
import { SettingRow } from '../../../components/workbench-ui';
import { ruleSettingKeys, ruleSettingsApi, type UrlNormalization } from '../../../lib/api-rule-settings';
import { optimistic } from '../../../lib/optimistic';
import { notifyWithUndo } from '../../../lib/undo';

/**
 * URL normalization: whether Cloudflare rewrites incoming URLs to one spelling before rules and other features read
 * them, whether the origin gets them that way too, and which normalization it applies. Each change is sent at once
 * and can be taken back from its toast.
 */
export function UrlNormalizationPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const key = ruleSettingKeys.normalization(zoneId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => ruleSettingsApi.normalization(zoneId, signal) });

  const save = useMutation(optimistic(key, (_: UrlNormalization, next: { value: UrlNormalization; before: UrlNormalization }) => next.value, {
    mutationFn: ({ value }) => ruleSettingsApi.updateNormalization(zoneId, value),
    failed: t('un_failed'),
    onSuccess: (result, { value, before }) => {
      if (!result.changed) return;
      notifyWithUndo(t('un_saved', { setting: describe(value) }), () => save.mutate({ value: before, before: value }));
    },
  }));

  const typeName = (type: UrlNormalizationType) => type === 'rfc3986' ? 'RFC 3986' : 'Cloudflare';
  const describe = (value: UrlNormalization) => value.scope === 'none' ? t('un_scope_none')
    : t(value.scope === 'both' ? 'un_scope_both' : 'un_scope_incoming', { type: typeName(value.type) });

  const data = query.data;
  const change = (next: Partial<UrlNormalization>) => {
    if (!data) return;
    const value = { ...data, ...next };
    if (value.type !== data.type || value.scope !== data.scope) save.mutate({ value, before: data });
  };
  const incoming = data?.scope !== 'none';
  const scopeWith = (on: boolean, origin: boolean): UrlNormalizationScope => !on ? 'none' : origin ? 'both' : 'incoming';
  const busy = !canWrite || !data;

  return <Panel title={t('un_title')} description={t('un_description')}
    actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
      loading={query.isFetching} onClick={() => void query.refetch()} />}>
    {query.isPending ? <SkeletonRows rows={3} columns={2} />
      : query.isError ? <div className="p-4"><ErrorNotice error={query.error} retry={() => void query.refetch()} /></div>
        : data && <>
          <SettingRow label={t('un_incoming')} description={t(incoming ? 'un_incomingOn' : 'un_incomingOff')}>
            <Switch aria-label={t('un_incoming')} checked={incoming} disabled={busy}
              onCheckedChange={(on) => change({ scope: scopeWith(on, false) })} />
          </SettingRow>
          <SettingRow label={t('un_origin')} description={t(incoming ? 'un_originHint' : 'un_originNeedsIncoming')}>
            <Switch aria-label={t('un_origin')} checked={data.scope === 'both'} disabled={busy || !incoming}
              onCheckedChange={(origin) => change({ scope: scopeWith(true, origin) })} />
          </SettingRow>
          <SettingRow label={t('un_type')} description={t(data.type === 'rfc3986' ? 'un_type_rfc3986' : 'un_type_cloudflare')}>
            <Select size="sm" className="w-40" aria-label={t('un_type')} value={data.type} disabled={busy || !incoming}
              options={[{ value: 'rfc3986', label: typeName('rfc3986') }, { value: 'cloudflare', label: typeName('cloudflare') }]}
              onChange={(type) => change({ type: type as UrlNormalizationType })} />
          </SettingRow>
        </>}
  </Panel>;
}
