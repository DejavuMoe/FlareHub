import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { BellIcon, ChatsCircleIcon, CheckIcon, ChecksIcon, PaperPlaneTiltIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UserCircleIcon } from '@phosphor-icons/react';
import { BindImUserSchema, CHANNEL_CONFIG_SCHEMAS, channelConfigSchema, CreateChannelSchema, EditChannelSchema, JsonObjectText } from '@flarehub/shared';
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { z } from 'zod';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, RowActions, SkeletonRows } from '../components/layout';
import { DateValue, ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, Panel, Segmented } from '../components/workbench-ui';
import {
  APPROVAL_EVENT, ApiError, CHANNEL_TYPES, CREDENTIAL_EVENT, DRIFT_EVENT, IM_PLATFORMS, NOTIFICATION_EVENTS, REGISTRAR_EVENT, api, inboxQuery, notificationsApi, queryClient,
  type ChannelType, type ImBinding, type ImPlatform, type InAppNotification, type NotificationChannel, type NotificationEvent, type User,
} from '../lib/api';
import { useFormCheck } from '../lib/form-check';
import { optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';
import { useSearchState } from '../lib/search-state';
import { sortRows, useUrlSort } from '../lib/table-sort';
import { usePrincipal } from './auth';
import { DataTable, tableColumns } from '../components/data-table';
import { can } from '../lib/permissions';

const channelsKey = ['notifications', 'channels'] as const;
const EVENT_LABELS: Record<NotificationEvent, string> = {
  [APPROVAL_EVENT]: 'eventApprovalPending',
  [DRIFT_EVENT]: 'eventDriftDetected',
  [CREDENTIAL_EVENT]: 'eventCredentialAttention',
  [REGISTRAR_EVENT]: 'eventRegistrarExpiring',
};
const bindingsKey = ['notifications', 'im-bindings'] as const;
const VIEWS = ['inbox', 'channels', 'bindings'] as const;
type InboxData = { notifications: InAppNotification[] };

function Inbox() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [search, update] = useSearchState({ status: '' });
  const unreadOnly = search.status === 'unread';
  const inbox = useQuery(inboxQuery);
  // Reading is instant: the dot clears now, the request follows.
  const markRead = useMutation(optimistic(inboxQuery.queryKey, (data: InboxData, ids: string[]) => ({
    ...data, notifications: data.notifications.map((item) => ids.includes(item.id) && !item.readAt ? { ...item, readAt: Date.now() } : item),
  }), {
    mutationFn: (ids) => Promise.all(ids.map((id) => notificationsApi.markRead(id))),
  }));
  const items = inbox.data?.notifications ?? [];
  const unread = items.filter((item) => !item.readAt);
  const visible = unreadOnly ? unread : items;

  function open(item: InAppNotification) {
    if (!item.readAt) markRead.mutate([item.id]);
    if (item.link?.startsWith('/')) void navigate({ to: item.link });
  }

  return <Panel
    title={<span className="flex items-center gap-2">{t('inbox')}{unread.length > 0 && <Badge variant="error">{unread.length}</Badge>}</span>}
    description={t('inboxDescription')}
    actions={<>
      <Checkbox label={t('unreadOnly')} checked={unreadOnly} onCheckedChange={(checked) => update({ status: checked ? 'unread' : '' })} />
      <Button size="sm" icon={ChecksIcon} disabled={!unread.length} loading={markRead.isPending}
        onClick={() => markRead.mutate(unread.map((item) => item.id))}>{t('markAllRead')}</Button>
    </>}
  >
    {markRead.error ? <PanelError error={markRead.error} /> : null}
    {inbox.isPending ? <SkeletonRows rows={4} columns={3} /> : inbox.isError ? <PanelError error={inbox.error} retry={() => void inbox.refetch()} />
      : !visible.length ? <EmptyState icon={BellIcon} title={t('inboxEmpty')} compact />
        : <ul className="divide-y divide-kumo-hairline">
          {visible.map((item) => <li key={item.id} className="grid grid-cols-[auto_1fr_auto] gap-3 px-4 py-3">
            <span className="mt-1.5 size-2 rounded-full" style={{ background: item.readAt ? 'transparent' : 'var(--color-kumo-brand)' }} aria-hidden />
            <div className="min-w-0">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <button type="button" className={'min-w-0 truncate text-left text-sm font-medium ' + (item.readAt ? 'text-kumo-strong' : 'text-kumo-default') + (item.link ? ' hover:text-kumo-link' : '')}
                  onClick={() => open(item)}>{item.title}</button>
                <Badge variant="secondary">{item.type}</Badge>
              </div>
              <p className="mt-1 line-clamp-2 text-xs whitespace-pre-line text-kumo-subtle">{item.body}</p>
            </div>
            <div className="flex shrink-0 items-center justify-end gap-1 self-start text-xs whitespace-nowrap text-kumo-subtle">
              <DateValue value={item.createdAt} />
              <Button size="sm" variant="ghost" shape="square" icon={CheckIcon} aria-label={t('markRead')}
                className={item.readAt ? 'invisible' : ''} onClick={() => markRead.mutate([item.id])} />
            </div>
          </li>)}
        </ul>}
  </Panel>;
}

type FeishuMode = 'app' | 'webhook';
/** What the channel form sends: an edit leaves out the settings unless they are replaced. */
type ChannelInput = { name?: string; events?: NotificationEvent[]; config?: Record<string, unknown> };

/** The settings each kind of channel takes, as the form collects them (blank optional fields left out). */
function channelConfig(type: ChannelType, feishuMode: FeishuMode, longPolling: boolean, text: (key: string) => string) {
  const optional = (key: string) => text(key).trim() ? text(key) : undefined;
  const config: Record<string, unknown> =
    type === 'webhook' ? { webhookUrl: text('webhookUrl'), secret: optional('secret'), payload: optional('payload') }
    : type === 'slack' || type === 'discord' ? { webhookUrl: text('webhookUrl') }
    : type === 'telegram' ? { botToken: text('botToken'), chatId: text('chatId'), secret: longPolling ? undefined : optional('secret'), longPolling }
    : feishuMode === 'app' ? { appId: text('appId'), appSecret: text('appSecret'), chatId: text('chatId'), secret: text('secret'), encryptKey: optional('encryptKey') }
    : { webhookUrl: text('webhookUrl'), secret: optional('secret') };
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
}

/** The server's checks, with the custom payload typed as JSON text (parsed before it is sent). */
function channelSchema(editing: boolean, type: ChannelType, config: Record<string, unknown> | undefined) {
  const base = channelConfigSchema(type, config);
  const settings = type === 'webhook' ? CHANNEL_CONFIG_SCHEMAS.webhook.extend({ payload: JsonObjectText.optional() }) : base;
  return editing ? EditChannelSchema.extend({ config: settings.optional() }) : CreateChannelSchema.extend({ config: settings });
}

function ChannelDialog({ channel, onClose, onSaved }: { channel?: NotificationChannel; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const [type, setType] = useState<ChannelType>(channel?.type ?? 'telegram');
  const [feishuMode, setFeishuMode] = useState<FeishuMode>('app');
  const [longPolling, setLongPolling] = useState(true);
  const editing = Boolean(channel);
  const [replaceConfig, setReplaceConfig] = useState(!editing);
  const [name, setName] = useState(channel?.name ?? '');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [events, setEvents] = useState<NotificationEvent[]>(
    channel ? NOTIFICATION_EVENTS.filter((event) => channel.events.includes(event)) : [APPROVAL_EVENT],
  );
  const save = useMutation({
    mutationFn: (input: ChannelInput) => channel
      ? notificationsApi.updateChannel(channel.id, input)
      : notificationsApi.createChannel({ name: input.name ?? '', events: input.events ?? [], type, enabled: true, config: input.config ?? {} }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: channelsKey });
      onSaved();
    },
  });
  const text = (key: string) => draft[key] ?? '';
  const config = replaceConfig ? channelConfig(type, feishuMode, longPolling, text) : undefined;
  const check = useFormCheck<z.ZodType<ChannelInput, object>>(
    channelSchema(editing, type, config),
    editing ? { name, events, ...(config ? { config } : {}) } : { name, type, enabled: true, events, config },
    save.error, { fields: ['name', 'events', 'config'] });
  /** Value, change handler, error and aria-invalid for one setting. */
  const setting = (key: string) => ({
    value: text(key),
    onChange: (event: { target: { value: string } }) => setDraft((previous) => ({ ...previous, [key]: event.target.value })),
    ...check.field('config.' + key),
  });
  const payloadError = check.error('config.payload');

  return <Modal title={t(editing ? 'editChannel' : 'addChannel')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(({ name: channelName, events: channelEvents, config: settings }) =>
      save.mutate({ name: channelName, events: channelEvents, ...(settings ? { config: settings } : {}) }))}>
      <Input label={t('name')} required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      {!editing && <Select label={t('channelType')} value={type} onChange={(value) => setType(value as ChannelType)}
        options={CHANNEL_TYPES.map((value) => ({ value, label: t('ch_' + value) }))} />}
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t('events')}</legend>
        {NOTIFICATION_EVENTS.map((event) => <Checkbox key={event} label={t(EVENT_LABELS[event])} checked={events.includes(event)}
          onCheckedChange={(checked) => setEvents((prev) => NOTIFICATION_EVENTS.filter((item) =>
            item === event ? Boolean(checked) : prev.includes(item)))} />)}
      </fieldset>
      {editing && <Checkbox label={t('replaceConfig')} checked={replaceConfig} onCheckedChange={(checked) => setReplaceConfig(Boolean(checked))} />}
      {replaceConfig && <fieldset className="grid gap-3 rounded-lg border border-kumo-line p-3">
        <legend className="px-1 text-sm font-medium">{t('channelConfig')}</legend>
        {(type === 'webhook' || type === 'slack' || type === 'discord' || (type === 'feishu' && feishuMode === 'webhook')) && <>
          {type === 'feishu' && <Segmented label={t('feishuMode')} value={feishuMode} onChange={setFeishuMode}
            options={[{ value: 'app', label: t('feishuApp') }, { value: 'webhook', label: t('feishuWebhook') }]} />}
          <Input label={t('webhookUrl')} type="url" required placeholder="https://" {...setting('webhookUrl')} />
          {(type === 'webhook' || type === 'feishu') && <Input label={t('signingSecretOptional')} type="password" autoComplete="off" {...setting('secret')} />}
          {type === 'webhook' && <label className="grid gap-1.5 text-sm">
            <span className="font-medium">{t('customPayloadOptional')}</span>
            <textarea className="code-input min-h-20" spellCheck={false} placeholder='{"text": "{{title}}"}'
              value={text('payload')} onChange={setting('payload').onChange}
              aria-invalid={payloadError ? true : undefined} aria-describedby={payloadError ? 'channel-payload-error' : undefined} />
            {payloadError && <span id="channel-payload-error" className="text-sm text-kumo-danger">{payloadError}</span>}
          </label>}
        </>}
        {type === 'telegram' && <>
          <Input label={t('botToken')} type="password" required autoComplete="off" {...setting('botToken')} />
          <Input label={t('chatId')} required inputMode="numeric" {...setting('chatId')} />
          <div className="grid gap-1.5">
            <span className="text-sm font-medium">{t('telegramMode')}</span>
            <Segmented label={t('telegramMode')} value={longPolling ? 'polling' : 'webhook'} onChange={(value) => setLongPolling(value === 'polling')}
              options={[{ value: 'polling', label: t('longPolling') }, { value: 'webhook', label: t('webhookMode') }]} />
            <p className="text-xs text-kumo-subtle">{t(longPolling ? 'longPollingHelp' : 'telegramWebhookHelp')}</p>
          </div>
          {!longPolling && <Input label={t('webhookSecretOptional')} type="password" autoComplete="off" {...setting('secret')} />}
        </>}
        {type === 'feishu' && feishuMode === 'app' && <>
          <Segmented label={t('feishuMode')} value={feishuMode} onChange={setFeishuMode}
            options={[{ value: 'app', label: t('feishuApp') }, { value: 'webhook', label: t('feishuWebhook') }]} />
          <Input label={t('feishuAppId')} required {...setting('appId')} />
          <Input label={t('feishuAppSecret')} type="password" required autoComplete="off" {...setting('appSecret')} />
          <Input label={t('chatId')} required {...setting('chatId')} />
          <Input label={t('verificationToken')} type="password" required autoComplete="off" {...setting('secret')} />
          <Input label={t('encryptKeyOptional')} type="password" autoComplete="off" {...setting('encryptKey')} />
        </>}
      </fieldset>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function Channels() {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const [editing, setEditing] = useState<NotificationChannel | 'new' | null>(null);
  const channels = useQuery({ queryKey: channelsKey, queryFn: ({ signal }) => notificationsApi.channels(signal) });
  const toggle = useMutation({
    mutationFn: ({ channel, enabled }: { channel: NotificationChannel; enabled: boolean }) => notificationsApi.updateChannel(channel.id, { enabled }),
    onError: (error) => notify.error(t('error'), error instanceof ApiError ? error.detail : undefined),
    onSettled: () => queryClient.invalidateQueries({ queryKey: channelsKey }),
  });
  const test = useMutation({
    mutationFn: (channel: NotificationChannel) => notificationsApi.testChannel(channel.id),
    onSuccess: (_, channel) => notify.success(t('testSent'), channel.name),
    onError: (error, channel) => notify.error(channel.name, error instanceof ApiError ? error.detail ?? t('error') : t('error')),
  });
  const remove = (channel: NotificationChannel) => deleteWithUndo<{ channels: NotificationChannel[] }>({
    queryKey: channelsKey,
    hide: (data) => ({ ...data, channels: data.channels.filter((item) => item.id !== channel.id) }),
    commit: () => notificationsApi.removeChannel(channel.id),
    message: t('ux_deleted', { name: channel.name }),
  });
  const list = sortRows(channels.data?.channels ?? [], sort, {
    name: (channel) => channel.name,
    type: (channel) => t('ch_' + channel.type),
    events: (channel) => channel.events.length,
    enabled: (channel) => (channel.enabled ? 1 : 0),
  }, i18n.resolvedLanguage);
  const origin = window.location.origin;

  return <Panel title={t('notificationChannels')} description={t('notificationChannelsDescription')}
    actions={<Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setEditing('new')}>{t('addChannel')}</Button>}>
    {channels.isPending ? <SkeletonRows rows={3} columns={5} /> : channels.isError ? <PanelError error={channels.error} retry={() => void channels.refetch()} />
      : !list.length ? <EmptyState icon={ChatsCircleIcon} title={t('channelsEmpty')} description={t('ux_channelsEmptyHint')} />
      : <DataTable label={t('notificationChannels')} minWidth="60rem" sort={sort} onSort={toggleSort}
        columns={tableColumns([t('name'), t('channelType'), t('events'), t('callbackUrl'), t('enabled'), <span className="sr-only">{t('actions')}</span>],
          ['20%', '7rem', '22%', '', '6.5rem', '9rem'], ['name', 'type', 'events', undefined, 'enabled'])}>
        {list.map((channel) => {
          const callback = channel.type === 'telegram' || channel.type === 'feishu' ? `${origin}/api/webhooks/${channel.type}/${channel.id}` : '';
          return <Table.Row key={channel.id}>
            <Table.Cell><div className="truncate font-medium" title={channel.name}>{channel.name}</div><div className="text-xs text-kumo-subtle"><DateValue value={channel.createdAt} /></div></Table.Cell>
            <Table.Cell><Badge variant="outline">{t('ch_' + channel.type)}</Badge></Table.Cell>
            <Table.Cell>{channel.events.length ? <div className="flex flex-wrap gap-1">
              {channel.events.map((name) => <Badge key={name} variant={name === APPROVAL_EVENT ? 'info' : 'warning'}>
                {t(EVENT_LABELS[name as NotificationEvent] ?? name, { defaultValue: name })}
              </Badge>)}
            </div> : '—'}</Table.Cell>
            <Table.Cell>{callback ? <div className="flex min-w-0 items-center gap-1.5">
              <code className="min-w-0 truncate text-xs" title={callback}>{callback}</code>
              <CopyButton text={callback} size="xs" />
            </div> : '—'}</Table.Cell>
            <Table.Cell><Switch size="sm" aria-label={t('enabled')} checked={channel.enabled} disabled={toggle.isPending}
              onCheckedChange={(enabled) => toggle.mutate({ channel, enabled })} /></Table.Cell>
            <Table.Cell>
              <div className="flex items-center justify-end gap-1">
                <Button size="sm" icon={PaperPlaneTiltIcon} loading={test.isPending && test.variables?.id === channel.id}
                  disabled={test.isPending} onClick={() => test.mutate(channel)}>{t('sendTest')}</Button>
                <RowActions actions={[
                  { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(channel) },
                  { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(channel) },
                ]} />
              </div>
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>}
    {editing && <ChannelDialog channel={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)}
      onSaved={() => { setEditing(null); notify.success(t('saved')); }} />}
  </Panel>;
}

function Bindings() {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const [adding, setAdding] = useState(false);
  const bindings = useQuery({ queryKey: bindingsKey, queryFn: ({ signal }) => notificationsApi.bindings(signal) });
  const users = useQuery({ queryKey: ['rbac', 'users'], queryFn: ({ signal }) => api<{ users: User[] }>('/rbac/users', { signal }) });
  const userLabel = (id: string) => {
    const user = users.data?.users.find((item) => item.id === id);
    return user ? (user.displayName ? `${user.displayName} (${user.email})` : user.email) : id;
  };
  const remove = (binding: ImBinding) => deleteWithUndo<{ bindings: ImBinding[] }>({
    queryKey: bindingsKey,
    hide: (data) => ({ ...data, bindings: data.bindings.filter((item) => item.id !== binding.id) }),
    commit: () => notificationsApi.removeBinding(binding.id),
    message: t('ux_deleted', { name: binding.displayLabel ?? binding.externalUserId }),
  });
  const list = sortRows(bindings.data?.bindings ?? [], sort, {
    platform: (binding) => t('ch_' + binding.platform),
    external: (binding) => binding.externalUserId,
    label: (binding) => binding.displayLabel,
    user: (binding) => userLabel(binding.userId),
    created: (binding) => binding.createdAt,
  }, i18n.resolvedLanguage);

  return <Panel title={t('imBindings')} description={t('imBindingsDescription')}
    actions={<Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setAdding(true)}>{t('addBinding')}</Button>}>
    {bindings.isPending ? <SkeletonRows rows={3} columns={5} /> : bindings.isError ? <PanelError error={bindings.error} retry={() => void bindings.refetch()} />
      : !list.length ? <EmptyState icon={UserCircleIcon} title={t('bindingsEmpty')} />
      : <DataTable label={t('imBindings')} minWidth="52rem" sort={sort} onSort={toggleSort}
        columns={tableColumns([t('platform'), t('externalUserId'), t('label'), t('flarehubUser'), t('created'), <span className="sr-only">{t('actions')}</span>],
          ['7rem', '20%', '18%', '', '10rem', '3.5rem'], ['platform', 'external', 'label', 'user', 'created'])}>
        {list.map((binding) => <Table.Row key={binding.id}>
          <Table.Cell><Badge variant="outline">{t('ch_' + binding.platform)}</Badge></Table.Cell>
          <Table.Cell><code className="block truncate text-xs" title={binding.externalUserId}>{binding.externalUserId}</code></Table.Cell>
          <Table.Cell><span className="block truncate">{binding.displayLabel ?? '—'}</span></Table.Cell>
          <Table.Cell><span className="block truncate text-sm" title={userLabel(binding.userId)}>{userLabel(binding.userId)}</span></Table.Cell>
          <Table.Cell className="text-kumo-subtle"><DateValue value={binding.createdAt} /></Table.Cell>
          <Table.Cell className="text-right"><RowActions actions={[
            { label: t('delete'), icon: TrashIcon, danger: true, onSelect: () => remove(binding) },
          ]} /></Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {adding && <BindingDialog users={users} onClose={() => setAdding(false)} />}
  </Panel>;
}

function BindingDialog({ users, onClose }: { users: UseQueryResult<{ users: User[] }>; onClose: () => void }) {
  const { t } = useTranslation();
  const [platform, setPlatform] = useState<ImPlatform>('telegram');
  const [externalUserId, setExternalUserId] = useState('');
  const [label, setLabel] = useState('');
  const [userId, setUserId] = useState('');
  const create = useMutation({
    mutationFn: (binding: z.output<typeof BindImUserSchema>) => notificationsApi.createBinding({ ...binding, displayLabel: binding.displayLabel || null }),
    onSuccess: async () => { onClose(); notify.success(t('saved')); await queryClient.invalidateQueries({ queryKey: bindingsKey }); },
  });
  const check = useFormCheck(BindImUserSchema, { userId, platform, externalUserId, displayLabel: label }, create.error);
  return <Modal title={t('addBinding')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((binding) => create.mutate(binding))}>
      <Select label={t('platform')} value={platform} onChange={(value) => setPlatform(value as ImPlatform)}
        options={IM_PLATFORMS.map((value) => ({ value, label: t('ch_' + value) }))} />
      <Input label={t('externalUserId')} required maxLength={128} value={externalUserId}
        inputMode={platform === 'telegram' ? 'numeric' : undefined} placeholder={platform === 'telegram' ? '123456789' : 'ou_xxx'}
        description={t(platform === 'telegram' ? 'telegramUserIdHelp' : 'feishuUserIdHelp')}
        onChange={(event) => setExternalUserId(event.target.value)} {...check.field('externalUserId')} />
      <Input label={t('labelOptional')} maxLength={100} value={label} onChange={(event) => setLabel(event.target.value)} {...check.field('displayLabel')} />
      <Select label={t('flarehubUser')} value={userId} onChange={setUserId} required placeholder={t('choose')} error={check.error('userId')}
        options={(users.data?.users ?? []).filter((user) => user.status === 'active').map((user) =>
          ({ value: user.id, label: user.displayName ? `${user.displayName} (${user.email})` : user.email }))} />
      <ErrorNotice error={create.error ?? users.error} fields={check.shownAt} />
      <FormActions submit={t('addBinding')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

export function NotificationsPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const admin = can(user, 'system:admin');
  const [search, update] = useSearchState({ view: 'inbox' });
  const tab = (VIEWS as readonly string[]).includes(search.view) ? search.view : 'inbox';
  // Each tab has its own filter and order: a switch starts the next one clean.
  const setTab = (view: string) => update({ view, status: undefined, sort: undefined });
  return <>
    <PageHeader title={t('notifications')} description={t('notificationsDescription')} />
    {admin && <Tabs value={tab} onValueChange={setTab} variant="underline"
      tabs={[{ value: 'inbox', label: t('inbox') }, { value: 'channels', label: t('notificationChannels') }, { value: 'bindings', label: t('imBindings') }]}
      labels={{ scrollStart: t('scrollTabsLeft'), scrollEnd: t('scrollTabsRight') }} />}
    {(!admin || tab === 'inbox') && <Inbox />}
    {admin && tab === 'channels' && <Channels />}
    {admin && tab === 'bindings' && <Bindings />}
  </>;
}
