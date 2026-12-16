import { FORMATS } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import {
  ArrowLineUpIcon, ArrowsClockwiseIcon, GearSixIcon, PencilSimpleIcon, PlusIcon, RocketLaunchIcon, ShieldCheckeredIcon, ShieldSlashIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { ClampedCode, EmptyState, SkeletonBlock, SkeletonRows } from '../../components/layout';
import { ErrorNotice } from '../../components/ui';
import { Panel, PlanBadge, Segmented } from '../../components/workbench-ui';
import { queryClient, type PlanId } from '../../lib/api';
import {
  botsKey, ddosKey, leakedCredentialsKey, wafApi, wafKey, type ManagedDeployment, type ManagedOverview, type ManagedRulesetInfo, type WafException, type WafWriteResult,
} from '../../lib/api-security';
import { useCommands } from '../../lib/commands';
import { hotkey, rowAction } from '../../lib/hotkeys';
import { describeError, optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../lib/undo';
import { BotsPanel } from './security/bots-panel';
import { notifyChange, zoneSnapshotsKey as snapshotsKey } from './security/change-toast';
import { DdosPanel } from './security/ddos-panel';
import { DeploymentEditor } from './security/deployment-editor';
import { SecurityEventsView } from './security/events-view';
import { ExceptionEditor } from './security/exception-editor';
import { LeakedCredentialsPanel } from './security/leaked-credentials-panel';
import { SecurityToolsView } from './security/tools-view';
import { ClientSecurityView } from './security/client-security-view';
import { ApiShieldView } from './security/api-shield-view';
import { emptyOverrides, orderedRulesets, overridesSummary, skipSummary } from './security/managed-model';
import { useCan, PlanNeedBadge, planNeedText } from '../../components/access';

const route = getRouteApi('/_app/zones/$zoneId');
const EXCEPTION = 'exception-';
const NEW_EXCEPTION = EXCEPTION + 'new';

const SECURITY_VIEWS = ['settings', 'events', 'tools', 'client', 'api'] as const;
type SecurityView = (typeof SECURITY_VIEWS)[number];

/**
 * Zone "Security" tab. `view` = section: the protection settings (default), the security events, the tools (IP access
 * rules, user agent blocking, Zone Lockdown …), client-side security (scripts, connections, cookies, policies) or
 * API Shield.
 */
export function SecurityTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const view: SecurityView = SECURITY_VIEWS.find((value) => value === search.view) ?? 'settings';
  // Each section keeps its own place: the other section's open item, range, filter and order do not carry over.
  const setView = (next: SecurityView) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => ({
      ...prev, tab: 'security' as const, view: next === 'settings' ? undefined : next, item: undefined, q: undefined, range: undefined, sort: undefined, tool: undefined,
    }),
    replace: true,
  });
  return <div className="grid gap-4">
    <Segmented label={t('sec_sections')} value={view} onChange={setView} size="base" className="justify-self-start"
      options={SECURITY_VIEWS.map((value) => ({ value, label: t('sec_view_' + value) }))} />
    {view === 'settings' ? <SecuritySettingsView zoneId={zoneId} />
      : view === 'events' ? <SecurityEventsView zoneId={zoneId} />
        : view === 'tools' ? <SecurityToolsView zoneId={zoneId} />
          : view === 'client' ? <ClientSecurityView zoneId={zoneId} /> : <ApiShieldView zoneId={zoneId} />}
  </div>;
}

/**
 * WAF managed rules: the managed rulesets the zone's plan includes, deployed or not, and the exceptions that skip
 * them, in the order Cloudflare runs them; then bot protection and the HTTP DDoS overrides. `item` = a ruleset id
 * (its settings), `exception-<rule id>` / `exception-new`, or `ddos-<rule id>` / `ddos-new`.
 */
function SecuritySettingsView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const canTweak = useCan('tweaks:write');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const overview = useQuery({ queryKey: wafKey(zoneId), queryFn: ({ signal }) => wafApi.overview(zoneId, signal) });
  const data = overview.data;

  const setItem = (next: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, item: next }), replace: !next,
  });

  function apply(result: WafWriteResult) {
    queryClient.setQueryData<ManagedOverview>(wafKey(zoneId), (cached) => cached && { ...cached, ...result.overview });
    void queryClient.invalidateQueries({ queryKey: snapshotsKey(zoneId) });
  }

  const done = (message: string, result: WafWriteResult) => notifyChange(t, message, result, [wafKey(zoneId), snapshotsKey(zoneId)]);
  /** One refresh for the whole tab. */
  const refresh = () => {
    void overview.refetch();
    void queryClient.invalidateQueries({ queryKey: botsKey(zoneId) });
    void queryClient.invalidateQueries({ queryKey: leakedCredentialsKey(zoneId) });
    void queryClient.invalidateQueries({ queryKey: ddosKey(zoneId) });
  };

  const failed = (title: string) => (error: unknown) => notify.error(title, describeError(error));

  const deploy = useMutation({
    mutationFn: (ruleset: ManagedRulesetInfo) => wafApi.deploy(zoneId, ruleset.id, { enabled: true, expression: 'true', overrides: emptyOverrides() }),
    onSuccess: (result, ruleset) => { apply(result); done(t('waf_deployed', { name: ruleset.name }), result); },
    onError: failed(t('waf_deployFailed')),
  });

  /** Optimistic on/off switch for a deployment or an exception; the toast's Undo flips it back. */
  type ToggleInput = { kind: 'deployment' | 'exception'; id: string; name: string; enabled: boolean };
  const toggle = useMutation(optimistic(wafKey(zoneId), (cached: ManagedOverview, { kind, id, enabled }: ToggleInput) => (kind === 'deployment'
    ? { ...cached, deployments: cached.deployments.map((entry) => entry.rulesetId === id ? { ...entry, enabled } : entry) }
    : { ...cached, exceptions: cached.exceptions.map((entry) => entry.ruleId === id ? { ...entry, enabled } : entry) }), {
    mutationFn: ({ kind, id, enabled }) => kind === 'deployment' ? wafApi.setEnabled(zoneId, id, enabled) : wafApi.updateException(zoneId, id, { enabled }),
    failed: t('waf_toggleFailed'),
    onSuccess: (result, vars) => {
      apply(result);
      const key = vars.kind === 'deployment' ? (vars.enabled ? 'waf_turnedOn' : 'waf_turnedOff') : (vars.enabled ? 'waf_exceptionOn' : 'waf_exceptionOff');
      notifyWithUndo(t(key, { name: vars.name }), () => toggle.mutate({ ...vars, enabled: !vars.enabled }));
    },
  }));

  const moveFirst = useMutation({
    mutationFn: (exception: WafException) => wafApi.updateException(zoneId, exception.ruleId, { first: true }),
    onSuccess: (result, exception) => { apply(result); done(t('waf_moved', { name: exception.description || t('waf_exceptionUntitled') }), result); },
    onError: failed(t('waf_moveFailed')),
  });

  function removeDeployment(deployment: ManagedDeployment) {
    deleteWithUndo<ManagedOverview>({
      queryKey: wafKey(zoneId),
      hide: (cached) => ({ ...cached, deployments: cached.deployments.filter((entry) => entry.rulesetId !== deployment.rulesetId) }),
      commit: () => wafApi.remove(zoneId, deployment.rulesetId),
      message: t('waf_removed', { name: deployment.name }),
      invalidate: [snapshotsKey(zoneId)],
    });
  }

  function removeException(exception: WafException) {
    deleteWithUndo<ManagedOverview>({
      queryKey: wafKey(zoneId),
      hide: (cached) => ({ ...cached, exceptions: cached.exceptions.filter((entry) => entry.ruleId !== exception.ruleId) }),
      commit: () => wafApi.deleteException(zoneId, exception.ruleId),
      message: t('waf_exceptionDeleted', { name: exception.description || t('waf_exceptionUntitled') }),
      invalidate: [snapshotsKey(zoneId)],
    });
  }

  useCommands([
    canWrite && data && { id: 'waf.exception', title: t('waf_addException'), icon: PlusIcon, shortcut: 'c',
      keywords: 'waf exception skip allow bypass 例外 跳过', run: () => setItem(NEW_EXCEPTION) },
    { id: 'waf.refresh', title: t('waf_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh reload waf managed bots ddos 刷新',
      run: refresh },
  ]);

  // Bots and HTTP DDoS load on their own, below the WAF panels: a failing WAF read does not hide them, and they keep
  // their place (and an open editor) while the WAF panels load.
  return <div className="grid gap-4">
    {overview.isPending ? <>
      <div className="panel"><SkeletonBlock className="h-12" /><SkeletonRows rows={4} columns={3} /></div>
      <div className="panel"><SkeletonRows rows={2} columns={3} /></div>
    </> : overview.isError ? <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />
      : data ? wafPanels(data) : null}
    <BotsPanel zoneId={zoneId} canWrite={canTweak} />
    <LeakedCredentialsPanel zoneId={zoneId} />
    <DdosPanel zoneId={zoneId} item={item} setItem={setItem} canWrite={canWrite} />
  </div>;

  function wafPanels(data: ManagedOverview) {
    const deployed = new Map(data.deployments.map((deployment) => [deployment.rulesetId, deployment]));
    const rulesets = orderedRulesets(data.rulesets, data.deployments);
    const editingRuleset = item && FORMATS.cfId.test(item) ? data.rulesets.find((ruleset) => ruleset.id === item) : undefined;
    const editingException = item?.startsWith(EXCEPTION) && item !== NEW_EXCEPTION
      ? data.exceptions.find((exception) => exception.ruleId === item.slice(EXCEPTION.length)) : undefined;
    const busy = (kind: 'deployment' | 'exception', id: string) => toggle.isPending && toggle.variables?.kind === kind && toggle.variables.id === id;
    const ineffective = data.exceptions.filter((exception) => exception.ineffective).length;

    return <>
      <Panel title={t('waf_managedTitle')} description={t('waf_managedDescription')} actions={<>
        <PlanBadge id={data.zone.plan} />
        <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} {...hotkey('r')}
          loading={overview.isFetching} onClick={refresh} />
      </>}>
        {data.otherRules > 0 && <div className="border-b border-kumo-hairline px-4 py-2.5">
          <Banner variant="default" size="sm" description={t('waf_otherRules', { count: data.otherRules })} />
        </div>}
        {rulesets.length === 0
          ? <EmptyState icon={ShieldCheckeredIcon} title={t('waf_noRulesets')} description={t('waf_noRulesetsHint')} />
          : <ul className="m-0 grid list-none p-0">
            {rulesets.map((ruleset) => <RulesetRow key={ruleset.id} ruleset={ruleset} deployment={deployed.get(ruleset.id) ?? null} canWrite={canWrite}
              plan={data.zone.plan} toggling={busy('deployment', ruleset.id)} deploying={deploy.isPending && deploy.variables?.id === ruleset.id}
              onOpen={() => setItem(ruleset.id)} onDeploy={() => deploy.mutate(ruleset)} onRemove={removeDeployment}
              onToggle={(deployment, enabled) => toggle.mutate({ kind: 'deployment', id: deployment.rulesetId, name: deployment.name, enabled })} />)}
          </ul>}
      </Panel>

      <Panel title={t('waf_exceptionsTitle')} description={t('waf_exceptionsDescription')}
        actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setItem(NEW_EXCEPTION)}>{t('waf_addException')}</Button>}>
        {ineffective > 0 && <div className="border-b border-kumo-hairline px-4 py-2.5">
          <Banner variant="alert" size="sm" description={t('waf_ineffectiveBanner', { count: ineffective })} />
        </div>}
        {data.exceptions.length === 0
          ? <EmptyState compact icon={ShieldSlashIcon} title={t('waf_noExceptions')} description={t(canWrite ? 'waf_noExceptionsHint' : 'waf_noExceptionsReadOnly')} />
          : <ul className="m-0 grid list-none p-0">
            {data.exceptions.map((exception) => <ExceptionRow key={exception.ruleId} exception={exception} rulesets={data.rulesets} canWrite={canWrite}
              toggling={busy('exception', exception.ruleId)} moving={moveFirst.isPending && moveFirst.variables?.ruleId === exception.ruleId}
              onOpen={() => setItem(EXCEPTION + exception.ruleId)} onMove={() => moveFirst.mutate(exception)} onDelete={() => removeException(exception)}
              onToggle={(enabled) => toggle.mutate({ kind: 'exception', id: exception.ruleId, name: exception.description || t('waf_exceptionUntitled'), enabled })} />)}
          </ul>}
      </Panel>

      {editingRuleset && <DeploymentEditor key={editingRuleset.id} zoneId={zoneId} ruleset={editingRuleset} deployment={deployed.get(editingRuleset.id) ?? null}
        regexAllowed={data.regexAllowed} canWrite={canWrite} onClose={() => setItem(undefined)}
        onSaved={(result, created) => {
          apply(result);
          setItem(undefined);
          done(t(created ? 'waf_deployed' : 'waf_saved', { name: editingRuleset.name }), result);
        }} />}
      {(item === NEW_EXCEPTION && canWrite || editingException) && <ExceptionEditor key={item} zoneId={zoneId} exception={editingException ?? null}
        rulesets={data.rulesets} deployments={data.deployments} regexAllowed={data.regexAllowed} canWrite={canWrite}
        onClose={() => setItem(undefined)}
        onSaved={(result, created) => {
          apply(result);
          setItem(undefined);
          done(t(created ? 'waf_exceptionAdded' : 'waf_exceptionSaved'), result);
        }} />}
    </>;
  }
}

function RulesetRow({ ruleset, deployment, canWrite, plan, toggling, deploying, onOpen, onDeploy, onRemove, onToggle }: {
  ruleset: ManagedRulesetInfo;
  deployment: ManagedDeployment | null;
  canWrite: boolean;
  plan: PlanId;
  toggling: boolean;
  deploying: boolean;
  onOpen: () => void;
  onDeploy: () => void;
  onRemove: (deployment: ManagedDeployment) => void;
  onToggle: (deployment: ManagedDeployment, enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const locked = !deployment && !ruleset.available;
  const description = ruleset.key ? t('waf_desc_' + ruleset.key) : ruleset.description;
  const required = ruleset.plans?.[0];
  return <li data-kb-row className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
    <div className="grid min-w-0 flex-1 basis-80 gap-1">
      <div className="flex flex-wrap items-center gap-2">
        {deployment && <span className="text-xs tabular-nums text-kumo-subtle" title={t('waf_positionHint')}>#{deployment.position}</span>}
        <button type="button" className="truncate text-left text-sm font-medium hover:underline" {...rowAction('open')} onClick={onOpen}>{ruleset.name}</button>
        {deployment
          ? <Badge variant={deployment.enabled ? 'success' : 'neutral'}>{t(deployment.enabled ? 'waf_active' : 'waf_paused')}</Badge>
          : <Badge variant="outline">{t('waf_notDeployed')}</Badge>}
        {ruleset.deprecated && <Badge variant="warning">{t('waf_deprecated')}</Badge>}
        {locked && required && <PlanNeedBadge need={required} />}
      </div>
      {description && <p className="m-0 text-xs text-kumo-subtle">{description}</p>}
      {deployment && <p className="m-0 text-xs">
        <span className="text-kumo-subtle">{t(deployment.expression.trim() === 'true' ? 'waf_scopeAllShort' : 'waf_scopeCustomShort')} · </span>
        {overridesSummary(t, deployment)}
      </p>}
      {locked && <p className="m-0 text-xs text-kumo-subtle">{planNeedText(t, required ?? 'pro', plan)}</p>}
      {!deployment && ruleset.deprecated && !locked && <p className="m-0 text-xs text-kumo-subtle">{t('waf_deprecatedHint')}</p>}
    </div>
    <div className="flex items-center gap-2">
      {deployment ? <>
        <Switch aria-label={t('waf_enabledOf', { name: ruleset.name })} checked={deployment.enabled} disabled={!canWrite || toggling}
          onCheckedChange={(enabled) => onToggle(deployment, enabled)} />
        <Button size="sm" icon={canWrite ? GearSixIcon : undefined} onClick={onOpen}>{t(canWrite ? 'waf_configure' : 'waf_view')}</Button>
        {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('waf_removeOf', { name: ruleset.name })}
          {...rowAction('delete')} onClick={() => onRemove(deployment)} />}
      </> : canWrite && !locked && !ruleset.deprecated ? <>
        <Button size="sm" variant="ghost" onClick={onOpen}>{t('waf_configureFirst')}</Button>
        <Button size="sm" variant="primary" icon={RocketLaunchIcon} loading={deploying} onClick={onDeploy}>{t('waf_deploy')}</Button>
      </> : <Button size="sm" variant="ghost" onClick={onOpen}>{t('waf_viewRules')}</Button>}
    </div>
  </li>;
}

function ExceptionRow({ exception, rulesets, canWrite, toggling, moving, onOpen, onMove, onDelete, onToggle }: {
  exception: WafException;
  rulesets: ManagedRulesetInfo[];
  canWrite: boolean;
  toggling: boolean;
  moving: boolean;
  onOpen: () => void;
  onMove: () => void;
  onDelete: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const name = exception.description || t('waf_exceptionUntitled');
  return <li data-kb-row className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
    <div className="grid min-w-0 flex-1 basis-80 gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs tabular-nums text-kumo-subtle" title={t('waf_positionHint')}>#{exception.position}</span>
        <button type="button" className="truncate text-left text-sm font-medium hover:underline" {...rowAction('open')} onClick={onOpen}>{name}</button>
        {exception.ineffective && <Badge variant="warning">{t('waf_noEffect')}</Badge>}
        {!exception.logging && <Badge variant="neutral">{t('waf_noLogging')}</Badge>}
      </div>
      <ClampedCode text={exception.expression} lines={2} />
      <p className="m-0 text-xs text-kumo-subtle">{skipSummary(t, exception.skip, rulesets)}</p>
      {exception.ineffective && <p className="m-0 text-xs text-kumo-warning">{t('waf_noEffectHint')}</p>}
    </div>
    <div className="flex items-center gap-2">
      {exception.ineffective && canWrite && <Button size="sm" icon={ArrowLineUpIcon} loading={moving} onClick={onMove}>{t('waf_moveFirst')}</Button>}
      <Switch aria-label={t('waf_enabledOf', { name })} checked={exception.enabled} disabled={!canWrite || toggling} onCheckedChange={onToggle} />
      <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t(canWrite ? 'waf_editOf' : 'waf_viewOf', { name })}
        {...rowAction('edit')} onClick={onOpen} />
      {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('waf_deleteOf', { name })}
        {...rowAction('delete')} onClick={onDelete} />}
    </div>
  </li>;
}
