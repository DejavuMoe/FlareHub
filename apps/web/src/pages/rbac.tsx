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
import { PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Confirm, DataTable, ErrorNotice, FormActions, Loading, Modal, PageHeading, Select, StatusBadge, formText,
} from '../components/ui';
import {
  accountsQuery, api, ApiError, authQuery, endpoint, queryClient, zonesQuery, type Binding, type Role, type User,
} from '../lib/api';
import { usePrincipal } from './auth';

const roleKeys: Record<string, string> = {
  [BUILTIN_ROLE_IDS.OWNER]: 'owner',
  [BUILTIN_ROLE_IDS.ADMIN]: 'administrator',
  [BUILTIN_ROLE_IDS.OPERATOR]: 'operator',
  [BUILTIN_ROLE_IDS.VIEWER]: 'viewer',
};
const capabilityKeys: Record<Capability, string> = {
  'asset:read': 'capAsset', 'dns:write': 'capDns', 'cache:purge': 'capCache',
  'ssl:write': 'capSsl', 'rulesets:write': 'capRules', 'tweaks:write': 'capTweaks',
  'bulk:execute': 'capBulk', 'openapi:read': 'capOpenapi', 'openapi:execute_write': 'capOpenapiWrite',
  'mcp:token_manage': 'capMcp', 'approval:decide': 'capApproval',
  'credential:manage': 'capCredentials', 'system:admin': 'capSystem',
  'zone:manage': 'capZoneManage', 'platform:write': 'capPlatform',
};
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
    wide onClose={onClose} busy={save.isPending}>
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
          <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2 rounded-lg border border-kumo-line p-3" key={draftId}>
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

function RoleDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [capabilities, setCapabilities] = useState<Capability[]>([]);
  const create = useMutation({
    mutationFn: async (form: FormData) => {
      const parsed = CreateRoleSchema.safeParse({
        name: formText(form, 'name').trim(),
        description: formText(form, 'description').trim() || undefined,
        capabilities,
      });
      if (!parsed.success) throw new ApiError(400);
      await api('/rbac/roles', { method: 'POST', body: parsed.data });
    },
    onSuccess: async () => {
      onClose();
      await queryClient.invalidateQueries({ queryKey: rolesKey });
    },
  });

  return <Modal title={t('addRole')} wide onClose={onClose} busy={create.isPending}>
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      create.mutate(new FormData(event.currentTarget));
    }}>
      <Input name="name" label={t('name')} required minLength={2} maxLength={60} />
      <Input name="description" label={t('description')} maxLength={240} />
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="mb-2 text-sm font-semibold">{t('capabilities')}</legend>
        <p className="text-xs text-kumo-subtle sm:col-span-2">{t('chooseCapabilities')}</p>
        {CAPABILITIES.map((capability) => (
          <div key={capability} className="rounded-lg border border-kumo-hairline p-2 transition-colors hover:bg-kumo-tint">
            <Checkbox label={t(capabilityKeys[capability])} checked={capabilities.includes(capability)}
              onCheckedChange={(checked) => setCapabilities((previous) =>
                CAPABILITIES.filter((item) => item === capability ? Boolean(checked) : previous.includes(item)))} />
          </div>
        ))}
      </fieldset>
      <ErrorNotice error={create.error} />
      <FormActions submit={t('addRole')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

export function RbacPage() {
  const { t } = useTranslation();
  const principal = usePrincipal();
  const [tab, setTab] = useState('users');
  const [userDialog, setUserDialog] = useState<User | 'new'>();
  const [roleDialog, setRoleDialog] = useState(false);
  const [confirm, setConfirm] = useState<{ kind: 'disable'; user: User } | { kind: 'delete'; role: Role }>();
  const users = useQuery({
    queryKey: usersKey,
    queryFn: ({ signal }) => api<{ users: User[] }>('/rbac/users', { signal }),
  });
  const roles = useQuery({
    queryKey: rolesKey,
    queryFn: ({ signal }) => api<{ roles: Role[] }>('/rbac/roles', { signal }),
  });
  const rolesById = new Map(roles.data?.roles.map((role) => [role.id, role]));
  const changeStatus = useMutation({
    mutationFn: (user: User) => api(endpoint('/rbac/users', user.id) + '/status', {
      method: 'PATCH', body: { status: user.status === 'active' ? 'disabled' : 'active' },
    }),
    onSuccess: async () => {
      setConfirm(undefined);
      await queryClient.invalidateQueries({ queryKey: usersKey });
    },
  });
  const deleteRole = useMutation({
    mutationFn: (role: Role) => api(endpoint('/rbac/roles', role.id), { method: 'DELETE' }),
    onSuccess: async () => {
      setConfirm(undefined);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: rolesKey }),
        queryClient.invalidateQueries({ queryKey: usersKey }),
      ]);
    },
  });
  const current = tab === 'users' ? users : roles;
  const busy = changeStatus.isPending || deleteRole.isPending;

  function roleName(roleId: string) {
    const key = roleKeys[roleId];
    return key ? t(key) : rolesById.get(roleId)?.name ?? roleId;
  }

  return <>
    <PageHeading title={t('rbac')} description={t('rbacDescription')} actions={tab === 'users' ? (
      <Button variant="primary" icon={PlusIcon} disabled={!roles.data} onClick={() => setUserDialog('new')}>{t('addUser')}</Button>
    ) : (
      <Button variant="primary" icon={PlusIcon} onClick={() => setRoleDialog(true)}>{t('addRole')}</Button>
    )} />
    <Tabs
      value={tab} onValueChange={setTab} variant="underline"
      tabs={[{ value: 'users', label: t('users') }, { value: 'roles', label: t('roles') }]}
      labels={{ scrollStart: t('scrollTabsLeft'), scrollEnd: t('scrollTabsRight') }}
    />
    {!confirm && <ErrorNotice error={changeStatus.error ?? deleteRole.error} />}
    {tab === 'users' && roles.isError && <ErrorNotice error={roles.error} retry={() => void roles.refetch()} />}
    <section className="panel overflow-hidden">
      {current.isPending ? <Loading /> : current.isError ? <div className="p-4">
        <ErrorNotice error={current.error} retry={() => void current.refetch()} />
      </div> : tab === 'users' ? <DataTable
        title={t('users')}
        headers={[t('name'), t('status'), t('bindings'), t('actions')]}
        empty={users.data?.users.length ? undefined : t('emptyUsers')}
      >
        {users.data?.users.map((user) => <Table.Row key={user.id}>
          <Table.Cell>
            <div className="font-medium">{user.displayName || user.email}</div>
            {user.displayName && <div className="text-xs text-kumo-subtle">{user.email}</div>}
          </Table.Cell>
          <Table.Cell><StatusBadge value={user.status} /></Table.Cell>
          <Table.Cell>
            <div className="flex flex-wrap gap-1">
              {user.bindings.map((binding, index) => <Badge variant="neutral" key={index}>
                {roleName(binding.roleId)} · {t(binding.scopeType)}{binding.scopeId ? ' / ' + binding.scopeId : ''}
              </Badge>)}
              {!user.bindings.length && <span className="text-kumo-subtle">{t('noBindings')}</span>}
            </div>
          </Table.Cell>
          <Table.Cell>
            {!user.isOwner && <div className="flex justify-end gap-2">
              <Button size="sm" disabled={!roles.data || busy} onClick={() => setUserDialog(user)}>{t('editBindings')}</Button>
              {user.id !== principal.userId && <Button size="sm" disabled={busy} onClick={() => {
                changeStatus.reset();
                if (user.status === 'active') setConfirm({ kind: 'disable', user });
                else changeStatus.mutate(user);
              }}>{t(user.status === 'active' ? 'disable' : 'activate')}</Button>}
            </div>}
          </Table.Cell>
        </Table.Row>)}
      </DataTable> : <DataTable
        title={t('roles')}
        headers={[t('role'), t('capabilities'), t('actions')]}
        empty={roles.data?.roles.length ? undefined : t('emptyRoles')}
      >
        {roles.data?.roles.map((role) => <Table.Row key={role.id}>
          <Table.Cell className="min-w-40">
            <div className="flex flex-wrap items-center gap-2 font-medium">
              {roleName(role.id)}<Badge variant="neutral">{t(role.isBuiltin ? 'builtIn' : 'custom')}</Badge>
            </div>
            <div className="mt-1 text-xs text-kumo-subtle">{roleKeys[role.id] ? t(roleKeys[role.id] + 'Description') : role.description}</div>
          </Table.Cell>
          <Table.Cell>
            <div className="flex flex-wrap gap-1">
              {role.capabilities.map((capability) => <Badge key={capability} variant="neutral">
                <span title={capability}>{t(capabilityKeys[capability])}</span>
              </Badge>)}
            </div>
          </Table.Cell>
          <Table.Cell className="text-right">
            {!role.isBuiltin && <Button
              size="sm" variant="secondary-destructive" disabled={busy || role.userCount > 0}
              title={role.userCount > 0 ? t('roleInUse') : undefined}
              onClick={() => { deleteRole.reset(); setConfirm({ kind: 'delete', role }); }}
            >{t('delete')}</Button>}
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    </section>
    {userDialog && roles.data && <UserDialog
      user={userDialog === 'new' ? undefined : userDialog}
      roles={roles.data.roles} onClose={() => setUserDialog(undefined)}
    />}
    {roleDialog && <RoleDialog onClose={() => setRoleDialog(false)} />}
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
