import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { CaretDownIcon, PencilSimpleIcon, PlusIcon, ShieldCheckIcon, TrashIcon, UsersThreeIcon } from '@phosphor-icons/react';
import {
  ACCESS_DECISIONS, ACCESS_NON_IDENTITY_RULE_TYPES, AccessGroupSchema, AccessPolicySchema, appsUsingPolicy, groupUsage,
  type AccessDecision, type AccessGroup, type AccessPolicy,
} from '@flarehub/shared';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AccessRulesBuilder, RuleSetSummary, draftsFromRules, rulesFromDrafts, type RuleDrafts } from '../../components/access-rules-builder';
import { DetailList, EmptyState, ListItem, PanelError, RowActions, SkeletonBlock, SplitView } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, FormActions, Modal } from '../../components/ui';
import { Panel, Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { accessApi, accessKeys, type GroupList, type PolicyList } from '../../lib/api-access';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { DecisionBadge, DurationInput, UsedBy, accessRoute, directoryOf, type AccessData, type AccessView } from './access-ui';

/** Reusable policies and Access groups: both are named rule sets, edited with the same builder. */

type Selectable = { id: string; name: string };

/** List on the left, the selected item on the right; the shared frame of both sections. */
function RuleSection<T extends Selectable>({ items, pending, error, retry, empty, meta, trailing, children }: {
  items: T[];
  pending: boolean;
  error: unknown;
  retry: () => void;
  empty: ReactNode;
  meta: (item: T) => ReactNode;
  trailing?: (item: T) => ReactNode;
  children: (selected: T) => ReactNode;
}) {
  const { t } = useTranslation();
  const search = accessRoute.useSearch();
  const navigate = accessRoute.useNavigate();
  if (pending) return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-64 rounded-xl" /></SplitView>;
  if (error) return <div className="panel"><PanelError error={error} retry={retry} /></div>;
  if (!items.length) return <div className="panel">{empty}</div>;
  const selected = items.find((item) => item.id === search.item) ?? items[0]!;
  return <SplitView listWidth="20rem" list={<div className="panel overflow-clip">
    <div className="fh-list max-h-[calc(100dvh-16rem)] overflow-y-auto">
      {items.map((item) => <ListItem key={item.id} selected={item.id === selected.id} title={item.name} meta={meta(item)} trailing={trailing?.(item)}
        onSelect={() => void navigate({ search: (prev) => ({ ...prev, item: item.id }), replace: true })} />)}
    </div>
    <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('zt_itemCount', { count: items.length })}</div>
  </div>}>
    {children(selected)}
  </SplitView>;
}

// =======================================================================================
// Policies
// =======================================================================================

function PolicyDialog({ accountId, policy, data, onClose, onSaved }: {
  accountId: string;
  policy?: AccessPolicy;
  data: AccessData;
  onClose: () => void;
  onSaved: (policy: AccessPolicy) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(policy?.name ?? '');
  const [decision, setDecision] = useState<AccessDecision>(policy?.decision ?? 'allow');
  const [drafts, setDrafts] = useState<RuleDrafts>(() => draftsFromRules(policy ?? { include: [{ type: 'emailDomain', domain: '' }], require: [], exclude: [] }));
  const [sessionDuration, setSessionDuration] = useState(policy?.sessionDuration ?? '');
  const [justify, setJustify] = useState(policy?.purposeJustificationRequired ?? false);
  const [prompt, setPrompt] = useState(policy?.purposeJustificationPrompt ?? '');
  const [advanced, setAdvanced] = useState(Boolean(policy?.sessionDuration || policy?.purposeJustificationRequired));
  const values = { name, decision, ...rulesFromDrafts(drafts), sessionDuration, purposeJustificationRequired: justify, purposeJustificationPrompt: prompt };
  const initial = useRef<string | null>(null);
  initial.current ??= JSON.stringify(values);

  const save = useMutation({
    mutationFn: async (input: typeof values) => (policy ? (await accessApi.updatePolicy(accountId, policy.id, input)).policy : (await accessApi.createPolicy(accountId, input)).policy),
    onSuccess: async (saved) => {
      notify.success(policy ? t('saved') : t('zt_policyCreated'), saved.name);
      onSaved(saved);
      await Promise.all([queryClient.invalidateQueries({ queryKey: accessKeys.policies(accountId) }), queryClient.invalidateQueries({ queryKey: accessKeys.apps(accountId) })]);
    },
  });
  const check = useFormCheck(AccessPolicySchema, values, save.error);
  const switchDecision = (next: AccessDecision) => {
    setDecision(next);
    // A service auth policy keeps only the rules it may use; an empty Include gets a service token row to fill.
    if (next === 'non_identity') {
      const keep = (list: RuleDrafts['include']) => list.filter((draft) => draft.type === 'other' || ACCESS_NON_IDENTITY_RULE_TYPES.includes(draft.type));
      const include = keep(drafts.include);
      setDrafts({
        include: include.length ? include : draftsFromRules({ include: [{ type: 'anyValidServiceToken' }], require: [], exclude: [] }).include,
        require: keep(drafts.require), exclude: keep(drafts.exclude),
      });
    }
  };

  return <Modal title={policy ? t('zt_editPolicy', { name: policy.name }) : t('zt_createPolicy')} onClose={onClose} busy={save.isPending}
    dirty={JSON.stringify(values) !== initial.current} size="xl">
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input as typeof values))}>
      <Input label={t('zt_policyName')} value={name} autoFocus={!policy} autoComplete="off" placeholder={t('zt_policyNamePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('zt_decision')}</span>
        <Segmented label={t('zt_decision')} size="base" fullWidth value={decision} onChange={switchDecision}
          options={ACCESS_DECISIONS.map((value) => ({ value, label: t('zt_decision_' + value) }))} />
        <p className="text-sm text-kumo-subtle">{t('zt_decisionHint_' + decision)}</p>
      </div>
      <AccessRulesBuilder value={drafts} onChange={setDrafts} directory={directoryOf(data)} field={check.field} nonIdentity={decision === 'non_identity'} />
      <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span>{t('zt_advanced')}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-3 pt-3">
          <DurationInput label={t('zt_policySession')} value={sessionDuration} onChange={setSessionDuration} placeholder={t('zt_policySessionPlaceholder')}
            description={t('zt_policySessionHint')} field={check.field('sessionDuration')} />
          <Switch size="sm" label={t('zt_purposeJustification')} checked={justify} onCheckedChange={setJustify} />
          <p className="-mt-1 text-sm text-kumo-subtle">{t('zt_purposeJustificationHint')}</p>
          {justify && <Input label={t('zt_purposePrompt')} value={prompt} placeholder={t('zt_purposePromptPlaceholder')} description={t('zt_optional')}
            onChange={(event) => setPrompt(event.target.value)} {...check.field('purposeJustificationPrompt')} />}
        </Collapsible.Panel>
      </Collapsible.Root>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={policy ? t('save') : t('zt_createPolicy')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

export function PoliciesView({ accountId, data, canWrite, creating, onCreating, onOpen }: {
  accountId: string;
  data: AccessData;
  canWrite: boolean;
  creating: boolean;
  onCreating: (open: boolean) => void;
  onOpen: (view: AccessView, id: string) => void;
}) {
  const { t } = useTranslation();
  const navigate = accessRoute.useNavigate();
  const [editing, setEditing] = useState<AccessPolicy | null>(null);
  const policies = data.policies.data?.policies ?? [];
  const apps = data.apps.data?.apps ?? [];
  const directory = directoryOf(data);
  const close = () => { onCreating(false); setEditing(null); };

  const remove = (policy: AccessPolicy) => {
    void navigate({ search: (prev) => ({ ...prev, item: policies.find((item) => item.id !== policy.id)?.id }), replace: true });
    deleteWithUndo<PolicyList>({
      queryKey: accessKeys.policies(accountId),
      hide: (list) => ({ policies: list.policies.filter((item) => item.id !== policy.id) }),
      message: t('ux_deleted', { name: policy.name }),
      commit: () => accessApi.removePolicy(accountId, policy.id),
    });
  };

  return <>
    <RuleSection items={policies} pending={data.policies.isPending} error={data.policies.error} retry={() => void data.policies.refetch()}
      empty={<EmptyState primary icon={ShieldCheckIcon} title={t('zt_noPolicies')} description={t('zt_noPoliciesHint')}
        action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('zt_createPolicy')}</Button>} />}
      meta={(policy) => <span className="truncate">{t('zt_decision_' + policy.decision)} · {t('zt_usedByCount', { count: appsUsingPolicy(policy.id, apps).length || policy.appCount })}</span>}>
      {(policy) => {
        const using = appsUsingPolicy(policy.id, apps);
        const inUse = using.length > 0 || policy.appCount > 0;
        return <Panel key={policy.id} title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{policy.name}</span><DecisionBadge decision={policy.decision} /></span>}
          description={t('zt_decisionHint_' + policy.decision)}
          actions={canWrite && <RowActions actions={[
            { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(policy) },
            { label: inUse ? t('zt_deletePolicyInUse') : t('zt_deletePolicy'), icon: TrashIcon, danger: true, separated: true, disabled: inUse, onSelect: () => remove(policy) },
          ]} />}>
          <div className="grid gap-4 p-4">
            <RuleSetSummary set={policy} directory={directory} />
            <DetailList items={[
              [t('zt_usedBy'), apps.length || !data.apps.isPending
                ? <UsedBy items={using.map((app) => ({ id: app.id, name: app.name, view: 'apps' as const }))} onOpen={onOpen} />
                : <SkeletonBlock className="h-4 w-32" />],
              Boolean(policy.sessionDuration) && [t('zt_policySession'), <span className="font-mono">{policy.sessionDuration}</span>],
              policy.purposeJustificationRequired && [t('zt_purposeJustification'), policy.purposeJustificationPrompt ?? t('zt_yes')],
              policy.approvalRequired && [t('zt_approvalRequired'), t('zt_yes')],
              [t('zt_updated'), <IsoDate value={policy.updatedAt ?? policy.createdAt} />],
            ]} />
            {inUse && canWrite && <p className="text-xs text-kumo-subtle">{t('zt_policyInUseHint')}</p>}
          </div>
        </Panel>;
      }}
    </RuleSection>
    {(creating || editing) && canWrite && <PolicyDialog accountId={accountId} policy={editing ?? undefined} data={data} onClose={close}
      onSaved={(saved) => { close(); void navigate({ search: (prev) => ({ ...prev, item: saved.id }), replace: true }); }} />}
  </>;
}

// =======================================================================================
// Groups
// =======================================================================================

function GroupDialog({ accountId, group, data, onClose, onSaved }: {
  accountId: string;
  group?: AccessGroup;
  data: AccessData;
  onClose: () => void;
  onSaved: (group: AccessGroup) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(group?.name ?? '');
  const [drafts, setDrafts] = useState<RuleDrafts>(() => draftsFromRules(group ?? { include: [{ type: 'email', email: '' }], require: [], exclude: [] }));
  const values = { name, ...rulesFromDrafts(drafts) };
  const initial = useRef<string | null>(null);
  initial.current ??= JSON.stringify(values);
  const save = useMutation({
    mutationFn: async (input: typeof values) => (group ? (await accessApi.updateGroup(accountId, group.id, input)).group : (await accessApi.createGroup(accountId, input)).group),
    onSuccess: async (saved) => {
      notify.success(group ? t('saved') : t('zt_groupCreated'), saved.name);
      onSaved(saved);
      await queryClient.invalidateQueries({ queryKey: accessKeys.groups(accountId) });
    },
  });
  const check = useFormCheck(AccessGroupSchema, values, save.error);
  return <Modal title={group ? t('zt_editGroup', { name: group.name }) : t('zt_createGroup')} onClose={onClose} busy={save.isPending}
    dirty={JSON.stringify(values) !== initial.current} size="xl">
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input as typeof values))}>
      <Input label={t('zt_groupName')} value={name} autoFocus={!group} autoComplete="off" placeholder={t('zt_groupNamePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <p className="-mt-2 text-sm text-kumo-subtle">{t('zt_groupHint')}</p>
      <AccessRulesBuilder value={drafts} onChange={setDrafts} directory={directoryOf(data)} field={check.field} excludeGroupId={group?.id} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={group ? t('save') : t('zt_createGroup')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

export function GroupsView({ accountId, data, canWrite, creating, onCreating, onOpen }: {
  accountId: string;
  data: AccessData;
  canWrite: boolean;
  creating: boolean;
  onCreating: (open: boolean) => void;
  onOpen: (view: AccessView, id: string) => void;
}) {
  const { t } = useTranslation();
  const navigate = accessRoute.useNavigate();
  const [editing, setEditing] = useState<AccessGroup | null>(null);
  const groups = data.groups.data?.groups ?? [];
  const policies = data.policies.data?.policies ?? [];
  const apps = data.apps.data?.apps ?? [];
  const directory = directoryOf(data);
  const close = () => { onCreating(false); setEditing(null); };

  const remove = (group: AccessGroup) => {
    void navigate({ search: (prev) => ({ ...prev, item: groups.find((item) => item.id !== group.id)?.id }), replace: true });
    deleteWithUndo<GroupList>({
      queryKey: accessKeys.groups(accountId),
      hide: (list) => ({ groups: list.groups.filter((item) => item.id !== group.id) }),
      message: t('ux_deleted', { name: group.name }),
      commit: () => accessApi.removeGroup(accountId, group.id),
    });
  };

  return <>
    <RuleSection items={groups} pending={data.groups.isPending} error={data.groups.error} retry={() => void data.groups.refetch()}
      empty={<EmptyState primary icon={UsersThreeIcon} title={t('zt_noGroups')} description={t('zt_noGroupsHint')}
        action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('zt_createGroup')}</Button>} />}
      meta={(group) => <span className="truncate">{t('zt_ruleCount', { count: group.include.length + group.require.length + group.exclude.length })}</span>}
      trailing={(group) => group.isDefault ? <Badge variant="outline">{t('zt_default')}</Badge> : undefined}>
      {(group) => {
        const usage = groupUsage(group.id, policies, groups, apps);
        const items = [
          ...usage.policies.map((policy) => ({ id: policy.id, name: policy.name, view: 'policies' as const })),
          ...usage.groups.map((other) => ({ id: other.id, name: other.name, view: 'groups' as const })),
          ...usage.apps.map((app) => ({ id: app.id, name: app.name, view: 'apps' as const })),
        ];
        const loading = data.policies.isPending || data.apps.isPending;
        const inUse = items.length > 0;
        return <Panel key={group.id} title={group.name} description={t('zt_groupHint')}
          actions={canWrite && <RowActions actions={[
            { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(group) },
            { label: inUse ? t('zt_deleteGroupInUse') : t('zt_deleteGroup'), icon: TrashIcon, danger: true, separated: true, disabled: inUse || loading, onSelect: () => remove(group) },
          ]} />}>
          <div className="grid gap-4 p-4">
            <RuleSetSummary set={group} directory={directory} />
            <DetailList items={[
              [t('zt_usedBy'), loading ? <SkeletonBlock className="h-4 w-32" /> : <UsedBy items={items} onOpen={onOpen} />],
              [t('zt_updated'), <IsoDate value={group.updatedAt ?? group.createdAt} />],
            ]} />
          </div>
        </Panel>;
      }}
    </RuleSection>
    {(creating || editing) && canWrite && <GroupDialog accountId={accountId} group={editing ?? undefined} data={data} onClose={close}
      onSaved={(saved) => { close(); void navigate({ search: (prev) => ({ ...prev, item: saved.id }), replace: true }); }} />}
  </>;
}
