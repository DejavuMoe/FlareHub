import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { LockSimpleIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UserListIcon, XIcon } from '@phosphor-icons/react';
import {
  InviteMemberSchema,
  type AccountMember, type MemberAccessKind, type MemberOptions, type MemberPolicy, type MemberPolicyAccess, type MemberPolicyScope,
  type PermissionGroup,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SplitView } from '../components/layout';
import { AccountPage } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal } from '../components/ui';
import { Panel, Segmented } from '../components/workbench-ui';
import { accountsQuery, queryClient } from '../lib/api';
import { memberKeys, membersApi, type AccountMembersOverview } from '../lib/api-members';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/members');
/** A member gets into the Cloudflare account directly, so changing who is one is credential administration (see routes/members.ts). */
const WRITE = 'credential:manage' as const;

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: memberKeys.list(accountId), exact: true });
const useOptions = (accountId: string) => useQuery({
  queryKey: memberKeys.options(accountId), queryFn: ({ signal }) => membersApi.options(accountId, signal), staleTime: 5 * 60_000,
});

/** The person, as the list and the dialogs name them: their name when Cloudflare has one, the email otherwise. */
const displayName = (member: AccountMember) => member.name ?? member.email;

// =======================================================================================
// What a member may do
// =======================================================================================

function ScopeChips({ policy }: { policy: MemberPolicy }) {
  const { t } = useTranslation();
  return <span className="flex flex-wrap gap-1">
    {policy.resourceGroups.map((group) => group.account
      ? <Badge key={group.id} variant="outline">{t('mem_scope_account')}</Badge>
      : group.zones.length
        ? group.zones.map((zone) => <code key={group.id + zone.id} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{zone.name ?? zone.id}</code>)
        : <span key={group.id} className="text-sm text-kumo-subtle">{t('mem_scopeOther', { name: group.name })}</span>)}
  </span>;
}

function PolicyView({ policy, index }: { policy: MemberPolicy; index: number }) {
  const { t } = useTranslation();
  return <div className="grid gap-2 rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
    <div className="flex items-center gap-2 text-sm font-medium">
      {t('mem_policy', { n: index + 1 })}
      <Badge variant={policy.access === 'deny' ? 'error' : 'success'}>{t('mem_access_' + policy.access)}</Badge>
    </div>
    <DetailList items={[
      [t('mem_permissionGroups'), policy.permissionGroups.map((group) => group.name).join(' · ') || '—'],
      [t('mem_scope'), <ScopeChips policy={policy} />],
    ]} />
  </div>;
}

function AccessView({ accountId, member }: { accountId: string; member: AccountMember }) {
  const { t } = useTranslation();
  const options = useOptions(accountId);
  if (member.kind === 'policies') {
    return <div className="grid gap-2">{member.policies.map((policy, index) => <PolicyView key={policy.id ?? index} policy={policy} index={index} />)}</div>;
  }
  if (!member.roles.length) return <p className="m-0 text-sm text-kumo-subtle">{t('mem_rolesNone')}</p>;
  return <ul className="m-0 grid list-none gap-2 p-0">
    {member.roles.map((role) => {
      const description = options.data?.roles.find((candidate) => candidate.id === role.id)?.description;
      return <li key={role.id} className="grid gap-0.5">
        <span className="text-sm font-medium">{role.name}</span>
        {description && <span className="text-sm text-kumo-subtle">{description}</span>}
      </li>;
    })}
  </ul>;
}

/** "DNS, Analytics" or "Policy · 2 zones", for the list. */
function accessSummary(member: AccountMember, t: TFunction): string {
  if (member.kind === 'roles') return member.roles.map((role) => role.name).join(', ') || t('mem_rolesNone');
  const zones = new Set(member.policies.flatMap((policy) => policy.resourceGroups.flatMap((group) => group.zones.map((zone) => zone.name ?? zone.id))));
  const groups = member.policies.flatMap((policy) => policy.permissionGroups.map((group) => group.name));
  return `${groups.join(', ')}${zones.size ? ' · ' + [...zones].join(', ') : ''}`;
}

// =======================================================================================
// Invite, or change a member's access
// =======================================================================================

interface PolicyDraft {
  access: MemberPolicyAccess;
  permissionGroupIds: string[];
  scope: MemberPolicyScope;
  zoneIds: string[];
}

const emptyPolicy = (): PolicyDraft => ({ access: 'allow', permissionGroupIds: [], scope: 'zones', zoneIds: [] });

function draftOf(policy: MemberPolicy): PolicyDraft {
  const account = policy.resourceGroups.some((group) => group.account);
  return {
    access: policy.access,
    permissionGroupIds: policy.permissionGroups.map((group) => group.id),
    scope: account ? 'account' : 'zones',
    zoneIds: account ? [] : [...new Set(policy.resourceGroups.flatMap((group) => group.zones.map((zone) => zone.id)))],
  };
}

/** A group of checkboxes that shows its problem like a field does. */
function CheckGroup({ label, error, children, columns = true }: { label: string; error?: string; children: ReactNode; columns?: boolean }) {
  return <div className="grid gap-1.5">
    <div role="group" tabIndex={-1} aria-label={label} aria-invalid={error ? true : undefined}
      className={'grid max-h-64 gap-2 overflow-y-auto rounded-lg border p-3 outline-none ' + (columns ? 'sm:grid-cols-2 ' : '') + (error ? 'border-kumo-danger' : 'border-kumo-hairline')}>
      {children}
    </div>
    {error && <p role="alert" className="m-0 text-xs text-kumo-danger">{error}</p>}
  </div>;
}

function PolicyEditor({ index, draft, options, error, onChange, onRemove }: {
  index: number;
  draft: PolicyDraft;
  options: MemberOptions;
  error: (path: string) => string | undefined;
  onChange: (draft: PolicyDraft) => void;
  onRemove?: () => void;
}) {
  const { t } = useTranslation();
  const path = `policies.${index}`;
  // Limited to zones, only permission groups that can apply to a domain make sense.
  const groups = options.permissionGroups.filter((group) => draft.scope === 'account' || group.zoneLevel);
  const categories = [...new Set(groups.map((group) => group.category ?? ''))];
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((item) => item !== id));
  const setScope = (scope: MemberPolicyScope) => {
    const visible = new Set(options.permissionGroups.filter((group) => scope === 'account' || group.zoneLevel).map((group) => group.id));
    onChange({ ...draft, scope, permissionGroupIds: draft.permissionGroupIds.filter((id) => visible.has(id)) });
  };
  const groupLabel = (group: PermissionGroup) => <span className="grid min-w-0">
    <span className="truncate">{group.name}</span>
    {group.description && <span className="text-xs text-kumo-subtle">{group.description}</span>}
  </span>;

  return <fieldset className="grid gap-3 rounded-lg px-3 py-3 ring ring-kumo-hairline">
    <legend className="sr-only">{t('mem_policy', { n: index + 1 })}</legend>
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm font-medium" aria-hidden>{t('mem_policy', { n: index + 1 })}</span>
      <div className="flex items-center gap-2">
        <Segmented label={t('mem_policyAccess')} value={draft.access} onChange={(access) => onChange({ ...draft, access })}
          options={[{ value: 'allow', label: t('mem_access_allow') }, { value: 'deny', label: t('mem_access_deny') }]} />
        {onRemove && <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('mem_removePolicy')} onClick={onRemove} />}
      </div>
    </div>
    {draft.access === 'deny' && <p className="-mt-1 text-sm text-kumo-subtle">{t('mem_denyHint')}</p>}

    <div className="grid gap-1.5">
      <span className="text-sm font-medium" aria-hidden>{t('mem_scope')}</span>
      <Segmented label={t('mem_scope')} size="base" fullWidth value={draft.scope} onChange={setScope}
        options={[{ value: 'zones', label: t('mem_scope_zones') }, { value: 'account', label: t('mem_scope_account') }]} />
    </div>
    {draft.scope === 'zones' && (options.zones.length
      ? <CheckGroup label={t('mem_scope_zones')} error={error(`${path}.zoneIds`)}>
        {options.zones.map((zone) => <Checkbox key={zone.id} label={<span className="truncate font-mono text-sm">{zone.name}</span>}
          checked={draft.zoneIds.includes(zone.id)} onCheckedChange={(on) => onChange({ ...draft, zoneIds: toggle(draft.zoneIds, zone.id, Boolean(on)) })} />)}
      </CheckGroup>
      : <Banner variant="alert" size="sm" description={t('mem_zonesNone')} />)}

    <div className="grid gap-1.5">
      <span className="text-sm font-medium" aria-hidden>{t('mem_permissionGroups')}</span>
      {draft.scope === 'zones' && <p className="m-0 text-xs text-kumo-subtle">{t('mem_zoneLevelOnly')}</p>}
      <CheckGroup label={t('mem_permissionGroups')} error={error(`${path}.permissionGroupIds`)} columns={false}>
        {categories.map((category) => <div key={category} className="grid gap-2">
          {categories.length > 1 && category && <span className="text-xs font-medium tracking-wide text-kumo-subtle uppercase">
            {t('mem_category_' + category, { defaultValue: category })}
          </span>}
          {groups.filter((group) => (group.category ?? '') === category).map((group) => <Checkbox key={group.id} label={groupLabel(group)}
            checked={draft.permissionGroupIds.includes(group.id)}
            onCheckedChange={(on) => onChange({ ...draft, permissionGroupIds: toggle(draft.permissionGroupIds, group.id, Boolean(on)) })} />)}
        </div>)}
      </CheckGroup>
    </div>
  </fieldset>;
}

function AccessDialog({ accountId, accountName, member, selfKnown, onClose, onInvited }: {
  accountId: string;
  accountName: string;
  /** Change this member's access; invite someone new when absent. */
  member?: AccountMember;
  selfKnown: boolean;
  onClose: () => void;
  onInvited: (member: AccountMember) => void;
}) {
  const { t } = useTranslation();
  const options = useOptions(accountId);
  const [email, setEmail] = useState('');
  const [kind, setKind] = useState<MemberAccessKind>(member?.kind ?? 'roles');
  const [roles, setRoles] = useState<string[]>(member?.kind === 'roles' ? member.roles.map((role) => role.id) : []);
  const [policies, setPolicies] = useState<PolicyDraft[]>(member?.kind === 'policies' && member.policies.length ? member.policies.map(draftOf) : [emptyPolicy()]);
  const access = {
    kind,
    roles: kind === 'roles' ? roles : [],
    policies: kind === 'policies' ? policies.map((policy) => ({ ...policy, zoneIds: policy.scope === 'zones' ? policy.zoneIds : [] })) : [],
  };
  const listKey = memberKeys.list(accountId);

  const save = useMutation({
    mutationFn: async () => (member
      ? (await membersApi.update(accountId, member.id, access)).member
      : (await membersApi.invite(accountId, { email, ...access })).member),
    // A change shows at once (names from the options), and is put back if Cloudflare refuses it.
    onMutate: async () => {
      if (!member || !options.data) return undefined;
      await queryClient.cancelQueries({ queryKey: listKey, exact: true });
      const previous = queryClient.getQueryData<AccountMembersOverview>(listKey);
      const data = options.data;
      const zoneName = (id: string) => data.zones.find((zone) => zone.id === id)?.name ?? null;
      const next: AccountMember = {
        ...member, kind,
        roles: access.roles.map((id) => ({ id, name: data.roles.find((role) => role.id === id)?.name ?? id })),
        policies: access.policies.map((policy) => ({
          id: null, access: policy.access,
          permissionGroups: policy.permissionGroupIds.map((id) => ({ id, name: data.permissionGroups.find((group) => group.id === id)?.name ?? id })),
          resourceGroups: [{ id: 'pending', name: '', account: policy.scope === 'account', zones: policy.zoneIds.map((id) => ({ id, name: zoneName(id) })) }],
        })),
      };
      if (previous) queryClient.setQueryData<AccountMembersOverview>(listKey, { ...previous, members: previous.members.map((item) => (item.id === member.id ? next : item)) });
      onClose();
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (!context?.previous) return;
      queryClient.setQueryData(listKey, context.previous);
      notify.error(t('mem_saveFailed', { email: member?.email }), error instanceof Error ? error.message : undefined);
    },
    onSuccess: (saved) => {
      const previous = queryClient.getQueryData<AccountMembersOverview>(listKey);
      if (previous) {
        const members = member ? previous.members.map((item) => (item.id === saved.id ? saved : item)) : [...previous.members, saved];
        queryClient.setQueryData<AccountMembersOverview>(listKey, { ...previous, members });
      }
      if (member) notify.success(t('saved'), saved.email);
      else {
        notify.success(t('mem_invited'), saved.email);
        onInvited(saved);
      }
    },
    onSettled: () => refresh(accountId),
  });
  // One schema checks both forms: an existing member's email is valid, and only its access is sent.
  const check = useFormCheck(InviteMemberSchema, { email: member?.email ?? email, ...access }, save.error);
  const dirty = member
    ? JSON.stringify(access) !== JSON.stringify({ kind: member.kind, roles: member.kind === 'roles' ? member.roles.map((role) => role.id) : [],
      policies: member.kind === 'policies' ? member.policies.map(draftOf) : [] })
    : Boolean(email.trim() || roles.length);
  const permissionGroups = options.data?.permissionGroups ?? [];

  return <Modal title={member ? t('mem_editTitle', { email: member.email }) : t('mem_inviteTitle', { account: accountName })}
    description={member ? undefined : t('mem_inviteHint')} onClose={onClose} busy={save.isPending} dirty={dirty} size="xl">
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => save.mutate())}>
      {!member && <Input label={t('mem_email')} type="email" value={email} autoFocus autoComplete="off" placeholder={t('mem_emailPlaceholder')}
        onChange={(event) => setEmail(event.target.value)} {...check.field('email')} />}
      {member && !selfKnown && <Banner variant="alert" size="sm" description={t('mem_selfUnknownWarn')} />}

      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('mem_access')}</span>
        <Segmented label={t('mem_access')} size="base" fullWidth value={kind} onChange={setKind}
          options={[{ value: 'roles', label: t('mem_kind_roles') }, { value: 'policies', label: t('mem_kind_policies') }]} />
        <p className="m-0 text-sm text-kumo-subtle">{t('mem_kindHint_' + kind)}</p>
      </div>

      {options.isPending ? <SkeletonBlock className="h-48 rounded-lg" />
        : options.isError ? <ErrorNotice error={options.error} retry={() => void options.refetch()} />
          : kind === 'roles'
            ? <CheckGroup label={t('mem_roles')} error={check.error('roles')}>
              {options.data.roles.map((role) => <Checkbox key={role.id} checked={roles.includes(role.id)}
                label={<span className="grid min-w-0"><span>{role.name}</span><span className="text-xs text-kumo-subtle">{role.description}</span></span>}
                onCheckedChange={(on) => setRoles((current) => (on ? [...current, role.id] : current.filter((id) => id !== role.id)))} />)}
            </CheckGroup>
            : !permissionGroups.length
              ? <Banner variant="alert" size="sm" description={t('mem_permissionGroupsNone')} />
              : <div className="grid gap-3">
                {policies.map((draft, index) => <PolicyEditor key={index} index={index} draft={draft} options={options.data} error={check.error}
                  onChange={(next) => setPolicies((current) => current.map((item, at) => (at === index ? next : item)))}
                  onRemove={policies.length > 1 ? () => setPolicies((current) => current.filter((_, at) => at !== index)) : undefined} />)}
                <div><Button size="sm" icon={PlusIcon} onClick={() => setPolicies((current) => [...current, emptyPolicy()])}>{t('mem_addPolicy')}</Button></div>
              </div>}

      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={member ? t('save') : t('mem_inviteSubmit')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// One member
// =======================================================================================

function MemberDetail({ accountId, member, canWrite, onEdit, onRemove }: {
  accountId: string;
  member: AccountMember;
  canWrite: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const pending = member.status === 'pending';
  const editable = canWrite && !member.self;
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{displayName(member)}</span>
      <Badge variant={pending ? 'warning' : 'neutral'}>{t('mem_status_' + member.status)}</Badge>
      {member.self && <Badge variant="info">{t('mem_self')}</Badge>}</span>}
      description={member.name ? member.email : undefined}
      actions={editable && <RowActions actions={[
        { label: t('mem_edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: pending ? t('mem_withdraw') : t('mem_remove'), icon: TrashIcon, danger: true, separated: true, onSelect: onRemove },
      ]} />}>
      <div className="grid gap-3 p-4">
        {member.self && <p className="m-0 flex items-start gap-1.5 rounded-lg bg-kumo-tint px-3 py-2.5 text-sm">
          <LockSimpleIcon size={15} className="mt-0.5 shrink-0 text-kumo-subtle" aria-hidden />{t('mem_selfHint')}
        </p>}
        {pending && <p className="m-0 text-sm text-kumo-subtle">{t('mem_pendingHint')}</p>}
        <DetailList items={[
          !pending && member.twoFactor !== null && [t('mem_twoFactor'), member.twoFactor
            ? t('mem_twoFactorOn')
            : <span className="grid"><span className="text-kumo-warning">{t('mem_twoFactorOff')}</span><span className="text-xs text-kumo-subtle">{t('mem_twoFactorOffHint')}</span></span>],
          [t('mem_access'), t('mem_kind_' + member.kind)],
        ]} />
      </div>
    </Panel>
    <Panel title={member.kind === 'roles' ? t('mem_roles') : t('mem_kind_policies')} description={t('mem_kindHint_' + member.kind)}
      actions={editable && <Button size="sm" icon={PencilSimpleIcon} onClick={onEdit}>{t('mem_edit')}</Button>}>
      <div className="p-4"><AccessView accountId={accountId} member={member} /></div>
    </Panel>
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

type Dialog = { kind: 'invite' } | { kind: 'edit'; member: AccountMember };

function MembersConsole({ accountId, inviting, onInviting }: { accountId: string; inviting: boolean; onInviting: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const accounts = useQuery(accountsQuery);
  const accountName = accounts.data?.accounts.find((account) => account.cfAccountId === accountId)?.name ?? accountId;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const list = useQuery({ queryKey: memberKeys.list(accountId), queryFn: ({ signal }) => membersApi.list(accountId, signal) });
  const members = list.data?.members ?? [];
  const selected = members.find((member) => member.id === search.item) ?? members[0];
  const select = (memberId: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: memberId }) });
  const open = inviting ? { kind: 'invite' as const } : dialog;
  const close = () => { onInviting(false); setDialog(null); };
  const pending = members.filter((member) => member.status === 'pending').length;

  const remove = (member: AccountMember) => {
    select(members.find((candidate) => candidate.id !== member.id)?.id);
    deleteWithUndo<AccountMembersOverview>({
      queryKey: memberKeys.list(accountId),
      hide: (data) => ({ ...data, members: data.members.filter((item) => item.id !== member.id) }),
      message: t(member.status === 'pending' ? 'mem_withdrawn' : 'mem_removed', { email: member.email }),
      commit: () => membersApi.remove(accountId, member.id),
    });
  };

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-48 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;

  const inviteButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onInviting(true)}>{t('mem_invite')}</Button>;
  return <>
    {!members.length
      ? <div className="panel"><EmptyState primary icon={UserListIcon} title={t('mem_none')} description={t('mem_noneHint')} action={inviteButton} /></div>
      : <SplitView listWidth="20rem" list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {members.map((member) => <ListItem key={member.id} selected={member.id === selected?.id} onSelect={() => select(member.id)}
            title={displayName(member)}
            meta={<span className="truncate">{member.name ? member.email + ' · ' : ''}{accessSummary(member, t)}</span>}
            trailing={member.self || member.status === 'pending' ? <>
              {member.self && <Badge variant="info">{t('mem_self')}</Badge>}
              {member.status === 'pending' && <Badge variant="warning">{t('mem_status_pending')}</Badge>}
            </> : undefined} />)}
        </div>
        <div className="grid gap-1 border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle">
          <span className="tabular-nums">{t('mem_count', { count: members.length })}{pending > 0 && ' · ' + t('mem_pendingCount', { count: pending })}</span>
          {!list.data.selfKnown && <span>{t('mem_selfUnknown')}</span>}
        </div>
      </div>}>
        {selected && <MemberDetail key={selected.id} accountId={accountId} member={selected} canWrite={canWrite}
          onEdit={() => setDialog({ kind: 'edit', member: selected })} onRemove={() => remove(selected)} />}
      </SplitView>}
    {open && canWrite && <AccessDialog key={open.kind === 'edit' ? open.member.id : 'invite'} accountId={accountId} accountName={accountName}
      member={open.kind === 'edit' ? open.member : undefined} selfKnown={list.data.selfKnown} onClose={close}
      onInvited={(member) => { close(); select(member.id); }} />}
  </>;
}

export function MembersPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [inviting, setInviting] = useState(false);
  return <AccountPage title={t('nav_members')} description={t('mem_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setInviting(true)}>{t('mem_invite')}</Button>}>
    {(accountId) => <MembersConsole accountId={accountId} inviting={inviting} onInviting={setInviting} />}
  </AccountPage>;
}
