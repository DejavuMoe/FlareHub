import { Badge } from '@cloudflare/kumo/components/badge';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowSquareOutIcon, LockKeyIcon, PencilSimpleIcon, PlusIcon, ProhibitInsetIcon } from '@phosphor-icons/react';
import { UpdateAccessOrganizationSchema, type AccessOrganization } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { EmptyState, SkeletonBlock } from '../components/layout';
import { AccountPage } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal } from '../components/ui';
import { CopyButton, Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { accessApi, accessKeys } from '../lib/api-access';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { ACCESS_VIEWS, ACCESS_WRITE, accessRoute, useAccessData, type AccessView } from './access/access-ui';
import { AppsView } from './access/apps-view';
import { IdpsView } from './access/idps-view';
import { GroupsView, PoliciesView } from './access/rules-views';
import { TokensView } from './access/tokens-view';

/** Where an account sets up Zero Trust (picks its team name) in Cloudflare's dashboard. */
const ZERO_TRUST_DASHBOARD = 'https://one.dash.cloudflare.com/';

const overviewQuery = (accountId: string) => ({ queryKey: accessKeys.overview(accountId), queryFn: ({ signal }: { signal: AbortSignal }) => accessApi.overview(accountId, signal) });
const viewOf = (value: string | undefined): AccessView => ACCESS_VIEWS.find((view) => view === value) ?? 'apps';

// =======================================================================================
// Organization
// =======================================================================================

function LoginPageDialog({ accountId, organization, onClose }: { accountId: string; organization: AccessOrganization; onClose: () => void }) {
  const { t } = useTranslation();
  const design = organization.loginDesign;
  const [name, setName] = useState(organization.name);
  const [backgroundColor, setBackgroundColor] = useState(design.backgroundColor ?? '');
  const [textColor, setTextColor] = useState(design.textColor ?? '');
  const [headerText, setHeaderText] = useState(design.headerText ?? '');
  const [footerText, setFooterText] = useState(design.footerText ?? '');
  const values = { name, loginDesign: { backgroundColor, textColor, headerText, footerText } };
  const initial = useRef(JSON.stringify(values));
  const save = useMutation({
    mutationFn: (input: typeof values) => accessApi.updateOrganization(accountId, input),
    onSuccess: (result) => {
      queryClient.setQueryData(accessKeys.overview(accountId), { available: true, organization: result.organization });
      notify.success(t('saved'), result.organization.name);
      onClose();
    },
  });
  const check = useFormCheck(UpdateAccessOrganizationSchema, values, save.error);
  const color = (label: string, value: string, set: (value: string) => void, path: string) => <div className="flex items-end gap-2">
    <Input label={label} value={value} placeholder="#1f6feb" className="font-mono" autoComplete="off" spellCheck={false}
      onChange={(event) => set(event.target.value)} {...check.field(path)} />
    <input type="color" aria-label={label} className="mb-0.5 h-9 w-10 flex-none cursor-pointer rounded-md border border-kumo-hairline bg-transparent"
      value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#000000'} onChange={(event) => set(event.target.value)} />
  </div>;
  return <Modal title={t('zt_loginPage')} description={t('zt_loginPageHint')} onClose={onClose} busy={save.isPending} dirty={JSON.stringify(values) !== initial.current}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input as typeof values))}>
      <Input label={t('zt_orgName')} value={name} autoComplete="off" onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <div className="grid gap-3 sm:grid-cols-2">
        {color(t('zt_backgroundColor'), backgroundColor, setBackgroundColor, 'loginDesign.backgroundColor')}
        {color(t('zt_textColor'), textColor, setTextColor, 'loginDesign.textColor')}
      </div>
      <Input label={t('zt_headerText')} value={headerText} autoComplete="off" description={t('zt_optional')} onChange={(event) => setHeaderText(event.target.value)} {...check.field('loginDesign.headerText')} />
      <Input label={t('zt_footerText')} value={footerText} autoComplete="off" description={t('zt_optional')} onChange={(event) => setFooterText(event.target.value)} {...check.field('loginDesign.footerText')} />
      <div className="grid place-items-center gap-1 rounded-lg px-4 py-5 text-center text-sm ring ring-kumo-hairline"
        style={{ background: backgroundColor || undefined, color: textColor || undefined }} aria-hidden>
        <span className="font-semibold">{headerText || name}</span>
        <span className="rounded-md border border-current px-3 py-1 text-xs opacity-80">{t('zt_previewSignIn')}</span>
        {footerText && <span className="text-xs opacity-70">{footerText}</span>}
      </div>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function OrganizationBar({ accountId, organization, canWrite }: { accountId: string; organization: AccessOrganization; canWrite: boolean }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const design = organization.loginDesign;
  return <div className="panel flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
    <div className="grid min-w-0 gap-0.5">
      <span className="text-xs text-kumo-subtle">{t('zt_teamDomain')}</span>
      <span className="flex min-w-0 items-center gap-1">
        <code className="truncate font-mono text-sm font-medium">{organization.authDomain}</code>
        <CopyButton text={organization.authDomain} size="xs" />
      </span>
    </div>
    <div className="grid min-w-0 gap-0.5">
      <span className="text-xs text-kumo-subtle">{t('zt_orgName')}</span>
      <span className="truncate text-sm">{organization.name || '—'}</span>
    </div>
    {organization.sessionDuration && <div className="grid gap-0.5">
      <span className="text-xs text-kumo-subtle">{t('zt_globalSession')}</span>
      <span className="font-mono text-sm">{organization.sessionDuration}</span>
    </div>}
    <div className="grid gap-0.5">
      <span className="text-xs text-kumo-subtle">{t('zt_loginPage')}</span>
      <span className="flex items-center gap-1.5 text-sm">
        <span className="inline-block size-4 rounded ring ring-kumo-hairline" style={{ background: design.backgroundColor ?? undefined }} aria-hidden />
        <span className="inline-block size-4 rounded ring ring-kumo-hairline" style={{ background: design.textColor ?? undefined }} aria-hidden />
        <span className="truncate text-kumo-subtle">{design.headerText ?? t('zt_defaultDesign')}</span>
      </span>
    </div>
    {organization.isUiReadOnly && <Badge variant="outline">{t('zt_dashboardLocked')}</Badge>}
    <span className="flex-1" />
    {canWrite && <Button size="sm" icon={PencilSimpleIcon} onClick={() => setEditing(true)}>{t('zt_editLoginPage')}</Button>}
    {editing && <LoginPageDialog accountId={accountId} organization={organization} onClose={() => setEditing(false)} />}
  </div>;
}

// =======================================================================================
// Page
// =======================================================================================

function AccessConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = accessRoute.useSearch();
  const navigate = accessRoute.useNavigate();
  const canWrite = useCan(ACCESS_WRITE);
  const overview = useQuery(overviewQuery(accountId));
  const available = overview.data?.available === true;
  const data = useAccessData(accountId, available);
  const view = viewOf(search.view);
  // Each section keeps its own place: the other section's selection and search do not carry over.
  const setView = (next: AccessView) => {
    onCreating(false);
    void navigate({ search: (prev) => ({ account: prev.account, view: next === 'apps' ? undefined : next }), replace: true });
  };
  const open = (next: AccessView, id: string) => void navigate({ search: (prev) => ({ account: prev.account, view: next === 'apps' ? undefined : next, item: id }) });

  if (overview.isPending) return <><SkeletonBlock className="h-16 rounded-xl" /><SkeletonBlock className="h-72 rounded-xl" /></>;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!overview.data.available) {
    const refused = overview.data.reason === 'refused';
    return <div className="panel">
      <EmptyState icon={refused ? ProhibitInsetIcon : LockKeyIcon} title={t(refused ? 'zt_refused' : 'zt_noOrganization')}
        description={<span className="grid gap-2">
          <span>{t(refused ? 'zt_refusedHint' : 'zt_noOrganizationHint')}</span>
          <span className="font-mono text-xs text-kumo-subtle">{overview.data.message}</span>
        </span>}
        action={!refused && <LinkButton href={ZERO_TRUST_DASHBOARD} external variant="primary" icon={ArrowSquareOutIcon}>{t('zt_setUp')}</LinkButton>} />
    </div>;
  }

  const props = { accountId, data, canWrite, creating, onCreating, onOpen: open };
  return <>
    <OrganizationBar accountId={accountId} organization={overview.data.organization} canWrite={canWrite} />
    <Segmented label={t('zt_sections')} value={view} onChange={setView} size="base" className="justify-self-start"
      options={ACCESS_VIEWS.map((value) => ({ value, label: t('zt_view_' + value) }))} />
    {view === 'apps' ? <AppsView {...props} />
      : view === 'policies' ? <PoliciesView {...props} />
        : view === 'groups' ? <GroupsView {...props} />
          : view === 'tokens' ? <TokensView {...props} />
            : <IdpsView {...props} authDomain={overview.data.organization.authDomain} />}
  </>;
}

/** The page's primary action for the open section, once the account has Zero Trust. */
function CreateAction({ accountId, onCreate }: { accountId: string; onCreate: () => void }) {
  const { t } = useTranslation();
  const search = accessRoute.useSearch();
  const overview = useQuery(overviewQuery(accountId));
  if (overview.data?.available !== true) return null;
  const label = { apps: 'zt_createApp', policies: 'zt_createPolicy', groups: 'zt_createGroup', tokens: 'zt_createToken', idps: 'zt_addIdp' }[viewOf(search.view)];
  return <Button variant="primary" icon={PlusIcon} onClick={onCreate}>{t(label)}</Button>;
}

export function AccessPage() {
  const { t } = useTranslation();
  const search = accessRoute.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_access')} description={t('zt_accessDescription')} account={search.account} needs={[ACCESS_WRITE]}
    actions={(accountId, canWrite) => canWrite && <CreateAction accountId={accountId} onCreate={() => setCreating(true)} />}>
    {(accountId) => <AccessConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
