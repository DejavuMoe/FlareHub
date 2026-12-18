import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  BUILTIN_ROLE_IDS, CAPABILITIES, CreateRoleSchema, CreateUserSchema, SCOPE_TYPES,
  ScopeTypeSchema, UpdateUserBindingsSchema, type Capability, type SsoIdentityView, type SsoProvider,
} from '@flarehub/shared';
import {
  CheckCircleIcon, LinkBreakIcon, PencilSimpleIcon, PlusIcon, ProhibitIcon, ShieldCheckIcon, TrashIcon, UsersIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, RowActions, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { ErrorNotice, FormActions, Modal, Select, StatusBadge } from '../components/ui';
import {
  accountsQuery, api, ApiError, authQuery, endpoint, queryClient, zonesQuery, type Binding, type Role, type User,
} from '../lib/api';
import { CAPABILITY_LABEL_KEYS, ROLE_LABEL_KEYS } from '../lib/capabilities';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../lib/undo';
import { usePrincipal } from './auth';
import { DataTable, tableColumns } from '../components/data-table';
import { useSearchState, useSearchText } from '../lib/search-state';
import { sortRows, useUrlSort } from '../lib/table-sort';

const roleKeys = ROLE_LABEL_KEYS;
const capabilityKeys = CAPABILITY_LABEL_KEYS;
const CAPABILITY_GROUPS: Array<{ key: string; items: Capability[] }> = [
  { key: 'read', items: ['asset:read', 'openapi:read'] },
  { key: 'zone', items: ['dns:write', 'cache:purge', 'ssl:write', 'rulesets:write', 'tweaks:write', 'zone:manage'] },
  { key: 'platform', items: ['platform:write', 'bulk:execute', 'openapi:execute_write'] },
  { key: 'admin', items: ['mcp:token_manage', 'approval:decide', 'credential:manage', 'system:admin'] },
];
const usersKey = ['rbac', 'users'];
const rolesKey = ['rbac', 'roles'];

/** `managedBy`: the binding came from single sign-on, which sets it again at the user's next sign-in. */
type DraftBinding = Binding & { draftId: number; managedBy?: SsoProvider };

/** Marks a binding single sign-on keeps in step with the identity provider; the hint is the tooltip. */
function SyncedBadge({ provider }: { provider: SsoProvider }) {
  const { t } = useTranslation();
  const hint = t(`sso_syncedHint_${provider}`);
  return <span title={hint} className="inline-flex">
    <Badge variant="outline">{t('sso_synced')}</Badge>
    <span className="sr-only">{hint}</span>
  </span>;
}

function UserDialog({ roles, user, onClose }: { roles: Role[]; user?: User; onClose: () => void }) {
  const { t } = useTranslation();
  const assignable = roles.filter((role) => role.id !== BUILTIN_ROLE_IDS.OWNER);
  const defaultBinding: Binding = {
    roleId: assignable.find((role) => role.id === BUILTIN_ROLE_IDS.VIEWER)?.id ?? '',
    scopeType: 'global',
    scopeId: null,
  };
  const [bindings, setBindings] = useState<DraftBinding[]>(() =>
    (user?.bindings.length ? user.bindings : [defaultBinding]).map((binding, draftId) => ({ ...binding, draftId })),
  );
  const nextId = useRef(bindings.length);
  const accounts = useQuery({ ...accountsQuery, enabled: bindings.some((binding) => binding.scopeType === 'account') });
  const zones = useQuery({ ...zonesQuery, enabled: bindings.some((binding) => binding.scopeType === 'zone') });
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const save = useMutation({
    mutationFn: async (body: object) => {
      if (user) await api(endpoint('/rbac/users', user.id) + '/bindings', { method: 'PUT', body });
      else await api('/rbac/users', { method: 'POST', body });
    },
    onSuccess: async () => {
      notify.success(t(user ? 'saved' : 'rb_userCreated'));
      onClose();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: usersKey }),
        queryClient.invalidateQueries({ queryKey: rolesKey }),
        queryClient.invalidateQueries({ queryKey: authQuery.queryKey }),
      ]);
    },
  });

  /** Synced accounts / zones for a binding; keeps an existing (e.g. no longer synced) ID selectable. */
  function scopeOptions(scopeType: Binding['scopeType'], current: string | null) {
    const entries = scopeType === 'account'
      ? (accounts.data?.accounts ?? []).map((account) => [account.cfAccountId, account.name] as const)
      : (zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone.accountName ? `${zone.name} · ${zone.accountName}` : zone.name] as const);
    const unique = new Map(entries);
    if (current && !unique.has(current)) unique.set(current, current);
    return [...unique].map(([value, name]) => ({ value, label: name }));
  }

  function change(id: number, values: Partial<Binding>) {
    setBindings((previous) => previous.map((binding) => binding.draftId === id ? { ...binding, ...values } : binding));
  }

  const roleBindings = bindings.map(({ roleId, scopeType, scopeId }) => ({
    roleId, scopeType, scopeId: scopeType === 'global' ? null : scopeId ?? '',
  }));
  // Editing changes only the bindings; adding a user also sends the account details.
  const check = useFormCheck<z.ZodType<object, object>>(user ? UpdateUserBindingsSchema : CreateUserSchema, user ? { bindings: roleBindings } : {
    email, password, displayName: displayName.trim() ? displayName : undefined, bindings: roleBindings,
  }, save.error, { fields: user ? ['bindings'] : ['email', 'password', 'displayName', 'bindings'] });

  return <Modal title={user ? t('editBindingsFor', { name: user.displayName || user.email }) : t('addUser')}
    size="xl" onClose={onClose} busy={save.isPending}>
    <form noValidate onSubmit={check.submit((body) => save.mutate(body))} className="grid gap-4">
      {!user && <>
        <Input type="email" autoComplete="off" label={t('email')} required value={email}
          onChange={(event) => setEmail(event.target.value)} {...check.field('email')} />
        <Input label={t('optionalDisplayName')} maxLength={80} value={displayName}
          onChange={(event) => setDisplayName(event.target.value)} {...check.field('displayName')} />
        <Input label={t('password')} type="password" autoComplete="new-password" required description={t('passwordHint')}
          value={password} onChange={(event) => setPassword(event.target.value)} {...check.field('password')} />
      </>}
      <fieldset className="grid gap-3">
        <legend className="mb-2 text-sm font-semibold">{t('bindings')}</legend>
        {bindings.map(({ draftId, scopeType, scopeId, roleId, managedBy }, index) => (
          <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2 rounded-lg bg-kumo-recessed p-3" key={draftId}>
            {managedBy && <div className="col-span-3 flex items-start gap-2 text-xs text-kumo-subtle">
              <SyncedBadge provider={managedBy} /><span>{t('sso_syncedEditHint')}</span>
            </div>}
            <Select label={t('role')} value={roleId} required placeholder={t('selectRole')} error={check.error(`bindings.${index}.roleId`)}
              onChange={(value) => change(draftId, { roleId: value })}
              options={assignable.map((role) => ({ value: role.id, label: roleKeys[role.id] ? t(roleKeys[role.id]!) : role.name }))} />
            <Select label={t('scope')} value={scopeType}
              onChange={(value) => change(draftId, { scopeType: ScopeTypeSchema.parse(value), scopeId: null })}
              options={SCOPE_TYPES.map((scope) => ({ value: scope, label: t(scope) }))} />
            <Button shape="square" variant="ghost" icon={TrashIcon} aria-label={t('removeBinding')}
              disabled={bindings.length === 1} onClick={() => setBindings((rows) => rows.filter((row) => row.draftId !== draftId))} />
            {scopeType !== 'global' && <div className="col-span-3">
              <Select
                label={t('scopeId')} value={scopeId ?? ''} required placeholder={t('selectResource')}
                error={check.error(`bindings.${index}.scopeId`)}
                onChange={(value) => change(draftId, { scopeId: value })}
                options={scopeOptions(scopeType, scopeId)}
              />
            </div>}
          </div>
        ))}
        <Button className="justify-self-start" icon={PlusIcon} onClick={() => {
          const draftId = nextId.current++;
          setBindings((items) => [...items, { ...defaultBinding, draftId }]);
        }}>{t('addBinding')}</Button>
      </fieldset>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t(user ? 'save' : 'addUser')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RoleDialog({ role, onClose }: { role?: Role; onClose: () => void }) {
  const { t } = useTranslation();
  const [capabilities, setCapabilities] = useState<Capability[]>(role?.capabilities ?? []);
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const save = useMutation({
    mutationFn: async (body: z.output<typeof CreateRoleSchema>) => {
      if (role) await api(endpoint('/rbac/roles', role.id), { method: 'PUT', body });
      else await api('/rbac/roles', { method: 'POST', body });
    },
    onSuccess: async () => {
      notify.success(t(role ? 'saved' : 'rb_roleCreated'));
      onClose();
      await queryClient.invalidateQueries({ queryKey: rolesKey });
    },
  });

  const check = useFormCheck(CreateRoleSchema, {
    name, description: description.trim() ? description : undefined, capabilities,
  }, save.error, { fields: ['name', 'description', 'capabilities'] });
  const capabilitiesError = check.error('capabilities');

  return <Modal title={role ? t('rb_editRole', { name: role.name }) : t('addRole')} size="xl" onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((body) => save.mutate(body))}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('name')} required maxLength={60} value={name} onChange={(event) => setName(event.target.value)}
          {...check.field('name')} />
        <Input label={t('description')} maxLength={240} value={description} onChange={(event) => setDescription(event.target.value)}
          {...check.field('description')} />
      </div>
      <fieldset className="grid gap-3" aria-invalid={capabilitiesError ? true : undefined} tabIndex={capabilitiesError ? -1 : undefined}
        aria-describedby={capabilitiesError ? 'role-capabilities-error' : undefined}>
        <legend className="mb-1 text-sm font-semibold">{t('capabilities')}</legend>
        {capabilitiesError
          ? <p id="role-capabilities-error" role="alert" className="text-xs text-kumo-danger">{capabilitiesError}</p>
          : <p className="text-xs text-kumo-subtle">{t('chooseCapabilities')}</p>}
        {CAPABILITY_GROUPS.map((group) => <div key={group.key} className="grid gap-1.5">
          <span className="fh-section-title">{t('rb_capGroup_' + group.key)}</span>
          <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
            {group.items.map((capability) => <Checkbox key={capability} label={<span className="flex min-w-0 items-baseline gap-2">
              {t(capabilityKeys[capability])}<code className="truncate text-[0.7rem] text-kumo-subtle">{capability}</code>
            </span>} checked={capabilities.includes(capability)}
              onCheckedChange={(checked) => setCapabilities((previous) =>
                CAPABILITIES.filter((item) => item === capability ? Boolean(checked) : previous.includes(item)))} />)}
          </div>
        </div>)}
      </fieldset>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t(role ? 'save' : 'addRole')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

/** Users and roles. The tab (`view`), the user search (`q`) and the order of the users live in the URL. */
export function RbacPage() {
  const { t, i18n } = useTranslation();
  const principal = usePrincipal();
  const [{ view }, update] = useSearchState({ view: 'users' });
  const tab = view === 'roles' ? 'roles' : 'users';
  const setTab = (next: string) => update({ view: next, q: undefined, sort: undefined });
  const [sort, toggleSort] = useUrlSort();
  const [userDialog, setUserDialog] = useState<User | 'new'>();
  const [roleDialog, setRoleDialog] = useState<Role | 'new'>();
  const [search, setSearch] = useSearchText();
  const users = useQuery({
    queryKey: usersKey,
    queryFn: ({ signal }) => api<{ users: User[] }>('/rbac/users', { signal }),
  });
  const roles = useQuery({
    queryKey: rolesKey,
    queryFn: ({ signal }) => api<{ roles: Role[] }>('/rbac/roles', { signal }),
  });
  const accounts = useQuery(accountsQuery);
  const zones = useQuery(zonesQuery);
  const rolesById = new Map(roles.data?.roles.map((role) => [role.id, role]));
  const scopeNames = new Map<string, string>([
    ...(accounts.data?.accounts ?? []).map((account) => [account.cfAccountId, account.name] as const),
    ...(zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone.name] as const),
  ]);
  const changeStatus = useMutation({
    mutationFn: (user: User) => api(endpoint('/rbac/users', user.id) + '/status', {
      method: 'PATCH', body: { status: user.status === 'active' ? 'disabled' : 'active' },
    }),
    onSuccess: async (_, user) => {
      const name = user.displayName || user.email;
      // Disabling takes effect at once (it also ends the user's sessions); Undo turns sign-in back on.
      if (user.status === 'active') notifyWithUndo(t('rb_userDisabledNamed', { name }), () => changeStatus.mutate({ ...user, status: 'disabled' }));
      else notify.success(t('rb_userActivated'), name);
      await queryClient.invalidateQueries({ queryKey: usersKey });
    },
    onError: (error) => notify.error(t('error'), error instanceof ApiError ? error.detail : undefined),
  });
  const deleteRole = (role: Role) => deleteWithUndo<{ roles: Role[] }>({
    queryKey: rolesKey,
    hide: (data) => ({ ...data, roles: data.roles.filter((item) => item.id !== role.id) }),
    commit: () => api(endpoint('/rbac/roles', role.id), { method: 'DELETE' }),
    message: t('ux_deleted', { name: roleName(role.id) }),
    invalidate: [usersKey],
  });
  // The user keeps their account; the next single sign-on with a verified email links again, so Undo is enough.
  const unlinkSso = (user: User, identity: SsoIdentityView) => deleteWithUndo<{ users: User[] }>({
    queryKey: usersKey,
    hide: (data) => ({
      ...data,
      users: data.users.map((item) => item.id !== user.id ? item
        : { ...item, ssoIdentities: item.ssoIdentities?.filter((linked) => linked.id !== identity.id) }),
    }),
    commit: () => api(endpoint('/rbac/users', user.id) + endpoint('/sso', identity.id), { method: 'DELETE' }),
    message: t('sso_unlinked', { name: user.displayName || user.email }),
  });
  function ssoTitle(identity: SsoIdentityView) {
    const used = identity.lastLoginAt
      ? t('sso_lastUsed', { time: new Date(identity.lastLoginAt).toLocaleString(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }) })
      : t('sso_neverUsed');
    return `${t(`sso_linkedTo_${identity.provider}`, { email: identity.email, issuer: identity.issuer })} · ${used}`;
  }
  const busy = changeStatus.isPending;
  const needle = search.trim().toLowerCase();
  const userList = sortRows((users.data?.users ?? []).filter((user) => !needle
    || user.email.toLowerCase().includes(needle) || user.displayName.toLowerCase().includes(needle)), sort, {
    name: (user) => user.displayName || user.email,
    status: (user) => user.status,
    bindings: (user) => user.bindings.length,
  }, i18n.resolvedLanguage);

  function roleName(roleId: string) {
    const key = roleKeys[roleId];
    return key ? t(key) : rolesById.get(roleId)?.name ?? roleId;
  }

  return <>
    <PageHeader title={t('rbac')} description={t('rbacDescription')} />
    <Tabs
      value={tab} onValueChange={setTab} variant="underline"
      tabs={[{ value: 'users', label: t('users') }, { value: 'roles', label: t('roles') }]}
      labels={{ scrollStart: t('scrollTabsLeft'), scrollEnd: t('scrollTabsRight') }}
    />
    {tab === 'users' ? <section className="panel overflow-clip">
      <Toolbar end={<Button size="sm" variant="primary" icon={PlusIcon} disabled={!roles.data} onClick={() => setUserDialog('new')}>{t('addUser')}</Button>}>
        <SearchField value={search} onChange={setSearch} placeholder={t('rb_searchUsers')} />
      </Toolbar>
      {roles.isError && <PanelError error={roles.error} retry={() => void roles.refetch()} />}
      {users.isPending ? <SkeletonRows rows={4} columns={4} /> : users.isError ? <PanelError error={users.error} retry={() => void users.refetch()} />
        : !userList.length ? <EmptyState icon={UsersIcon} title={t(needle ? 'noMatches' : 'emptyUsers')} />
          : <DataTable label={t('users')} minWidth="52rem" sort={sort} onSort={toggleSort}
            columns={tableColumns([t('name'), t('status'), t('bindings'), <span className="sr-only">{t('actions')}</span>], ['30%', '7rem', '', '9rem'], ['name', 'status', 'bindings'])}>
            {userList.map((user) => <Table.Row key={user.id}>
              <Table.Cell>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium" title={user.email}>{user.displayName || user.email}</span>
                  {user.isOwner && <Badge variant="info">{t('owner')}</Badge>}
                  {user.ssoIdentities?.map((identity) => <span key={identity.id} title={ssoTitle(identity)} className="inline-flex">
                    <Badge variant="neutral">{t(`sso_badge_${identity.provider}`)}</Badge>
                    <span className="sr-only">{ssoTitle(identity)}</span>
                  </span>)}
                  {user.id === principal.userId && <Badge variant="neutral">{t('rb_you')}</Badge>}
                </div>
                {user.displayName && <div className="truncate text-xs text-kumo-subtle">{user.email}</div>}
              </Table.Cell>
              <Table.Cell><StatusBadge value={user.status} /></Table.Cell>
              <Table.Cell>
                <div className="flex flex-wrap gap-1">
                  {user.bindings.map((binding, index) => {
                    const scope = binding.scopeId ? scopeNames.get(binding.scopeId) ?? binding.scopeId : null;
                    return <span className="inline-flex items-center gap-1" key={index}>
                      <Badge variant="neutral">
                        <span className="max-w-64 truncate" title={binding.scopeId ?? undefined}>
                          {roleName(binding.roleId)} · {scope ?? t(binding.scopeType)}
                        </span>
                      </Badge>
                      {binding.managedBy && <SyncedBadge provider={binding.managedBy} />}
                    </span>;
                  })}
                  {!user.bindings.length && <span className="text-kumo-subtle">{t('noBindings')}</span>}
                </div>
              </Table.Cell>
              <Table.Cell>
                <div className="flex items-center justify-end gap-1">
                  {!user.isOwner && <Button size="sm" icon={ShieldCheckIcon} disabled={!roles.data || busy} onClick={() => setUserDialog(user)}>{t('rb_access')}</Button>}
                  <RowActions actions={[
                    ...(user.ssoIdentities ?? []).map((identity) => ({
                      label: t(`sso_unlink_${identity.provider}`), icon: LinkBreakIcon, onSelect: () => unlinkSso(user, identity),
                    })),
                    !user.isOwner && user.id !== principal.userId && (user.status === 'active'
                      ? { label: t('disable'), icon: ProhibitIcon, danger: true, separated: true, onSelect: () => changeStatus.mutate(user) }
                      : { label: t('activate'), icon: CheckCircleIcon, separated: true, onSelect: () => changeStatus.mutate(user) }),
                  ]} />
                </div>
              </Table.Cell>
            </Table.Row>)}
          </DataTable>}
    </section> : <section className="panel overflow-clip">
      <Toolbar end={<Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setRoleDialog('new')}>{t('addRole')}</Button>}>
        <span className="text-sm text-kumo-subtle">{t('rb_rolesHint')}</span>
      </Toolbar>
      {roles.isPending ? <SkeletonRows rows={4} columns={3} /> : roles.isError ? <PanelError error={roles.error} retry={() => void roles.refetch()} />
        : <DataTable label={t('roles')} minWidth="52rem" columns={tableColumns([t('role'), t('capabilities'), t('users'), <span className="sr-only">{t('actions')}</span>], ['30%', '', '6rem', '3.5rem'])} empty={roles.data.roles.length ? undefined : t('emptyRoles')}>
          {roles.data.roles.map((role) => <Table.Row key={role.id}>
            <Table.Cell>
              <div className="flex min-w-0 items-center gap-2 font-medium">
                <span className="truncate">{roleName(role.id)}</span>
                <Badge variant="neutral">{t(role.isBuiltin ? 'builtIn' : 'custom')}</Badge>
              </div>
              <div className="mt-1 line-clamp-2 text-xs text-kumo-subtle">{roleKeys[role.id] ? t(roleKeys[role.id] + 'Description') : role.description}</div>
            </Table.Cell>
            <Table.Cell>
              <div className="flex flex-wrap gap-1">
                {role.capabilities.map((capability) => <Badge key={capability} variant="neutral">
                  <span title={capability}>{t(capabilityKeys[capability])}</span>
                </Badge>)}
              </div>
            </Table.Cell>
            <Table.Cell className="tabular-nums text-kumo-strong">{role.userCount}</Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={role.isBuiltin ? [] : [
                { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setRoleDialog(role) },
                { label: t(role.userCount > 0 ? 'roleInUse' : 'delete'), icon: TrashIcon, danger: true, separated: true, disabled: busy || role.userCount > 0,
                  onSelect: () => deleteRole(role) },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    </section>}
    {userDialog && roles.data && <UserDialog
      user={userDialog === 'new' ? undefined : userDialog}
      roles={roles.data.roles} onClose={() => setUserDialog(undefined)}
    />}
    {roleDialog && <RoleDialog role={roleDialog === 'new' ? undefined : roleDialog} onClose={() => setRoleDialog(undefined)} />}
  </>;
}
