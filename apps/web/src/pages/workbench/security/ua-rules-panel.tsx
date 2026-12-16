import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, CopyIcon, FloppyDiskIcon, MagnifyingGlassIcon, PauseIcon, PencilSimpleIcon, PlayIcon, PlusIcon, RobotIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../../components/data-table';
import { DetailList, EmptyState, PanelError, RowActions, SearchField } from '../../../components/layout';
import { DialogActions } from '../../../components/network-ui';
import { ErrorNotice, Modal, Select } from '../../../components/ui';
import { CopyButton, Panel } from '../../../components/workbench-ui';
import { hasCapability, queryClient } from '../../../lib/api';
import {
  UA_RULE_MODES, uaRuleInput, uaRulesApi, uaRulesKey, type UaRule, type UaRuleInput, type UaRuleList, type UaRuleMode,
} from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey, rowAction } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { sortRows, useUrlSort } from '../../../lib/table-sort';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { usePrincipal } from '../../auth';
import { looksLikeWildcard, sortUaRules, uaMatches } from './firewall-tools-model';
import { CustomRulesTip, shorten, ToolQuota } from './tools-ui';

const route = getRouteApi('/_app/zones/$zoneId');
export const UA_ITEM = 'ua-';
const NEW_ITEM = UA_ITEM + 'new';
/** What the server refuses too: line breaks and other control characters. */
const CONTROL = /[\u0000-\u001f\u007f]/;

function modeVariant(mode: string): BadgeVariant {
  return mode === 'block' ? 'error' : 'warning';
}

/**
 * User Agent Blocking: rules that block or challenge one exact User-Agent header. `item` = `ua-new` (the add
 * dialog) or `ua-<rule id>`. Adding, pausing and editing show at once and offer Undo; deleting waits out the undo window.
 */
export function UaRulesPanel({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = hasCapability(usePrincipal(), 'rulesets:write');
  const { item, q = '' } = route.useSearch();
  const navigate = useNavigate();
  const [sort, toggleSort] = useUrlSort();
  const key = uaRulesKey(zoneId);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => uaRulesApi.list(zoneId, signal) });
  const data = list.data;

  const setItem = (next: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, item: next }), replace: !next,
  });
  const setQuery = (next: string) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, q: next || undefined }), replace: true,
  });
  const modeLabel = (mode: string) => t('fw_mode_' + mode, { defaultValue: mode });

  const removeNow = useMutation(optimistic(key, (cached: UaRuleList, rule: UaRule) => ({
    ...cached, rules: cached.rules.filter((entry) => entry.id !== rule.id),
  }), { mutationFn: (rule) => uaRulesApi.remove(zoneId, rule.id) }));

  const create = useMutation({
    mutationFn: (input: UaRuleInput) => uaRulesApi.create(zoneId, input),
    onSuccess: ({ rule }) => {
      queryClient.setQueryData<UaRuleList>(key, (cached) => cached && { ...cached, rules: [rule, ...cached.rules.filter((entry) => entry.id !== rule.id)] });
      void queryClient.invalidateQueries({ queryKey: key });
      setItem(undefined);
      notifyWithUndo(t('ua_added', { mode: modeLabel(rule.mode), name: shorten(rule.userAgent) }), () => removeNow.mutate(rule));
    },
  });

  /** `previous` is what Undo puts back; `message` says what changed. */
  type UpdateInput = { rule: UaRule; input: UaRuleInput; previous: UaRuleInput; message: string };
  const update = useMutation(optimistic(key, (cached: UaRuleList, { rule, input }: UpdateInput) => ({
    ...cached, rules: cached.rules.map((entry) => (entry.id === rule.id ? { ...entry, ...input } : entry)),
  }), {
    mutationFn: ({ rule, input }) => uaRulesApi.update(zoneId, rule.id, input),
    onSuccess: (result, vars) => {
      queryClient.setQueryData<UaRuleList>(key, (cached) => cached && result.rule
        ? { ...cached, rules: cached.rules.map((entry) => (entry.id === result.rule.id ? result.rule : entry)) } : cached);
      notifyWithUndo(vars.message, () => update.mutate({
        rule: { ...vars.rule, ...vars.input }, input: vars.previous, previous: vars.input, message: t('ua_updated', { name: shorten(vars.previous.userAgent) }),
      }));
    },
  }));

  const togglePaused = (rule: UaRule, paused: boolean) => update.mutate({
    rule, input: { ...uaRuleInput(rule), paused }, previous: uaRuleInput(rule),
    message: t(paused ? 'ft_pausedRule' : 'ft_resumedRule', { name: shorten(rule.userAgent) }),
  });

  const remove = (rule: UaRule) => {
    if (item === UA_ITEM + rule.id) setItem(undefined);
    deleteWithUndo<UaRuleList>({
      queryKey: key,
      hide: (cached) => ({ ...cached, rules: cached.rules.filter((entry) => entry.id !== rule.id) }),
      commit: () => uaRulesApi.remove(zoneId, rule.id),
      message: t('ua_removed', { name: shorten(rule.userAgent) }),
    });
  };

  const full = data ? data.rules.length >= data.limit : false;
  const canAdd = canWrite && data && !full;
  useCommands([
    canAdd && { id: 'ua.add', title: t('ua_addTitle'), icon: PlusIcon, shortcut: 'c',
      keywords: 'user agent ua block bot crawler scraper firewall 封禁 爬虫 机器人', run: () => setItem(NEW_ITEM) },
    { id: 'ua.refresh', title: t('ua_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh reload user agent 刷新', run: () => void list.refetch() },
  ]);

  const rules = data ? sortUaRules(data.rules) : [];
  const shown = rules.filter((rule) => uaMatches(rule, q));
  const sorted = sortRows(shown, sort, {
    enabled: (rule) => (rule.paused ? 1 : 0),
    mode: (rule) => modeLabel(rule.mode),
    agent: (rule) => rule.userAgent,
  }, i18n.resolvedLanguage);
  const open = item?.startsWith(UA_ITEM) && item !== NEW_ITEM ? data?.rules.find((rule) => UA_ITEM + rule.id === item) : undefined;

  const columns: TableColumn[] = [
    { header: t('ft_enabled'), width: '6rem', sortKey: 'enabled' },
    { header: t('fw_action'), width: '11rem', sortKey: 'mode' },
    { header: t('ua_userAgent'), width: '45%', sortKey: 'agent' },
    { header: t('ft_description') },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={<span className="inline-flex items-center gap-2"><RobotIcon size={16} aria-hidden />{t('ua_title')}</span>}
    description={t('ua_description')}
    actions={<>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={list.isFetching && !list.isPending} onClick={() => void list.refetch()} {...hotkey('r')}>{t('refresh')}</Button>
      {canWrite && data && <Button size="sm" variant="primary" icon={PlusIcon} disabled={full} title={full ? t('ft_quotaFull', { limit: data.limit }) : undefined}
        onClick={() => setItem(NEW_ITEM)} {...hotkey('c')}>{t('fw_add')}</Button>}
    </>}>
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} /> : <>
      {data && <div className="flex flex-wrap items-center gap-3 border-b border-kumo-hairline px-4 py-2.5">
        {rules.length > 0 && <SearchField value={q} onChange={setQuery} placeholder={t('ua_search')} />}
        {q && rules.length > 0 && <span className="text-xs text-kumo-subtle tabular">{t('fw_shownOf', { shown: shown.length, n: rules.length })}</span>}
        <ToolQuota used={rules.length} limit={data.limit} plan={data.zone.plan} />
      </div>}
      <DataTable label={t('ua_title')} columns={columns} loading={list.isPending} sort={sort} onSort={toggleSort}
        empty={!rules.length ? <EmptyState compact icon={RobotIcon} title={t('ua_emptyTitle')} description={t('ua_emptyDescription')} />
          : !shown.length ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} description={t('ua_noMatches', { q })} /> : undefined}>
        {sorted.map((rule) => {
          const name = shorten(rule.userAgent);
          return <Table.Row key={rule.id} className={rule.paused ? 'opacity-70' : undefined}>
            <Table.Cell>
              <Switch aria-label={t(rule.paused ? 'ft_resumeNamed' : 'ft_pauseNamed', { name })} checked={!rule.paused} disabled={!canWrite}
                onCheckedChange={(checked) => togglePaused(rule, !checked)} />
            </Table.Cell>
            <Table.Cell>
              <span className="inline-flex items-center gap-1.5">
                <Badge variant={rule.paused ? 'neutral' : modeVariant(rule.mode)}>{modeLabel(rule.mode)}</Badge>
                {rule.paused && <span className="text-xs text-kumo-subtle">{t('ft_pausedLabel')}</span>}
              </span>
            </Table.Cell>
            <Table.Cell>
              <button type="button" className="block max-w-full cursor-pointer truncate text-left fh-mono text-kumo-link hover:underline" title={rule.userAgent}
                {...rowAction('open')} onClick={() => setItem(UA_ITEM + rule.id)}>{rule.userAgent}</button>
            </Table.Cell>
            <Table.Cell><span className="block truncate text-kumo-subtle" title={rule.description || undefined}>{rule.description || '—'}</span></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('ft_ruleActions', { name })} actions={[
                { label: canWrite ? t('edit') : t('ua_viewTitle'), icon: PencilSimpleIcon, onSelect: () => setItem(UA_ITEM + rule.id) },
                canWrite && { label: t(rule.paused ? 'ft_resume' : 'ft_pause'), icon: rule.paused ? PlayIcon : PauseIcon, onSelect: () => togglePaused(rule, !rule.paused) },
                { label: t('ua_copy'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(rule.userAgent).then(() => notify.success(t('ux_copied', { name }))) },
                canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
              ]} />
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>
      <CustomRulesTip zoneId={zoneId} text={t('ua_tip')} />
    </>}

    {item === NEW_ITEM && canAdd && <UaRuleDialog key="new" rules={data.rules} busy={create.isPending} error={create.error}
      onClose={() => { create.reset(); setItem(undefined); }} onSubmit={(input) => create.mutate(input)} />}
    {open && data && <UaRuleDialog key={open.id} rules={data.rules} rule={open} readOnly={!canWrite}
      onClose={() => setItem(undefined)}
      onSubmit={(input) => {
        update.mutate({ rule: open, input, previous: uaRuleInput(open), message: t('ua_updated', { name: shorten(input.userAgent) }) });
        setItem(undefined);
      }}
      onDelete={() => remove(open)} />}
  </Panel>;
}

function UaRuleDialog({ rules, rule, readOnly = false, busy = false, error, onClose, onSubmit, onDelete }: {
  rules: UaRule[];
  /** The rule to edit; without one the dialog adds a rule. */
  rule?: UaRule;
  readOnly?: boolean;
  busy?: boolean;
  error?: unknown;
  onClose: () => void;
  onSubmit: (input: UaRuleInput) => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const [userAgent, setUserAgent] = useState(rule?.userAgent ?? '');
  const [mode, setMode] = useState<UaRuleMode>((rule?.mode as UaRuleMode | undefined) ?? 'block');
  const [description, setDescription] = useState(rule?.description ?? '');
  const [enabled, setEnabled] = useState(!(rule?.paused ?? false));
  const [touched, setTouched] = useState(false);

  const value = userAgent.trim();
  const input: UaRuleInput = { mode, userAgent: value, description: description.trim(), paused: !enabled };
  const issue = !value ? t('ua_required') : CONTROL.test(userAgent.replace(/^\s+|\s+$/g, '')) ? t('ua_control')
    : rules.some((entry) => entry.id !== rule?.id && entry.userAgent === value) ? t('ua_duplicate') : null;
  const changed = rule ? JSON.stringify(input) !== JSON.stringify(uaRuleInput(rule)) : Boolean(value || description.trim());
  const invalid = Boolean(issue) || (rule ? !changed : false);
  const browserAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent;

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (invalid || readOnly) return;
    onSubmit(input);
  }

  return <Modal size="lg" title={t(rule ? (readOnly ? 'ua_viewTitle' : 'ua_editTitle') : 'ua_addTitle')} busy={busy} dirty={!readOnly && changed} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit} noValidate>
      {readOnly && rule ? <>
        <DetailList items={[
          [t('ua_userAgent'), <span className="inline-flex min-w-0 items-start gap-1.5">
            <span className="fh-mono [overflow-wrap:anywhere]">{rule.userAgent}</span><CopyButton text={rule.userAgent} size="xs" /></span>],
          [t('fw_action'), <Badge variant={modeVariant(rule.mode)}>{t('fw_mode_' + rule.mode, { defaultValue: rule.mode })}</Badge>],
          [t('ft_enabled'), rule.paused ? t('ft_pausedLabel') : t('ft_activeLabel')],
          [t('ft_description'), <span className="[overflow-wrap:anywhere]">{rule.description || '—'}</span>],
        ]} />
        <p className="-mt-2 text-xs text-kumo-subtle">{t('ua_readOnly')}</p>
      </> : <>
        <div className="grid gap-1.5">
          <InputArea label={t('ua_userAgent')} value={userAgent} rows={3} autoFocus={!rule} spellCheck={false} className="fh-mono"
            placeholder={t('ua_userAgentPlaceholder')} maxLength={1024}
            description={t('ua_userAgentHint')}
            error={touched && issue ? issue : undefined}
            onChange={(event) => setUserAgent(event.target.value)} />
          {browserAgent && userAgent.trim() !== browserAgent && <button type="button" className="justify-self-start cursor-pointer text-xs text-kumo-link hover:underline"
            onClick={() => setUserAgent(browserAgent)}>{t('ua_useMine')}</button>}
        </div>
        {looksLikeWildcard(value) && <Banner variant="alert" size="sm" description={t('ua_wildcard')} />}
        <Select label={t('fw_action')} value={mode} onChange={(next) => setMode(next as UaRuleMode)} className="w-full sm:w-72"
          description={t('fw_modeHint_' + mode)}
          options={UA_RULE_MODES.map((option) => ({ value: option, label: t('fw_mode_' + option) }))} />
        <InputArea label={t('ft_descriptionOptional')} value={description} maxLength={1024} rows={2} placeholder={t('fw_notesPlaceholder')}
          onChange={(event) => setDescription(event.target.value)} />
        <div className="grid gap-1">
          <Switch label={t('ft_enabled')} checked={enabled} onCheckedChange={setEnabled} />
          <span className="text-xs text-kumo-subtle">{t('ft_enabledHint')}</span>
        </div>
      </>}
      {error != null && <ErrorNotice error={error} />}
      {readOnly ? <div className="flex justify-end"><Button type="button" onClick={onClose}>{t('close')}</Button></div>
        : <div className="flex flex-wrap items-center gap-2">
          {rule && onDelete && <Button type="button" variant="ghost" icon={TrashIcon} className="text-kumo-danger" onClick={onDelete}>{t('delete')}</Button>}
          <div className="ml-auto">
            <DialogActions submit={rule ? t('save') : t('fw_add')} icon={rule ? FloppyDiskIcon : PlusIcon} onClose={onClose} busy={busy}
              disabled={rule ? invalid : touched && invalid} />
          </div>
        </div>}
    </form>
  </Modal>;
}
