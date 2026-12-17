import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowsClockwiseIcon, CaretDownIcon, EyeIcon, PencilSimpleIcon, PlusIcon, PuzzlePieceIcon, TrashIcon, WarningIcon } from '@phosphor-icons/react';
import {
  CreateTurnstileWidgetSchema, TURNSTILE_CLEARANCE_LEVELS, TURNSTILE_MAX_DOMAINS, TURNSTILE_MODES,
  type CreateTurnstileWidgetInput, type TurnstileClearanceLevel, type TurnstileMode, type TurnstileRegion,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SplitView } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, Panel, Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { turnstileApi, turnstileKeys, type TurnstileWidget, type WidgetWithSecret } from '../lib/api-turnstile';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/turnstile');
const WRITE = 'rulesets:write' as const;
type WidgetList = { widgets: TurnstileWidget[] };

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: turnstileKeys.widgets(accountId) });

/** The HTML a page embeds and the call its server makes, ready to paste. */
const embedSnippet = (sitekey: string) => `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<div class="cf-turnstile" data-sitekey="${sitekey}"></div>`;
const verifySnippet = `curl -X POST https://challenges.cloudflare.com/turnstile/v0/siteverify \\
  -d secret="$TURNSTILE_SECRET" \\
  -d response="$CF_TURNSTILE_RESPONSE"`;

const splitDomains = (text: string) => text.split(/[\s,]+/).map((domain) => domain.trim()).filter(Boolean);

// =======================================================================================
// A secret, shown once
// =======================================================================================

function SecretDialog({ title, description, result, onClose }: { title: string; description: string; result: WidgetWithSecret; onClose: () => void }) {
  const { t } = useTranslation();
  return <Modal title={title} description={description} onClose={onClose}>
    <div className="grid gap-4">
      <KeyRow label={t('ts_sitekey')} value={result.widget.sitekey} />
      <KeyRow label={t('ts_secret')} value={result.secret} />
      <p className="flex gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm text-kumo-default">
        <WarningIcon size={16} className="mt-0.5 flex-none text-kumo-warning" aria-hidden />{t('ts_secretOnce')}
      </p>
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t('ts_secretSaved')}</Button></div>
    </div>
  </Modal>;
}

function KeyRow({ label, value }: { label: string; value: string }) {
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium">{label}</span>
    <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-2">
      <code className="min-w-0 flex-1 truncate font-mono text-xs" title={value}>{value}</code>
      <CopyButton text={value} size="xs" />
    </div>
  </div>;
}

// =======================================================================================
// Create or edit a widget
// =======================================================================================

/** A visible heading and a hint around a segmented choice (the control names itself for screen readers). */
function ChoiceField({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium" aria-hidden>{label}</span>
    {children}
    <p className="text-sm text-kumo-subtle">{hint}</p>
  </div>;
}

function WidgetDialog({ accountId, widget, onClose, onCreated }: {
  accountId: string;
  widget?: TurnstileWidget;
  onClose: () => void;
  onCreated: (result: WidgetWithSecret) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(widget?.name ?? '');
  const [domains, setDomains] = useState((widget?.domains ?? []).join('\n'));
  const [mode, setMode] = useState<TurnstileMode>(widget?.mode ?? 'managed');
  const [clearanceLevel, setClearanceLevel] = useState<TurnstileClearanceLevel>(widget?.clearanceLevel ?? 'no_clearance');
  const [region, setRegion] = useState<TurnstileRegion>(widget?.region ?? 'world');
  const [botFightMode, setBotFightMode] = useState(widget?.botFightMode ?? false);
  const [ephemeralId, setEphemeralId] = useState(widget?.ephemeralId ?? false);
  const [offlabel, setOfflabel] = useState(widget?.offlabel ?? false);
  const enterprise = botFightMode || ephemeralId || offlabel;
  const [advanced, setAdvanced] = useState(enterprise);
  // One schema checks both forms: the region is ignored when editing, as it is fixed at creation.
  const values = { name, domains: splitDomains(domains), mode, clearanceLevel, botFightMode, ephemeralId, offlabel, region };

  const save = useMutation({
    mutationFn: async ({ region: chosen, ...input }: CreateTurnstileWidgetInput) => (widget
      ? { widget: (await turnstileApi.update(accountId, widget.sitekey, input)).widget, secret: null }
      : await turnstileApi.create(accountId, { ...input, region: chosen })),
    onSuccess: async (result) => {
      if (result.secret) onCreated(result as WidgetWithSecret);
      else {
        notify.success(t('saved'), result.widget.name);
        onClose();
      }
      await refresh(accountId);
    },
  });
  const check = useFormCheck(CreateTurnstileWidgetSchema, values, save.error);
  const dirty = widget
    ? name !== widget.name || domains !== widget.domains.join('\n') || mode !== widget.mode || clearanceLevel !== widget.clearanceLevel
      || botFightMode !== widget.botFightMode || ephemeralId !== widget.ephemeralId || offlabel !== widget.offlabel
    : Boolean(name.trim() || domains.trim());

  return <Modal title={widget ? t('ts_edit') : t('ts_create')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('ts_name')} value={name} autoFocus={!widget} autoComplete="off" placeholder={t('ts_namePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <InputArea label={t('ts_domains')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={domains}
        placeholder={'example.org\nshop.example.org'} description={t('ts_domainsHint', { count: TURNSTILE_MAX_DOMAINS })}
        onChange={(event) => setDomains(event.target.value)} {...check.field('domains')} />
      <ChoiceField label={t('ts_mode')} hint={t('ts_modeHint_' + mode)}>
        <Segmented label={t('ts_mode')} size="base" fullWidth value={mode} onChange={setMode}
          options={TURNSTILE_MODES.map((value) => ({ value, label: t('ts_mode_' + value) }))} />
      </ChoiceField>
      <Select label={t('ts_clearance')} value={clearanceLevel} onChange={(next) => setClearanceLevel(next as TurnstileClearanceLevel)}
        description={t('ts_clearanceHint')} options={TURNSTILE_CLEARANCE_LEVELS.map((value) => ({ value, label: t('ts_clearance_' + value) }))} />
      {!widget && <>
        <ChoiceField label={t('ts_region')} hint={t('ts_regionHint')}>
          <Segmented label={t('ts_region')} size="base" fullWidth value={region} onChange={setRegion}
            options={[{ value: 'world', label: t('ts_region_world') }, { value: 'china', label: t('ts_region_china') }]} />
        </ChoiceField>
      </>}
      <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span className="flex items-center gap-2">{t('ts_enterprise')}{enterprise && !advanced && <Badge variant="outline">{t('ts_enterpriseOn')}</Badge>}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-3 pt-3">
          <p className="text-sm text-kumo-subtle">{t('ts_enterpriseHint')}</p>
          <Switch size="sm" label={t('ts_botFightMode')} checked={botFightMode} onCheckedChange={setBotFightMode} />
          <Switch size="sm" label={t('ts_ephemeralId')} checked={ephemeralId} onCheckedChange={setEphemeralId} />
          <Switch size="sm" label={t('ts_offlabel')} checked={offlabel} onCheckedChange={setOfflabel} />
        </Collapsible.Panel>
      </Collapsible.Root>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={widget ? t('save') : t('ts_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Rotate the secret
// =======================================================================================

function RotateDialog({ accountId, widget, onClose, onRotated }: {
  accountId: string;
  widget: TurnstileWidget;
  onClose: () => void;
  onRotated: (result: WidgetWithSecret) => void;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(false);
  const rotate = useMutation({
    mutationFn: () => turnstileApi.rotate(accountId, widget.sitekey, now),
    onSuccess: onRotated,
  });
  return <Modal title={t('ts_rotateTitle', { name: widget.name })} description={t('ts_rotateHint')} onClose={onClose} busy={rotate.isPending}>
    <div className="grid gap-4">
      <Switch size="sm" label={t('ts_invalidateNow')} checked={now} onCheckedChange={setNow} />
      <p className={'-mt-2 text-sm ' + (now ? 'text-kumo-danger' : 'text-kumo-subtle')}>{now ? t('ts_invalidateNowHint') : t('ts_graceHint')}</p>
      <ErrorNotice error={rotate.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={rotate.isPending}>{t('cancel')}</Button>
        <Button variant={now ? 'destructive' : 'primary'} icon={ArrowsClockwiseIcon} loading={rotate.isPending} onClick={() => rotate.mutate()}>
          {t('ts_rotate')}
        </Button>
      </div>
    </div>
  </Modal>;
}

// =======================================================================================
// One widget
// =======================================================================================

function SecretRow({ accountId, widget, canWrite }: { accountId: string; widget: TurnstileWidget; canWrite: boolean }) {
  const { t } = useTranslation();
  const reveal = useMutation({ mutationFn: () => turnstileApi.reveal(accountId, widget.sitekey) });
  if (reveal.data) return <KeyRow label={t('ts_secret')} value={reveal.data.secret} />;
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium">{t('ts_secret')}</span>
    <div className="flex flex-wrap items-center gap-2">
      <code className="rounded-lg bg-kumo-tint px-3 py-2 font-mono text-xs tracking-widest text-kumo-subtle"><span aria-hidden>••••••••••••••••</span><span className="sr-only">{t('ts_secretHidden')}</span></code>
      {canWrite && <Button size="sm" icon={EyeIcon} loading={reveal.isPending} onClick={() => reveal.mutate()}>{t('ts_reveal')}</Button>}
    </div>
    <span className="text-xs text-kumo-subtle">{canWrite ? t('ts_revealHint') : t('ts_revealNeedsWrite')}</span>
    {reveal.isError && <ErrorNotice error={reveal.error} />}
  </div>;
}

function WidgetDetail({ accountId, widget, canWrite, onEdit, onRotate, onDelete }: {
  accountId: string;
  widget: TurnstileWidget;
  canWrite: boolean;
  onEdit: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const enterprise = [widget.botFightMode && t('ts_botFightMode'), widget.ephemeralId && t('ts_ephemeralId'), widget.offlabel && t('ts_offlabel')].filter(Boolean);
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{widget.name}</span>
      <Badge variant="neutral">{t('ts_mode_' + widget.mode)}</Badge></span>}
      description={t('ts_modeHint_' + widget.mode)}
      actions={canWrite && <RowActions actions={[
        { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: t('ts_rotate'), icon: ArrowsClockwiseIcon, onSelect: onRotate },
        { label: t('ts_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}>
      <div className="grid gap-4 p-4">
        <KeyRow label={t('ts_sitekey')} value={widget.sitekey} />
        <SecretRow key={widget.sitekey} accountId={accountId} widget={widget} canWrite={canWrite} />
      </div>
      <div className="border-t border-kumo-hairline px-4 py-3">
        <DetailList items={[
          [t('ts_domains'), <span className="flex flex-wrap gap-1">
            {widget.domains.map((domain) => <code key={domain} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{domain}</code>)}
          </span>],
          [t('ts_clearance'), t('ts_clearance_' + widget.clearanceLevel)],
          [t('ts_region'), t('ts_region_' + widget.region)],
          enterprise.length > 0 && [t('ts_enterprise'), enterprise.join(' · ')],
          [t('ts_created'), <IsoDate value={widget.createdOn} />],
          Boolean(widget.modifiedOn) && widget.modifiedOn !== widget.createdOn && [t('ts_modified'), <IsoDate value={widget.modifiedOn} />],
        ]} />
      </div>
    </Panel>

    <Panel title={t('ts_embed')} description={t('ts_embedHint')} actions={<CopyButton text={embedSnippet(widget.sitekey)} label={t('ts_copyEmbed')} />}>
      <div className="grid gap-3 px-4 pb-4">
        <pre className="overflow-x-auto rounded-lg bg-kumo-tint p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-all">{embedSnippet(widget.sitekey)}</pre>
        <p className="text-sm text-kumo-subtle">{t('ts_verifyHint')}</p>
        <pre className="overflow-x-auto rounded-lg bg-kumo-tint p-3 font-mono text-xs leading-5 whitespace-pre">{verifySnippet}</pre>
      </div>
    </Panel>
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

type Dialog = { kind: 'create' } | { kind: 'edit'; widget: TurnstileWidget } | { kind: 'rotate'; widget: TurnstileWidget }
  | { kind: 'secret'; title: string; description: string; result: WidgetWithSecret };

function TurnstileConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const list = useQuery({ queryKey: turnstileKeys.widgets(accountId), queryFn: ({ signal }) => turnstileApi.list(accountId, signal) });
  const widgets = list.data?.widgets ?? [];
  const selected = widgets.find((widget) => widget.sitekey === search.item) ?? widgets[0];
  const select = (sitekey: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: sitekey }) });
  const open = creating ? { kind: 'create' as const } : dialog;
  const close = () => { onCreating(false); setDialog(null); };

  const remove = (widget: TurnstileWidget) => {
    select(widgets.find((candidate) => candidate.sitekey !== widget.sitekey)?.sitekey);
    deleteWithUndo<WidgetList>({
      queryKey: turnstileKeys.widgets(accountId),
      hide: (data) => ({ widgets: data.widgets.filter((w) => w.sitekey !== widget.sitekey) }),
      message: t('ux_deleted', { name: widget.name }),
      commit: () => turnstileApi.remove(accountId, widget.sitekey),
    });
  };

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('ts_create')}</Button>;
  return <>
    {!widgets.length
      ? <div className="panel"><EmptyState primary icon={PuzzlePieceIcon} title={t('ts_none')} description={t('ts_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {widgets.map((widget) => <ListItem key={widget.sitekey} selected={widget.sitekey === selected?.sitekey} onSelect={() => select(widget.sitekey)}
            title={widget.name}
            meta={<span className="truncate">{t('ts_mode_' + widget.mode)} · {widget.domains[0]}{widget.domains.length > 1 && ' ' + t('ts_moreDomains', { count: widget.domains.length - 1 })}</span>}
            trailing={widget.region === 'china' ? <Badge variant="outline">{t('ts_region_china')}</Badge> : undefined} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('ts_count', { count: widgets.length })}</div>
      </div>}>
        {selected && <WidgetDetail key={selected.sitekey} accountId={accountId} widget={selected} canWrite={canWrite}
          onEdit={() => setDialog({ kind: 'edit', widget: selected })} onRotate={() => setDialog({ kind: 'rotate', widget: selected })}
          onDelete={() => remove(selected)} />}
      </SplitView>}
    {open && canWrite && (open.kind === 'create' || open.kind === 'edit') && <WidgetDialog accountId={accountId}
      widget={open.kind === 'edit' ? open.widget : undefined} onClose={close}
      onCreated={(result) => {
        onCreating(false);
        select(result.widget.sitekey);
        setDialog({ kind: 'secret', title: t('ts_createdTitle', { name: result.widget.name }), description: t('ts_createdHint'), result });
      }} />}
    {open?.kind === 'rotate' && canWrite && <RotateDialog accountId={accountId} widget={open.widget} onClose={close}
      onRotated={(result) => setDialog({ kind: 'secret', title: t('ts_rotatedTitle', { name: result.widget.name }), description: t('ts_rotatedHint'), result })} />}
    {open?.kind === 'secret' && <SecretDialog title={open.title} description={open.description} result={open.result} onClose={close} />}
  </>;
}

export function TurnstilePage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_turnstile')} description={t('ts_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('ts_create')}</Button>}>
    {(accountId) => <TurnstileConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
