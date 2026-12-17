import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { CaretDownIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import {
  GATEWAY_ACTION_SETTINGS, GATEWAY_FILTER_ACTIONS, GatewayRuleSchema,
  type GatewayCatalog, type GatewayFilter, type GatewayList, type GatewayRule, type GatewayRuleAction, type GatewayRuleSettings,
} from '@flarehub/shared';
import { useMutation } from '@tanstack/react-query';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CodeArea, Field, FieldMessage } from '../../components/rules-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { gatewayApi, gatewayKeys } from '../../lib/api-gateway';
import { useFormCheck } from '../../lib/form-check';
import {
  GATEWAY_SELECTORS, buildGatewayExpression, conditionProblem, parseGatewayExpression, selectorDef,
  type Combiner, type GatewayCondition, type GatewayOperator, type GatewaySelector, type SelectorDef,
} from '../../lib/gateway-expression';
import { notify } from '../../lib/toast';
import { isSecurityCategory } from './common';

// =======================================================================================
// Conditions of the builder
// =======================================================================================

interface Draft {
  key: number;
  selector: GatewaySelector;
  operator: GatewayOperator;
  /** Typed values: one, or several separated by commas or spaces for `in`. */
  text: string;
  /** Picked ids: categories, applications, or the one list. */
  picked: string[];
}

const isListOp = (operator: GatewayOperator) => operator === 'inList' || operator === 'notInList';
const isSetOp = (operator: GatewayOperator) => operator === 'in' || operator === 'notIn';
const usesPicker = (def: SelectorDef, operator: GatewayOperator) => isListOp(operator) || def.kind === 'ids';

function valuesOf(def: SelectorDef, draft: Draft): string[] {
  if (isListOp(draft.operator)) return draft.picked.slice(0, 1);
  if (def.kind === 'ids') return draft.picked;
  if (isSetOp(draft.operator)) return draft.text.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
  return draft.text.trim() ? [draft.text.trim()] : [];
}

let nextKey = 1;
function toDraft(filter: GatewayFilter, condition: GatewayCondition): Draft {
  const def = selectorDef(filter, condition.selector)!;
  const picked = usesPicker(def, condition.operator);
  return { key: nextKey++, selector: condition.selector, operator: condition.operator, text: picked ? '' : condition.values.join(isSetOp(condition.operator) ? ', ' : ''), picked: picked ? condition.values : [] };
}

function blankDraft(filter: GatewayFilter, selector?: GatewaySelector): Draft {
  const def = (selector && selectorDef(filter, selector)) || GATEWAY_SELECTORS[filter][0]!;
  return { key: nextKey++, selector: def.id, operator: def.operators[0]!, text: '', picked: [] };
}

interface PickOption { id: string; name: string; group: string; parent?: boolean; premium?: boolean }

/** Categories or applications to pick from for a selector, grouped. */
function pickOptions(selector: GatewaySelector, catalog: GatewayCatalog | undefined): PickOption[] {
  if (!catalog) return [];
  if (selector === 'application') {
    const types = new Map(catalog.applicationTypes.map((type) => [type.id, type.name]));
    return catalog.applications.map((app) => ({ id: String(app.id), name: app.name, group: (app.typeId !== null && types.get(app.typeId)) || '' }))
      .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
  }
  const security = selector === 'securityCategory';
  return catalog.categories.filter((category) => isSecurityCategory(category) === security && category.class !== 'blocked').flatMap((category) => [
    { id: String(category.id), name: category.name, group: category.name, parent: true, premium: category.class === 'premium' },
    ...category.subcategories.map((sub) => ({ id: String(sub.id), name: sub.name, group: category.name, premium: sub.class === 'premium' })),
  ]);
}

/** Picks several ids from a searchable, grouped list; what is picked shows as removable chips. */
function IdPicker({ label, options, picked, onChange, disabled }: {
  label: string;
  options: PickOption[];
  picked: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const byId = new Map(options.map((option) => [option.id, option]));
  const needle = query.trim().toLowerCase();
  const shown = needle ? options.filter((option) => `${option.name} ${option.group}`.toLowerCase().includes(needle)) : options;
  const set = new Set(picked);
  const flip = (id: string, on: boolean) => onChange(on ? [...picked, id] : picked.filter((other) => other !== id));
  return <div className="grid gap-2 rounded-lg p-2.5 ring ring-kumo-hairline">
    {picked.length > 0 && <div className="flex flex-wrap gap-1.5">
      {picked.map((id) => <Badge key={id} variant="secondary" className="gap-1">
        {byId.get(id)?.name ?? `#${id}`}
        {!disabled && <button type="button" className="cursor-pointer rounded text-kumo-subtle hover:text-kumo-default" aria-label={t('gw_unpick', { name: byId.get(id)?.name ?? id })}
          onClick={() => flip(id, false)}><XIcon size={11} aria-hidden /></button>}
      </Badge>)}
    </div>}
    {!disabled && <>
      <Input size="sm" aria-label={t('gw_searchOptions', { label })} placeholder={t('gw_searchOptions', { label })} value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="grid max-h-48 gap-0.5 overflow-y-auto pr-1" role="group" aria-label={label}>
        {shown.map((option, index) => {
          const heading = !option.parent && option.group && (index === 0 || shown[index - 1]!.group !== option.group) && !shown.some((other) => other.parent && other.group === option.group);
          return <div key={option.id} className={option.parent ? 'mt-1.5 first:mt-0' : heading ? 'mt-1.5 first:mt-0' : 'pl-5'}>
            {heading && <span className="mb-0.5 block text-xs font-medium text-kumo-subtle">{option.group}</span>}
            <Checkbox label={<span className={option.parent ? 'font-medium' : ''}>{option.name}{option.premium && <Badge variant="outline" className="ml-1.5">{t('gw_premium')}</Badge>}</span>}
              checked={set.has(option.id)} onCheckedChange={(on) => flip(option.id, on === true)} />
          </div>;
        })}
        {!shown.length && <span className="px-1 py-2 text-xs text-kumo-subtle">{options.length ? t('noMatches') : t('gw_catalogLoading')}</span>}
      </div>
    </>}
  </div>;
}

function ConditionRow({ filter, draft, catalog, lists, showProblem, disabled, onChange, onRemove }: {
  filter: GatewayFilter;
  draft: Draft;
  catalog: GatewayCatalog | undefined;
  lists: GatewayList[];
  showProblem: boolean;
  disabled: boolean;
  onChange: (draft: Draft) => void;
  onRemove?: () => void;
}) {
  const { t } = useTranslation();
  const def = selectorDef(filter, draft.selector)!;
  const problem = conditionProblem(def, { selector: draft.selector, operator: draft.operator, values: valuesOf(def, draft) });
  const shownProblem = problem && (showProblem || (problem !== 'empty' && (draft.text.trim() || draft.picked.length))) ? t('gw_problem_' + problem) : undefined;
  const fitting = lists.filter((list) => def.listTypes?.includes(list.type));
  const selectorLabel = t('gw_sel_' + draft.selector);

  let value;
  if (isListOp(draft.operator)) {
    value = <Select className="w-full" aria-label={t('gw_valueOf', { field: selectorLabel })} value={draft.picked[0] ?? ''} placeholder={fitting.length ? t('gw_pickList') : t('gw_noFittingList')}
      disabled={disabled || !fitting.length} error={shownProblem} onChange={(id) => onChange({ ...draft, picked: [id] })}
      options={fitting.map((list) => ({ value: list.id, label: `${list.name} (${list.count})` }))} />;
  } else if (def.kind === 'ids') {
    value = null;
  } else if (def.choices && !isSetOp(draft.operator)) {
    value = <Select className="w-full" aria-label={t('gw_valueOf', { field: selectorLabel })} value={draft.text} placeholder={t('gw_pick')} disabled={disabled} error={shownProblem}
      onChange={(text) => onChange({ ...draft, text })} options={def.choices.map((choice) => ({ value: choice, label: choice }))} />;
  } else {
    value = <Input aria-label={t('gw_valueOf', { field: selectorLabel })} className="fh-mono w-full text-xs" value={draft.text} spellCheck={false} disabled={disabled}
      placeholder={t(`gw_placeholder_${draft.selector}${isSetOp(draft.operator) ? '_set' : draft.operator === 'matches' ? '_regex' : ''}`, { defaultValue: '' })}
      error={shownProblem} aria-invalid={shownProblem ? true : undefined} onChange={(event) => onChange({ ...draft, text: event.target.value })} />;
  }

  return <div className="grid gap-2">
    <div className="grid items-start gap-2 sm:grid-cols-[11rem_10rem_minmax(0,1fr)_2rem]">
      <Select className="w-full" aria-label={t('gw_selector')} value={draft.selector} disabled={disabled}
        onChange={(selector) => onChange(blankDraft(filter, selector as GatewaySelector))}
        options={GATEWAY_SELECTORS[filter].map((option) => ({ value: option.id, label: t('gw_sel_' + option.id) }))} />
      <Select className="w-full" aria-label={t('gw_operator')} value={draft.operator} disabled={disabled}
        onChange={(next) => {
          const operator = next as GatewayOperator;
          const reset = isListOp(operator) !== isListOp(draft.operator);
          onChange({ ...draft, operator, ...(reset ? { text: '', picked: [] } : {}) });
        }}
        options={def.operators.map((operator) => ({ value: operator, label: t('gw_op_' + operator) }))} />
      <div className="min-w-0">{value}</div>
      {onRemove && !disabled
        ? <Button type="button" variant="ghost" shape="square" size="sm" icon={XIcon} aria-label={t('gw_removeCondition')} onClick={onRemove} />
        : <span aria-hidden />}
    </div>
    {def.kind === 'ids' && !isListOp(draft.operator) && <>
      <IdPicker label={selectorLabel} options={pickOptions(draft.selector, catalog)} picked={draft.picked} disabled={disabled}
        onChange={(picked) => onChange({ ...draft, picked })} />
      <FieldMessage error={shownProblem} />
    </>}
  </div>;
}

// =======================================================================================
// The rule
// =======================================================================================

interface SettingsDraft {
  blockPageEnabled: boolean;
  blockReason: string;
  overrideIps: string;
  overrideHost: string;
  l4Ip: string;
  l4Port: string;
  redirectUri: string;
  redirectPreserve: boolean;
  redirectContext: boolean;
  blockPageUri: string;
  blockPageContext: boolean;
}

function settingsDraft(settings: GatewayRuleSettings | undefined): SettingsDraft {
  return {
    blockPageEnabled: settings?.blockPageEnabled ?? false,
    blockReason: settings?.blockReason ?? '',
    overrideIps: (settings?.overrideIps ?? []).join('\n'),
    overrideHost: settings?.overrideHost ?? '',
    l4Ip: settings?.l4override?.ip ?? '',
    l4Port: settings?.l4override ? String(settings.l4override.port) : '',
    redirectUri: settings?.redirect?.targetUri ?? '',
    redirectPreserve: settings?.redirect?.preservePathAndQuery ?? false,
    redirectContext: settings?.redirect?.includeContext ?? false,
    blockPageUri: settings?.blockPage?.targetUri ?? '',
    blockPageContext: settings?.blockPage?.includeContext ?? false,
  };
}

/** The settings the action can carry, from the form. */
function settingsOf(filter: GatewayFilter, action: string, draft: SettingsDraft): GatewayRuleSettings {
  const allowed = new Set(GATEWAY_ACTION_SETTINGS[`${filter}:${action as GatewayRuleAction}`] ?? []);
  const settings: GatewayRuleSettings = {};
  if (allowed.has('blockPageEnabled')) settings.blockPageEnabled = draft.blockPageEnabled;
  if (allowed.has('blockReason') && draft.blockReason.trim()) settings.blockReason = draft.blockReason;
  if (allowed.has('overrideIps')) {
    const ips = draft.overrideIps.split(/[\s,]+/).filter(Boolean);
    if (ips.length) settings.overrideIps = ips;
  }
  if (allowed.has('overrideHost') && draft.overrideHost.trim()) settings.overrideHost = draft.overrideHost;
  if (allowed.has('l4override') && (draft.l4Ip.trim() || draft.l4Port.trim())) {
    settings.l4override = { ip: draft.l4Ip, port: /^\d+$/.test(draft.l4Port.trim()) ? Number(draft.l4Port) : 0 };
  }
  if (allowed.has('redirect') && draft.redirectUri.trim()) {
    settings.redirect = { targetUri: draft.redirectUri.trim(), preservePathAndQuery: draft.redirectPreserve, includeContext: draft.redirectContext };
  }
  if (allowed.has('blockPage') && draft.blockPageUri.trim()) settings.blockPage = { targetUri: draft.blockPageUri.trim(), includeContext: draft.blockPageContext };
  return settings;
}

/** Settings a rule cannot work without are part of the form; optional ones wait behind "Advanced". */
const REQUIRED_SETTINGS = new Set(['dns:override', 'l4:l4_override', 'http:redirect']);

export function RuleDialog({ accountId, filter, rule, readOnly, catalog, lists, onClose }: {
  accountId: string;
  filter: GatewayFilter;
  rule?: GatewayRule;
  readOnly: boolean;
  catalog: GatewayCatalog | undefined;
  lists: GatewayList[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const initial = useMemo(() => {
    const parsed = parseGatewayExpression(filter, rule?.traffic ?? '');
    return {
      parsed,
      drafts: parsed?.conditions.length ? parsed.conditions.map((condition) => toDraft(filter, condition)) : [blankDraft(filter)],
    };
  }, [filter, rule]);
  const [name, setName] = useState(rule?.name ?? '');
  const [description, setDescription] = useState(rule?.description ?? '');
  const [action, setAction] = useState<string>(rule?.action ?? GATEWAY_FILTER_ACTIONS[filter][0]!);
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [mode, setMode] = useState<'builder' | 'raw'>(initial.parsed ? 'builder' : 'raw');
  const [drafts, setDrafts] = useState<Draft[]>(initial.drafts);
  const [combiner, setCombiner] = useState<Combiner>(initial.parsed?.combiner ?? 'and');
  const [raw, setRaw] = useState(rule?.traffic ?? '');
  const [settings, setSettings] = useState(() => settingsDraft(rule?.settings));
  const [advanced, setAdvanced] = useState(false);
  const [tried, setTried] = useState(false);
  const set = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => setSettings((current) => ({ ...current, [key]: value }));

  const conditions = drafts.map((draft) => ({ selector: draft.selector, operator: draft.operator, values: valuesOf(selectorDef(filter, draft.selector)!, draft) }));
  // An empty first row means "no condition yet", not an incomplete one.
  const meaningful = drafts.length === 1 && !conditions[0]!.values.length ? [] : conditions;
  const built = buildGatewayExpression(filter, meaningful, combiner);
  const traffic = mode === 'raw' ? raw.trim() : built;
  const actionKey = `${filter}:${action}`;
  const values = {
    name, description, filter, action: action as GatewayRuleAction, enabled,
    // An incomplete builder row is reported at the row, not as a missing condition.
    traffic: traffic ?? 'incomplete',
    settings: settingsOf(filter, action, settings),
  };

  const save = useMutation({
    mutationFn: (input: typeof values) => (rule ? gatewayApi.updateRule(accountId, rule.id, input) : gatewayApi.createRule(accountId, input)),
    onSuccess: async ({ rule: saved }) => {
      notify.success(t(rule ? 'saved' : 'gw_ruleCreated'), saved.name);
      onClose();
      await queryClient.invalidateQueries({ queryKey: gatewayKeys.rules(accountId) });
    },
  });
  const check = useFormCheck(GatewayRuleSchema, values, save.error, { fields: ['name', 'description', 'action', 'enabled', 'traffic', 'settings'] });
  const snapshot = useRef(JSON.stringify(values));
  const dirty = !readOnly && JSON.stringify(values) !== snapshot.current;

  const switchMode = (next: 'builder' | 'raw') => {
    if (next === 'raw') setRaw(built ?? raw);
    else {
      const parsed = parseGatewayExpression(filter, raw);
      if (!parsed) return;
      setDrafts(parsed.conditions.length ? parsed.conditions.map((condition) => toDraft(filter, condition)) : [blankDraft(filter)]);
      setCombiner(parsed.combiner);
    }
    setMode(next);
  };
  const rawReadable = mode === 'raw' && parseGatewayExpression(filter, raw) !== null;
  const otherSettings = rule?.otherSettings ?? [];
  const optional = !REQUIRED_SETTINGS.has(actionKey) && Boolean(GATEWAY_ACTION_SETTINGS[actionKey as keyof typeof GATEWAY_ACTION_SETTINGS]);

  const send = check.submit((input) => {
    if (mode === 'builder' && built === null) return;
    save.mutate(input);
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    setTried(true);
    send(event);
  };

  const settingsFields = <>
    {actionKey === 'dns:block' && <>
      <Switch size="sm" label={t('gw_blockPageEnabled')} checked={settings.blockPageEnabled} onCheckedChange={(on) => set('blockPageEnabled', on)} />
      <Input label={t('gw_blockReason')} description={t('gw_blockReasonHint')} value={settings.blockReason} onChange={(event) => set('blockReason', event.target.value)}
        {...check.field('settings.blockReason')} />
    </>}
    {actionKey === 'http:block' && <>
      <Input label={t('gw_blockReason')} description={t('gw_blockReasonHint')} value={settings.blockReason} onChange={(event) => set('blockReason', event.target.value)}
        {...check.field('settings.blockReason')} />
      <Input label={t('gw_blockPageUri')} description={t('gw_blockPageUriHint')} placeholder="https://intranet.example.com/blocked" value={settings.blockPageUri}
        onChange={(event) => set('blockPageUri', event.target.value)} {...check.field('settings.blockPage')} />
      {settings.blockPageUri.trim() && <Checkbox label={t('gw_includeContext')} checked={settings.blockPageContext} onCheckedChange={(on) => set('blockPageContext', on === true)} />}
    </>}
    {actionKey === 'dns:override' && <div className="grid gap-3 sm:grid-cols-2">
      <InputArea label={t('gw_overrideIps')} description={t('gw_overrideIpsHint')} className="fh-mono text-xs" rows={3} spellCheck={false} value={settings.overrideIps}
        placeholder={'192.0.2.10\n2001:db8::10'} onChange={(event) => set('overrideIps', event.target.value)} {...check.field('settings.overrideIps')} />
      <Input label={t('gw_overrideHost')} description={t('gw_overrideHostHint')} className="fh-mono text-xs" spellCheck={false} placeholder="safe.example.com"
        value={settings.overrideHost} onChange={(event) => set('overrideHost', event.target.value)} {...check.field('settings.overrideHost')} />
    </div>}
    {actionKey === 'l4:l4_override' && <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
      <Input label={t('gw_l4Ip')} className="fh-mono text-xs" spellCheck={false} placeholder="10.0.0.15" value={settings.l4Ip}
        onChange={(event) => set('l4Ip', event.target.value)} {...check.field('settings.l4override.ip')} />
      <Input label={t('gw_l4Port')} inputMode="numeric" placeholder="443" value={settings.l4Port}
        onChange={(event) => set('l4Port', event.target.value)} {...check.field('settings.l4override.port')} />
    </div>}
    {actionKey === 'http:redirect' && <>
      <Input label={t('gw_redirectUri')} placeholder="https://intranet.example.com/policy" value={settings.redirectUri}
        onChange={(event) => set('redirectUri', event.target.value)} {...check.field('settings.redirect')} />
      <Checkbox label={t('gw_preservePath')} checked={settings.redirectPreserve} onCheckedChange={(on) => set('redirectPreserve', on === true)} />
      <Checkbox label={t('gw_includeContext')} checked={settings.redirectContext} onCheckedChange={(on) => set('redirectContext', on === true)} />
    </>}
  </>;

  const title = rule ? (readOnly ? rule.name : t('gw_editRule', { name: rule.name })) : t('gw_newRule_' + filter);
  return <Modal title={title} description={t('gw_ruleDialogHint_' + filter)} size="xl" onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={submit}>
      <fieldset disabled={readOnly} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        <div className="grid gap-3 sm:grid-cols-2">
          <Input label={t('gw_ruleName')} value={name} autoFocus={!rule} autoComplete="off" placeholder={t('gw_ruleNamePlaceholder_' + filter)}
            onChange={(event) => setName(event.target.value)} {...check.field('name')} />
          <Input label={t('gw_description')} value={description} autoComplete="off" onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
        </div>
        <div className="grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
          <Select label={t('gw_action')} value={action} onChange={setAction} description={t('gw_actionHint_' + action, { defaultValue: '' })} error={check.error('action')}
            options={(GATEWAY_FILTER_ACTIONS[filter] as readonly string[]).concat(GATEWAY_FILTER_ACTIONS[filter].includes(action as GatewayRuleAction) ? [] : [action])
              .map((value) => ({ value, label: t('gw_action_' + value, { defaultValue: value }) }))} />
          <div className="pt-7"><Switch size="sm" label={t('gw_enabled')} checked={enabled} onCheckedChange={setEnabled} /></div>
        </div>

        <Field label={t('gw_traffic')} description={mode === 'builder' ? t('gw_builderHint') : undefined} error={check.error('traffic')}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segmented label={t('gw_editorMode')} value={mode} onChange={switchMode}
              options={[{ value: 'builder', label: t('gw_builder') }, { value: 'raw', label: t('gw_raw') }]} />
            {mode === 'builder' && meaningful.length > 1 && <Segmented label={t('gw_combiner')} value={combiner} onChange={setCombiner}
              options={[{ value: 'and', label: t('gw_matchAll') }, { value: 'or', label: t('gw_matchAny') }]} />}
          </div>
          {mode === 'builder'
            ? <div className="grid gap-3 rounded-lg p-3 ring ring-kumo-hairline">
              {drafts.map((draft, index) => <ConditionRow key={draft.key} filter={filter} draft={draft} catalog={catalog} lists={lists} disabled={readOnly}
                showProblem={tried && meaningful.length > 0}
                onChange={(next) => setDrafts((current) => current.map((other, at) => at === index ? next : other))}
                onRemove={drafts.length > 1 ? () => setDrafts((current) => current.filter((_, at) => at !== index)) : undefined} />)}
              {!readOnly && <Button type="button" size="sm" variant="ghost" icon={PlusIcon} className="justify-self-start"
                onClick={() => setDrafts((current) => [...current, blankDraft(filter)])}>{t('gw_addCondition')}</Button>}
            </div>
            : <>
              <CodeArea label={<span className="sr-only">{t('gw_rawExpression')}</span>} rows={4} value={raw} onChange={setRaw} readOnly={readOnly}
                placeholder={t('gw_rawPlaceholder_' + filter)} />
              {!rawReadable && raw.trim() && <span className="text-xs text-kumo-subtle">{t('gw_rawOnly')}</span>}
            </>}
        </Field>

        {REQUIRED_SETTINGS.has(actionKey) && <div className="grid gap-3">{settingsFields}</div>}

        {(rule?.identity || rule?.devicePosture) && <div className="grid gap-3 rounded-lg bg-kumo-tint p-3">
          <p className="m-0 text-xs text-kumo-subtle">{t('gw_keptExpressions')}</p>
          {rule?.identity && <CodeArea label={t('gw_identity')} value={rule.identity} readOnly rows={2} />}
          {rule?.devicePosture && <CodeArea label={t('gw_devicePosture')} value={rule.devicePosture} readOnly rows={2} />}
        </div>}

        {(optional || otherSettings.length > 0) && <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
          <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
            <span>{t('gw_advanced')}</span>
            <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
          </Collapsible.Trigger>
          <Collapsible.Panel className="grid gap-3 pt-3">
            {optional && settingsFields}
            {otherSettings.length > 0 && <p className="m-0 text-xs text-kumo-subtle">
              {t('gw_otherSettings', { names: otherSettings.join(', ') })}
            </p>}
          </Collapsible.Panel>
        </Collapsible.Root>}
      </fieldset>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      {readOnly
        ? <div className="flex justify-end"><Button type="button" onClick={onClose}>{t('close')}</Button></div>
        : <FormActions submit={rule ? t('save') : t('gw_addRule')} onClose={onClose} busy={save.isPending} />}
    </form>
  </Modal>;
}
