import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowsClockwiseIcon, CaretDownIcon, ClockCounterClockwiseIcon, PuzzlePieceIcon } from '@phosphor-icons/react';
import type { ZarazRule, ZarazSettings, ZarazVariable } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, SkeletonBlock, SkeletonRows } from '../../../components/layout';
import { IsoDate } from '../../../components/platform-ui';
import { ErrorNotice } from '../../../components/ui';
import { Panel } from '../../../components/workbench-ui';
import { zarazApi, zarazKeys, type ZarazChange, type ZarazHistoryEntry, type ZarazTool, type ZarazTrigger } from '../../../lib/api-zaraz';
import { hotkey } from '../../../lib/hotkeys';

const KIND_VARIANTS: Record<ZarazChange['kind'], BadgeVariant> = { added: 'success', removed: 'error', changed: 'info' };

function Rules({ label, rules }: { label: string; rules: ZarazRule[] }) {
  if (!rules.length) return null;
  return <div className="grid gap-1">
    <span className="text-xs text-kumo-subtle">{label}</span>
    <ul className="m-0 grid list-none gap-1 p-0">
      {rules.map((rule, index) => <li key={index} className="flex min-w-0 items-baseline gap-2 text-xs">
        <Badge variant="outline">{rule.kind}</Badge>
        <code className="truncate font-mono">{rule.detail}</code>
      </li>)}
    </ul>
  </div>;
}

function ToolsPanel({ tools }: { tools: ZarazTool[] }) {
  const { t } = useTranslation();
  return <Panel title={t('zz_tools')} description={t('zz_toolsHint', { count: tools.length, enabled: tools.filter((tool) => tool.enabled).length })}>
    {!tools.length ? <EmptyState compact icon={PuzzlePieceIcon} title={t('zz_noTools')} description={t('zz_noToolsHint')} />
      : <ul className="m-0 list-none p-0">
        {tools.map((tool) => <li key={tool.id} data-kb-row className={'grid gap-1.5 border-b border-kumo-hairline px-4 py-3 last:border-b-0 ' + (tool.enabled ? '' : 'opacity-70')}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{tool.name}</span>
            <Badge variant={tool.enabled ? 'success' : 'neutral'}>{tool.enabled ? t('zz_enabled') : t('zz_disabled')}</Badge>
            <code className="font-mono text-xs text-kumo-subtle">{tool.component}</code>
            {tool.type === 'custom-mc' && <Badge variant="outline">{t('zz_custom')}</Badge>}
          </div>
          {tool.actions.length > 0 && <ul className="m-0 grid list-none gap-0.5 p-0 text-xs">
            {tool.actions.map((action) => <li key={action.id} className="text-kumo-subtle">
              <span className="font-medium text-kumo-default">{action.actionType}</span>
              {' ← '}{action.firingTriggers.join(', ') || '—'}
              {action.blockingTriggers.length > 0 && <> · {t('zz_blockedBy', { triggers: action.blockingTriggers.join(', ') })}</>}
            </li>)}
          </ul>}
          {tool.settingNames.length > 0 && <p className="m-0 text-xs text-kumo-subtle">{t('zz_settingNames', { names: tool.settingNames.join(', ') })}</p>}
        </li>)}
      </ul>}
  </Panel>;
}

function TriggersPanel({ triggers, variables }: { triggers: ZarazTrigger[]; variables: ZarazVariable[] }) {
  const { t } = useTranslation();
  return <Panel title={t('zz_triggers')} description={t('zz_triggersHint')}>
    <ul className="m-0 list-none p-0">
      {triggers.map((trigger) => <li key={trigger.id} className="grid gap-1.5 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{trigger.name}</span>
          {trigger.system && <Badge variant="secondary">{t('zz_builtIn')}</Badge>}
          {trigger.description && <span className="text-xs text-kumo-subtle">{trigger.description}</span>}
        </div>
        <Rules label={t('zz_loadRules')} rules={trigger.loadRules} />
        <Rules label={t('zz_excludeRules')} rules={trigger.excludeRules} />
      </li>)}
    </ul>
    {variables.length > 0 && <div className="border-t border-kumo-hairline px-4 py-3">
      <span className="text-xs text-kumo-subtle">{t('zz_variables')}</span>
      <ul className="m-0 mt-1 flex list-none flex-wrap gap-1.5 p-0">
        {variables.map((variable) => <li key={variable.id}><Badge variant="outline">{variable.name} · {t('zz_varType_' + variable.type, { defaultValue: variable.type })}</Badge></li>)}
      </ul>
      <p className="m-0 mt-1 text-xs text-kumo-subtle">{t('zz_valuesHidden')}</p>
    </div>}
  </Panel>;
}

function SettingsPanel({ settings }: { settings: ZarazSettings }) {
  const { t } = useTranslation();
  const onOff = (on: boolean) => (on ? t('trf_on') : t('trf_off'));
  const privacy = (['hideIpAddress', 'hideQueryParams', 'hideUserAgent', 'hideExternalReferer'] as const).filter((key) => settings[key]);
  return <Panel title={t('zz_settings')}>
    <div className="px-4 py-3">
      <DetailList items={[
        [t('zz_autoInject'), onOff(settings.autoInjectScript)],
        [t('zz_spa'), onOff(settings.historyChange)],
        [t('zz_dataLayer'), onOff(settings.dataLayer)],
        [t('zz_ecommerce'), onOff(settings.ecommerce)],
        [t('zz_iframes'), onOff(settings.injectIframes)],
        [t('zz_privacy'), privacy.length ? privacy.map((key) => t('zz_' + key)).join(', ') : t('zz_privacyNone')],
        [t('zz_consent'), settings.consentEnabled ? t('zz_consentOn', { count: settings.consentPurposes }) : t('trf_off')],
        [t('zz_monitoring'), onOff(settings.monitoringEnabled)],
        settings.cookieDomain ? [t('zz_cookieDomain'), <code className="font-mono text-xs">{settings.cookieDomain}</code>] : null,
        settings.botScoreThreshold !== null ? [t('zz_botScore'), String(settings.botScoreThreshold)] : null,
        settings.contextEnricher ? [t('zz_enricher'), <code className="font-mono text-xs">{settings.contextEnricher}</code>] : null,
      ]} />
    </div>
  </Panel>;
}

/** What one publish changed against the version before it, loaded when the entry opens. */
function VersionChanges({ zoneId, from, to }: { zoneId: string; from: number; to: number }) {
  const { t } = useTranslation();
  const diff = useQuery({ queryKey: zarazKeys.diff(zoneId, from, to), queryFn: ({ signal }) => zarazApi.diff(zoneId, from, to, signal), staleTime: Infinity });
  if (diff.isPending) return <SkeletonBlock className="h-12 rounded-lg" />;
  if (diff.isError) return <ErrorNotice error={diff.error} retry={() => void diff.refetch()} />;
  if (!diff.data.changes.length) return <p className="m-0 text-sm text-kumo-subtle">{t('zz_noChanges')}</p>;
  return <ul className="m-0 grid list-none gap-2 p-0">
    {diff.data.changes.map((change, index) => <li key={index} className="grid gap-0.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={KIND_VARIANTS[change.kind]}>{t('zz_kind_' + change.kind)}</Badge>
        <span className="text-xs text-kumo-subtle">{t('zz_area_' + change.area)}</span>
        <span className="font-medium">{change.name}</span>
      </div>
      {change.fields.length > 0 && <ul className="m-0 grid list-none gap-0.5 pl-4 text-xs">
        {change.fields.map((field) => <li key={field.field} className="min-w-0">
          <code className="font-mono">{field.field}</code>{': '}
          {field.from === undefined && field.to === undefined
            ? <span className="text-kumo-subtle">{t('zz_valueHidden')}</span>
            : <span className="break-all"><span className="text-kumo-subtle line-through">{field.from ?? '—'}</span> → {field.to ?? '—'}</span>}
        </li>)}
      </ul>}
    </li>)}
  </ul>;
}

function HistoryPanel({ zoneId, history, truncated }: { zoneId: string; history: ZarazHistoryEntry[]; truncated: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<number | null>(null);
  return <Panel title={t('zz_history')} description={t('zz_historyHint')}>
    {!history.length ? <EmptyState compact icon={ClockCounterClockwiseIcon} title={t('zz_noHistory')} description={t('zz_noHistoryHint')} />
      : <ol className="m-0 list-none p-0">
        {history.map((entry, index) => {
          const previous = history[index + 1];
          const expanded = open === entry.id;
          return <li key={entry.id} data-kb-row className="border-b border-kumo-hairline last:border-b-0">
            <button type="button" aria-expanded={previous ? expanded : undefined} disabled={!previous}
              className="flex w-full items-center gap-3 px-4 py-3 text-left enabled:cursor-pointer enabled:hover:bg-kumo-tint"
              onClick={() => setOpen(expanded ? null : entry.id)}>
              <span className="w-12 shrink-0 text-xs tabular-nums text-kumo-subtle">#{entry.id}</span>
              <span className="min-w-0 flex-1 truncate text-sm">{entry.description || t('zz_noDescription')}</span>
              {index === 0 && <Badge variant="success">{t('zz_live')}</Badge>}
              <span className="shrink-0 text-xs text-kumo-subtle"><IsoDate value={entry.updatedAt} /></span>
              {previous && <CaretDownIcon size={14} aria-hidden className={'shrink-0 text-kumo-subtle transition-transform ' + (expanded ? 'rotate-180' : '')} />}
            </button>
            {expanded && previous && <div className="px-4 pb-3 pl-19">
              <VersionChanges zoneId={zoneId} from={previous.id} to={entry.id} />
            </div>}
          </li>;
        })}
      </ol>}
    {truncated && <p className="m-0 border-t border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">{t('zz_historyTruncated', { count: history.length })}</p>}
  </Panel>;
}

/** Zaraz section of the zone Traffic tab, read-only: tools, triggers, settings and what each publish changed. */
export function ZarazView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const overview = useQuery({ queryKey: zarazKeys.overview(zoneId), queryFn: ({ signal }) => zarazApi.overview(zoneId, signal) });
  if (overview.isPending) return <div className="grid gap-4"><div className="panel"><SkeletonRows rows={3} /></div><SkeletonBlock className="h-40 rounded-xl" /></div>;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  const data = overview.data;

  return <div className="grid gap-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="m-0 text-sm text-kumo-subtle">
        {t('zz_readOnly')}
        {data.workflow && <> · <Badge variant={data.workflow === 'preview' ? 'warning' : 'outline'}>{t('zz_workflow_' + data.workflow)}</Badge></>}
      </p>
      <Button icon={ArrowsClockwiseIcon} {...hotkey('r')} loading={overview.isFetching} onClick={() => void overview.refetch()}>{t('refresh')}</Button>
    </div>
    {!data.configured || !data.config
      ? <div className="panel"><EmptyState icon={PuzzlePieceIcon} title={t('zz_none')} description={t('zz_noneHint')} /></div>
      : <>
        <ToolsPanel tools={data.config.tools} />
        <div className="grid gap-4 xl:grid-cols-2">
          <TriggersPanel triggers={data.config.triggers} variables={data.config.variables} />
          <SettingsPanel settings={data.config.settings} />
        </div>
        <HistoryPanel zoneId={zoneId} history={data.history} truncated={data.historyTruncated} />
      </>}
  </div>;
}
