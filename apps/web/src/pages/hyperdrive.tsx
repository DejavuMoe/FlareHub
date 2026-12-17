import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowsCounterClockwiseIcon, CaretDownIcon, LightningIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  CreateHyperdriveSchema, defaultPort, HYPERDRIVE_DEFAULT_MAX_AGE, HYPERDRIVE_DEFAULT_SWR, HYPERDRIVE_MAX_AGE_LIMIT, HYPERDRIVE_MAX_CONNECTIONS,
  HYPERDRIVE_MIN_CONNECTIONS, UpdateHyperdriveSchema, type CreateHyperdriveInput, type HyperdriveOriginKind, type UpdateHyperdriveInput,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SplitView } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ProductUnavailable } from '../components/product-unavailable';
import { ErrorNotice, FormActions, Modal } from '../components/ui';
import { CopyButton, Panel, Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { hyperdriveApi, hyperdriveKeys, type HyperdriveConfig, type HyperdriveOverview } from '../lib/api-hyperdrive';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/hyperdrive');
const WRITE = 'platform:write' as const;
type Engine = 'postgres' | 'mysql';

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: hyperdriveKeys.overview(accountId) });
const engineOf = (config: HyperdriveConfig): Engine => (config.origin.scheme === 'mysql' ? 'mysql' : 'postgres');
const numberOrUndefined = (text: string) => (text.trim() === '' ? undefined : Number(text));

/** Where the database is, in one line. */
function originLine(config: HyperdriveConfig, t: TFunction) {
  const { origin } = config;
  if (origin.kind === 'vpc') return t('hd_viaVpc', { id: origin.serviceId ?? '—' });
  if (origin.kind === 'access') return t('hd_viaAccess', { host: origin.host ?? '—' });
  return `${origin.host ?? '—'}:${origin.port ?? '—'}`;
}

/** A Worker's binding to the configuration (wrangler.jsonc). */
const bindingSnippet = (config: HyperdriveConfig) => `{
  "hyperdrive": [
    { "binding": "HYPERDRIVE", "id": "${config.id}" }
  ]
}`;

/** How a Worker connects through the binding: the binding hands out its own connection string. */
const codeSnippet = (config: HyperdriveConfig) => engineOf(config) === 'mysql'
  ? `import { createConnection } from 'mysql2/promise';

const db = await createConnection({
  host: env.HYPERDRIVE.host, port: env.HYPERDRIVE.port,
  user: env.HYPERDRIVE.user, password: env.HYPERDRIVE.password,
  database: env.HYPERDRIVE.database, disableEval: true,
});`
  : `import postgres from 'postgres';

const sql = postgres(env.HYPERDRIVE.connectionString);`;

/** The origin's connection string with the password left as a placeholder, as `localConnectionString` takes it. */
function connectionTemplate(config: HyperdriveConfig) {
  const { origin } = config;
  const host = origin.kind === 'public' ? `${origin.host}:${origin.port}` : `${origin.host ?? 'localhost'}:${defaultPort(origin.scheme)}`;
  return `${origin.scheme}://${origin.user}:<password>@${host}/${origin.database}`;
}

/** The form's values for a configuration, used both to edit it and to change one setting in place. */
function toInput(config: HyperdriveConfig): UpdateHyperdriveInput {
  const { origin, caching } = config;
  return {
    name: config.name, scheme: origin.scheme, database: origin.database, user: origin.user, password: '',
    kind: origin.kind, host: origin.host ?? undefined, port: origin.port ?? undefined, accessClientId: origin.accessClientId ?? undefined,
    cachingDisabled: caching.disabled, maxAge: caching.maxAge ?? undefined, staleWhileRevalidate: caching.staleWhileRevalidate ?? undefined,
    originConnectionLimit: config.originConnectionLimit ?? undefined,
  };
}

// =======================================================================================
// Create or edit a configuration
// =======================================================================================

function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <fieldset className="grid gap-3">
    <legend className="mb-1 text-sm font-semibold">{title}</legend>
    {hint && <p className="-mt-1 text-sm text-kumo-subtle">{hint}</p>}
    {children}
  </fieldset>;
}

function ConfigDialog({ accountId, config, onClose, onSaved }: {
  accountId: string;
  config?: HyperdriveConfig;
  onClose: () => void;
  onSaved: (config: HyperdriveConfig) => void;
}) {
  const { t } = useTranslation();
  const editing = Boolean(config);
  const vpc = config?.origin.kind === 'vpc';
  const [name, setName] = useState(config?.name ?? '');
  const [engine, setEngine] = useState<Engine>(config ? engineOf(config) : 'postgres');
  const [database, setDatabase] = useState(config?.origin.database ?? '');
  const [user, setUser] = useState(config?.origin.user ?? '');
  const [password, setPassword] = useState('');
  const [kind, setKind] = useState<'public' | 'access'>(config?.origin.kind === 'access' ? 'access' : 'public');
  const [host, setHost] = useState(config?.origin.host ?? '');
  const [port, setPort] = useState(String(config?.origin.port ?? defaultPort('postgres')));
  const [clientId, setClientId] = useState(config?.origin.accessClientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [caching, setCaching] = useState(!(config?.caching.disabled ?? false));
  const [maxAge, setMaxAge] = useState(config?.caching.maxAge != null ? String(config.caching.maxAge) : '');
  const [swr, setSwr] = useState(config?.caching.staleWhileRevalidate != null ? String(config.caching.staleWhileRevalidate) : '');
  const [limit, setLimit] = useState(config?.originConnectionLimit != null ? String(config.originConnectionLimit) : '');
  const [advanced, setAdvanced] = useState(Boolean(limit));

  // `postgresql` and `postgres` mean the same; an existing configuration keeps the spelling it has.
  const scheme = engine === 'mysql' ? 'mysql' : config?.origin.scheme === 'postgresql' ? 'postgresql' : 'postgres';
  const originKind: HyperdriveOriginKind = vpc ? 'vpc' : kind;
  const values: UpdateHyperdriveInput = {
    name, scheme, database, user, password, kind: originKind,
    host: vpc ? undefined : host, port: originKind === 'public' ? numberOrUndefined(port) : undefined,
    accessClientId: originKind === 'access' ? clientId : undefined, accessClientSecret: originKind === 'access' && clientSecret ? clientSecret : undefined,
    cachingDisabled: !caching, maxAge: caching ? numberOrUndefined(maxAge) : undefined, staleWhileRevalidate: caching ? numberOrUndefined(swr) : undefined,
    originConnectionLimit: numberOrUndefined(limit),
  };
  const moved = config && !vpc && (kind !== config.origin.kind || host.trim().toLowerCase() !== (config.origin.host ?? '')
    || (kind === 'access' && clientId.trim() !== (config.origin.accessClientId ?? '')));

  const save = useMutation({
    mutationFn: async (input: UpdateHyperdriveInput) => (config
      ? (await hyperdriveApi.update(accountId, config.id, input)).config
      : (await hyperdriveApi.create(accountId, input as CreateHyperdriveInput)).config),
    onSuccess: async (saved) => {
      notify.success(editing ? t('saved') : t('hd_created', { name: saved.name }), editing ? saved.name : undefined);
      onSaved(saved);
      await refresh(accountId);
    },
  });
  const check = useFormCheck(editing ? UpdateHyperdriveSchema : CreateHyperdriveSchema, values as CreateHyperdriveInput, save.error);
  const initial = config ? toInput(config) : null;
  const dirty = initial
    ? JSON.stringify({ ...values, password: undefined, accessClientSecret: undefined }) !== JSON.stringify({ ...initial, password: undefined, accessClientSecret: undefined })
      || Boolean(password || clientSecret)
    : Boolean(name.trim() || host.trim() || database.trim() || password);

  return <Modal title={editing ? t('hd_edit') : t('hd_create')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-5" noValidate onSubmit={check.submit((input) => save.mutate(input as UpdateHyperdriveInput))}>
      <Input label={t('hd_name')} value={name} autoFocus={!editing} autoComplete="off" spellCheck={false} placeholder="orders-db"
        description={t('hd_nameHint')} onChange={(event) => setName(event.target.value)} {...check.field('name')} />

      <Group title={t('hd_database')}>
        <Segmented label={t('hd_engine')} size="base" fullWidth value={engine} onChange={(next) => {
          setEngine(next);
          if (port === String(defaultPort(engine === 'mysql' ? 'mysql' : 'postgres'))) setPort(String(defaultPort(next)));
        }} options={[{ value: 'postgres', label: 'PostgreSQL' }, { value: 'mysql', label: 'MySQL' }]} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Input label={t('hd_databaseName')} value={database} autoComplete="off" spellCheck={false} placeholder={engine === 'mysql' ? 'mysql' : 'postgres'}
            onChange={(event) => setDatabase(event.target.value)} {...check.field('database')} />
          <Input label={t('hd_user')} value={user} autoComplete="off" spellCheck={false} placeholder="app"
            onChange={(event) => setUser(event.target.value)} {...check.field('user')} />
        </div>
        <SensitiveInput label={t('hd_password')} value={password} onValueChange={setPassword} autoComplete="new-password"
          description={editing ? t('hd_passwordKeep') : t('hd_passwordHint')} {...check.field('password')} />
      </Group>

      <Group title={t('hd_location')} hint={vpc ? t('hd_vpcHint') : t('hd_kindHint_' + kind)}>
        {vpc
          ? <code className="rounded-lg bg-kumo-tint px-3 py-2 font-mono text-xs">{config?.origin.serviceId}</code>
          : <>
            <Segmented label={t('hd_location')} size="base" fullWidth value={kind} onChange={setKind}
              options={[{ value: 'public', label: t('hd_kind_public') }, { value: 'access', label: t('hd_kind_access') }]} />
            <div className={kind === 'public' ? 'grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]' : 'grid gap-3'}>
              <Input label={t('hd_host')} value={host} autoComplete="off" spellCheck={false} placeholder={kind === 'public' ? 'db.example.com' : 'db.internal.example.com'}
                onChange={(event) => setHost(event.target.value)} {...check.field('host')} />
              {kind === 'public' && <Input label={t('hd_port')} inputMode="numeric" value={port} onChange={(event) => setPort(event.target.value)} {...check.field('port')} />}
            </div>
            {kind === 'access' && <>
              <Input label={t('hd_clientId')} value={clientId} autoComplete="off" spellCheck={false} placeholder="0123456789abcdef.access"
                onChange={(event) => setClientId(event.target.value)} {...check.field('accessClientId')} />
              <SensitiveInput label={t('hd_clientSecret')} value={clientSecret} onValueChange={setClientSecret} autoComplete="new-password"
                description={!editing ? t('hd_clientSecretHint') : moved ? t('hd_clientSecretAgain') : t('hd_clientSecretKeep')} {...check.field('accessClientSecret')} />
            </>}
          </>}
      </Group>

      <Group title={t('hd_caching')}>
        <Switch size="sm" label={t('hd_cachingOn')} checked={caching} onCheckedChange={setCaching} />
        <p className="-mt-1 text-sm text-kumo-subtle">{caching ? t('hd_cachingOnHint') : t('hd_cachingOffHint')}</p>
        {caching && <div className="grid gap-3 sm:grid-cols-2">
          <Input label={t('hd_maxAge')} inputMode="numeric" value={maxAge} placeholder={String(HYPERDRIVE_DEFAULT_MAX_AGE)}
            description={t('hd_maxAgeHint', { max: HYPERDRIVE_MAX_AGE_LIMIT })} onChange={(event) => setMaxAge(event.target.value)} {...check.field('maxAge')} />
          <Input label={t('hd_swr')} inputMode="numeric" value={swr} placeholder={String(HYPERDRIVE_DEFAULT_SWR)}
            description={t('hd_swrHint')} onChange={(event) => setSwr(event.target.value)} {...check.field('staleWhileRevalidate')} />
        </div>}
      </Group>

      <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span className="flex items-center gap-2">{t('hd_advanced')}{limit && !advanced && <Badge variant="outline">{t('hd_limitValue', { count: Number(limit) })}</Badge>}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-3 pt-3">
          <Input label={t('hd_connectionLimit')} inputMode="numeric" value={limit} placeholder={t('hd_connectionLimitDefault')}
            description={t('hd_connectionLimitHint', { min: HYPERDRIVE_MIN_CONNECTIONS, max: HYPERDRIVE_MAX_CONNECTIONS })}
            onChange={(event) => setLimit(event.target.value)} {...check.field('originConnectionLimit')} />
        </Collapsible.Panel>
      </Collapsible.Root>

      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={editing ? t('save') : t('hd_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// One configuration
// =======================================================================================

function Snippet({ title, text }: { title: string; text: string }) {
  return <div className="grid gap-1.5">
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs font-medium text-kumo-subtle">{title}</span>
      <CopyButton text={text} size="xs" />
    </div>
    <pre className="overflow-x-auto rounded-lg bg-kumo-tint p-3 font-mono text-xs leading-5 whitespace-pre">{text}</pre>
  </div>;
}

function ConfigDetail({ accountId, config, canWrite, onEdit, onDelete }: {
  accountId: string;
  config: HyperdriveConfig;
  canWrite: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const key = hyperdriveKeys.overview(accountId);
  const restart = useMutation({
    mutationFn: () => hyperdriveApi.restart(accountId, config.id),
    onSuccess: () => { notify.success(t('hd_restarted', { name: config.name })); void refresh(accountId); },
    onError: (error) => notify.error(t('hd_restartFailed'), error instanceof Error ? error.message : undefined),
  });
  // Caching is switched in place: the list shows the change at once and goes back if Cloudflare refuses it.
  const toggleCaching = useMutation({
    mutationFn: (disabled: boolean) => hyperdriveApi.update(accountId, config.id, { ...toInput(config), cachingDisabled: disabled }),
    onMutate: async (disabled) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<HyperdriveOverview>(key);
      queryClient.setQueryData<HyperdriveOverview>(key, (data) => data?.available
        ? { ...data, configs: data.configs.map((item) => item.id === config.id ? { ...item, caching: { ...item.caching, disabled } } : item) }
        : data);
      return { previous };
    },
    onError: (error, _disabled, context) => {
      queryClient.setQueryData(key, context?.previous);
      notify.error(t('hd_cachingFailed'), error instanceof Error ? error.message : undefined);
    },
    onSettled: () => void refresh(accountId),
  });
  const { origin, caching, mtls } = config;
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{config.name}</span>
      <Badge variant="neutral">{engineOf(config) === 'mysql' ? 'MySQL' : 'PostgreSQL'}</Badge></span>}
      description={<code className="font-mono text-xs">{config.id}</code>}
      actions={canWrite && <RowActions actions={[
        { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: t('hd_restart'), icon: ArrowsCounterClockwiseIcon, onSelect: () => restart.mutate(), disabled: restart.isPending },
        { label: t('hd_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}>
      <div className="p-4">
        <DetailList items={[
          [t('hd_location'), <span className="font-mono text-xs">{originLine(config, t)}</span>],
          [t('hd_databaseName'), <span className="font-mono text-xs">{origin.database}</span>],
          [t('hd_user'), <span className="font-mono text-xs">{origin.user}</span>],
          [t('hd_password'), <span className="text-kumo-subtle">{t('hd_writeOnly')}</span>],
          origin.kind === 'access' && [t('hd_clientId'), <span className="font-mono text-xs break-all">{origin.accessClientId}</span>],
          mtls && [t('hd_mtls'), <span className="grid gap-0.5 text-xs">
            {mtls.sslmode && <span>{t('hd_sslmode')}: <code className="font-mono">{mtls.sslmode}</code></span>}
            {mtls.caCertificateId && <span>{t('hd_caCert')}: <code className="font-mono">{mtls.caCertificateId}</code></span>}
            {mtls.mtlsCertificateId && <span>{t('hd_clientCert')}: <code className="font-mono">{mtls.mtlsCertificateId}</code></span>}
          </span>],
          config.integration && [t('hd_integration'), `PlanetScale · ${config.integration.organization}/${config.integration.database} (${config.integration.branch})`],
          [t('hd_connectionLimit'), config.originConnectionLimit ?? t('hd_connectionLimitDefault')],
          [t('hd_createdOn'), <IsoDate value={config.createdOn} />],
          Boolean(config.modifiedOn) && config.modifiedOn !== config.createdOn && [t('hd_modifiedOn'), <IsoDate value={config.modifiedOn} />],
          Boolean(config.restartedOn) && [t('hd_restartedOn'), <IsoDate value={config.restartedOn} />],
        ]} />
      </div>
    </Panel>

    <Panel title={t('hd_caching')} description={caching.disabled ? t('hd_cachingOffHint') : t('hd_cachingOnHint')}
      actions={<Switch size="sm" label={t('hd_cachingOn')} checked={!caching.disabled} disabled={!canWrite || toggleCaching.isPending}
        onCheckedChange={(on) => toggleCaching.mutate(!on)} />}>
      {!caching.disabled && <div className="p-4">
        <DetailList items={[
          [t('hd_maxAge'), t('hd_seconds', { count: caching.maxAge ?? HYPERDRIVE_DEFAULT_MAX_AGE })],
          [t('hd_swr'), t('hd_seconds', { count: caching.staleWhileRevalidate ?? HYPERDRIVE_DEFAULT_SWR })],
        ]} />
      </div>}
    </Panel>

    <Panel title={t('hd_connect')} description={t('hd_connectHint')}>
      <div className="grid gap-4 p-4">
        <Snippet title={t('hd_bindingConfig')} text={bindingSnippet(config)} />
        <Snippet title={t('hd_workerCode')} text={codeSnippet(config)} />
        <Snippet title={t('hd_localTemplate')} text={connectionTemplate(config)} />
        <p className="text-sm text-kumo-subtle">{t('hd_localTemplateHint')}</p>
      </div>
    </Panel>
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

type Dialog = { kind: 'create' } | { kind: 'edit'; config: HyperdriveConfig };

function HyperdriveConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const overview = useQuery({ queryKey: hyperdriveKeys.overview(accountId), queryFn: ({ signal }) => hyperdriveApi.overview(accountId, signal) });
  const configs = overview.data?.available ? overview.data.configs : [];
  const selected = configs.find((config) => config.id === search.item) ?? configs[0];
  const select = (id: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: id }) });
  const open = creating ? { kind: 'create' as const } : dialog;
  const close = () => { onCreating(false); setDialog(null); };

  const remove = (config: HyperdriveConfig) => {
    select(configs.find((candidate) => candidate.id !== config.id)?.id);
    deleteWithUndo<HyperdriveOverview>({
      queryKey: hyperdriveKeys.overview(accountId),
      hide: (data) => (data.available ? { ...data, configs: data.configs.filter((item) => item.id !== config.id) } : data),
      message: t('ux_deleted', { name: config.name }),
      commit: () => hyperdriveApi.remove(accountId, config.id),
    });
  };

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-64 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!overview.data.available) return <ProductUnavailable product="Hyperdrive" message={overview.data.message} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('hd_create')}</Button>;
  return <>
    {!configs.length
      ? <div className="panel"><EmptyState primary icon={LightningIcon} title={t('hd_none')} description={t('hd_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {configs.map((config) => <ListItem key={config.id} selected={config.id === selected?.id} onSelect={() => select(config.id)}
            title={config.name}
            meta={<span className="truncate">{engineOf(config) === 'mysql' ? 'MySQL' : 'PostgreSQL'} · {originLine(config, t)}</span>}
            trailing={config.caching.disabled ? <Badge variant="outline">{t('hd_noCache')}</Badge> : undefined} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('hd_count', { count: configs.length })}</div>
      </div>}>
        {selected && <ConfigDetail key={selected.id} accountId={accountId} config={selected} canWrite={canWrite}
          onEdit={() => setDialog({ kind: 'edit', config: selected })} onDelete={() => remove(selected)} />}
      </SplitView>}
    {open && canWrite && <ConfigDialog accountId={accountId} config={open.kind === 'edit' ? open.config : undefined} onClose={close}
      onSaved={(saved) => { close(); select(saved.id); }} />}
  </>;
}

/** The header's create button, gone where Cloudflare refuses Hyperdrive to the account. */
function CreateButton({ accountId, onClick }: { accountId: string; onClick: () => void }) {
  const { t } = useTranslation();
  const overview = useQuery({ queryKey: hyperdriveKeys.overview(accountId), queryFn: ({ signal }) => hyperdriveApi.overview(accountId, signal) });
  if (overview.data && !overview.data.available) return null;
  return <Button variant="primary" icon={PlusIcon} onClick={onClick}>{t('hd_create')}</Button>;
}

export function HyperdrivePage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_hyperdrive')} description={t('hd_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(accountId, canWrite) => canWrite && <CreateButton accountId={accountId} onClick={() => setCreating(true)} />}>
    {(accountId) => <HyperdriveConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
