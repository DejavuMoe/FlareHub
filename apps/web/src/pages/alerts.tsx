import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, BellSlashIcon, ClockCountdownIcon, EnvelopeSimpleIcon, MagnifyingGlassIcon, PaperPlaneTiltIcon,
  PencilSimpleIcon, PlusIcon, SirenIcon, TrashIcon, WebhooksLogoIcon, type Icon,
} from '@phosphor-icons/react';
import {
  ALERT_HISTORY_RANGES, AlertPolicySchema, alertFilterIssues, CreateAlertSilenceSchema, CreateAlertWebhookSchema, RenameAlertWebhookSchema,
  type AlertFilterOption, type AlertHistoryEntry, type AlertHistoryRange, type AlertMechanism, type AlertPolicyInput,
} from '@flarehub/shared';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable, PageFooter, tableColumns } from '../components/data-table';
import { EmptyState, Panel, PanelError, RowActions, SkeletonBlock, SkeletonRows } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { fromLocalInput, toLocalInput } from '../components/storage-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { Segmented } from '../components/workbench-ui';
import { queryClient, zonesQuery } from '../lib/api';
import { alertKeys, alertsApi, type AlertPolicy, type AlertSilence, type AlertsOverview, type AlertType, type AlertWebhook } from '../lib/api-alerts';
import { useFormCheck } from '../lib/form-check';
import { describeError, optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/alerts');
const WRITE = 'platform:write' as const;
const VIEWS = ['policies', 'destinations', 'history', 'silences'] as const;
type View = (typeof VIEWS)[number];
const HISTORY_PAGE_SIZE = 25;

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: alertKeys.overview(accountId) });
const splitLines = (text: string) => text.split(/[\n,;]+/).map((line) => line.trim()).filter(Boolean);
/** The dashboard page where PagerDuty is connected (Cloudflare's PagerDuty app returns there, not to FlareHub). */
const dashboardDestinations = (accountId: string) => `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/notifications/destinations`;
/** `affected_components` → "Affected components", for filters without a translation. */
const humanize = (key: string) => key.replace(/_/g, ' ').replace(/^\w/, (first) => first.toUpperCase());

function useLabels(overview: AlertsOverview) {
  const { t } = useTranslation();
  return useMemo(() => {
    const types = new Map(overview.catalogue.map((type) => [type.type, type]));
    const webhooks = new Map(overview.webhooks.map((hook) => [hook.id, hook.name]));
    const services = new Map(overview.pagerduty.map((service) => [service.id, service.name]));
    const policies = new Map(overview.policies.map((policy) => [policy.id, policy.name]));
    return {
      type: (type: string) => types.get(type)?.displayName ?? type,
      product: (type: string) => types.get(type)?.product ?? null,
      policy: (id: string | null) => (id ? policies.get(id) : undefined),
      destination: (kind: AlertMechanism | null, id: string) =>
        kind === 'webhook' ? webhooks.get(id) ?? t('al_removedWebhook') : kind === 'pagerduty' ? services.get(id) ?? t('al_removedService') : id,
    };
  }, [overview, t]);
}

const MECHANISM_ICONS: Record<AlertMechanism, Icon> = { email: EnvelopeSimpleIcon, webhook: WebhooksLogoIcon, pagerduty: SirenIcon };

/** Silences in force now for a policy, the one ending last first. */
function activeSilence(silences: AlertSilence[] | undefined, policyId: string, now = Date.now()) {
  return (silences ?? []).filter((silence) => silence.policyId === policyId && Date.parse(silence.startTime ?? '') <= now && Date.parse(silence.endTime ?? '') > now)
    .sort((a, b) => (b.endTime ?? '').localeCompare(a.endTime ?? ''))[0];
}

// =======================================================================================
// Alert type picker
// =======================================================================================

/** Search plus the catalogue grouped by product; arrow keys move between the options. */
function AlertTypePicker({ catalogue, value, onPick, error }: { catalogue: AlertType[]; value: string; onPick: (type: AlertType) => void; error?: string }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const matches = catalogue.filter((type) => !needle
      || [type.displayName, type.description, type.type, type.product].some((text) => text.toLowerCase().includes(needle)));
    const byProduct = new Map<string, AlertType[]>();
    for (const type of matches) byProduct.set(type.product, [...(byProduct.get(type.product) ?? []), type]);
    return [...byProduct];
  }, [catalogue, needle]);

  const list = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent<HTMLElement>) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    const options = [...(list.current?.querySelectorAll<HTMLButtonElement>('[data-alert-option]') ?? [])];
    if (!options.length) return;
    event.preventDefault();
    const at = options.indexOf(document.activeElement as HTMLButtonElement);
    options[at < 0 ? (step > 0 ? 0 : options.length - 1) : Math.min(options.length - 1, Math.max(0, at + step))]?.focus();
  };

  return <div className="grid gap-2">
    <Input label={t('al_alertType')} value={query} autoFocus autoComplete="off" placeholder={t('al_searchTypes')} aria-invalid={error ? true : undefined}
      error={error} onChange={(event) => setQuery(event.target.value)} onKeyDown={move} />
    <div ref={list} className="max-h-80 overflow-y-auto rounded-lg ring ring-kumo-hairline" role="listbox" aria-label={t('al_alertType')} tabIndex={-1} onKeyDown={move}>
      {!groups.length && <p className="flex items-center gap-2 px-3 py-6 text-sm text-kumo-subtle"><MagnifyingGlassIcon size={14} aria-hidden />{t('al_noTypeMatches')}</p>}
      {groups.map(([product, types]) => <div key={product}>
        <p className="sticky top-0 bg-kumo-elevated px-3 pt-2.5 pb-1 text-xs font-medium tracking-wide text-kumo-subtle uppercase">{product}</p>
        {types.map((type) => <button key={type.type} type="button" role="option" aria-selected={type.type === value} data-alert-option
          className={'grid w-full cursor-pointer gap-0.5 px-3 py-2 text-left hover:bg-kumo-tint focus-visible:bg-kumo-tint focus-visible:outline-none '
            + (type.type === value ? 'bg-kumo-tint' : '')}
          onClick={() => onPick(type)}>
          <span className="text-sm font-medium">{type.displayName}</span>
          {type.description && <span className="line-clamp-2 text-xs text-kumo-subtle">{type.description}</span>}
        </button>)}
      </div>)}
    </div>
  </div>;
}

// =======================================================================================
// Filters, rendered from the alert type's filter options
// =======================================================================================

function FilterField({ option, values, text, zones, onValues, onText, error }: {
  option: AlertFilterOption;
  values: string[];
  text: string;
  zones: Array<{ id: string; name: string }>;
  onValues: (values: string[]) => void;
  onText: (text: string) => void;
  error?: string;
}) {
  const { t } = useTranslation();
  const name = t('al_filter_' + option.key, { defaultValue: humanize(option.key) });
  const label = option.required ? name : t('al_optionalField', { name });
  const toggle = (id: string, on: boolean) => onValues(on ? [...values, id] : values.filter((value) => value !== id));
  const anyHint = option.required ? undefined : t('al_filterAnyHint');
  const choices = option.key === 'zones' ? zones.map((zone) => ({ id: zone.id, label: zone.name })) : option.values;

  if (choices) {
    if (!option.multiple) {
      return <Select label={label} value={values[0] ?? ''} placeholder={t('choose')} error={error} description={anyHint}
        onChange={(next) => onValues(next ? [next] : [])}
        options={[...(option.required ? [] : [{ value: '', label: t('al_any') }]), ...choices.map((choice) => ({ value: choice.id, label: choice.label }))]} />;
    }
    return <fieldset className="grid gap-1.5">
      <legend className="mb-1.5 text-sm font-medium">{label}</legend>
      {!choices.length
        ? <p className="text-sm text-kumo-subtle">{option.key === 'zones' ? t('al_noZones') : t('al_noChoices')}</p>
        : <div className={'grid gap-1.5 ' + (choices.length > 6 ? 'max-h-44 overflow-y-auto rounded-lg p-2.5 ring ring-kumo-hairline sm:grid-cols-2' : '')}>
          {choices.map((choice) => <Checkbox key={choice.id} label={choice.label} checked={values.includes(choice.id)}
            onCheckedChange={(checked) => toggle(choice.id, Boolean(checked))} />)}
        </div>}
      {error ? <p className="text-sm text-kumo-danger" role="alert">{error}</p> : anyHint && <p className="text-sm text-kumo-subtle">{anyHint}</p>}
    </fieldset>;
  }
  return option.multiple
    ? <InputArea label={label} rows={2} className="fh-mono text-xs leading-5" spellCheck={false} value={text}
      description={option.required ? t('al_onePerLine') : t('al_onePerLineAny')} error={error} aria-invalid={error ? true : undefined}
      onChange={(event) => onText(event.target.value)} />
    : <Input label={label} value={text} spellCheck={false} autoComplete="off" description={anyHint} error={error} aria-invalid={error ? true : undefined}
      onChange={(event) => onText(event.target.value)} />;
}

// =======================================================================================
// Create or edit a policy
// =======================================================================================

type FilterState = { picked: Record<string, string[]>; texts: Record<string, string> };

/** Choice filters keep picked values; free-text ones keep the text as typed. */
function initialFilters(type: AlertType | undefined, filters: Record<string, string[]>): FilterState {
  const state: FilterState = { picked: {}, texts: {} };
  for (const [key, values] of Object.entries(filters)) {
    const option = type?.filters.find((entry) => entry.key === key);
    if (option && (option.values || option.key === 'zones')) state.picked[key] = values;
    else state.texts[key] = values.join('\n');
  }
  return state;
}

function filterValues(type: AlertType | undefined, state: FilterState): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const option of type?.filters ?? []) {
    const values = option.values || option.key === 'zones' ? state.picked[option.key] ?? [] : splitLines(state.texts[option.key] ?? '');
    if (values.length) out[option.key] = values;
  }
  return out;
}

function PolicyDialog({ accountId, overview, policy, onClose }: { accountId: string; overview: AlertsOverview; policy?: AlertPolicy; onClose: () => void }) {
  const { t } = useTranslation();
  const zones = useQuery(zonesQuery);
  const accountZones = (zones.data?.zones ?? []).filter((zone) => zone.cfAccountId === accountId)
    .map((zone) => ({ id: zone.cfZoneId, name: zone.name })).sort((a, b) => a.name.localeCompare(b.name));
  const initialType = overview.catalogue.find((entry) => entry.type === policy?.alertType);
  const [alertType, setAlertType] = useState(initialType?.type ?? '');
  const [picking, setPicking] = useState(!initialType);
  const [name, setName] = useState(policy?.name ?? '');
  const [description, setDescription] = useState(policy?.description ?? '');
  const [enabled, setEnabled] = useState(policy?.enabled ?? true);
  const [filters, setFilters] = useState<FilterState>(() => initialFilters(initialType, policy?.filters ?? {}));
  const [emails, setEmails] = useState((policy?.mechanisms.email ?? []).join('\n'));
  const [webhooks, setWebhooks] = useState(policy?.mechanisms.webhooks ?? []);
  const [pagerduty, setPagerduty] = useState(policy?.mechanisms.pagerduty ?? []);
  const type = overview.catalogue.find((entry) => entry.type === alertType);
  const { webhook: webhookAccess, pagerduty: pagerdutyAccess } = overview.eligibility;

  const values: AlertPolicyInput = {
    name, description, alertType, enabled, filters: filterValues(type, filters),
    mechanisms: { email: splitLines(emails), webhooks, pagerduty },
  };
  // The alert type's own filter rules join the shared schema, so a missing zone is shown before saving.
  const schema = useMemo(() => (type
    ? AlertPolicySchema.superRefine((value, ctx) => { for (const issue of alertFilterIssues(type, value.filters)) ctx.addIssue(issue); })
    : AlertPolicySchema), [type]);

  const save = useMutation({
    mutationFn: async (input: AlertPolicyInput) => (policy
      ? await alertsApi.updatePolicy(accountId, policy.id, input)
      : await alertsApi.createPolicy(accountId, input)).policy,
    onSuccess: async (saved) => {
      notify.success(policy ? t('saved') : t('al_created'), saved.name);
      onClose();
      await refresh(accountId);
    },
  });
  const test = useMutation({
    mutationFn: () => alertsApi.testPolicy(accountId, policy!.id),
    onSuccess: (result) => notify.success(t('al_testSent'), t('al_testSentHint', { count: result.destinations, name: policy!.name })),
    onError: (error) => notify.error(t('al_testFailed'), describeError(error)),
  });
  const check = useFormCheck(schema, values, save.error);
  const pick = (next: AlertType) => {
    // A name the user has not typed follows the alert type.
    if (!name.trim() || name === type?.displayName) setName(next.displayName);
    if (next.type !== alertType) setFilters({ picked: {}, texts: {} });
    setAlertType(next.type);
    setPicking(false);
  };
  const dirty = policy
    ? JSON.stringify(values) !== JSON.stringify({
      name: policy.name, description: policy.description, alertType: policy.alertType, enabled: policy.enabled, filters: policy.filters, mechanisms: policy.mechanisms,
    })
    : Boolean(alertType || name.trim() || emails.trim());
  const destinationError = check.error('mechanisms.email') ? undefined : check.error('mechanisms');
  const toggleId = (list: string[], set: (next: string[]) => void, id: string, on: boolean) => set(on ? [...list, id] : list.filter((item) => item !== id));

  return <Modal title={policy ? t('al_edit') : t('al_create')} onClose={onClose} busy={save.isPending} dirty={dirty} size="xl">
    <form className="grid gap-5" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      {picking || !type
        ? <>
          {policy && !initialType && <p className="rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm">{t('al_typeGone', { type: policy.alertType })}</p>}
          <AlertTypePicker catalogue={overview.catalogue} value={alertType} onPick={pick} error={check.error('alertType')} />
          {type && <div className="flex justify-end"><Button type="button" size="sm" variant="ghost" onClick={() => setPicking(false)}>{t('cancel')}</Button></div>}
        </>
        : <div className="flex items-start gap-3 rounded-lg bg-kumo-tint px-3 py-2.5">
          <div className="grid min-w-0 flex-1 gap-0.5">
            <span className="text-xs text-kumo-subtle">{type.product}</span>
            <span className="text-sm font-medium">{type.displayName}</span>
            {type.description && <span className="text-xs text-kumo-subtle">{type.description}</span>}
          </div>
          <Button type="button" size="sm" onClick={() => setPicking(true)}>{t('al_changeType')}</Button>
        </div>}

      {type && !picking && <>
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('al_name')} value={name} autoComplete="off" onChange={(event) => setName(event.target.value)} {...check.field('name')} />
          <Input label={t('al_optionalField', { name: t('al_description') })} value={description} autoComplete="off" placeholder={t('al_descriptionPlaceholder')}
            onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
        </div>

        {type.filters.length > 0 && <section className="grid gap-3">
          <div>
            <h3 className="text-sm font-semibold">{t('al_filters')}</h3>
            <p className="text-sm text-kumo-subtle">{t('al_filtersHint')}</p>
          </div>
          {type.filters.map((option) => <FilterField key={option.key} option={option} zones={accountZones}
            values={filters.picked[option.key] ?? []} text={filters.texts[option.key] ?? ''} error={check.error('filters.' + option.key)}
            onValues={(next) => setFilters((prev) => ({ ...prev, picked: { ...prev.picked, [option.key]: next } }))}
            onText={(next) => setFilters((prev) => ({ ...prev, texts: { ...prev.texts, [option.key]: next } }))} />)}
        </section>}

        <section className="grid gap-3">
          <div>
            <h3 className="text-sm font-semibold">{t('al_sendTo')}</h3>
            <p className="text-sm text-kumo-subtle">{t('al_sendToHint')}</p>
          </div>
          <InputArea label={t('al_emails')} rows={2} className="fh-mono text-xs leading-5" spellCheck={false} value={emails}
            placeholder="oncall@example.com" description={t('al_emailsHint')} onChange={(event) => setEmails(event.target.value)} {...check.field('mechanisms.email')} />
          <DestinationChoices title={t('al_webhooks')} icon={WebhooksLogoIcon}
            note={!webhookAccess.eligible ? t('al_webhooksNotEligible') : !overview.webhooks.length ? t('al_noWebhooksYet') : undefined}
            items={webhookAccess.eligible ? overview.webhooks.map((hook) => ({ id: hook.id, label: hook.name, hint: hook.urlPreview })) : []}
            selected={webhooks} onToggle={(id, on) => toggleId(webhooks, setWebhooks, id, on)} />
          <DestinationChoices title="PagerDuty" icon={SirenIcon}
            note={!pagerdutyAccess.eligible ? t('al_pagerdutyNotEligible') : !overview.pagerduty.length ? t('al_noPagerDutyYet') : undefined}
            items={pagerdutyAccess.eligible ? overview.pagerduty.map((service) => ({ id: service.id, label: service.name })) : []}
            selected={pagerduty} onToggle={(id, on) => toggleId(pagerduty, setPagerduty, id, on)} />
          {destinationError && <p className="text-sm text-kumo-danger" role="alert">{destinationError}</p>}
        </section>

        <Switch size="sm" label={t('al_enabledLabel')} checked={enabled} onCheckedChange={setEnabled} />
      </>}

      <ErrorNotice error={save.error} fields={check.shownAt} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        {policy ? <Button type="button" icon={PaperPlaneTiltIcon} loading={test.isPending} disabled={dirty || save.isPending}
          title={dirty ? t('al_testSaveFirst') : t('al_testHint')} onClick={() => test.mutate()}>{t('al_sendTest')}</Button> : <span />}
        <FormActions submit={policy ? t('save') : t('al_create')} onClose={onClose} busy={save.isPending} />
      </div>
    </form>
  </Modal>;
}

function DestinationChoices({ title, icon: IconComponent, note, items, selected, onToggle }: {
  title: string;
  icon: Icon;
  note?: string;
  items: Array<{ id: string; label: string; hint?: string }>;
  selected: string[];
  onToggle: (id: string, on: boolean) => void;
}) {
  return <fieldset className="grid gap-1.5">
    <legend className="mb-1.5 flex items-center gap-1.5 text-sm font-medium"><IconComponent size={14} aria-hidden />{title}</legend>
    {note ? <p className="text-sm text-kumo-subtle">{note}</p>
      : items.map((item) => <Checkbox key={item.id} checked={selected.includes(item.id)} onCheckedChange={(checked) => onToggle(item.id, Boolean(checked))}
        label={<span className="flex min-w-0 items-baseline gap-2"><span>{item.label}</span>
          {item.hint && <span className="truncate font-mono text-xs text-kumo-subtle">{item.hint}</span>}</span>} />)}
  </fieldset>;
}

// =======================================================================================
// Policies
// =======================================================================================

type PolicyData = AlertsOverview;

function DestinationSummary({ policy, overview }: { policy: AlertPolicy; overview: AlertsOverview }) {
  const { t } = useTranslation();
  const labels = useLabels(overview);
  const chips: Array<{ key: string; icon: Icon; label: string; title?: string }> = [];
  const { email, webhooks, pagerduty } = policy.mechanisms;
  if (email.length) chips.push({ key: 'email', icon: EnvelopeSimpleIcon, label: email.length === 1 ? email[0]! : t('al_emailCount', { count: email.length }), title: email.join('\n') });
  for (const id of webhooks) chips.push({ key: 'w' + id, icon: WebhooksLogoIcon, label: labels.destination('webhook', id) });
  for (const id of pagerduty) chips.push({ key: 'p' + id, icon: SirenIcon, label: labels.destination('pagerduty', id) });
  if (!chips.length) return <span className="text-sm text-kumo-danger">{t('al_noDestination')}</span>;
  return <span className="flex flex-wrap gap-1">
    {chips.map((chip) => <span key={chip.key} title={chip.title} className="inline-flex max-w-full items-center gap-1 rounded bg-kumo-tint px-1.5 py-0.5 text-xs">
      <chip.icon size={12} aria-hidden className="flex-none text-kumo-subtle" /><span className="truncate">{chip.label}</span>
    </span>)}
  </span>;
}

function PoliciesTab({ accountId, overview, silences, canWrite, creating, onCreating, onSilence }: {
  accountId: string;
  overview: AlertsOverview;
  silences: AlertSilence[] | undefined;
  canWrite: boolean;
  creating: boolean;
  onCreating: (open: boolean) => void;
  onSilence: (policyId: string) => void;
}) {
  const { t } = useTranslation();
  const labels = useLabels(overview);
  const [editing, setEditing] = useState<AlertPolicy | null>(null);
  const key = alertKeys.overview(accountId);

  const toggle = useMutation(optimistic(key, (data: PolicyData, v: { policy: AlertPolicy; enabled: boolean }) => ({
    ...data, policies: data.policies.map((policy) => (policy.id === v.policy.id ? { ...policy, enabled: v.enabled } : policy)),
  }), {
    mutationFn: (v) => alertsApi.setEnabled(accountId, v.policy.id, v.enabled),
    onSuccess: (_, v) => notifyWithUndo(t(v.enabled ? 'al_enabledToast' : 'al_disabledToast', { name: v.policy.name }),
      () => toggle.mutate({ policy: v.policy, enabled: !v.enabled })),
  }));
  const test = useMutation({
    mutationFn: (policy: AlertPolicy) => alertsApi.testPolicy(accountId, policy.id),
    onSuccess: (result, policy) => notify.success(t('al_testSent'), t('al_testSentHint', { count: result.destinations, name: policy.name })),
    onError: (error) => notify.error(t('al_testFailed'), describeError(error)),
  });
  const remove = (policy: AlertPolicy) => deleteWithUndo<PolicyData>({
    queryKey: key,
    hide: (data) => ({ ...data, policies: data.policies.filter((entry) => entry.id !== policy.id) }),
    message: t('ux_deleted', { name: policy.name }),
    commit: () => alertsApi.removePolicy(accountId, policy.id),
    invalidate: [alertKeys.silences(accountId)],
  });

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('al_create')}</Button>;
  return <>
    {!overview.policies.length
      ? <div className="panel"><EmptyState primary icon={SirenIcon} title={t('al_none')} description={t('al_noneHint')} action={createButton} /></div>
      : <section className="panel overflow-clip">
        <DataTable label={t('al_policies')} minWidth="56rem" columns={tableColumns(
          [t('al_name'), t('al_alertType'), t('al_sendTo'), t('al_on'), <span key="a" className="sr-only">{t('actions')}</span>],
          ['26%', '22%', '', '5.5rem', '3.5rem'],
        )}>
          {overview.policies.map((policy) => {
            const silence = activeSilence(silences, policy.id);
            return <Table.Row key={policy.id} data-disabled={!policy.enabled || undefined}>
              <Table.Cell>
                <span className="flex min-w-0 items-center gap-1.5">
                  {canWrite
                    ? <button type="button" className="cursor-pointer truncate text-left font-medium hover:underline" onClick={() => setEditing(policy)}>{policy.name}</button>
                    : <span className="truncate font-medium">{policy.name}</span>}
                  {silence && <Badge variant="outline"><span className="inline-flex items-center gap-1"><BellSlashIcon size={12} aria-hidden />{t('al_silencedBadge')}</span></Badge>}
                </span>
                {policy.description && <span className="block truncate text-xs text-kumo-subtle" title={policy.description}>{policy.description}</span>}
              </Table.Cell>
              <Table.Cell>
                <span className="block truncate text-sm" title={policy.alertType}>{labels.type(policy.alertType)}</span>
                {labels.product(policy.alertType) && <span className="block truncate text-xs text-kumo-subtle">{labels.product(policy.alertType)}</span>}
              </Table.Cell>
              <Table.Cell><DestinationSummary policy={policy} overview={overview} /></Table.Cell>
              <Table.Cell>
                <Switch size="sm" aria-label={t('al_toggle', { name: policy.name })} checked={policy.enabled} disabled={!canWrite}
                  onCheckedChange={(on) => toggle.mutate({ policy, enabled: on })} />
              </Table.Cell>
              <Table.Cell className="text-right">
                <RowActions actions={canWrite ? [
                  { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(policy) },
                  { label: t('al_sendTest'), icon: PaperPlaneTiltIcon, disabled: test.isPending, onSelect: () => test.mutate(policy) },
                  { label: t('al_silence'), icon: BellSlashIcon, onSelect: () => onSilence(policy.id) },
                  { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(policy) },
                ] : []} />
              </Table.Cell>
            </Table.Row>;
          })}
        </DataTable>
      </section>}
    {(creating || editing) && canWrite && <PolicyDialog key={editing?.id ?? 'new'} accountId={accountId} overview={overview} policy={editing ?? undefined}
      onClose={() => { onCreating(false); setEditing(null); }} />}
  </>;
}

// =======================================================================================
// Destinations
// =======================================================================================

function WebhookDialog({ accountId, webhook, onClose }: { accountId: string; webhook?: AlertWebhook; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(webhook?.name ?? '');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const save = useMutation({
    mutationFn: async () => (webhook
      ? await alertsApi.renameWebhook(accountId, webhook.id, name.trim())
      : await alertsApi.createWebhook(accountId, { name, url, secret })).webhook,
    onSuccess: async (saved) => {
      notify.success(webhook ? t('saved') : t('al_webhookCreated'), saved.name);
      onClose();
      await refresh(accountId);
    },
  });
  const createCheck = useFormCheck(CreateAlertWebhookSchema, { name, url, secret }, webhook ? undefined : save.error);
  const renameCheck = useFormCheck(RenameAlertWebhookSchema, { name }, webhook ? save.error : undefined);
  const check = webhook ? renameCheck : createCheck;
  const dirty = webhook ? name !== webhook.name : Boolean(name.trim() || url.trim() || secret);

  return <Modal title={webhook ? t('al_renameWebhook') : t('al_addWebhook')} description={webhook ? t('al_renameWebhookHint') : t('al_addWebhookHint')}
    onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => save.mutate())}>
      <Input label={t('al_name')} value={name} autoFocus autoComplete="off" placeholder={t('al_webhookNamePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      {!webhook && <>
        <Input label={t('al_url')} type="url" value={url} autoComplete="off" spellCheck={false} placeholder="https://hooks.slack.com/services/…"
          description={t('al_urlHint')} onChange={(event) => setUrl(event.target.value)} {...createCheck.field('url')} />
        <Input label={t('al_optionalField', { name: t('al_secret') })} type="password" value={secret} autoComplete="new-password" spellCheck={false}
          description={t('al_secretHint')} onChange={(event) => setSecret(event.target.value)} {...createCheck.field('secret')} />
      </>}
      {webhook && <p className="font-mono text-xs text-kumo-subtle">{webhook.urlPreview}</p>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={webhook ? t('save') : t('al_addWebhook')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function DeliveryState({ webhook }: { webhook: AlertWebhook }) {
  const { t } = useTranslation();
  const failed = webhook.lastFailure && (!webhook.lastSuccess || webhook.lastFailure > webhook.lastSuccess);
  if (failed) return <span className="grid gap-0.5"><Badge appearance="dot" variant="error">{t('al_deliveryFailed')}</Badge><IsoDate value={webhook.lastFailure} /></span>;
  if (webhook.lastSuccess) return <span className="grid gap-0.5"><Badge appearance="dot" variant="success">{t('al_delivered')}</Badge><IsoDate value={webhook.lastSuccess} /></span>;
  return <span className="text-sm text-kumo-subtle">{t('al_notUsedYet')}</span>;
}

function DestinationsTab({ accountId, overview, canWrite }: { accountId: string; overview: AlertsOverview; canWrite: boolean }) {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<{ webhook?: AlertWebhook } | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const { webhook: webhookAccess, pagerduty: pagerdutyAccess } = overview.eligibility;
  const usedBy = (field: 'webhooks' | 'pagerduty', id: string) => overview.policies.filter((policy) => policy.mechanisms[field].includes(id)).length;
  const pdPolicies = overview.policies.filter((policy) => policy.mechanisms.pagerduty.length > 0);

  const removeWebhook = (webhook: AlertWebhook) => deleteWithUndo<AlertsOverview>({
    queryKey: alertKeys.overview(accountId),
    hide: (data) => ({ ...data, webhooks: data.webhooks.filter((hook) => hook.id !== webhook.id) }),
    message: t('ux_deleted', { name: webhook.name }),
    commit: () => alertsApi.removeWebhook(accountId, webhook.id),
  });
  const disconnect = useMutation({
    mutationFn: () => alertsApi.disconnectPagerDuty(accountId),
    onSuccess: async () => {
      setDisconnecting(false);
      notify.success(t('al_pagerdutyDisconnected'));
      await refresh(accountId);
    },
  });

  const dashboardLink = <a href={dashboardDestinations(accountId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-kumo-link hover:underline">
    {t('al_openDashboard')}<ArrowSquareOutIcon size={14} aria-hidden />
  </a>;

  return <>
    <Panel title={t('al_webhooks')} description={t('al_webhooksHint')}
      actions={canWrite && webhookAccess.eligible && overview.webhooks.length > 0 && <Button size="sm" icon={PlusIcon} onClick={() => setDialog({})}>{t('al_addWebhook')}</Button>}>
      {!webhookAccess.eligible
        ? <EmptyState compact icon={WebhooksLogoIcon} title={t('al_webhooksUnavailable')} description={t('al_webhooksNotEligible')} />
        : !overview.webhooks.length
          ? <EmptyState compact icon={WebhooksLogoIcon} title={t('al_noWebhooks')} description={t('al_noWebhooksHint')}
            action={canWrite && <Button icon={PlusIcon} onClick={() => setDialog({})}>{t('al_addWebhook')}</Button>} />
          : <DataTable label={t('al_webhooks')} minWidth="48rem" columns={tableColumns(
            [t('al_name'), t('al_service'), t('al_lastDelivery'), t('al_usedBy'), <span key="a" className="sr-only">{t('actions')}</span>],
            ['', '7rem', '11rem', '7rem', '3.5rem'],
          )}>
            {overview.webhooks.map((webhook) => {
              const users = usedBy('webhooks', webhook.id);
              return <Table.Row key={webhook.id}>
                <Table.Cell>
                  <span className="block truncate font-medium">{webhook.name}</span>
                  <span className="block truncate font-mono text-xs text-kumo-subtle" title={webhook.urlPreview}>{webhook.urlPreview}</span>
                </Table.Cell>
                <Table.Cell><Badge variant="neutral">{t('al_hook_' + webhook.type, { defaultValue: webhook.type })}</Badge></Table.Cell>
                <Table.Cell><DeliveryState webhook={webhook} /></Table.Cell>
                <Table.Cell className="text-sm tabular-nums">{users ? t('al_policyCount', { count: users }) : <span className="text-kumo-subtle">{t('al_unused')}</span>}</Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions actions={canWrite ? [
                    { label: t('al_rename'), icon: PencilSimpleIcon, onSelect: () => setDialog({ webhook }) },
                    { label: users ? t('al_deleteInUse', { count: users }) : t('delete'), icon: TrashIcon, danger: true, separated: true, disabled: users > 0,
                      onSelect: () => removeWebhook(webhook) },
                  ] : []} />
                </Table.Cell>
              </Table.Row>;
            })}
          </DataTable>}
    </Panel>

    <Panel title="PagerDuty" description={t('al_pagerdutyHint')}
      actions={canWrite && overview.pagerduty.length > 0 && <Button size="sm" variant="secondary-destructive" onClick={() => setDisconnecting(true)}>{t('al_disconnect')}</Button>}>
      {!pagerdutyAccess.eligible
        ? <EmptyState compact icon={SirenIcon} title={t('al_pagerdutyUnavailable')} description={t('al_pagerdutyNotEligible')} />
        : !overview.pagerduty.length
          ? <EmptyState compact icon={SirenIcon} title={t('al_pagerdutyNotConnected')} description={t('al_pagerdutyConnectHint')} action={dashboardLink} />
          : <>
            <ul className="divide-y divide-kumo-hairline">
              {overview.pagerduty.map((service) => {
                const users = usedBy('pagerduty', service.id);
                return <li key={service.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                  <span className="flex min-w-0 items-center gap-2"><SirenIcon size={14} aria-hidden className="flex-none text-kumo-subtle" /><span className="truncate text-sm">{service.name}</span></span>
                  <span className="text-xs text-kumo-subtle tabular-nums">{users ? t('al_policyCount', { count: users }) : t('al_unused')}</span>
                </li>;
              })}
            </ul>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">{t('al_pagerdutyManageHint')} {dashboardLink}</p>
          </>}
    </Panel>

    {dialog && canWrite && <WebhookDialog accountId={accountId} webhook={dialog.webhook} onClose={() => setDialog(null)} />}
    {disconnecting && <Confirm title={t('al_disconnectTitle')} action={t('al_disconnect')} busy={disconnect.isPending} error={disconnect.error}
      description={[t('al_disconnectBody', { count: overview.pagerduty.length }), pdPolicies.length ? t('al_disconnectPolicies', { count: pdPolicies.length, names: pdPolicies.map((p) => p.name).join(', ') }) : '']
        .filter(Boolean).join('\n\n')}
      onClose={() => setDisconnecting(false)} onConfirm={() => disconnect.mutate()} />}
  </>;
}

// =======================================================================================
// History
// =======================================================================================

function HistoryDetail({ entry, overview, onClose }: { entry: AlertHistoryEntry; overview: AlertsOverview; onClose: () => void }) {
  const { t } = useTranslation();
  const labels = useLabels(overview);
  return <Modal title={labels.type(entry.alertType)} description={entry.name} onClose={onClose}>
    <div className="grid gap-4">
      <dl className="fh-kv">
        <dt>{t('al_sent')}</dt><dd><IsoDate value={entry.sent} /></dd>
        <dt>{t('al_destination')}</dt><dd>{entry.mechanismType ? t('al_mech_' + entry.mechanismType) + ' · ' : ''}{labels.destination(entry.mechanismType, entry.mechanism)}</dd>
      </dl>
      {entry.alertBody
        ? <pre className="max-h-80 overflow-auto rounded-lg bg-kumo-tint p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words">{entry.alertBody}</pre>
        : <p className="text-sm text-kumo-subtle">{t('al_noBody')}</p>}
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}

function HistoryTab({ accountId, overview }: { accountId: string; overview: AlertsOverview }) {
  const { t } = useTranslation();
  const labels = useLabels(overview);
  const [range, setRange] = useState<AlertHistoryRange>('7d');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<AlertHistoryEntry | null>(null);
  const history = useQuery({
    queryKey: alertKeys.history(accountId, range, page),
    queryFn: ({ signal }) => alertsApi.history(accountId, range, page, HISTORY_PAGE_SIZE, signal),
    placeholderData: keepPreviousData,
  });
  const entries = history.data?.entries ?? [];

  return <section className="panel overflow-clip">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-kumo-hairline px-4 py-2.5">
      <Segmented label={t('al_range')} value={range} onChange={(next) => { setRange(next); setPage(1); }}
        options={ALERT_HISTORY_RANGES.map((value) => ({ value, label: t('al_range_' + value) }))} />
      <span className="flex items-center gap-2">
        {history.data && <span className="text-sm text-kumo-subtle tabular-nums">{t('al_sentCount', { count: history.data.totalCount })}</span>}
        <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} loading={history.isFetching && !history.isPending}
          onClick={() => void history.refetch()} />
      </span>
    </div>
    {history.isPending ? <SkeletonRows rows={8} columns={4} />
      : history.isError ? <PanelError error={history.error} retry={() => void history.refetch()} />
        : !entries.length ? <EmptyState compact icon={ClockCountdownIcon} title={t('al_noHistory', { range: t('al_rangeLong_' + range) })} description={t('al_noHistoryHint')} />
          : <div className={history.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
            <DataTable label={t('al_history')} minWidth="52rem" columns={tableColumns([t('al_sent'), t('al_alertType'), t('al_policy'), t('al_destination')], ['11rem', '28%', '24%', ''])}>
              {entries.map((entry) => {
                const MechanismIcon = entry.mechanismType ? MECHANISM_ICONS[entry.mechanismType] : null;
                const policyName = labels.policy(entry.policyId);
                return <Table.Row key={entry.id}>
                  <Table.Cell className="whitespace-nowrap tabular-nums"><IsoDate value={entry.sent} /></Table.Cell>
                  <Table.Cell>
                    <button type="button" className="block max-w-full cursor-pointer truncate text-left text-sm hover:underline" title={entry.alertBody || undefined}
                      onClick={() => setOpen(entry)}>{labels.type(entry.alertType)}</button>
                  </Table.Cell>
                  <Table.Cell>
                    <span className="block truncate text-sm">{policyName ?? entry.name}</span>
                    {!policyName && <span className="block text-xs text-kumo-subtle">{t('al_policyDeleted')}</span>}
                  </Table.Cell>
                  <Table.Cell>
                    <span className="flex min-w-0 items-center gap-1.5 text-sm">
                      {MechanismIcon && <MechanismIcon size={14} aria-label={t('al_mech_' + entry.mechanismType)} className="flex-none text-kumo-subtle" />}
                      <span className="truncate">{labels.destination(entry.mechanismType, entry.mechanism)}</span>
                    </span>
                  </Table.Cell>
                </Table.Row>;
              })}
            </DataTable>
          </div>}
    {history.data && <PageFooter page={page} perPage={HISTORY_PAGE_SIZE} totalCount={history.data.totalCount} onPage={setPage} />}
    {open && <HistoryDetail entry={open} overview={overview} onClose={() => setOpen(null)} />}
  </section>;
}

// =======================================================================================
// Silences
// =======================================================================================

const PRESETS = ['1h', '4h', '24h', 'custom'] as const;
type Preset = (typeof PRESETS)[number];
const PRESET_MS: Record<Exclude<Preset, 'custom'>, number> = { '1h': 3_600_000, '4h': 4 * 3_600_000, '24h': 86_400_000 };

function SilenceDialog({ accountId, policies, policyId: preset, onClose }: { accountId: string; policies: AlertPolicy[]; policyId?: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [opened] = useState(() => new Date());
  const [policyId, setPolicyId] = useState(preset ?? (policies.length === 1 ? policies[0]!.id : ''));
  const [duration, setDuration] = useState<Preset>('1h');
  const [start, setStart] = useState(toLocalInput(opened));
  const [end, setEnd] = useState(toLocalInput(new Date(opened.getTime() + PRESET_MS['1h'])));
  const iso = (value: string) => fromLocalInput(value)?.toISOString() ?? '';
  const values = duration === 'custom'
    ? { policyId, startTime: iso(start), endTime: iso(end) }
    : { policyId, startTime: opened.toISOString(), endTime: new Date(opened.getTime() + PRESET_MS[duration]).toISOString() };
  const save = useMutation({
    mutationFn: (input: typeof values) => alertsApi.createSilence(accountId, input),
    onSuccess: (result) => {
      queryClient.setQueryData(alertKeys.silences(accountId), result);
      notify.success(t('al_silenced'), policies.find((policy) => policy.id === policyId)?.name);
      onClose();
    },
  });
  const check = useFormCheck(CreateAlertSilenceSchema, values, save.error);

  return <Modal title={t('al_addSilence')} description={t('al_addSilenceHint')} onClose={onClose} busy={save.isPending} dirty={!preset && Boolean(policyId)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Select label={t('al_policy')} value={policyId} onChange={setPolicyId} placeholder={t('choose')} error={check.error('policyId')}
        options={policies.map((policy) => ({ value: policy.id, label: policy.name }))} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('al_duration')}</span>
        <Segmented label={t('al_duration')} size="base" fullWidth value={duration} onChange={setDuration}
          options={PRESETS.map((value) => ({ value, label: t('al_preset_' + value) }))} />
      </div>
      {duration === 'custom'
        ? <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('al_from')} type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} {...check.field('startTime')} />
          <Input label={t('al_until')} type="datetime-local" value={end} onChange={(event) => setEnd(event.target.value)} {...check.field('endTime')} />
        </div>
        : <p className="text-sm text-kumo-subtle">{t('al_silenceUntil', { time: new Date(values.endTime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) })}</p>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('al_silence')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function silenceState(silence: AlertSilence, now = Date.now()): 'active' | 'scheduled' | 'ended' {
  if (Date.parse(silence.endTime ?? '') <= now) return 'ended';
  return Date.parse(silence.startTime ?? '') > now ? 'scheduled' : 'active';
}

function SilencesTab({ accountId, overview, silences, canWrite, onAdd }: {
  accountId: string;
  overview: AlertsOverview;
  silences: ReturnType<typeof useSilences>;
  canWrite: boolean;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  const labels = useLabels(overview);
  const list = silences.data?.silences ?? [];
  const remove = (silence: AlertSilence) => deleteWithUndo<{ silences: AlertSilence[] }>({
    queryKey: alertKeys.silences(accountId),
    hide: (data) => ({ silences: data.silences.filter((entry) => entry.id !== silence.id) }),
    message: t('al_silenceEnded', { name: labels.policy(silence.policyId) ?? silence.policyId }),
    commit: () => alertsApi.removeSilence(accountId, silence.id),
  });
  const variant = { active: 'success', scheduled: 'info', ended: 'neutral' } as const;
  const canAdd = canWrite && overview.policies.length > 0;

  return <Panel title={t('al_silences')} description={t('al_silencesHint')}
    actions={canAdd && list.length > 0 && <Button size="sm" icon={PlusIcon} onClick={onAdd}>{t('al_addSilence')}</Button>}>
    {silences.isPending ? <SkeletonRows rows={3} columns={4} />
      : silences.isError ? <PanelError error={silences.error} retry={() => void silences.refetch()} />
        : !list.length
          ? <EmptyState compact icon={BellSlashIcon} title={t('al_noSilences')} description={overview.policies.length ? t('al_noSilencesHint') : t('al_noSilencesNoPolicies')}
            action={canAdd && <Button icon={PlusIcon} onClick={onAdd}>{t('al_addSilence')}</Button>} />
          : <DataTable label={t('al_silences')} minWidth="44rem" columns={tableColumns(
            [t('al_policy'), t('al_from'), t('al_until'), t('status'), <span key="a" className="sr-only">{t('actions')}</span>],
            ['', '11rem', '11rem', '7rem', '3.5rem'],
          )}>
            {list.map((silence) => {
              const state = silenceState(silence);
              return <Table.Row key={silence.id} data-disabled={state === 'ended' || undefined}>
                <Table.Cell><span className="block truncate">{labels.policy(silence.policyId) ?? <span className="text-kumo-subtle">{t('al_policyDeleted')}</span>}</span></Table.Cell>
                <Table.Cell className="tabular-nums"><IsoDate value={silence.startTime} /></Table.Cell>
                <Table.Cell className="tabular-nums"><IsoDate value={silence.endTime} /></Table.Cell>
                <Table.Cell><Badge appearance="dot" variant={variant[state]}>{t('al_silence_' + state)}</Badge></Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions actions={canWrite ? [{ label: state === 'scheduled' ? t('delete') : t('al_endSilence'), icon: TrashIcon, danger: true, onSelect: () => remove(silence) }] : []} />
                </Table.Cell>
              </Table.Row>;
            })}
          </DataTable>}
  </Panel>;
}

// =======================================================================================
// Page
// =======================================================================================

function useSilences(accountId: string) {
  return useQuery({ queryKey: alertKeys.silences(accountId), queryFn: ({ signal }) => alertsApi.silences(accountId, signal) });
}

function AlertsConsole({ accountId, view, onView, creating, onCreating }: {
  accountId: string;
  view: View;
  onView: (view: View) => void;
  creating: boolean;
  onCreating: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCan(WRITE);
  const overview = useQuery({ queryKey: alertKeys.overview(accountId), queryFn: ({ signal }) => alertsApi.overview(accountId, signal) });
  const silences = useSilences(accountId);
  const [silencing, setSilencing] = useState<{ policyId?: string } | null>(null);

  const tabs = <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as View)} tabs={VIEWS.map((value) => ({ value, label: t('al_tab_' + value) }))}
    labels={{ scrollStart: t('scrollTabsLeft'), scrollEnd: t('scrollTabsRight') }} />;
  if (overview.isPending) return <>{tabs}<SkeletonBlock className="h-72 rounded-xl" /></>;
  if (overview.isError) return <>{tabs}<ErrorNotice error={overview.error} retry={() => void overview.refetch()} /></>;
  const data = overview.data;
  return <>
    {tabs}
    {view === 'policies' && <PoliciesTab accountId={accountId} overview={data} silences={silences.data?.silences} canWrite={canWrite}
      creating={creating} onCreating={onCreating} onSilence={(policyId) => setSilencing({ policyId })} />}
    {view === 'destinations' && <DestinationsTab accountId={accountId} overview={data} canWrite={canWrite} />}
    {view === 'history' && <HistoryTab accountId={accountId} overview={data} />}
    {view === 'silences' && <SilencesTab accountId={accountId} overview={data} silences={silences} canWrite={canWrite} onAdd={() => setSilencing({})} />}
    {silencing && canWrite && <SilenceDialog accountId={accountId} policies={data.policies} policyId={silencing.policyId} onClose={() => setSilencing(null)} />}
  </>;
}

export function AlertsPage(): ReactNode {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const view: View = VIEWS.find((value) => value === search.view) ?? 'policies';
  const [creating, setCreating] = useState(false);
  const onView = (next: View) => void navigate({ search: (prev) => ({ account: prev.account, view: next === 'policies' ? undefined : next }), replace: true });
  return <AccountPage title={t('nav_alerts')} account={search.account} needs={[WRITE]}
    description={<>{t('al_pageDescription')} <Link to="/notifications" className="text-kumo-link hover:underline">{t('al_ownNotifications')}</Link></>}
    actions={(_, canWrite) => canWrite && view === 'policies' && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('al_create')}</Button>}>
    {(accountId) => <AlertsConsole accountId={accountId} view={view} onView={onView} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
