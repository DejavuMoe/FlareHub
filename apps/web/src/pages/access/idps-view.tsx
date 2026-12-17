import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { FingerprintIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  ACCESS_EDITABLE_IDP_TYPES, CreateAccessIdpSchema, UpdateAccessIdpSchema, accessCallbackUrl,
  type AccessEditableIdpType, type AccessIdentityProvider, type AccessIdpInput,
} from '@flarehub/shared';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, ListItem, PanelError, RowActions, SkeletonBlock, SplitView } from '../../components/layout';
import { ErrorNotice, FormActions, Modal } from '../../components/ui';
import { CopyButton, Panel, Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { accessApi, accessKeys, type IdpList } from '../../lib/api-access';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { UsedBy, accessRoute, lines, type AccessData, type AccessView } from './access-ui';

const editableType = (type: string): type is AccessEditableIdpType => (ACCESS_EDITABLE_IDP_TYPES as readonly string[]).includes(type);

function IdpDialog({ accountId, idp, authDomain, onClose, onSaved }: {
  accountId: string;
  idp?: AccessIdentityProvider;
  authDomain: string;
  onClose: () => void;
  onSaved: (idp: AccessIdentityProvider) => void;
}) {
  const { t } = useTranslation();
  const [type, setType] = useState<AccessEditableIdpType>(idp && editableType(idp.type) ? idp.type : 'github');
  const [name, setName] = useState(idp?.name ?? '');
  const [clientId, setClientId] = useState(idp?.config.clientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [directoryId, setDirectoryId] = useState(idp?.config.directoryId ?? '');
  const [supportGroups, setSupportGroups] = useState(idp?.config.supportGroups ?? false);
  const [authUrl, setAuthUrl] = useState(idp?.config.authUrl ?? '');
  const [tokenUrl, setTokenUrl] = useState(idp?.config.tokenUrl ?? '');
  const [certsUrl, setCertsUrl] = useState(idp?.config.certsUrl ?? '');
  const [scopes, setScopes] = useState((idp?.config.scopes ?? []).join(' '));
  const [pkce, setPkce] = useState(idp?.config.pkceEnabled ?? false);
  const [emailClaim, setEmailClaim] = useState(idp?.config.emailClaimName ?? '');

  const values: AccessIdpInput = {
    type, name,
    ...(type === 'onetimepin' ? {} : { clientId, clientSecret }),
    ...(type === 'azureAD' ? { directoryId, supportGroups } : {}),
    ...(type === 'oidc' ? { authUrl, tokenUrl, certsUrl, scopes: lines(scopes.replace(/\s+/g, ',')), pkceEnabled: pkce, emailClaimName: emailClaim } : {}),
  };
  const initial = useRef<string | null>(null);
  initial.current ??= JSON.stringify(values);
  const save = useMutation({
    mutationFn: async (input: AccessIdpInput) => (idp ? (await accessApi.updateIdp(accountId, idp.id, input)).identityProvider : (await accessApi.createIdp(accountId, input)).identityProvider),
    onSuccess: async (saved) => {
      notify.success(idp ? t('saved') : t('zt_idpAdded'), saved.name);
      onSaved(saved);
      await queryClient.invalidateQueries({ queryKey: accessKeys.idps(accountId) });
    },
  });
  const check = useFormCheck(idp ? UpdateAccessIdpSchema : CreateAccessIdpSchema, values, save.error);
  const placeholder: Record<AccessEditableIdpType, string> = { onetimepin: 'One-time PIN', github: 'GitHub', google: 'Google', azureAD: 'Azure AD', oidc: 'Okta (OIDC)' };

  return <Modal title={idp ? t('zt_editIdp', { name: idp.name }) : t('zt_addIdp')} onClose={onClose} busy={save.isPending}
    dirty={JSON.stringify(values) !== initial.current} wide>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input as AccessIdpInput))}>
      {!idp && <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('zt_idpType')}</span>
        <Segmented label={t('zt_idpType')} size="base" fullWidth value={type} onChange={(next) => setType(next as AccessEditableIdpType)}
          options={ACCESS_EDITABLE_IDP_TYPES.map((value) => ({ value, label: t('zt_idp_' + value) }))} />
      </div>}
      <p className="text-sm text-kumo-subtle">{t('zt_idpHint_' + type)}</p>
      <Input label={t('zt_idpName')} value={name} autoFocus={!idp} autoComplete="off" placeholder={placeholder[type]} description={t('zt_idpNameHint')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      {type !== 'onetimepin' && <>
        {authDomain && <div className="grid gap-1.5">
          <span className="text-sm font-medium">{t('zt_callbackUrl')}</span>
          <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-2">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{accessCallbackUrl(authDomain)}</code>
            <CopyButton text={accessCallbackUrl(authDomain)} size="xs" />
          </div>
          <span className="text-xs text-kumo-subtle">{t('zt_callbackUrlHint')}</span>
        </div>}
        <Input label={t('zt_clientId')} value={clientId} autoComplete="off" spellCheck={false} className="font-mono"
          onChange={(event) => setClientId(event.target.value)} {...check.field('clientId')} />
        <SensitiveInput label={t('zt_clientSecret')} value={clientSecret} onValueChange={setClientSecret} autoComplete="new-password"
          description={idp?.hasClientSecret ? t('zt_clientSecretKeep') : t('zt_clientSecretHint')} {...check.field('clientSecret')} />
      </>}
      {type === 'azureAD' && <>
        <Input label={t('zt_directoryId')} value={directoryId} autoComplete="off" spellCheck={false} className="font-mono" placeholder="00000000-0000-0000-0000-000000000000"
          onChange={(event) => setDirectoryId(event.target.value)} {...check.field('directoryId')} />
        <Switch size="sm" label={t('zt_supportGroups')} checked={supportGroups} onCheckedChange={setSupportGroups} />
        <p className="-mt-2 text-sm text-kumo-subtle">{t('zt_supportGroupsHint')}</p>
      </>}
      {type === 'oidc' && <>
        <Input label={t('zt_authUrl')} value={authUrl} autoComplete="off" spellCheck={false} placeholder="https://idp.example.com/oauth2/authorize"
          onChange={(event) => setAuthUrl(event.target.value)} {...check.field('authUrl')} />
        <Input label={t('zt_tokenUrl')} value={tokenUrl} autoComplete="off" spellCheck={false} placeholder="https://idp.example.com/oauth2/token"
          onChange={(event) => setTokenUrl(event.target.value)} {...check.field('tokenUrl')} />
        <Input label={t('zt_certsUrl')} value={certsUrl} autoComplete="off" spellCheck={false} placeholder="https://idp.example.com/oauth2/keys"
          onChange={(event) => setCertsUrl(event.target.value)} {...check.field('certsUrl')} />
        <Input label={t('zt_scopes')} value={scopes} autoComplete="off" spellCheck={false} placeholder="openid email profile" description={t('zt_scopesHint')}
          onChange={(event) => setScopes(event.target.value)} {...check.field('scopes')} />
        <Input label={t('zt_emailClaim')} value={emailClaim} autoComplete="off" spellCheck={false} placeholder="email" description={t('zt_optional')}
          onChange={(event) => setEmailClaim(event.target.value)} {...check.field('emailClaimName')} />
        <Switch size="sm" label={t('zt_pkce')} checked={pkce} onCheckedChange={setPkce} />
      </>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={idp ? t('save') : t('zt_addIdp')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

export function IdpsView({ accountId, data, authDomain, canWrite, creating, onCreating, onOpen }: {
  accountId: string;
  data: AccessData;
  authDomain: string;
  canWrite: boolean;
  creating: boolean;
  onCreating: (open: boolean) => void;
  onOpen: (view: AccessView, id: string) => void;
}) {
  const { t } = useTranslation();
  const search = accessRoute.useSearch();
  const navigate = accessRoute.useNavigate();
  const [editing, setEditing] = useState<AccessIdentityProvider | null>(null);
  const idps = data.idps.data?.identityProviders ?? [];
  const apps = data.apps.data?.apps ?? [];
  const select = (id: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: id }), replace: true });
  const close = () => { onCreating(false); setEditing(null); };

  const remove = (idp: AccessIdentityProvider) => {
    select(idps.find((item) => item.id !== idp.id)?.id);
    deleteWithUndo<IdpList>({
      queryKey: accessKeys.idps(accountId),
      hide: (list) => ({ identityProviders: list.identityProviders.filter((item) => item.id !== idp.id) }),
      message: t('ux_deleted', { name: idp.name }),
      commit: () => accessApi.removeIdp(accountId, idp.id),
      invalidate: [accessKeys.apps(accountId)],
    });
  };

  if (data.idps.isPending) return <SplitView list={<SkeletonBlock className="h-56 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /></SplitView>;
  if (data.idps.isError) return <div className="panel"><PanelError error={data.idps.error} retry={() => void data.idps.refetch()} /></div>;
  const dialog = (creating || editing) && canWrite && <IdpDialog accountId={accountId} idp={editing ?? undefined} authDomain={authDomain} onClose={close}
    onSaved={(saved) => { close(); select(saved.id); }} />;
  if (!idps.length) {
    return <>
      <div className="panel"><EmptyState primary icon={FingerprintIcon} title={t('zt_noIdps')} description={t('zt_noIdpsHint')}
        action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('zt_addIdp')}</Button>} /></div>
      {dialog}
    </>;
  }
  const selected = idps.find((idp) => idp.id === search.item) ?? idps[0]!;
  const restricted = apps.filter((app) => app.allowedIdps.includes(selected.id));
  const changeable = editableType(selected.type) && !selected.readOnly;
  return <>
    <SplitView list={<div className="panel overflow-clip">
      <div className="fh-list">
        {idps.map((idp) => <ListItem key={idp.id} selected={idp.id === selected.id} onSelect={() => select(idp.id)} title={idp.name}
          meta={t('zt_idp_' + idp.type, { defaultValue: idp.type })} trailing={idp.scimEnabled ? <Badge variant="outline">SCIM</Badge> : undefined} />)}
      </div>
    </div>}>
      <Panel key={selected.id} title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{selected.name}</span>
        <Badge variant="neutral">{t('zt_idp_' + selected.type, { defaultValue: selected.type })}</Badge></span>}
        description={selected.readOnly ? t('zt_idpReadOnly') : t('zt_idpHint_' + selected.type, { defaultValue: '' }) || undefined}
        actions={canWrite && !selected.readOnly && <RowActions actions={[
          changeable && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(selected) },
          { label: t('zt_deleteIdp'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(selected) },
        ]} />}>
        <div className="grid gap-4 p-4">
          <DetailList items={[
            !!selected.config.clientId && [t('zt_clientId'), <span className="flex min-w-0 items-center gap-1"><code className="truncate font-mono text-xs">{selected.config.clientId}</code><CopyButton text={selected.config.clientId} size="xs" /></span>],
            selected.type !== 'onetimepin' && [t('zt_clientSecret'), selected.hasClientSecret ? t('zt_secretStored') : <span className="text-kumo-subtle">{t('zt_secretNone')}</span>],
            !!selected.config.directoryId && [t('zt_directoryId'), <code className="font-mono text-xs">{selected.config.directoryId}</code>],
            selected.type === 'azureAD' && [t('zt_supportGroups'), selected.config.supportGroups ? t('zt_yes') : t('zt_no')],
            !!selected.config.authUrl && [t('zt_authUrl'), <code className="font-mono text-xs break-all">{selected.config.authUrl}</code>],
            !!selected.config.tokenUrl && [t('zt_tokenUrl'), <code className="font-mono text-xs break-all">{selected.config.tokenUrl}</code>],
            !!selected.config.certsUrl && [t('zt_certsUrl'), <code className="font-mono text-xs break-all">{selected.config.certsUrl}</code>],
            selected.config.scopes.length > 0 && [t('zt_scopes'), <code className="font-mono text-xs">{selected.config.scopes.join(' ')}</code>],
            selected.config.pkceEnabled && [t('zt_pkce'), t('zt_yes')],
            selected.scimEnabled && [t('zt_scim'), t('zt_scimOn')],
            [t('zt_onlyFor'), <UsedBy items={restricted.map((app) => ({ id: app.id, name: app.name, view: 'apps' as const }))} onOpen={onOpen} />],
            selected.type !== 'onetimepin' && !!authDomain && [t('zt_callbackUrl'), <span className="flex min-w-0 items-center gap-1">
              <code className="truncate font-mono text-xs">{accessCallbackUrl(authDomain)}</code><CopyButton text={accessCallbackUrl(authDomain)} size="xs" />
            </span>],
          ]} />
          <p className="text-xs text-kumo-subtle">{t('zt_idpTestHint')}</p>
        </div>
      </Panel>
    </SplitView>
    {dialog}
  </>;
}
