import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { ArrowsClockwiseIcon, CopySimpleIcon, LockKeyIcon, PencilSimpleIcon, PlusIcon, TrashIcon, VaultIcon } from '@phosphor-icons/react';
import {
  CreateSecretSchema, DuplicateSecretSchema, RotateSecretValueSchema, SECRET_SCOPES, UpdateSecretSchema, type CreateSecretInput, type DuplicateSecretInput, type SecretScope,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DetailList, EmptyState, ListItem, RowActions, SearchField, SkeletonBlock, SplitView } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ProductUnavailable } from '../components/product-unavailable';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, Panel } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { secretsStoreApi, secretsStoreKeys, type SecretStore, type StoredSecret } from '../lib/api-secrets-store';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/secrets-store');
const WRITE = 'platform:write' as const;
const DEFAULT_STORE = 'default_secrets_store';
type SecretList = { secrets: StoredSecret[] };

const sameScopes = (a: readonly string[] | null, b: readonly string[] | null) =>
  (a === null || b === null) ? a === b : a.length === b.length && a.every((scope) => b.includes(scope));

/** A Worker's binding to the secret (wrangler.jsonc) and how code reads it. */
function bindingSnippet(secret: StoredSecret) {
  const binding = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(secret.name) ? secret.name : 'MY_SECRET';
  return `{
  "secrets_store_secrets": [
    { "binding": "${binding}", "store_id": "${secret.storeId}", "secret_name": "${secret.name}" }
  ]
}

// In the Worker:
const value = await env.${binding}.get();`;
}

// =======================================================================================
// Scopes
// =======================================================================================

function ScopePicker({ value, onChange, error }: { value: SecretScope[]; onChange: (next: SecretScope[]) => void; error?: string }) {
  const { t } = useTranslation();
  return <fieldset className="grid gap-1.5">
    <legend className="mb-1 text-sm font-medium">{t('ss_scopes')}</legend>
    <div role="group" tabIndex={-1} aria-label={t('ss_scopes')} aria-invalid={error ? true : undefined}
      className={'grid gap-2 rounded-lg border p-3 outline-none sm:grid-cols-2 ' + (error ? 'border-kumo-danger' : 'border-kumo-hairline')}>
      {SECRET_SCOPES.map((scope) => <Checkbox key={scope} label={t('ss_scope_' + scope)} checked={value.includes(scope)}
        onCheckedChange={(on) => onChange(on ? [...value, scope] : value.filter((item) => item !== scope))} />)}
    </div>
    {error ? <p role="alert" className="m-0 text-xs text-kumo-danger">{error}</p> : <p className="m-0 text-xs text-kumo-subtle">{t('ss_scopesHint')}</p>}
  </fieldset>;
}

function ScopeBadges({ scopes }: { scopes: SecretScope[] | null }) {
  const { t } = useTranslation();
  if (scopes === null) return <span className="text-kumo-subtle">{t('ss_inherits')}</span>;
  if (!scopes.length) return <span className="text-kumo-subtle">{t('ss_noScopes')}</span>;
  return <span className="flex flex-wrap gap-1">{scopes.map((scope) => <Badge key={scope} variant="outline">{t('ss_scope_' + scope)}</Badge>)}</span>;
}

// =======================================================================================
// Dialogs
// =======================================================================================

function CreateDialog({ accountId, storeId, onClose, onCreated }: { accountId: string; storeId: string; onClose: () => void; onCreated: (secret: StoredSecret) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [scopes, setScopes] = useState<SecretScope[]>(['workers']);
  const [comment, setComment] = useState('');
  const values: CreateSecretInput = { name, value, scopes, comment: comment || undefined };
  const save = useMutation({
    mutationFn: (input: CreateSecretInput) => secretsStoreApi.create(accountId, storeId, input),
    onSuccess: async ({ secret }) => {
      notify.success(t('ss_created', { name: secret.name }));
      onCreated(secret);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: secretsStoreKeys.secrets(accountId, storeId) }),
        queryClient.invalidateQueries({ queryKey: secretsStoreKeys.overview(accountId), exact: true }),
      ]);
    },
  });
  const check = useFormCheck(CreateSecretSchema, values, save.error);
  return <Modal title={t('ss_create')} description={t('ss_createHint')} onClose={onClose} busy={save.isPending} dirty={Boolean(name.trim() || value || comment.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('ss_name')} value={name} autoFocus autoComplete="off" spellCheck={false} placeholder="STRIPE_API_KEY"
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <SensitiveInput label={t('ss_value')} value={value} onValueChange={setValue} autoComplete="new-password" description={t('ss_valueHint')} {...check.field('value')} />
      <ScopePicker value={scopes} onChange={setScopes} error={check.error('scopes')} />
      <Input label={t('ss_comment')} value={comment} autoComplete="off" placeholder={t('ss_commentPlaceholder')}
        onChange={(event) => setComment(event.target.value)} {...check.field('comment')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('ss_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

/** Comment and scopes; the list shows the change at once and goes back if Cloudflare refuses it. */
function EditDialog({ accountId, secret, onClose }: { accountId: string; secret: StoredSecret; onClose: () => void }) {
  const { t } = useTranslation();
  const [comment, setComment] = useState(secret.comment ?? '');
  const [scopes, setScopes] = useState<SecretScope[]>(secret.scopes ?? []);
  const [scopesTouched, setScopesTouched] = useState(false);
  const key = secretsStoreKeys.secrets(accountId, secret.storeId);
  const values = {
    ...(comment !== (secret.comment ?? '') ? { comment } : {}),
    ...(scopesTouched && !sameScopes(scopes, secret.scopes) ? { scopes } : {}),
  };
  const save = useMutation({
    mutationFn: (input: typeof values) => secretsStoreApi.update(accountId, secret.storeId, secret.id, input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<SecretList>(key);
      queryClient.setQueryData<SecretList>(key, (data) => data && {
        secrets: data.secrets.map((item) => item.id === secret.id
          ? { ...item, ...(input.comment !== undefined ? { comment: input.comment.trim() || null } : {}), ...(input.scopes ? { scopes: input.scopes } : {}) }
          : item),
      });
      onClose();
      return { previous };
    },
    onError: (error, _input, context) => {
      queryClient.setQueryData(key, context?.previous);
      notify.error(t('ss_editFailed', { name: secret.name }), error instanceof Error ? error.message : undefined);
    },
    onSuccess: () => notify.success(t('saved'), secret.name),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: key }),
  });
  const check = useFormCheck(UpdateSecretSchema, values, save.error, { fields: ['comment', 'scopes'] });
  return <Modal title={t('ss_editTitle', { name: secret.name })} onClose={onClose} busy={save.isPending} dirty={Object.keys(values).length > 0}>
    <form className="grid gap-4" noValidate onSubmit={(event) => {
      // Nothing changed: saving is just closing.
      if (!Object.keys(values).length) { event.preventDefault(); onClose(); return; }
      check.submit((input) => save.mutate(input))(event);
    }}>
      {secret.scopes === null && !scopesTouched && <p className="text-sm text-kumo-subtle">{t('ss_inheritsHint')}</p>}
      <ScopePicker value={scopes} onChange={(next) => { setScopes(next); setScopesTouched(true); }} error={check.error('scopes')} />
      <Input label={t('ss_comment')} value={comment} autoFocus autoComplete="off" placeholder={t('ss_commentPlaceholder')}
        onChange={(event) => setComment(event.target.value)} {...check.field('comment')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RotateDialog({ accountId, secret, onClose }: { accountId: string; secret: StoredSecret; onClose: () => void }) {
  const { t } = useTranslation();
  const [value, setValue] = useState('');
  const save = useMutation({
    mutationFn: (input: { value: string }) => secretsStoreApi.rotate(accountId, secret.storeId, secret.id, input.value),
    onSuccess: async () => {
      notify.success(t('ss_rotated', { name: secret.name }), t('ss_rotatedHint'));
      onClose();
      await queryClient.invalidateQueries({ queryKey: secretsStoreKeys.secrets(accountId, secret.storeId) });
    },
  });
  const check = useFormCheck(RotateSecretValueSchema, { value }, save.error);
  return <Modal title={t('ss_rotateTitle', { name: secret.name })} description={t('ss_rotateHint')} onClose={onClose} busy={save.isPending} dirty={Boolean(value)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <SensitiveInput label={t('ss_newValue')} value={value} onValueChange={setValue} autoComplete="new-password" autoFocus description={t('ss_valueHint')} {...check.field('value')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('ss_rotate')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function CopyDialog({ accountId, secret, onClose, onCopied }: { accountId: string; secret: StoredSecret; onClose: () => void; onCopied: (copy: StoredSecret) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(`${secret.name}_COPY`);
  const [scopes, setScopes] = useState<SecretScope[]>(secret.scopes ?? ['workers']);
  const values = { name, scopes, ...(secret.comment ? { comment: secret.comment } : {}) };
  const save = useMutation({
    mutationFn: (input: DuplicateSecretInput) => secretsStoreApi.copy(accountId, secret.storeId, secret.id, input),
    onSuccess: async ({ secret: copy }) => {
      notify.success(t('ss_copied', { name: copy.name }));
      onCopied(copy);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: secretsStoreKeys.secrets(accountId, secret.storeId) }),
        queryClient.invalidateQueries({ queryKey: secretsStoreKeys.overview(accountId), exact: true }),
      ]);
    },
  });
  const check = useFormCheck(DuplicateSecretSchema, values, save.error, { fields: ['name', 'scopes'] });
  return <Modal title={t('ss_copyTitle', { name: secret.name })} description={t('ss_copyHint')} onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('ss_name')} value={name} autoFocus autoComplete="off" spellCheck={false} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <ScopePicker value={scopes} onChange={setScopes} error={check.error('scopes')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('ss_copy')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// One secret
// =======================================================================================

function SecretDetail({ secret, canWrite, onEdit, onRotate, onCopy, onDelete }: {
  secret: StoredSecret;
  canWrite: boolean;
  onEdit: () => void;
  onRotate: () => void;
  onCopy: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const forWorkers = secret.scopes === null || secret.scopes.includes('workers');
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate font-mono">{secret.name}</span>
      {secret.status !== 'active' && <Badge variant="outline">{t('ss_status_' + secret.status)}</Badge>}</span>}
      description={secret.comment ?? undefined}
      actions={canWrite && <RowActions actions={[
        { label: t('ss_edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: t('ss_rotate'), icon: ArrowsClockwiseIcon, onSelect: onRotate },
        { label: t('ss_copy'), icon: CopySimpleIcon, onSelect: onCopy },
        { label: t('ss_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}>
      <div className="p-4">
        <DetailList items={[
          [t('ss_value'), <span className="flex items-center gap-1.5 text-kumo-subtle"><LockKeyIcon size={14} aria-hidden />{t('ss_writeOnly')}</span>],
          [t('ss_scopes'), <ScopeBadges scopes={secret.scopes} />],
          [t('ss_id'), <code className="font-mono text-xs">{secret.id}</code>],
          [t('ss_createdOn'), <IsoDate value={secret.createdOn} />],
          Boolean(secret.modifiedOn) && secret.modifiedOn !== secret.createdOn && [t('ss_modifiedOn'), <IsoDate value={secret.modifiedOn} />],
        ]} />
      </div>
    </Panel>
    <Panel title={t('ss_bind')} description={forWorkers ? t('ss_bindHint') : t('ss_bindNeedsScope')}
      actions={<CopyButton text={bindingSnippet(secret)} label={t('ss_copySnippet')} />}>
      <div className="p-4">
        <pre className="overflow-x-auto rounded-lg bg-kumo-tint p-3 font-mono text-xs leading-5 whitespace-pre">{bindingSnippet(secret)}</pre>
      </div>
    </Panel>
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

type Dialog = { kind: 'edit' | 'rotate' | 'copy'; secret: StoredSecret };

function SecretsList({ accountId, store, creating, onCreating }: { accountId: string; store: SecretStore; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const key = secretsStoreKeys.secrets(accountId, store.id);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => secretsStoreApi.secrets(accountId, store.id, signal) });
  const all = list.data?.secrets ?? [];
  const filter = (search.q ?? '').trim().toLowerCase();
  const secrets = filter ? all.filter((secret) => secret.name.toLowerCase().includes(filter) || secret.comment?.toLowerCase().includes(filter)) : all;
  const selected = secrets.find((secret) => secret.id === search.item) ?? secrets[0];
  const select = (id: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: id }) });

  const remove = (secret: StoredSecret) => {
    select(secrets.find((candidate) => candidate.id !== secret.id)?.id);
    deleteWithUndo<SecretList>({
      queryKey: key,
      hide: (data) => ({ secrets: data.secrets.filter((item) => item.id !== secret.id) }),
      message: t('ux_deleted', { name: secret.name }),
      commit: async () => {
        await secretsStoreApi.remove(accountId, store.id, secret.id);
        void queryClient.invalidateQueries({ queryKey: secretsStoreKeys.overview(accountId), exact: true });
      },
    });
  };

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-48 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('ss_create')}</Button>;
  return <>
    {!all.length
      ? <div className="panel"><EmptyState primary icon={LockKeyIcon} title={t('ss_none')} description={t('ss_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="border-b border-kumo-hairline p-2">
          <SearchField value={search.q ?? ''} label={t('ss_search')} placeholder={t('ss_search')} className="w-full"
            onChange={(q) => void navigate({ search: (prev) => ({ ...prev, q: q || undefined }), replace: true })} />
        </div>
        <div className="fh-list max-h-[calc(100dvh-18rem)] overflow-y-auto">
          {secrets.map((secret) => <ListItem key={secret.id} selected={secret.id === selected?.id} onSelect={() => select(secret.id)}
            title={<span className="font-mono">{secret.name}</span>}
            meta={<span className="truncate">{secret.scopes === null ? t('ss_inherits') : secret.scopes.map((scope) => t('ss_scope_' + scope)).join(' · ') || t('ss_noScopes')}</span>} />)}
          {!secrets.length && <EmptyState compact title={t('ss_noMatch')} />}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('ss_count', { count: all.length })}</div>
      </div>}>
        {selected && <SecretDetail key={selected.id} secret={selected} canWrite={canWrite}
          onEdit={() => setDialog({ kind: 'edit', secret: selected })} onRotate={() => setDialog({ kind: 'rotate', secret: selected })}
          onCopy={() => setDialog({ kind: 'copy', secret: selected })} onDelete={() => remove(selected)} />}
      </SplitView>}
    {creating && canWrite && <CreateDialog accountId={accountId} storeId={store.id} onClose={() => onCreating(false)}
      onCreated={(secret) => { onCreating(false); select(secret.id); }} />}
    {dialog?.kind === 'edit' && canWrite && <EditDialog accountId={accountId} secret={dialog.secret} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'rotate' && canWrite && <RotateDialog accountId={accountId} secret={dialog.secret} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'copy' && canWrite && <CopyDialog accountId={accountId} secret={dialog.secret} onClose={() => setDialog(null)}
      onCopied={(copy) => { setDialog(null); select(copy.id); }} />}
  </>;
}

function SecretsStoreConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t, i18n } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const overview = useQuery({ queryKey: secretsStoreKeys.overview(accountId), queryFn: ({ signal }) => secretsStoreApi.overview(accountId, signal) });
  const createStore = useMutation({
    mutationFn: () => secretsStoreApi.createStore(accountId, DEFAULT_STORE),
    onSuccess: async ({ store }) => {
      notify.success(t('ss_storeCreated', { name: store.name }));
      await queryClient.invalidateQueries({ queryKey: secretsStoreKeys.overview(accountId), exact: true });
    },
  });

  if (overview.isPending) return <SkeletonBlock className="h-72 rounded-xl" />;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!overview.data.available) return <ProductUnavailable product="Secrets Store" message={overview.data.message} />;
  const { stores, quota } = overview.data;
  if (!stores.length) {
    return <div className="panel">
      <EmptyState primary icon={VaultIcon} title={t('ss_noStore')} description={t('ss_noStoreHint')}
        action={canWrite && <Button variant="primary" icon={PlusIcon} loading={createStore.isPending} onClick={() => createStore.mutate()}>{t('ss_createStore')}</Button>} />
      {createStore.isError && <div className="px-4 pb-4"><ErrorNotice error={createStore.error} /></div>}
    </div>;
  }
  const store = stores.find((item) => item.id === search.view) ?? stores[0]!;
  const full = quota !== null && quota.used >= quota.limit;
  return <>
    <div className="flex flex-wrap items-center gap-3">
      {stores.length > 1
        ? <Select aria-label={t('ss_store')} value={store.id} className="min-w-56" options={stores.map((item) => ({ value: item.id, label: item.name }))}
          onChange={(id) => void navigate({ search: (prev) => ({ account: prev.account, view: id }) })} />
        : <span className="flex items-center gap-2 text-sm"><VaultIcon size={16} aria-hidden className="text-kumo-subtle" />
          <span className="text-kumo-subtle">{t('ss_store')}</span><code className="font-mono">{store.name}</code></span>}
      {quota && <span className={'ml-auto text-sm tabular-nums ' + (full ? 'text-kumo-danger' : 'text-kumo-subtle')}>
        {t('ss_quota', { used: quota.used.toLocaleString(i18n.language), limit: quota.limit.toLocaleString(i18n.language) })}
      </span>}
    </div>
    <SecretsList key={store.id} accountId={accountId} store={store} creating={creating} onCreating={onCreating} />
  </>;
}

/** The header's create button: only where there is a store to put the secret in. */
function CreateButton({ accountId, onClick }: { accountId: string; onClick: () => void }) {
  const { t } = useTranslation();
  const overview = useQuery({ queryKey: secretsStoreKeys.overview(accountId), queryFn: ({ signal }) => secretsStoreApi.overview(accountId, signal) });
  if (!overview.data?.available || !overview.data.stores.length) return null;
  return <Button variant="primary" icon={PlusIcon} onClick={onClick}>{t('ss_create')}</Button>;
}

export function SecretsStorePage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_secretsStore')} description={t('ss_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(accountId, canWrite) => canWrite && <CreateButton accountId={accountId} onClick={() => setCreating(true)} />}>
    {(accountId) => <SecretsStoreConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
