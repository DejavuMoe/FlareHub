import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { AppWindowIcon, ArrowDownIcon, ArrowUpIcon, CaretDownIcon, PencilSimpleIcon, PlusIcon, TrashIcon, XIcon } from '@phosphor-icons/react';
import {
  ACCESS_CORS_METHODS, ACCESS_EDITABLE_APP_TYPES, ACCESS_SYSTEM_APP_TYPES, UpdateAccessAppSchema,
  type AccessApp, type AccessCorsInput, type UpdateAccessAppInput,
} from '@flarehub/shared';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, ListItem, PanelError, RowActions, SearchField, SkeletonBlock, SplitView } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton, Panel, Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { accessApi, accessKeys, type AppList } from '../../lib/api-access';
import { useFormCheck } from '../../lib/form-check';
import { optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { DecisionBadge, DurationInput, OrderedPicker, accessRoute, lines, type AccessData, type AccessView } from './access-ui';

type EditableType = (typeof ACCESS_EDITABLE_APP_TYPES)[number];
const editable = (app: AccessApp) => (ACCESS_EDITABLE_APP_TYPES as readonly string[]).includes(app.type);
const NO_CORS: Required<AccessCorsInput> = {
  allowAllOrigins: false, allowedOrigins: [], allowAllMethods: false, allowedMethods: [], allowAllHeaders: false, allowedHeaders: [], allowCredentials: false, maxAge: null,
};

const refreshAll = (accountId: string) => Promise.all([
  queryClient.invalidateQueries({ queryKey: accessKeys.apps(accountId) }),
  queryClient.invalidateQueries({ queryKey: accessKeys.policies(accountId) }),
]);

// =======================================================================================
// Create or edit an application
// =======================================================================================

function AppDialog({ accountId, app, data, onClose, onSaved }: {
  accountId: string;
  app?: AccessApp;
  data: AccessData;
  onClose: () => void;
  onSaved: (app: AccessApp) => void;
}) {
  const { t } = useTranslation();
  const [type, setType] = useState<EditableType>((app?.type as EditableType) ?? 'self_hosted');
  const [name, setName] = useState(app?.name ?? '');
  const [destinations, setDestinations] = useState((app?.destinations ?? []).join('\n'));
  const [domain, setDomain] = useState(app?.type === 'bookmark' ? app.domain ?? '' : '');
  const [logoUrl, setLogoUrl] = useState(app?.type === 'bookmark' ? app.logoUrl ?? '' : '');
  const [sessionDuration, setSessionDuration] = useState(app?.sessionDuration ?? '24h');
  const [allowedIdps, setAllowedIdps] = useState<string[]>(app?.allowedIdps ?? []);
  const [autoRedirect, setAutoRedirect] = useState(app?.autoRedirectToIdentity ?? false);
  const [launcher, setLauncher] = useState(app?.appLauncherVisible ?? true);
  const [policies, setPolicies] = useState<string[]>(app?.policies.map((policy) => policy.id) ?? []);
  const [corsOn, setCorsOn] = useState(Boolean(app?.cors));
  const [cors, setCors] = useState<Required<AccessCorsInput>>({ ...NO_CORS, ...(app?.cors ?? {}) } as Required<AccessCorsInput>);
  const [origins, setOrigins] = useState((app?.cors?.allowedOrigins ?? []).join('\n'));
  const [headers, setHeaders] = useState((app?.cors?.allowedHeaders ?? []).join(', '));
  const [advanced, setAdvanced] = useState(Boolean(app?.cors));

  const idps = data.idps.data?.identityProviders ?? [];
  const reusable = data.policies.data?.policies ?? [];
  // App-scoped policies are offered only on the app that has them.
  const policyOptions = [
    ...reusable.map((policy) => ({ value: policy.id, label: policy.name })),
    ...(app?.policies.filter((policy) => !policy.reusable).map((policy) => ({ value: policy.id, label: `${policy.name} (${t('zt_appScoped')})` })) ?? []),
  ];
  const policyInfo = (id: string) => reusable.find((policy) => policy.id === id) ?? app?.policies.find((policy) => policy.id === id);

  const values: UpdateAccessAppInput = type === 'self_hosted'
    ? {
      type, name, destinations: lines(destinations), sessionDuration, allowedIdps, autoRedirectToIdentity: autoRedirect, appLauncherVisible: launcher, policies,
      cors: corsOn ? { ...cors, allowedOrigins: lines(origins), allowedHeaders: lines(headers) } : app?.cors ? null : undefined,
    }
    : type === 'bookmark'
      ? { type, name, domain, logoUrl, appLauncherVisible: launcher, policies }
      : { type, name, allowedIdps, autoRedirectToIdentity: autoRedirect, appLauncherVisible: launcher, policies };

  const save = useMutation({
    mutationFn: async (input: UpdateAccessAppInput) => (app
      ? (await accessApi.updateApp(accountId, app.id, input)).app
      : (await accessApi.createApp(accountId, input as Parameters<typeof accessApi.createApp>[1])).app),
    onSuccess: async (saved) => {
      notify.success(app ? t('saved') : t('zt_appCreated'), saved.name);
      onSaved(saved);
      await refreshAll(accountId);
    },
  });
  const check = useFormCheck(UpdateAccessAppSchema, values, save.error);
  const initial = useRef<string | null>(null);
  initial.current ??= JSON.stringify(values);
  const dirty = JSON.stringify(values) !== initial.current;

  return <Modal title={app ? t('zt_editApp', { name: app.name }) : t('zt_createApp')} onClose={onClose} busy={save.isPending} dirty={dirty} wide>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input as UpdateAccessAppInput))}>
      {!app && <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('zt_appType')}</span>
        <Segmented label={t('zt_appType')} size="base" fullWidth value={type} onChange={(next) => setType(next as EditableType)}
          options={(['self_hosted', 'bookmark'] as const).map((value) => ({ value, label: t('zt_type_' + value) }))} />
        <p className="text-sm text-kumo-subtle">{t('zt_typeHint_' + type)}</p>
      </div>}
      <Input label={t('zt_appName')} value={name} autoFocus={!app} autoComplete="off" placeholder={type === 'bookmark' ? 'Status page' : 'Grafana'}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      {type === 'self_hosted' && <InputArea label={t('zt_destinations')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={destinations}
        placeholder={'app.example.com\nexample.com/admin'} description={t('zt_destinationsHint')}
        onChange={(event) => setDestinations(event.target.value)} {...check.field('destinations')} />}
      {type === 'self_hosted' && (app?.otherDestinations ?? 0) > 0 && <p className="-mt-2 text-sm text-kumo-subtle">{t('zt_otherDestinationsKept', { count: app!.otherDestinations })}</p>}
      {type === 'bookmark' && <>
        <Input label={t('zt_bookmarkUrl')} value={domain} placeholder="https://status.example.com" autoComplete="off" spellCheck={false}
          onChange={(event) => setDomain(event.target.value)} {...check.field('domain')} />
        <Input label={t('zt_logoUrl')} value={logoUrl} placeholder="https://example.com/logo.svg" autoComplete="off" spellCheck={false}
          description={t('zt_optional')} onChange={(event) => setLogoUrl(event.target.value)} {...check.field('logoUrl')} />
      </>}
      {type === 'self_hosted' && <DurationInput label={t('zt_sessionDuration')} value={sessionDuration} onChange={setSessionDuration}
        description={t('zt_sessionDurationHint')} field={check.field('sessionDuration')} />}
      {type === 'saas' && app?.saas && <p className="rounded-lg bg-kumo-tint px-3 py-2.5 text-sm text-kumo-subtle">{t('zt_saasKept')}</p>}

      {type !== 'bookmark' && <div className="grid gap-1.5">
        <span className="text-sm font-medium">{t('zt_allowedIdps')}</span>
        <p className="text-sm text-kumo-subtle">{t('zt_allowedIdpsHint')}</p>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {idps.map((idp) => <Checkbox key={idp.id} label={<span className="truncate">{idp.name}</span>} checked={allowedIdps.includes(idp.id)}
            onCheckedChange={(on) => setAllowedIdps(on ? [...allowedIdps, idp.id] : allowedIdps.filter((id) => id !== idp.id))} />)}
        </div>
        {check.field('allowedIdps').error && <p className="text-sm text-kumo-danger" role="alert">{check.field('allowedIdps').error}</p>}
        <Switch size="sm" label={t('zt_autoRedirect')} checked={autoRedirect} onCheckedChange={setAutoRedirect} />
        <p className="-mt-1 text-sm text-kumo-subtle">{t('zt_autoRedirectHint')}</p>
      </div>}
      <Switch size="sm" label={t('zt_launcherVisible')} checked={launcher} onCheckedChange={setLauncher} />

      <OrderedPicker label={t('zt_policies')} hint={t('zt_policiesHint')} value={policies} onChange={setPolicies} options={policyOptions}
        empty={t('zt_noPoliciesToAttach')} error={check.field('policies').error}
        render={(id) => {
          const info = policyInfo(id);
          return <>{info && <DecisionBadge decision={info.decision} />}<span className="truncate text-sm">{info?.name ?? id}</span></>;
        }} />

      {type === 'self_hosted' && <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span className="flex items-center gap-2">{t('zt_advanced')}{corsOn && !advanced && <Badge variant="outline">{t('zt_corsOn')}</Badge>}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-3 pt-3">
          <Switch size="sm" label={t('zt_cors')} checked={corsOn} onCheckedChange={setCorsOn} />
          <p className="-mt-1 text-sm text-kumo-subtle">{t('zt_corsHint')}</p>
          {corsOn && <>
            <Switch size="sm" label={t('zt_corsAllOrigins')} checked={cors.allowAllOrigins} onCheckedChange={(on) => setCors({ ...cors, allowAllOrigins: on })} />
            {!cors.allowAllOrigins && <InputArea label={t('zt_corsOrigins')} rows={2} className="fh-mono text-xs" value={origins} placeholder="https://example.com"
              onChange={(event) => setOrigins(event.target.value)} {...check.field('cors.allowedOrigins')} />}
            <Switch size="sm" label={t('zt_corsAllMethods')} checked={cors.allowAllMethods} onCheckedChange={(on) => setCors({ ...cors, allowAllMethods: on })} />
            {!cors.allowAllMethods && <div className="flex flex-wrap gap-3">
              {ACCESS_CORS_METHODS.map((method) => <Checkbox key={method} label={<span className="font-mono text-xs">{method}</span>}
                checked={cors.allowedMethods.includes(method)}
                onCheckedChange={(on) => setCors({ ...cors, allowedMethods: on ? [...cors.allowedMethods, method] : cors.allowedMethods.filter((item) => item !== method) })} />)}
            </div>}
            <Switch size="sm" label={t('zt_corsAllHeaders')} checked={cors.allowAllHeaders} onCheckedChange={(on) => setCors({ ...cors, allowAllHeaders: on })} />
            {!cors.allowAllHeaders && <Input label={t('zt_corsHeaders')} className="font-mono" value={headers} placeholder="Authorization, Content-Type"
              onChange={(event) => setHeaders(event.target.value)} />}
            <Switch size="sm" label={t('zt_corsCredentials')} checked={cors.allowCredentials} onCheckedChange={(on) => setCors({ ...cors, allowCredentials: on })} />
            <Input label={t('zt_corsMaxAge')} type="number" value={cors.maxAge ?? ''} placeholder="600" description={t('zt_corsMaxAgeHint')}
              onChange={(event) => setCors({ ...cors, maxAge: event.target.value === '' ? null : Number(event.target.value) })} {...check.field('cors.maxAge')} />
          </>}
        </Collapsible.Panel>
      </Collapsible.Root>}

      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={app ? t('save') : t('zt_createApp')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// One application
// =======================================================================================

function AppPolicies({ accountId, app, data, canWrite, onOpen }: {
  accountId: string;
  app: AccessApp;
  data: AccessData;
  canWrite: boolean;
  onOpen: (view: AccessView, id: string) => void;
}) {
  const { t } = useTranslation();
  const reusable = data.policies.data?.policies ?? [];
  const reorder = useMutation(optimistic(accessKeys.apps(accountId), (list: AppList, ids: string[]) => ({
    apps: list.apps.map((item) => item.id !== app.id ? item : {
      ...item,
      policies: ids.map((id, index) => {
        const known = item.policies.find((policy) => policy.id === id);
        const policy = reusable.find((candidate) => candidate.id === id);
        return known ? { ...known, precedence: index + 1 } : { id, name: policy?.name ?? id, decision: policy?.decision ?? 'allow', precedence: index + 1, reusable: true, groups: [] };
      }),
    }),
  }), {
    mutationFn: (ids: string[]) => accessApi.setAppPolicies(accountId, app.id, ids),
    invalidate: [accessKeys.policies(accountId)],
    failed: t('zt_policiesNotSaved'),
  }));
  const ids = app.policies.map((policy) => policy.id);
  const move = (index: number, by: number) => {
    const next = [...ids];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    reorder.mutate(next);
  };
  const available = reusable.filter((policy) => !ids.includes(policy.id));
  return <Panel title={t('zt_policies')} description={t('zt_policiesOrderHint')}>
    {app.policies.length === 0
      ? <EmptyState compact title={t('zt_noAppPolicies')} description={t(app.type === 'bookmark' ? 'zt_noAppPoliciesBookmark' : 'zt_noAppPoliciesHint')} />
      : <ol className="grid gap-1 px-2 pb-2">
        {app.policies.map((policy, index) => <li key={policy.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-kumo-tint">
          <span className="w-5 text-right text-xs text-kumo-subtle tabular-nums">{index + 1}</span>
          <DecisionBadge decision={policy.decision} />
          {policy.reusable
            ? <button type="button" className="min-w-0 cursor-pointer truncate text-left text-sm hover:underline" onClick={() => onOpen('policies', policy.id)}>{policy.name}</button>
            : <span className="min-w-0 truncate text-sm">{policy.name}</span>}
          {!policy.reusable && <Badge variant="outline">{t('zt_appScoped')}</Badge>}
          <span className="flex-1" />
          {canWrite && <>
            <Button size="xs" variant="ghost" shape="square" icon={ArrowUpIcon} aria-label={t('moveUp')} disabled={index === 0} onClick={() => move(index, -1)} />
            <Button size="xs" variant="ghost" shape="square" icon={ArrowDownIcon} aria-label={t('moveDown')} disabled={index === ids.length - 1} onClick={() => move(index, 1)} />
            <Button size="xs" variant="ghost" shape="square" icon={XIcon} aria-label={t('zt_detachPolicy', { name: policy.name })}
              onClick={() => reorder.mutate(ids.filter((id) => id !== policy.id))} />
          </>}
        </li>)}
      </ol>}
    {canWrite && app.type !== 'infrastructure' && <div className="border-t border-kumo-hairline px-4 py-3">
      <OrderedPickerAdd options={available.map((policy) => ({ value: policy.id, label: policy.name }))} onAdd={(id) => reorder.mutate([...ids, id])} />
    </div>}
  </Panel>;
}

function OrderedPickerAdd({ options, onAdd }: { options: Array<{ value: string; label: string }>; onAdd: (id: string) => void }) {
  const { t } = useTranslation();
  return <Select size="sm" aria-label={t('zt_attachPolicy')} value="" className="w-full sm:w-72" placeholder={options.length ? t('zt_attachPolicy') : t('zt_noPoliciesToAttach')}
    disabled={!options.length} options={options} onChange={(id) => id && onAdd(id)} />;
}

function AppDetail({ accountId, app, data, canWrite, onEdit, onDelete, onOpen }: {
  accountId: string;
  app: AccessApp;
  data: AccessData;
  canWrite: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onOpen: (view: AccessView, id: string) => void;
}) {
  const { t } = useTranslation();
  const idps = data.idps.data?.identityProviders ?? [];
  const idpName = (id: string) => idps.find((idp) => idp.id === id)?.name ?? id;
  const system = ACCESS_SYSTEM_APP_TYPES.includes(app.type);
  const cors = app.cors;
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{app.name}</span><Badge variant="neutral">{t('zt_type_' + app.type, { defaultValue: app.type })}</Badge></span>}
      description={t('zt_typeHint_' + app.type, { defaultValue: '' }) || undefined}
      actions={canWrite && <RowActions actions={[
        editable(app) && { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        !system && { label: t('zt_deleteApp'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}>
      <div className="p-4">
        <DetailList items={[
          app.type === 'bookmark'
            ? [t('zt_bookmarkUrl'), app.domain ? <a className="font-mono text-xs text-kumo-link hover:underline" href={/^https?:\/\//.test(app.domain) ? app.domain : `https://${app.domain}`} target="_blank" rel="noreferrer">{app.domain}</a> : '—']
            : app.destinations.length > 0 && [t('zt_destinations'), <span className="flex flex-wrap gap-1">
              {app.destinations.map((destination) => <code key={destination} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{destination}</code>)}
            </span>],
          app.otherDestinations > 0 && [t('zt_otherDestinations'), t('zt_otherDestinationsCount', { count: app.otherDestinations })],
          app.type !== 'bookmark' && Boolean(app.sessionDuration) && [t('zt_sessionDuration'), <span className="font-mono">{app.sessionDuration}</span>],
          app.type !== 'bookmark' && [t('zt_allowedIdps'), app.allowedIdps.length ? app.allowedIdps.map(idpName).join(', ') : <span className="text-kumo-subtle">{t('zt_allIdps')}</span>],
          app.autoRedirectToIdentity && [t('zt_autoRedirect'), t('zt_yes')],
          [t('zt_launcherVisible'), app.appLauncherVisible ? t('zt_yes') : t('zt_no')],
          cors && [t('zt_cors'), [
            cors.allowAllOrigins ? t('zt_corsAllOrigins') : cors.allowedOrigins.join(', '),
            cors.allowAllMethods ? t('zt_corsAllMethods') : cors.allowedMethods.join(' '),
            cors.allowCredentials && t('zt_corsCredentials'),
          ].filter(Boolean).join(' · ')],
          app.tags.length > 0 && [t('zt_tags'), app.tags.join(', ')],
          !!app.aud && [t('zt_aud'), <span className="flex min-w-0 items-center gap-1"><code className="truncate font-mono text-xs" title={app.aud}>{app.aud}</code><CopyButton text={app.aud} size="xs" /></span>],
          [t('zt_created'), <IsoDate value={app.createdAt} />],
        ]} />
      </div>
    </Panel>
    {app.saas && <Panel title={t('zt_saasTitle', { type: app.saas.authType.toUpperCase() })} description={t('zt_saasHint')}>
      <div className="p-4">
        <DetailList items={[
          !!app.saas.spEntityId && [t('zt_spEntityId'), <code className="font-mono text-xs break-all">{app.saas.spEntityId}</code>],
          !!app.saas.consumerServiceUrl && [t('zt_acsUrl'), <code className="font-mono text-xs break-all">{app.saas.consumerServiceUrl}</code>],
          !!app.saas.nameIdFormat && [t('zt_nameIdFormat'), app.saas.nameIdFormat],
          !!app.saas.idpEntityId && [t('zt_idpEntityId'), <span className="flex min-w-0 items-center gap-1"><code className="truncate font-mono text-xs">{app.saas.idpEntityId}</code><CopyButton text={app.saas.idpEntityId} size="xs" /></span>],
          !!app.saas.ssoEndpoint && [t('zt_ssoEndpoint'), <span className="flex min-w-0 items-center gap-1"><code className="truncate font-mono text-xs">{app.saas.ssoEndpoint}</code><CopyButton text={app.saas.ssoEndpoint} size="xs" /></span>],
          !!app.saas.clientId && [t('zt_clientId'), <code className="font-mono text-xs">{app.saas.clientId}</code>],
          app.saas.redirectUris.length > 0 && [t('zt_redirectUris'), app.saas.redirectUris.join(', ')],
        ]} />
      </div>
    </Panel>}
    <AppPolicies accountId={accountId} app={app} data={data} canWrite={canWrite} onOpen={onOpen} />
  </>;
}

// =======================================================================================
// Section
// =======================================================================================

export function AppsView({ accountId, data, canWrite, creating, onCreating, onOpen }: {
  accountId: string;
  data: AccessData;
  canWrite: boolean;
  creating: boolean;
  onCreating: (open: boolean) => void;
  onOpen: (view: AccessView, id: string) => void;
}) {
  const { t } = useTranslation();
  const search = accessRoute.useSearch();
  const navigate = accessRoute.useNavigate();
  const [editing, setEditing] = useState<AccessApp | null>(null);
  const apps = data.apps.data?.apps ?? [];
  const query = (search.q ?? '').trim().toLowerCase();
  const shown = query ? apps.filter((app) => `${app.name} ${app.type} ${app.domain ?? ''} ${app.destinations.join(' ')}`.toLowerCase().includes(query)) : apps;
  const selected = shown.find((app) => app.id === search.item) ?? shown[0];
  const select = (id: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: id }), replace: true });
  const setQuery = (q: string) => void navigate({ search: (prev) => ({ ...prev, q: q || undefined }), replace: true });

  const remove = (app: AccessApp) => {
    select(apps.find((candidate) => candidate.id !== app.id)?.id);
    deleteWithUndo<AppList>({
      queryKey: accessKeys.apps(accountId),
      hide: (list) => ({ apps: list.apps.filter((item) => item.id !== app.id) }),
      message: t('ux_deleted', { name: app.name }),
      commit: () => accessApi.removeApp(accountId, app.id),
      invalidate: [accessKeys.policies(accountId)],
    });
  };

  if (data.apps.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (data.apps.isError) return <div className="panel"><PanelError error={data.apps.error} retry={() => void data.apps.refetch()} /></div>;

  const dialog = (creating || editing) && canWrite && <AppDialog accountId={accountId} app={editing ?? undefined} data={data}
    onClose={() => { onCreating(false); setEditing(null); }}
    onSaved={(saved) => { onCreating(false); setEditing(null); select(saved.id); }} />;
  if (!apps.length) {
    return <>
      <div className="panel"><EmptyState primary icon={AppWindowIcon} title={t('zt_noApps')} description={t('zt_noAppsHint')}
        action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('zt_createApp')}</Button>} /></div>
      {dialog}
    </>;
  }
  return <>
    <SplitView listWidth="20rem" list={<div className="panel overflow-clip">
      <div className="border-b border-kumo-hairline p-2"><SearchField value={search.q ?? ''} onChange={setQuery} placeholder={t('zt_searchApps')} className="w-full" /></div>
      <div className="fh-list max-h-[calc(100dvh-18rem)] overflow-y-auto">
        {shown.map((app) => <ListItem key={app.id} selected={app.id === selected?.id} onSelect={() => select(app.id)} title={app.name}
          meta={<span className="truncate">{t('zt_type_' + app.type, { defaultValue: app.type })}{(app.destinations[0] ?? app.domain) ? ` · ${app.destinations[0] ?? app.domain}` : ''}</span>}
          trailing={<span className="text-xs text-kumo-subtle tabular-nums" title={t('zt_policyCount', { count: app.policies.length })}>{t('zt_policyCountShort', { count: app.policies.length })}</span>} />)}
        {!shown.length && <p className="px-3 py-6 text-center text-sm text-kumo-subtle">{t('zt_noMatch')}</p>}
      </div>
      <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('zt_appCount', { count: apps.length })}</div>
    </div>}>
      {selected && <AppDetail key={selected.id} accountId={accountId} app={selected} data={data} canWrite={canWrite} onOpen={onOpen}
        onEdit={() => setEditing(selected)} onDelete={() => remove(selected)} />}
    </SplitView>
    {dialog}
  </>;
}
