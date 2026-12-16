import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  BUILTIN_ROLE_IDS, CAPABILITIES, CreateRoleSchema, CreateUserSchema, SCOPE_TYPES,
  ScopeTypeSchema, UpdateUserBindingsSchema, type Capability,
} from '@flarehub/shared';
import {
  CheckCircleIcon, PencilSimpleIcon, PlusIcon, ProhibitIcon, ShieldCheckIcon, TrashIcon, UsersIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, RowActions, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { Confirm, ErrorNotice, FormActions, Modal, Select, StatusBadge, formText } from '../components/ui';
import {
  accountsQuery, api, ApiError, authQuery, endpoint, queryClient, zonesQuery, type Binding, type Role, type User,
} from '../lib/api';
import { CAPABILITY_LABEL_KEYS } from '../lib/capabilities';
import { notify } from '../lib/toast';
import { usePrincipal } from './auth';
import { DataTable, tableColumns } from '../components/data-table';

const roleKeys: Record<string, string> = {
  [BUILTIN_ROLE_IDS.OWNER]: 'owner',
  [BUILTIN_ROLE_IDS.ADMIN]: 'administrator',
  [BUILTIN_ROLE_IDS.OPERATOR]: 'operator',
  [BUILTIN_ROLE_IDS.VIEWER]: 'viewer',
};
const capabilityKeys = CAPABILITY_LABEL_KEYS;
const CAPABILITY_GROUPS: Array<{ key: string; items: Capability[] }> = [
  { key: 'read', items: ['asset:read', 'openapi:read'] },
  { key: 'zone', items: ['dns:write', 'cache:purge', 'ssl:write', 'rulesets:write', 'tweaks:write', 'zone:manage'] },
  { key: 'platform', items: ['platform:write', 'bulk:execute', 'openapi:execute_write'] },
  { key: 'admin', items: ['mcp:token_manage', 'approval:decide', 'credential:manage', 'system:admin'] },
];
const usersKey = ['rbac', 'users'];
const rolesKey = ['rbac', 'roles'];

type DraftBinding = Binding & { draftId: number };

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
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const payload = {
        bindings: bindings.map(({ roleId, scopeType, scopeId }) => ({
          roleId, scopeType, scopeId: scopeType === 'global' ? null : scopeId?.trim(),
        })),
      };
      if (payload.bindings.some((item) => item.scopeType !== 'global' && !item.scopeId)) {
        throw new ApiError(400);
      }
      if (user) {
        const parsed = UpdateUserBindingsSchema.safeParse(payload);
        if (!parsed.success) throw new ApiError(400);
        await api(endpoint('/rbac/users', user.id) + '/bindings', { method: 'PUT', body: parsed.data });
      } else {
        const parsed = CreateUserSchema.safeParse({
          ...payload,
          email: formText(form, 'email').trim(),
          password: formText(form, 'password'),
          displayName: formText(form, 'displayName').trim() || undefined,
        });
        if (!parsed.success) throw new ApiError(400);
        await api('/rbac/users', { method: 'POST', body: parsed.data });
      }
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

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save.mutate(new FormData(event.currentTarget));
  }

  return <Modal title={user ? t('editBindingsFor', { name: user.displayName || user.email }) : t('addUser')}
    size="xl" onClose={onClose} busy={save.isPending}>
    <form onSubmit={submit} className="grid gap-4">
      {!user && <>
        <Input name="email" type="email" autoComplete="off" label={t('email')} required />
        <Input name="displayName" label={t('optionalDisplayName')} maxLength={80} />
        <Input name="password" label={t('password')} type="password" autoComplete="new-password"
          required minLength={10} description={t('passwordHint')} />
      </>}
      <fieldset className="grid gap-3">
        <legend className="mb-2 text-sm font-semibold">{t('bindings')}</legend>
        {bindings.map(({ draftId, scopeType, scopeId, roleId }) => (
          <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2 rounded-lg bg-kumo-recessed p-3" key={draftId}>
            <Select label={t('role')} value={roleId} required placeholder={t('selectRole')}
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
      <ErrorNotice error={save.error} />
      <FormActions submit={t(user ? 'save' : 'addUser')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RoleDialog({ role, onClose }: { role?: Role; onClose: () => void }) {
  const { t } = useTranslation();
  const [capabilities, setCapabilities] = useState<Capability[]>(role?.capabilities ?? []);
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const parsed = CreateRoleSchema.safeParse({
        name: formText(form, 'name').trim(),
        description: formText(form, 'description').trim() || undefined,
        capabilities,
      });
      if (!parsed.success) throw new ApiError(400);
      if (role) await api(endpoint('/rbac/roles', role.id), { method: 'PUT', body: parsed.data });
      else await api('/rbac/roles', { method: 'POST', body: parsed.data });
    },
    onSuccess: async () => {
      notify.success(t(role ? 'saved' : 'rb_roleCreated'));
      onClose();
      await queryClient.invalidateQueries({ queryKey: rolesKey });
    },
  });

  return <Modal title={role ? t('rb_editRole', { name: role.name }) : t('addRole')} size="xl" onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      save.mutate(new FormData(event.currentTarget));
    }}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input name="name" label={t('name')} required minLength={2} maxLength={60} defaultValue={role?.name} />
        <Input name="description" label={t('description')} maxLength={240} defaultValue={role?.description} />
      </div>
      <fieldset className="grid gap-3">
        <legend className="mb-1 text-sm font-semibold">{t('capabilities')}</legend>
        <p className="text-xs text-kumo-subtle">{t('chooseCapabilities')}</p>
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
      <ErrorNotice error={save.error} />
      <FormActions submit={t(role ? 'save' : 'addRole')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

export function RbacPage() {
  const { t } = useTranslation();
  const principal = usePrincipal();
  const [tab, setTab] = useState('users');
  const [userDialog, setUserDialog] = useState<User | 'new'>();
  const [roleDialog, setRoleDialog] = useState<Role | 'new'>();
  const [confirm, setConfirm] = useState<{ kind: 'disable'; user: User } | { kind: 'delete'; role: Role }>();
  const [search, setSearch] = useState('');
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
      setConfirm(undefined);
      notify.success(t(user.status === 'active' ? 'rb_userDisabled' : 'rb_userActivated'), user.displayName || user.email);
      await queryClient.invalidateQueries({ queryKey: usersKey });
    },
    onError: (error, user) => { if (user.status !== 'active') notify.error(t('error'), error instanceof ApiError ? error.detail : undefined); },
  });
  const deleteRole = useMutation({
    mutationFn: (role: Role) => api(endpoint('/rbac/roles', role.id), { method: 'DELETE' }),
    onSuccess: async (_, role) => {
      setConfirm(undefined);
      notify.success(t('rb_roleDeleted'), role.name);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: rolesKey }),
        queryClient.invalidateQueries({ queryKey: usersKey }),
      ]);
    },
  });
  const busy = changeStatus.isPending || deleteRole.isPending;
  const needle = search.trim().toLowerCase();
  const userList = (users.data?.users ?? []).filter((user) => !needle
    || user.email.toLowerCase().includes(needle) || user.displayName.toLowerCase().includes(needle));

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
    {tab === 'users' ? <section className="panel overflow-hidden">
      <Toolbar end={<Button size="sm" variant="primary" icon={PlusIcon} disabled={!roles.data} onClick={() => setUserDialog('new')}>{t('addUser')}</Button>}>
        <SearchField value={search} onChange={setSearch} placeholder={t('rb_searchUsers')} />
      </Toolbar>
      {roles.isError && <PanelError error={roles.error} retry={() => void roles.refetch()} />}
      {users.isPending ? <SkeletonRows rows={4} columns={4} /> : users.isError ? <PanelError error={users.error} retry={() => void users.refetch()} />
        : !userList.length ? <EmptyState icon={UsersIcon} title={t(needle ? 'noMatches' : 'emptyUsers')} />
          : <DataTable label={t('users')} minWidth="52rem" columns={tableColumns([t('name'), t('status'), t('bindings'), <span className="sr-only">{t('actions')}</span>], ['30%', '7rem', '', '9rem'])}>
            {userList.map((user) => <Table.Row key={user.id}>
              <Table.Cell>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium" title={user.email}>{user.displayName || user.email}</span>
                  {user.isOwner && <Badge variant="info">{t('owner')}</Badge>}
                  {user.id === principal.userId && <Badge variant="neutral">{t('rb_you')}</Badge>}
                </div>
                {user.displayName && <div className="truncate text-xs text-kumo-subtle">{user.email}</div>}
              </Table.Cell>
              <Table.Cell><StatusBadge value={user.status} /></Table.Cell>
              <Table.Cell>
                <div className="flex flex-wrap gap-1">
                  {user.bindings.map((binding, index) => {
                    const scope = binding.scopeId ? scopeNames.get(binding.scopeId) ?? binding.scopeId : null;
                    return <Badge variant="neutral" key={index}>
                      <span className="max-w-64 truncate" title={binding.scopeId ?? undefined}>
                        {roleName(binding.roleId)} · {scope ?? t(binding.scopeType)}
                      </span>
                    </Badge>;
                  })}
                  {!user.bindings.length && <span className="text-kumo-subtle">{t('noBindings')}</span>}
                </div>
              </Table.Cell>
              <Table.Cell>
                {!user.isOwner && <div className="flex items-center justify-end gap-1">
                  <Button size="sm" icon={ShieldCheckIcon} disabled={!roles.data || busy} onClick={() => setUserDialog(user)}>{t('rb_access')}</Button>
                  <RowActions actions={[user.id !== principal.userId && (user.status === 'active'
                    ? { label: t('disable'), icon: ProhibitIcon, danger: true, onSelect: () => { changeStatus.reset(); setConfirm({ kind: 'disable', user }); } }
                    : { label: t('activate'), icon: CheckCircleIcon, onSelect: () => changeStatus.mutate(user) })]} />
                </div>}
              </Table.Cell>
            </Table.Row>)}
          </DataTable>}
    </section> : <section className="panel overflow-hidden">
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
                  onSelect: () => { deleteRole.reset(); setConfirm({ kind: 'delete', role }); } },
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
    {confirm && <Confirm
      title={t(confirm.kind === 'disable' ? 'disableUser' : 'deleteRole')}
      description={confirm.kind === 'disable'
        ? t('disableUserPrompt', { name: confirm.user.displayName || confirm.user.email })
        : t('deleteRolePrompt', { name: roleName(confirm.role.id) })}
      action={t(confirm.kind === 'disable' ? 'disable' : 'delete')}
      onClose={() => { changeStatus.reset(); deleteRole.reset(); setConfirm(undefined); }}
      onConfirm={() => confirm.kind === 'disable' ? changeStatus.mutate(confirm.user) : deleteRole.mutate(confirm.role)}
      busy={busy} error={confirm.kind === 'disable' ? changeStatus.error : deleteRole.error}
    />}
  </>;
}
