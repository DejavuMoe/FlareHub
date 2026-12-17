import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowSquareInIcon, LockSimpleIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, RocketLaunchIcon, ShieldCheckIcon, TrashIcon,
} from '@phosphor-icons/react';
import { CreateAccountRulesetSchema, CreateDeploymentSchema, deploymentExpression } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable } from '../components/data-table';
import { EmptyState, ListItem, Panel, RowActions, SearchField, SkeletonBlock, SkeletonRows, SplitView, Toolbar } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { QuotaBar, QuotaCount } from '../components/rules-ui';
import { Truncate } from '../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { accountWafApi, accountWafKeys, type AccountRuleset, type AccountWafOverview, type Deployment } from '../lib/api-account-waf';
import type { PhaseState, RuleOperationResult, RulesetRule } from '../lib/api-rules';
import { useFormCheck } from '../lib/form-check';
import { optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { commitPending, deleteWithUndo, notifyWithUndo } from '../lib/undo';
import { templateRuleFrom } from './workbench/rule-templates';
import { RuleDetail, RuleEditor, type RuleStore } from './workbench/rules/rule-editor';
import { RulesTable, type RuleRowAction } from './workbench/rules/rules-table';
import { TemplateFormModal, type TemplateFormTarget } from './workbench/rules/template-form';
import { templateCategories, useTemplates } from './workbench/rules/template-picker';

const route = getRouteApi('/_app/account-waf');

const PHASE = 'http_request_firewall_custom';
/** `view` of the deployments list (any other `view` is a ruleset id). */
const DEPLOYMENTS = 'deployments';

const ruleName = (rule: RulesetRule, fallback: string) => (typeof rule.description === 'string' && rule.description.trim()) || fallback;

function deploymentsOf(data: AccountWafOverview, rulesetId: string) {
  return data.deployments.filter((deployment) => deployment.rulesetId === rulesetId);
}

/** Where a ruleset runs, in a few words: "every Enterprise zone", "2 zones", "not deployed". */
function useDeployedText() {
  const { t } = useTranslation();
  return (data: AccountWafOverview, rulesetId: string) => {
    const deployed = deploymentsOf(data, rulesetId);
    if (!deployed.length) return t('aw_notDeployed');
    const live = deployed.filter((deployment) => deployment.enabled);
    if (!live.length) return t('aw_deployedOff');
    if (live.some((deployment) => !deployment.scope || deployment.scope.zones === null)) return t('aw_deployedAll');
    const zones = new Set(live.flatMap((deployment) => deployment.scope?.zones ?? []));
    return t('aw_deployedZones', { count: zones.size });
  };
}

function useScopeText() {
  const { t } = useTranslation();
  return (deployment: Deployment) => !deployment.scope ? t('aw_scopeCustom')
    : deployment.scope.zones === null ? t('aw_scopeAll') : deployment.scope.zones.join(', ');
}

/** Writes one ruleset of the cached overview. */
function patchRuleset(accountId: string, rulesetId: string, update: (ruleset: AccountRuleset) => AccountRuleset) {
  queryClient.setQueryData<AccountWafOverview>(accountWafKeys.overview(accountId), (cached) => cached && {
    ...cached, rulesets: cached.rulesets.map((ruleset) => ruleset.id === rulesetId ? update(ruleset) : ruleset),
  });
}

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: accountWafKeys.overview(accountId) });

// =======================================================================================
// Dialogs
// =======================================================================================

function RulesetDialog({ accountId, ruleset, onClose, onCreated }: {
  accountId: string;
  /** Rename when set, create otherwise. */
  ruleset?: AccountRuleset;
  onClose: () => void;
  onCreated?: (ruleset: AccountRuleset) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(ruleset?.name ?? '');
  const [description, setDescription] = useState(ruleset?.description ?? '');
  const save = useMutation({
    mutationFn: async (input: { name: string; description: string }) => ruleset
      ? (await accountWafApi.updateRuleset(accountId, ruleset.id, input)).ruleset
      : (await accountWafApi.createRuleset(accountId, input)).ruleset,
    onSuccess: async (saved) => {
      notify.success(ruleset ? t('saved') : t('aw_rulesetCreated'), saved.name);
      onClose();
      if (!ruleset) onCreated?.(saved);
      await refresh(accountId);
    },
  });
  const check = useFormCheck(CreateAccountRulesetSchema, { name, description }, save.error);
  return <Modal title={ruleset ? t('aw_renameRuleset') : t('aw_newRuleset')} description={ruleset ? undefined : t('aw_newRulesetHint')}
    onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate({ name: input.name, description: input.description }))}>
      <Input label={t('aw_rulesetName')} maxLength={200} value={name} placeholder={t('aw_rulesetNamePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Input label={t('description')} maxLength={500} value={description} placeholder={t('aw_rulesetDescriptionPlaceholder')}
        onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={ruleset ? t('save') : t('aw_createRuleset')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function DeploymentDialog({ accountId, data, deployment, preset, onClose }: {
  accountId: string;
  data: AccountWafOverview;
  /** Edit when set, deploy otherwise. */
  deployment?: Deployment;
  /** Ruleset to deploy, when opened from one. */
  preset?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [rulesetId, setRulesetId] = useState(deployment?.rulesetId ?? preset ?? (data.rulesets.length === 1 ? data.rulesets[0]!.id : ''));
  const [mode, setMode] = useState<'all' | 'zones'>(deployment?.scope?.zones ? 'zones' : 'all');
  const [zones, setZones] = useState<string[]>(deployment?.scope?.zones ?? []);
  const [description, setDescription] = useState(deployment?.description ?? '');
  const [enabled, setEnabled] = useState(true);
  const chosen = mode === 'all' ? null : zones;
  // A deployment whose expression FlareHub did not write keeps it unless its scope is picked again here.
  const custom = Boolean(deployment && !deployment.scope);
  const [rescope, setRescope] = useState(!custom);

  const save = useMutation({
    mutationFn: async () => {
      if (!deployment) return (await accountWafApi.deploy(accountId, { rulesetId, zones: chosen, enabled, description })).deployment;
      const sameScope = deployment.scope && JSON.stringify(deployment.scope.zones) === JSON.stringify(chosen);
      const patch = {
        ...(rescope && !sameScope ? { zones: chosen } : {}),
        ...(description !== deployment.description ? { description } : {}),
      };
      return Object.keys(patch).length ? (await accountWafApi.updateDeployment(accountId, deployment.id, patch)).deployment : deployment;
    },
    onSuccess: async () => {
      notify.success(deployment ? t('saved') : t('aw_deployed'), data.rulesets.find((item) => item.id === rulesetId)?.name);
      onClose();
      await refresh(accountId);
    },
  });
  const check = useFormCheck(CreateDeploymentSchema, { rulesetId, zones: chosen, enabled, description }, save.error);
  const toggleZone = (zone: string, on: boolean) => setZones((current) => on ? [...current, zone] : current.filter((item) => item !== zone));
  const zonesError = check.field('zones').error;

  return <Modal title={deployment ? t('aw_editDeployment') : t('aw_deploy')} description={t('aw_deployHint')} onClose={onClose} busy={save.isPending}
    dirty={deployment ? description !== deployment.description : Boolean(zones.length || description)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => save.mutate())}>
      {deployment
        ? <p className="m-0 text-sm"><span className="text-kumo-subtle">{t('aw_ruleset')}: </span>
          <span className="font-medium">{data.rulesets.find((item) => item.id === deployment.rulesetId)?.name ?? deployment.rulesetId}</span></p>
        : <Select label={t('aw_ruleset')} value={rulesetId} onChange={setRulesetId} placeholder={t('choose')} {...check.field('rulesetId')}
          options={data.rulesets.map((ruleset) => ({ value: ruleset.id, label: `${ruleset.name} · ${t('aw_ruleCount', { count: ruleset.rules.length })}` }))} />}
      {custom && !rescope
        ? <div className="grid gap-2">
          <Banner variant="alert" size="sm" description={t('aw_customScope')} />
          <pre className="code-block m-0 max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs">{deployment!.expression}</pre>
          <div><Button size="sm" onClick={() => setRescope(true)}>{t('aw_replaceScope')}</Button></div>
        </div>
        : <fieldset className="grid gap-3">
          <legend className="mb-1.5 text-sm font-medium">{t('aw_scope')}</legend>
          <Segmented label={t('aw_scope')} size="base" value={mode} onChange={setMode}
            options={[{ value: 'all', label: t('aw_scopeAll') }, { value: 'zones', label: t('aw_scopeZones') }]} />
          {mode === 'zones' && (data.zones.length
            ? <div role="group" tabIndex={-1} aria-label={t('aw_scopeZones')} aria-invalid={zonesError ? true : undefined}
              className={'grid gap-2 rounded-lg border p-3 outline-none sm:grid-cols-2 ' + (zonesError ? 'border-kumo-danger' : 'border-kumo-hairline')}>
              {data.zones.map((zone) => <Checkbox key={zone} label={<span className="truncate font-mono text-sm">{zone}</span>}
                checked={zones.includes(zone)} onCheckedChange={(on) => toggleZone(zone, Boolean(on))} />)}
            </div>
            : <Banner variant="alert" size="sm" description={t('aw_noEnterpriseZones')} />)}
          {zonesError && <p role="alert" className="m-0 text-xs text-kumo-danger">{t('aw_pickZones')}</p>}
          <p className="m-0 text-xs text-kumo-subtle">{mode === 'all' ? t('aw_scopeAllHint') : t('aw_scopeZonesHint')}</p>
          {(mode === 'all' || zones.length > 0) && <div className="grid gap-1">
            <span className="text-xs font-medium text-kumo-subtle">{t('aw_expression')}</span>
            <code className="code-block block whitespace-pre-wrap break-words text-xs">{deploymentExpression(chosen)}</code>
          </div>}
        </fieldset>}
      <Input label={t('description')} maxLength={500} value={description} placeholder={t('aw_deploymentDescriptionPlaceholder')}
        onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      {!deployment && <Checkbox label={t('aw_enableNow')} checked={enabled} onCheckedChange={(on) => setEnabled(Boolean(on))} />}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={deployment ? t('save') : t('aw_deploy')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Deployments
// =======================================================================================

function DeploymentsPanel({ accountId, data, canWrite, onDeploy, onEdit, onOpen, onNewRuleset }: {
  accountId: string;
  data: AccountWafOverview;
  canWrite: boolean;
  onDeploy: () => void;
  onEdit: (deployment: Deployment) => void;
  onOpen: (rulesetId: string) => void;
  onNewRuleset: () => void;
}) {
  const { t } = useTranslation();
  const scopeText = useScopeText();
  const key = accountWafKeys.overview(accountId);
  const nameOf = (deployment: Deployment) => data.rulesets.find((item) => item.id === deployment.rulesetId)?.name ?? deployment.rulesetId ?? '—';

  const toggle = useMutation(optimistic(key, (cached: AccountWafOverview, { deployment, enabled }: { deployment: Deployment; enabled: boolean }) => ({
    ...cached, deployments: cached.deployments.map((item) => item.id === deployment.id ? { ...item, enabled } : item),
  }), {
    mutationFn: ({ deployment, enabled }) => accountWafApi.updateDeployment(accountId, deployment.id, { enabled }),
    failed: t('aw_saveFailed'),
    onSuccess: (_, { deployment, enabled }) => notifyWithUndo(t(enabled ? 'aw_deploymentOn' : 'aw_deploymentOff', { name: nameOf(deployment) }),
      () => toggle.mutate({ deployment: { ...deployment, enabled }, enabled: !enabled })),
  }));

  const remove = (deployment: Deployment) => deleteWithUndo<AccountWafOverview>({
    queryKey: key,
    hide: (cached) => ({ ...cached, deployments: cached.deployments.filter((item) => item.id !== deployment.id) }),
    commit: () => accountWafApi.removeDeployment(accountId, deployment.id),
    message: t('aw_deploymentRemoved', { name: nameOf(deployment) }),
  });

  const deployButton = canWrite && data.rulesets.length > 0 &&
    <Button size="sm" variant="primary" icon={RocketLaunchIcon} onClick={onDeploy}>{t('aw_deploy')}</Button>;

  return <Panel title={t('aw_deployments')} description={t('aw_deploymentsHint')} actions={data.deployments.length > 0 && deployButton}>
    {!data.deployments.length
      ? <EmptyState icon={RocketLaunchIcon} title={t('aw_noDeployments')}
        description={data.rulesets.length ? t('aw_noDeploymentsHint') : t('aw_noRulesetsHint')}
        action={canWrite && (data.rulesets.length
          ? <Button variant="primary" icon={RocketLaunchIcon} onClick={onDeploy}>{t('aw_deploy')}</Button>
          : <Button variant="primary" icon={PlusIcon} onClick={onNewRuleset}>{t('aw_newRuleset')}</Button>)} />
      : <DataTable label={t('aw_deployments')} minWidth="44rem" columns={[
        { header: <span className="sr-only">{t('aw_order')}</span>, width: '3rem' },
        { header: t('aw_ruleset'), width: '32%' },
        { header: t('aw_scope') },
        { header: t('aw_enabled'), width: '5.5rem' },
        { header: t('ls_modified'), width: '10.5rem' },
        { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
      ]}>
        {data.deployments.map((deployment, index) => {
          const busy = toggle.isPending && toggle.variables?.deployment.id === deployment.id;
          return <Table.Row key={deployment.id} data-disabled={!deployment.enabled || undefined}>
            <Table.Cell className="tabular-nums text-kumo-subtle">{index + 1}</Table.Cell>
            <Table.Cell>
              <div className="grid min-w-0 gap-0.5">
                {deployment.rulesetId && data.rulesets.some((item) => item.id === deployment.rulesetId)
                  ? <button type="button" className="truncate text-left font-medium hover:underline" onClick={() => onOpen(deployment.rulesetId!)}>{nameOf(deployment)}</button>
                  : <Truncate mono text={nameOf(deployment)} />}
                {deployment.description && <Truncate text={deployment.description} className="text-xs text-kumo-subtle" />}
              </div>
            </Table.Cell>
            <Table.Cell>
              {deployment.scope
                ? <Truncate text={scopeText(deployment)} className={deployment.scope.zones ? 'font-mono text-xs' : 'text-sm'} />
                : <span className="flex min-w-0 items-center gap-1.5">
                  <Badge variant="outline">{t('aw_scopeCustom')}</Badge>
                  <Truncate mono text={deployment.expression} className="text-kumo-subtle" />
                </span>}
            </Table.Cell>
            <Table.Cell>
              <Switch size="sm" aria-label={t('aw_toggleDeployment', { name: nameOf(deployment) })} checked={deployment.enabled}
                disabled={!canWrite || busy} onCheckedChange={(enabled) => toggle.mutate({ deployment, enabled })} />
            </Table.Cell>
            <Table.Cell><IsoDate value={deployment.last_updated} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={[
                canWrite && { label: t('aw_editDeployment'), icon: PencilSimpleIcon, onSelect: () => onEdit(deployment) },
                !!deployment.rulesetId && data.rulesets.some((item) => item.id === deployment.rulesetId) &&
                  { label: t('aw_openRuleset'), icon: ArrowSquareInIcon, onSelect: () => onOpen(deployment.rulesetId!) },
                canWrite && { label: t('aw_removeDeployment'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(deployment) },
              ]} />
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>}
  </Panel>;
}

// =======================================================================================
// One ruleset
// =======================================================================================

function RulesetPanel({ accountId, data, ruleset, canWrite, item, onItem, onDeploy, onRename, onDeleted }: {
  accountId: string;
  data: AccountWafOverview;
  ruleset: AccountRuleset;
  canWrite: boolean;
  /** Open rule id, or `new`. */
  item: string | undefined;
  onItem: (item: string | undefined) => void;
  onDeploy: () => void;
  onRename: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const deployedText = useDeployedText();
  const templates = useTemplates();
  const [filter, setFilter] = useState('');
  const [templateForm, setTemplateForm] = useState<TemplateFormTarget | null>(null);
  const key = accountWafKeys.overview(accountId);
  const limit = data.limits.rulesPerRuleset;
  const rules = ruleset.rules;
  const atQuota = rules.length >= limit;
  const deployed = deploymentsOf(data, ruleset.id);
  const phase: PhaseState = {
    phase: PHASE, label: ruleset.name, rulesetId: ruleset.id, description: ruleset.description,
    used: rules.length, limit, remaining: Math.max(0, limit - rules.length), rules,
  };
  const store: RuleStore = {
    create: (input) => accountWafApi.createRule(accountId, ruleset.id, input),
    update: (ruleId, input) => accountWafApi.updateRule(accountId, ruleset.id, ruleId, input),
  };

  const applyResult = (result: RuleOperationResult) => {
    if (result.changed) patchRuleset(accountId, ruleset.id, (current) => ({ ...current, rules: result.ruleset.rules }));
  };
  const failed = (title: string) => (error: unknown) => notify.error(title, error instanceof Error ? error.message : undefined);

  const toggle = useMutation(optimistic(key, (cached: AccountWafOverview, { rule, enabled }: { rule: RulesetRule; enabled: boolean }) => ({
    ...cached, rulesets: cached.rulesets.map((entry) => entry.id !== ruleset.id ? entry : {
      ...entry, rules: entry.rules.map((other) => other.id === rule.id ? { ...other, enabled } : other),
    }),
  }), {
    mutationFn: ({ rule, enabled }) => accountWafApi.updateRule(accountId, ruleset.id, rule.id!, { rule: { enabled } }),
    failed: t('rul_toggleFailed'),
    onSuccess: (result, { rule, enabled }) => {
      applyResult(result);
      notify.success(t(enabled ? 'rul_ruleEnabled' : 'rul_ruleDisabled'), ruleName(rule, t('rul_untitled')));
    },
  }));

  const move = useMutation({
    mutationFn: ({ rule, index }: { rule: RulesetRule; index: number }) => accountWafApi.updateRule(accountId, ruleset.id, rule.id!, { position: { index } }),
    onSuccess: (result, { rule, index }) => {
      applyResult(result);
      notify.success(t('rul_ruleMoved', { position: index }), ruleName(rule, t('rul_untitled')));
    },
    onError: failed(t('rul_moveFailed')),
  });

  const duplicate = useMutation({
    mutationFn: ({ rule }: { rule: RulesetRule }) =>
      accountWafApi.duplicateRule(accountId, ruleset.id, rule.id!, { description: t('rul_copyOf', { name: ruleName(rule, t('rul_untitled')) }).slice(0, 500) }),
    onSuccess: (result) => {
      applyResult(result);
      notify.success(t('rul_ruleDuplicated'), t('rul_ruleDuplicatedHint'));
    },
    onError: failed(t('rul_duplicateFailed')),
  });

  const removeRule = (rule: RulesetRule) => deleteWithUndo<AccountWafOverview>({
    queryKey: key,
    hide: (cached) => ({
      ...cached, rulesets: cached.rulesets.map((entry) => entry.id !== ruleset.id ? entry : { ...entry, rules: entry.rules.filter((other) => other.id !== rule.id) }),
    }),
    commit: () => accountWafApi.removeRule(accountId, ruleset.id, rule.id!),
    message: t('ux_deleted', { name: ruleName(rule, t('rul_untitled')) }),
  });

  const removeRuleset = () => {
    onDeleted();
    deleteWithUndo<AccountWafOverview>({
      queryKey: key,
      hide: (cached) => ({ ...cached, rulesets: cached.rulesets.filter((entry) => entry.id !== ruleset.id) }),
      commit: () => accountWafApi.removeRuleset(accountId, ruleset.id),
      message: t('ux_deleted', { name: ruleset.name }),
    });
  };

  const busyRuleId = [toggle, move, duplicate].find((mutation) => mutation.isPending)?.variables?.rule.id ?? null;
  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return rules.map((rule, index) => ({ rule, index })).filter(({ rule }) => !needle ||
      [rule.description, rule.expression, rule.action, rule.id].some((value) => typeof value === 'string' && value.toLowerCase().includes(needle)));
  }, [rules, filter]);

  function onAction(action: RuleRowAction, rule: RulesetRule, index: number) {
    const settled = (run: () => void) => void commitPending(key).then(run);
    switch (action) {
      case 'edit': return rule.id && onItem(rule.id);
      case 'duplicate': return duplicate.mutate({ rule });
      case 'top': return settled(() => move.mutate({ rule, index: 1 }));
      case 'up': return settled(() => move.mutate({ rule, index }));
      case 'down': return settled(() => move.mutate({ rule, index: index + 2 }));
      case 'bottom': return settled(() => move.mutate({ rule, index: rules.length }));
      case 'template': return setTemplateForm({ kind: 'create', phase: PHASE, rule: templateRuleFrom(rule) });
      case 'delete': return removeRule(rule);
    }
  }

  const editing = item && item !== 'new' ? rules.findIndex((rule) => rule.id === item) : -1;
  const closeEditor = () => onItem(undefined);
  const editorTitle = (edit: boolean) => t(edit ? 'aw_editRuleTitle' : 'aw_newRuleTitle', { name: ruleset.name });

  return <>
    <Panel title={ruleset.name} description={ruleset.description || undefined} actions={<>
      <RowActions size="sm" label={t('aw_rulesetActions')} actions={[
        canWrite && { label: t('aw_renameRuleset'), icon: PencilSimpleIcon, onSelect: onRename },
        canWrite && { label: t('aw_deployThis'), icon: RocketLaunchIcon, onSelect: onDeploy },
        canWrite && { label: deployed.length ? t('aw_deleteDeployed') : t('aw_deleteRuleset'), icon: TrashIcon, danger: true, separated: true,
          disabled: deployed.length > 0, onSelect: removeRuleset },
      ]} />
      {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} disabled={atQuota}
        title={atQuota ? t('rul_quotaReached', { limit }) : undefined}
        onClick={() => { void commitPending(key); onItem('new'); }}>{t('rul_addRule')}</Button>}
    </>}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-hairline px-4 py-2.5">
        <span className="inline-flex min-w-0 items-center gap-2 text-sm">
          <Badge variant={deployed.some((deployment) => deployment.enabled) ? 'success' : 'neutral'}>{deployedText(data, ruleset.id)}</Badge>
          {!deployed.length && <span className="text-xs text-kumo-subtle">{t('aw_notDeployedHint')}</span>}
        </span>
        {canWrite && !deployed.length && <Button size="sm" icon={RocketLaunchIcon} onClick={onDeploy}>{t('aw_deployThis')}</Button>}
      </div>
      <Toolbar end={<span className="inline-flex items-center gap-2">
        <span className="text-xs text-kumo-subtle">{t('rul_quota')}</span>
        <span className="w-24"><QuotaBar used={rules.length} limit={limit} label={t('rul_quotaOf', { phase: ruleset.name })} /></span>
        <QuotaCount used={rules.length} limit={limit} />
      </span>}>
        <SearchField value={filter} onChange={setFilter} placeholder={t('rul_filterRules')} />
      </Toolbar>
      {rules.length === 0
        ? <EmptyState icon={ShieldCheckIcon} title={t('aw_noRules')} description={t(canWrite ? 'aw_noRulesHint' : 'rul_emptyReadOnly')}
          action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onItem('new')}>{t('rul_addRule')}</Button>} />
        : rows.length === 0
          ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} description={t('rul_filterEmpty')} />
          : <RulesTable rows={rows} total={rules.length} regexAllowed canWrite={canWrite} busyRuleId={busyRuleId}
            onOpen={(rule) => rule.id && onItem(rule.id)}
            onToggle={(rule, enabled) => rule.id && toggle.mutate({ rule, enabled })}
            onAction={onAction} />}
    </Panel>

    {item === 'new' && canWrite && <RuleEditor key={'new:' + ruleset.id} accountId={accountId} store={store} title={editorTitle(false)} createLabel={t('aw_addToRuleset')}
      phase={phase} plan="enterprise" regexAllowed target={{ kind: 'create' }} onClose={closeEditor}
      onSaved={(result) => {
        applyResult(result);
        notify.success(t('aw_ruleAdded'), result.rule ? ruleName(result.rule, t('rul_untitled')) : undefined);
        closeEditor();
      }} />}
    {editing >= 0 && (canWrite
      ? <RuleEditor key={'edit:' + item} accountId={accountId} store={store} title={editorTitle(true)}
        phase={phase} plan="enterprise" regexAllowed target={{ kind: 'edit', rule: rules[editing]! }} onClose={closeEditor}
        onSaved={(result) => {
          applyResult(result);
          notify.success(result.changed ? t('rul_ruleSaved') : t('rul_noChanges'), result.rule ? ruleName(result.rule, t('rul_untitled')) : undefined);
          closeEditor();
        }} />
      : <RuleDetail phase={phase} rule={rules[editing]!} index={editing} onClose={closeEditor} />)}
    {templateForm && <TemplateFormModal target={templateForm} categories={templateCategories(templates.data)} onClose={() => setTemplateForm(null)} />}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

type Dialog =
  | { kind: 'ruleset'; ruleset?: AccountRuleset }
  | { kind: 'deploy'; preset?: string }
  | { kind: 'deployment'; deployment: Deployment };

function WafConsole({ accountId, view, item, onSearch }: {
  accountId: string;
  view: string | undefined;
  item: string | undefined;
  onSearch: (next: { view?: string; item?: string }, push?: boolean) => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const deployedText = useDeployedText();
  const overview = useQuery({ queryKey: accountWafKeys.overview(accountId), queryFn: ({ signal }) => accountWafApi.overview(accountId, signal) });
  const [dialog, setDialog] = useState<Dialog | null>(null);

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72" />}>
      <SkeletonBlock className="h-14" />
      <div className="panel"><SkeletonRows rows={4} columns={5} /></div>
    </SplitView>;
  }
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  const data = overview.data;
  if (!data.available) {
    return <div className="panel">
      <EmptyState icon={LockSimpleIcon} title={t('aw_unavailable')} description={t('aw_unavailableHint', { plan: t(data.plan) })} />
    </div>;
  }

  const ruleset = view && view !== DEPLOYMENTS ? data.rulesets.find((entry) => entry.id === view) : undefined;
  const full = data.rulesets.length >= data.limits.rulesets;
  const open = (id: string) => onSearch({ view: id, item: undefined }, true);
  const newRuleset = () => setDialog({ kind: 'ruleset' });

  const list = <Panel title={t('aw_rulesets')} actions={<>
    <QuotaCount used={data.rulesets.length} limit={data.limits.rulesets} />
    {canWrite && <Button size="sm" variant="ghost" shape="square" icon={PlusIcon} disabled={full}
      aria-label={t('aw_newRuleset')} title={full ? t('aw_rulesetsFull', { count: data.limits.rulesets }) : t('aw_newRuleset')} onClick={newRuleset} />}
  </>}>
    <nav className="fh-list" aria-label={t('aw_rulesets')}>
      <ListItem selected={!ruleset} title={t('aw_deployments')} onSelect={() => onSearch({ view: undefined, item: undefined })}
        trailing={<span className="text-xs tabular-nums text-kumo-subtle">{data.deployments.length}</span>}
        meta={t('aw_deploymentsMeta')} />
      {data.rulesets.map((entry) => <ListItem key={entry.id} selected={entry.id === ruleset?.id} title={entry.name}
        onSelect={() => open(entry.id)}
        trailing={<QuotaCount used={entry.rules.length} limit={data.limits.rulesPerRuleset} />}
        meta={deployedText(data, entry.id)} />)}
      {!data.rulesets.length && <p className="m-0 px-3 py-2.5 text-xs text-kumo-subtle">{t('aw_noRulesetsYet')}</p>}
    </nav>
  </Panel>;

  return <>
    <SplitView listWidth="17rem" list={list}>
      {ruleset
        ? <RulesetPanel key={ruleset.id} accountId={accountId} data={data} ruleset={ruleset} canWrite={canWrite} item={item}
          onItem={(next) => onSearch({ view: ruleset.id, item: next }, next !== undefined)}
          onDeploy={() => setDialog({ kind: 'deploy', preset: ruleset.id })}
          onRename={() => setDialog({ kind: 'ruleset', ruleset })}
          onDeleted={() => onSearch({ view: undefined, item: undefined })} />
        : <DeploymentsPanel accountId={accountId} data={data} canWrite={canWrite} onOpen={open} onNewRuleset={newRuleset}
          onDeploy={() => setDialog({ kind: 'deploy' })} onEdit={(deployment) => setDialog({ kind: 'deployment', deployment })} />}
    </SplitView>
    {dialog?.kind === 'ruleset' && <RulesetDialog accountId={accountId} ruleset={dialog.ruleset} onClose={() => setDialog(null)}
      onCreated={(created) => open(created.id)} />}
    {dialog?.kind === 'deploy' && <DeploymentDialog accountId={accountId} data={data} preset={dialog.preset} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'deployment' && <DeploymentDialog accountId={accountId} data={data} deployment={dialog.deployment} onClose={() => setDialog(null)} />}
  </>;
}

export function AccountWafPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const onSearch = (next: { view?: string; item?: string }, push = false) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: !push });
  return <AccountPage title={t('nav_accountWaf')} description={t('aw_pageDescription')} account={search.account} needs={['rulesets:write']}>
    {(accountId) => <WafConsole accountId={accountId} view={search.view} item={search.item} onSearch={onSearch} />}
  </AccountPage>;
}
