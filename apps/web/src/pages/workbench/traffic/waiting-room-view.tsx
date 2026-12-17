import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import {
  ArrowDownIcon, ArrowSquareOutIcon, ArrowUpIcon, ArrowsClockwiseIcon, CalendarPlusIcon, CaretDownIcon, CodeIcon, HourglassIcon, PauseIcon, PencilSimpleIcon,
  PlayIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import {
  CreateWaitingRoomSchema, WAITING_ROOM_LANGUAGES, WAITING_ROOM_QUEUEING_METHODS, WAITING_ROOM_SAMESITE, WAITING_ROOM_SECURE, WAITING_ROOM_STATUS_CODES,
  WAITING_ROOM_TURNSTILE_ACTIONS, WAITING_ROOM_TURNSTILE_MODES, WaitingRoomEventSchema, WaitingRoomRuleSchema,
  type CreateWaitingRoomInput, type WaitingRoomEventInput, type WaitingRoomLanguage, type WaitingRoomQueueingMethod, type WaitingRoomStatusCode,
  type WaitingRoomStatusName, type WaitingRoomTurnstileAction, type WaitingRoomTurnstileMode,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyNote, useCan } from '../../../components/access';
import { ClampedCode, DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SplitView } from '../../../components/layout';
import { IsoDate } from '../../../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../../components/ui';
import { Panel, Segmented, SettingRow } from '../../../components/workbench-ui';
import { findZoneByCfId, queryClient, zonesQuery } from '../../../lib/api';
import {
  waitingRoomApi, waitingRoomKeys, type WaitingRoomDetail, type WaitingRoomEvent, type WaitingRoomRule, type WaitingRoomsOverview, type WaitingRoomView as Room,
} from '../../../lib/api-waiting-room';
import { useFormCheck } from '../../../lib/form-check';
import { hotkey, rowAction } from '../../../lib/hotkeys';
import { describeError, optimistic } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { fromLocalInput, toLocalInput } from '../../../components/storage-ui';
import { ChoiceField, Figure, TrafficUnavailable } from './traffic-ui';

const route = getRouteApi('/_app/zones/$zoneId');
const WRITE = 'zone:manage' as const;

const STATUS_VARIANTS: Record<WaitingRoomStatusName, BadgeVariant> = {
  queueing: 'warning', event_prequeueing: 'info', not_queueing: 'success', suspended: 'neutral',
};

const withRooms = (data: WaitingRoomsOverview, change: (rooms: Room[]) => Room[]): WaitingRoomsOverview =>
  data.available ? { ...data, rooms: change(data.rooms) } : data;

const number = (value: number, locale?: string) => value.toLocaleString(locale);
const routeOf = (room: { host: string; path: string }) => room.host + (room.path === '/' ? '' : room.path);

/** "in 2 days" / "3 hours ago", in the user's language. */
function relative(iso: string, locale: string | undefined, now = Date.now()): string {
  const diff = Date.parse(iso) - now;
  const abs = Math.abs(diff);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (abs < 3_600_000) return format.format(Math.round(diff / 60_000), 'minute');
  if (abs < 86_400_000) return format.format(Math.round(diff / 3_600_000), 'hour');
  return format.format(Math.round(diff / 86_400_000), 'day');
}

function RoomStatus({ room }: { room: Room }) {
  const { t } = useTranslation();
  const status: WaitingRoomStatusName | undefined = room.suspended ? 'suspended' : room.status?.status;
  if (!status) return null;
  return <Badge variant={STATUS_VARIANTS[status]}>{t('wr_status_' + status)}</Badge>;
}

// =======================================================================================
// Create or edit a room
// =======================================================================================

type RoomDraft = {
  name: string; description: string; host: string; path: string; newUsersPerMinute: string; totalActiveUsers: string; sessionDuration: string;
  queueingMethod: WaitingRoomQueueingMethod; queueAll: boolean; defaultTemplateLanguage: WaitingRoomLanguage;
  turnstileMode: WaitingRoomTurnstileMode; turnstileAction: WaitingRoomTurnstileAction;
  additionalRoutes: string; cookieSuffix: string; cookieSameSite: (typeof WAITING_ROOM_SAMESITE)[number]; cookieSecure: (typeof WAITING_ROOM_SECURE)[number];
  queueingStatusCode: WaitingRoomStatusCode; jsonResponseEnabled: boolean; disableSessionRenewal: boolean;
};

function draftOf(room: Room | undefined, zoneName: string): RoomDraft {
  return {
    name: room?.name ?? '', description: room?.description ?? '', host: room?.host ?? zoneName, path: room?.path ?? '/',
    newUsersPerMinute: String(room?.newUsersPerMinute ?? 200), totalActiveUsers: String(room?.totalActiveUsers ?? 200),
    sessionDuration: String(room?.sessionDuration ?? 5), queueingMethod: room?.queueingMethod ?? 'fifo', queueAll: room?.queueAll ?? false,
    defaultTemplateLanguage: room?.defaultTemplateLanguage ?? 'en-US', turnstileMode: room?.turnstileMode ?? 'invisible', turnstileAction: room?.turnstileAction ?? 'log',
    additionalRoutes: (room?.additionalRoutes ?? []).map((extra) => extra.host + extra.path).join('\n'), cookieSuffix: room?.cookieSuffix ?? '',
    cookieSameSite: room?.cookieSameSite ?? 'auto', cookieSecure: room?.cookieSecure ?? 'auto', queueingStatusCode: room?.queueingStatusCode ?? 200,
    jsonResponseEnabled: room?.jsonResponseEnabled ?? false, disableSessionRenewal: room?.disableSessionRenewal ?? false,
  };
}

/** `shop.example.com/sale` → `{ host, path }`, one route per line. */
const parseRoutes = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
  const slash = line.indexOf('/');
  return slash < 0 ? { host: line, path: '/' } : { host: line.slice(0, slash), path: line.slice(slash) };
});

const ADVANCED_KEYS = ['additionalRoutes', 'cookieSuffix', 'cookieSameSite', 'cookieSecure', 'queueingStatusCode', 'jsonResponseEnabled', 'disableSessionRenewal'] as const;

function RoomDialog({ zoneId, zoneName, room, onClose, onSaved }: {
  zoneId: string;
  zoneName: string;
  room?: Room;
  onClose: () => void;
  onSaved: (room: Room) => void;
}) {
  const { t } = useTranslation();
  const initial = draftOf(room, zoneName);
  const [draft, setDraft] = useState(initial);
  const set = (patch: Partial<RoomDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const usesAdvanced = ADVANCED_KEYS.some((key) => JSON.stringify(draft[key]) !== JSON.stringify(draftOf(undefined, zoneName)[key]));
  const [advanced, setAdvanced] = useState(usesAdvanced);
  // The page HTML and the suspended state have their own controls; this form leaves them as they are.
  const values: CreateWaitingRoomInput = {
    name: draft.name, description: draft.description, host: draft.host, path: draft.path || '/',
    newUsersPerMinute: Number(draft.newUsersPerMinute), totalActiveUsers: Number(draft.totalActiveUsers), sessionDuration: Number(draft.sessionDuration),
    queueingMethod: draft.queueingMethod, queueAll: draft.queueAll, defaultTemplateLanguage: draft.defaultTemplateLanguage,
    turnstileMode: draft.turnstileMode, turnstileAction: draft.turnstileAction, additionalRoutes: parseRoutes(draft.additionalRoutes),
    cookieSuffix: draft.cookieSuffix, cookieSameSite: draft.cookieSameSite, cookieSecure: draft.cookieSecure, queueingStatusCode: draft.queueingStatusCode,
    jsonResponseEnabled: draft.jsonResponseEnabled, disableSessionRenewal: draft.disableSessionRenewal,
  };
  const save = useMutation({
    mutationFn: async (input: ReturnType<typeof CreateWaitingRoomSchema.parse>) => {
      if (!room) return (await waitingRoomApi.create(zoneId, input)).room;
      const { suspended: _suspended, customPageHtml: _html, ...change } = input;
      return (await waitingRoomApi.update(zoneId, room.id, change)).room;
    },
    onSuccess: async (saved) => {
      notify.success(room ? t('saved') : t('wr_created', { name: saved.name }), routeOf(saved));
      onSaved(saved);
      await queryClient.invalidateQueries({ queryKey: waitingRoomKeys.overview(zoneId) });
    },
  });
  const check = useFormCheck(CreateWaitingRoomSchema, values, save.error, { fields: [...Object.keys(values)] });
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);

  return <Modal title={room ? t('wr_editTitle', { name: room.name }) : t('wr_create')} size="xl" onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('wr_name')} value={draft.name} autoFocus={!room} autoComplete="off" placeholder="storefront_checkout" description={t('wr_nameHint')}
          onChange={(event) => set({ name: event.target.value })} {...check.field('name')} />
        <Input label={t('wr_description')} value={draft.description} autoComplete="off" required={false}
          onChange={(event) => set({ description: event.target.value })} {...check.field('description')} />
      </div>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Input label={t('wr_host')} value={draft.host} autoComplete="off" spellCheck={false} placeholder={zoneName}
          onChange={(event) => set({ host: event.target.value })} {...check.field('host')} />
        <Input label={t('wr_path')} value={draft.path} autoComplete="off" spellCheck={false} placeholder="/" description={t('wr_pathHint')}
          onChange={(event) => set({ path: event.target.value })} {...check.field('path')} />
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Input label={t('wr_newUsers')} type="number" inputMode="numeric" min={200} value={draft.newUsersPerMinute} description={t('wr_newUsersHint')}
          onChange={(event) => set({ newUsersPerMinute: event.target.value })} {...check.field('newUsersPerMinute')} />
        <Input label={t('wr_totalActive')} type="number" inputMode="numeric" min={200} value={draft.totalActiveUsers} description={t('wr_totalActiveHint')}
          onChange={(event) => set({ totalActiveUsers: event.target.value })} {...check.field('totalActiveUsers')} />
        <Input label={t('wr_session')} type="number" inputMode="numeric" min={1} max={30} value={draft.sessionDuration} description={t('wr_sessionHint')}
          onChange={(event) => set({ sessionDuration: event.target.value })} {...check.field('sessionDuration')} />
      </div>
      <ChoiceField label={t('wr_method')} hint={t('wr_methodHint_' + draft.queueingMethod)}>
        <Segmented label={t('wr_method')} size="base" fullWidth value={draft.queueingMethod} onChange={(queueingMethod) => set({ queueingMethod })}
          options={WAITING_ROOM_QUEUEING_METHODS.map((value) => ({ value, label: t('wr_method_' + value) }))} />
      </ChoiceField>
      <div className="grid gap-1">
        <Switch size="sm" label={t('wr_queueAll')} checked={draft.queueAll} onCheckedChange={(queueAll) => set({ queueAll })} />
        <p className={'m-0 text-sm ' + (draft.queueAll ? 'text-kumo-warning' : 'text-kumo-subtle')}>{t('wr_queueAllHint')}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Select label={t('wr_language')} value={draft.defaultTemplateLanguage} onChange={(value) => set({ defaultTemplateLanguage: value as WaitingRoomLanguage })}
          options={WAITING_ROOM_LANGUAGES.map((value) => ({ value, label: value }))} />
        <Select label={t('wr_turnstile')} value={draft.turnstileMode} onChange={(value) => set({ turnstileMode: value as WaitingRoomTurnstileMode })}
          options={WAITING_ROOM_TURNSTILE_MODES.map((value) => ({ value, label: t('wr_turnstile_' + value) }))} />
        <Select label={t('wr_turnstileAction')} value={draft.turnstileAction} disabled={draft.turnstileMode === 'off'}
          onChange={(value) => set({ turnstileAction: value as WaitingRoomTurnstileAction })}
          options={WAITING_ROOM_TURNSTILE_ACTIONS.map((value) => ({ value, label: t('wr_turnstileAction_' + value) }))} />
      </div>
      <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span className="flex items-center gap-2">{t('wr_advanced')}{usesAdvanced && !advanced && <Badge variant="outline">{t('wr_advancedOn')}</Badge>}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-4 pt-3">
          <p className="m-0 text-sm text-kumo-subtle">{t('wr_advancedHint')}</p>
          <InputArea label={t('wr_routes')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={draft.additionalRoutes}
            placeholder={`shop.${zoneName}/sale`} description={t('wr_routesHint')} onChange={(event) => set({ additionalRoutes: event.target.value })} {...check.field('additionalRoutes')} />
          <div className="grid gap-4 sm:grid-cols-3">
            <Input label={t('wr_cookieSuffix')} value={draft.cookieSuffix} autoComplete="off" spellCheck={false} description={t('wr_cookieSuffixHint')}
              onChange={(event) => set({ cookieSuffix: event.target.value })} {...check.field('cookieSuffix')} />
            <Select label={t('wr_sameSite')} value={draft.cookieSameSite} onChange={(value) => set({ cookieSameSite: value as RoomDraft['cookieSameSite'] })}
              options={WAITING_ROOM_SAMESITE.map((value) => ({ value, label: value }))} />
            <Select label={t('wr_secure')} value={draft.cookieSecure} onChange={(value) => set({ cookieSecure: value as RoomDraft['cookieSecure'] })}
              options={WAITING_ROOM_SECURE.map((value) => ({ value, label: value }))} />
          </div>
          <Select label={t('wr_statusCode')} value={String(draft.queueingStatusCode)} description={t('wr_statusCodeHint')}
            onChange={(value) => set({ queueingStatusCode: Number(value) as WaitingRoomStatusCode })}
            options={WAITING_ROOM_STATUS_CODES.map((value) => ({ value: String(value), label: String(value) }))} />
          <Switch size="sm" label={t('wr_jsonResponse')} checked={draft.jsonResponseEnabled} onCheckedChange={(jsonResponseEnabled) => set({ jsonResponseEnabled })} />
          <Switch size="sm" label={t('wr_noRenewal')} checked={draft.disableSessionRenewal} onCheckedChange={(disableSessionRenewal) => set({ disableSessionRenewal })} />
        </Collapsible.Panel>
      </Collapsible.Root>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={room ? t('save') : t('wr_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// The waiting room page (custom HTML)
// =======================================================================================

function PageDialog({ zoneId, room, onClose }: { zoneId: string; room: Room; onClose: () => void }) {
  const { t } = useTranslation();
  const [html, setHtml] = useState(room.customPageHtml);
  const preview = useMutation({
    mutationFn: () => waitingRoomApi.preview(zoneId, html),
    onSuccess: ({ previewUrl }) => { window.open(previewUrl, '_blank', 'noopener,noreferrer'); },
  });
  const save = useMutation({
    mutationFn: (customPageHtml: string) => waitingRoomApi.update(zoneId, room.id, { customPageHtml }),
    onSuccess: async (_, customPageHtml) => {
      notify.success(customPageHtml ? t('wr_pageSaved') : t('wr_pageReset'), room.name);
      onClose();
      await queryClient.invalidateQueries({ queryKey: waitingRoomKeys.overview(zoneId) });
    },
  });
  return <Modal title={t('wr_pageTitle', { name: room.name })} description={t('wr_pageHint')} size="full" onClose={onClose} busy={save.isPending} dirty={html !== room.customPageHtml}>
    <div className="grid gap-4">
      <InputArea aria-label={t('wr_pageHtml')} className="fh-mono text-xs leading-5" rows={18} spellCheck={false} value={html}
        placeholder={'<!DOCTYPE html>\n<html>…{{waitTimeFormatted}}…</html>'} onChange={(event) => setHtml(event.target.value)} />
      <p className="m-0 text-xs text-kumo-subtle">{t('wr_pageVariables', { vars: '{{waitTimeFormatted}}, {{waitTimeKnown}}, {{#queueIsFull}}' })}</p>
      <ErrorNotice error={save.error ?? preview.error} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-2">
          <Button icon={ArrowSquareOutIcon} loading={preview.isPending} disabled={!html.trim()} onClick={() => preview.mutate()}>{t('wr_preview')}</Button>
          {room.customPageHtml && <Button variant="ghost" disabled={save.isPending} onClick={() => save.mutate('')}>{t('wr_useDefault')}</Button>}
        </div>
        <div className="flex gap-2">
          <Button onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
          <Button variant="primary" loading={save.isPending} disabled={html === room.customPageHtml} onClick={() => save.mutate(html)}>{t('save')}</Button>
        </div>
      </div>
    </div>
  </Modal>;
}

// =======================================================================================
// Events
// =======================================================================================

type EventState = 'suspended' | 'ended' | 'active' | 'prequeueing' | 'upcoming';
const EVENT_VARIANTS: Record<EventState, BadgeVariant> = { suspended: 'neutral', ended: 'secondary', active: 'warning', prequeueing: 'info', upcoming: 'outline' };

function eventState(event: WaitingRoomEvent, now = Date.now()): EventState {
  if (Date.parse(event.eventEndTime) <= now) return 'ended';
  if (event.suspended) return 'suspended';
  if (Date.parse(event.eventStartTime) <= now) return 'active';
  if (event.prequeueStartTime && Date.parse(event.prequeueStartTime) <= now) return 'prequeueing';
  return 'upcoming';
}

/** What an event changes while it runs, or that it keeps the room's settings. */
function overridesText(t: TFunction, event: WaitingRoomEvent, locale?: string): string {
  const parts = [
    event.newUsersPerMinute !== null && t('wr_overrideLimits', { perMinute: number(event.newUsersPerMinute, locale), total: number(event.totalActiveUsers ?? 0, locale) }),
    event.queueingMethod && t('wr_method_' + event.queueingMethod),
    event.sessionDuration !== null && t('wr_overrideSession', { count: event.sessionDuration }),
    event.turnstileMode && t('wr_turnstile_' + event.turnstileMode),
    event.shuffleAtEventStart && t('wr_shuffle'),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('wr_overrideNone');
}

type EventDraft = {
  name: string; description: string; start: string; end: string; prequeue: boolean; prequeueStart: string; shuffle: boolean; suspended: boolean;
  limits: boolean; newUsersPerMinute: string; totalActiveUsers: string; queueingMethod: string; sessionDuration: string; turnstileMode: string;
};

function eventDraft(event: WaitingRoomEvent | undefined, room: Room): EventDraft {
  const start = event ? new Date(event.eventStartTime) : new Date(Math.ceil((Date.now() + 86_400_000) / 3_600_000) * 3_600_000);
  return {
    name: event?.name ?? '', description: event?.description ?? '', start: toLocalInput(start),
    end: toLocalInput(event ? new Date(event.eventEndTime) : new Date(start.getTime() + 2 * 3_600_000)),
    prequeue: Boolean(event?.prequeueStartTime), prequeueStart: toLocalInput(event?.prequeueStartTime ? new Date(event.prequeueStartTime) : new Date(start.getTime() - 30 * 60_000)),
    shuffle: event?.shuffleAtEventStart ?? false, suspended: event?.suspended ?? false, limits: event ? event.newUsersPerMinute !== null : false,
    newUsersPerMinute: String(event?.newUsersPerMinute ?? room.newUsersPerMinute), totalActiveUsers: String(event?.totalActiveUsers ?? room.totalActiveUsers),
    queueingMethod: event?.queueingMethod ?? '', sessionDuration: event?.sessionDuration ? String(event.sessionDuration) : '', turnstileMode: event?.turnstileMode ?? '',
  };
}

/** The event as the API takes it; settings left on "same as the room" are null. */
function eventInput(draft: EventDraft, event?: WaitingRoomEvent): WaitingRoomEventInput {
  const iso = (value: string) => fromLocalInput(value)?.toISOString() ?? '';
  return {
    name: draft.name, description: draft.description, eventStartTime: iso(draft.start), eventEndTime: iso(draft.end),
    prequeueStartTime: draft.prequeue ? iso(draft.prequeueStart) : null, shuffleAtEventStart: draft.prequeue && draft.shuffle, suspended: draft.suspended,
    newUsersPerMinute: draft.limits ? Number(draft.newUsersPerMinute) : null, totalActiveUsers: draft.limits ? Number(draft.totalActiveUsers) : null,
    queueingMethod: (draft.queueingMethod || null) as WaitingRoomQueueingMethod | null, sessionDuration: draft.sessionDuration ? Number(draft.sessionDuration) : null,
    turnstileMode: (draft.turnstileMode || null) as WaitingRoomTurnstileMode | null,
    // Overrides FlareHub does not edit go back as they are.
    disableSessionRenewal: event?.disableSessionRenewal ?? null, turnstileAction: event?.turnstileAction ?? null,
  };
}

function EventDialog({ zoneId, room, event, onClose }: { zoneId: string; room: Room; event?: WaitingRoomEvent; onClose: () => void }) {
  const { t } = useTranslation();
  const initial = eventDraft(event, room);
  const [draft, setDraft] = useState(initial);
  const set = (patch: Partial<EventDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const values = eventInput(draft, event);
  const save = useMutation({
    mutationFn: (input: WaitingRoomEventInput) => (event
      ? waitingRoomApi.updateEvent(zoneId, room.id, event.id, input) : waitingRoomApi.createEvent(zoneId, room.id, input)),
    onSuccess: async ({ event: saved }) => {
      notify.success(event ? t('saved') : t('wr_eventCreated', { name: saved.name }));
      onClose();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: waitingRoomKeys.detail(zoneId, room.id) }),
        queryClient.invalidateQueries({ queryKey: waitingRoomKeys.overview(zoneId) }),
      ]);
    },
  });
  const check = useFormCheck(WaitingRoomEventSchema, values, save.error);
  const inherit = { value: '', label: t('wr_sameAsRoom') };

  return <Modal title={event ? t('wr_editEvent', { name: event.name }) : t('wr_addEvent')} description={t('wr_eventHint', { name: room.name })} size="xl"
    onClose={onClose} busy={save.isPending} dirty={JSON.stringify(draft) !== JSON.stringify(initial)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('wr_name')} value={draft.name} autoFocus={!event} autoComplete="off" placeholder="winter_sale" description={t('wr_nameHint')}
          onChange={(change) => set({ name: change.target.value })} {...check.field('name')} />
        <Input label={t('wr_description')} value={draft.description} autoComplete="off" required={false}
          onChange={(change) => set({ description: change.target.value })} {...check.field('description')} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('wr_eventStart')} type="datetime-local" value={draft.start} onChange={(change) => set({ start: change.target.value })} {...check.field('eventStartTime')} />
        <Input label={t('wr_eventEnd')} type="datetime-local" value={draft.end} onChange={(change) => set({ end: change.target.value })} {...check.field('eventEndTime')} />
      </div>
      <div className="grid gap-3 rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Switch size="sm" label={t('wr_prequeue')} checked={draft.prequeue} onCheckedChange={(prequeue) => set({ prequeue })} />
        <p className="-mt-2 m-0 text-sm text-kumo-subtle">{t('wr_prequeueHint')}</p>
        {draft.prequeue && <>
          <Input label={t('wr_prequeueStart')} type="datetime-local" value={draft.prequeueStart} onChange={(change) => set({ prequeueStart: change.target.value })}
            {...check.field('prequeueStartTime')} />
          <Switch size="sm" label={t('wr_shuffle')} checked={draft.shuffle} onCheckedChange={(shuffle) => set({ shuffle })} />
          <p className="-mt-2 m-0 text-sm text-kumo-subtle">{t('wr_shuffleHint')}</p>
        </>}
      </div>
      <div className="grid gap-3 rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Switch size="sm" label={t('wr_eventLimits')} checked={draft.limits} onCheckedChange={(limits) => set({ limits })} />
        {draft.limits && <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('wr_newUsers')} type="number" inputMode="numeric" min={200} value={draft.newUsersPerMinute}
            onChange={(change) => set({ newUsersPerMinute: change.target.value })} {...check.field('newUsersPerMinute')} />
          <Input label={t('wr_totalActive')} type="number" inputMode="numeric" min={200} value={draft.totalActiveUsers}
            onChange={(change) => set({ totalActiveUsers: change.target.value })} {...check.field('totalActiveUsers')} />
        </div>}
        <div className="grid gap-4 sm:grid-cols-3">
          <Select label={t('wr_method')} value={draft.queueingMethod} onChange={(queueingMethod) => set({ queueingMethod })}
            options={[inherit, ...WAITING_ROOM_QUEUEING_METHODS.map((value) => ({ value, label: t('wr_method_' + value) }))]} />
          <Input label={t('wr_session')} type="number" inputMode="numeric" min={1} max={30} value={draft.sessionDuration} placeholder={String(room.sessionDuration)}
            required={false} onChange={(change) => set({ sessionDuration: change.target.value })} {...check.field('sessionDuration')} />
          <Select label={t('wr_turnstile')} value={draft.turnstileMode} onChange={(turnstileMode) => set({ turnstileMode })}
            options={[inherit, ...WAITING_ROOM_TURNSTILE_MODES.map((value) => ({ value, label: t('wr_turnstile_' + value) }))]} />
        </div>
      </div>
      <Switch size="sm" label={t('wr_eventSuspended')} checked={draft.suspended} onCheckedChange={(suspended) => set({ suspended })} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={event ? t('save') : t('wr_addEvent')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

/** The room's events on a timeline, soonest first; ended ones fade. */
function EventsPanel({ zoneId, room, detail, canWrite, onEdit, onAdd }: {
  zoneId: string;
  room: Room;
  detail: WaitingRoomDetail;
  canWrite: boolean;
  onEdit: (event: WaitingRoomEvent) => void;
  onAdd: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const key = waitingRoomKeys.detail(zoneId, room.id);
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const toggle = useMutation(optimistic(key, (data: WaitingRoomDetail, v: { event: WaitingRoomEvent; suspended: boolean }) => ({
    ...data, events: data.events.map((item) => (item.id === v.event.id ? { ...item, suspended: v.suspended } : item)),
  }), {
    mutationFn: ({ event, suspended }) => waitingRoomApi.updateEvent(zoneId, room.id, event.id, { ...eventInputOf(event), suspended }),
    failed: t('wr_eventToggleFailed'),
    invalidate: [waitingRoomKeys.overview(zoneId)],
    onSuccess: (_, v) => notifyWithUndo(t(v.suspended ? 'wr_eventPaused' : 'wr_eventResumed', { name: v.event.name }), () => toggle.mutate({ event: v.event, suspended: !v.suspended })),
  }));
  const remove = (event: WaitingRoomEvent) => deleteWithUndo<WaitingRoomDetail>({
    queryKey: key,
    hide: (data) => ({ ...data, events: data.events.filter((item) => item.id !== event.id) }),
    message: t('ux_deleted', { name: event.name }),
    commit: () => waitingRoomApi.removeEvent(zoneId, room.id, event.id),
    invalidate: [waitingRoomKeys.overview(zoneId)],
  });

  return <Panel title={t('wr_events')} description={t('wr_eventsHint')}
    actions={canWrite && <Button size="sm" icon={CalendarPlusIcon} onClick={onAdd}>{t('wr_addEvent')}</Button>}>
    {!detail.events.length
      ? <EmptyState compact icon={CalendarPlusIcon} title={t('wr_noEvents')} description={t('wr_noEventsHint')} />
      : <ol className="m-0 list-none p-0">
        {detail.events.map((event) => {
          const state = eventState(event);
          return <li key={event.id} data-kb-row className={'relative grid gap-1 border-b border-kumo-hairline py-3 pr-4 pl-10 last:border-b-0 ' + (state === 'ended' ? 'opacity-60' : '')}>
            <span aria-hidden className={'absolute top-4 left-4 size-2.5 rounded-full ' + (state === 'active' ? 'bg-kumo-warning' : state === 'prequeueing' ? 'bg-kumo-brand' : 'bg-kumo-fill')} />
            <div className="flex flex-wrap items-center gap-2">
              {canWrite
                ? <button type="button" className="truncate text-left text-sm font-medium hover:underline" {...rowAction('open')} onClick={() => onEdit(event)}>{event.name}</button>
                : <span className="truncate text-sm font-medium">{event.name}</span>}
              <Badge variant={EVENT_VARIANTS[state]}>{t('wr_eventState_' + state)}</Badge>
              <span className="text-xs text-kumo-subtle">{state === 'ended' ? relative(event.eventEndTime, locale) : relative(event.eventStartTime, locale)}</span>
              <span className="ml-auto flex items-center gap-1">
                {canWrite && state !== 'ended' && <Switch aria-label={t('wr_eventOn', { name: event.name })} checked={!event.suspended}
                  disabled={toggle.isPending} onCheckedChange={(on) => toggle.mutate({ event, suspended: !on })} />}
                {canWrite && <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('wr_editEvent', { name: event.name })}
                  {...rowAction('edit')} onClick={() => onEdit(event)} />}
                {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('wr_deleteEvent', { name: event.name })}
                  {...rowAction('delete')} onClick={() => remove(event)} />}
              </span>
            </div>
            <p className="m-0 text-sm tabular-nums">
              {event.prequeueStartTime && <span className="text-kumo-subtle">{t('wr_prequeueFrom', { time: when(event.prequeueStartTime) })} · </span>}
              {when(event.eventStartTime)} → {when(event.eventEndTime)}
            </p>
            <p className="m-0 text-xs text-kumo-subtle">{overridesText(t, event, locale)}</p>
            {event.description && <p className="m-0 text-xs text-kumo-subtle">{event.description}</p>}
          </li>;
        })}
      </ol>}
  </Panel>;
}

/** An event's own fields as the API takes them, for a change that touches one of them. */
const eventInputOf = (event: WaitingRoomEvent): WaitingRoomEventInput => ({
  name: event.name, description: event.description, eventStartTime: event.eventStartTime, eventEndTime: event.eventEndTime, prequeueStartTime: event.prequeueStartTime,
  shuffleAtEventStart: event.shuffleAtEventStart, suspended: event.suspended, newUsersPerMinute: event.newUsersPerMinute, totalActiveUsers: event.totalActiveUsers,
  sessionDuration: event.sessionDuration, queueingMethod: event.queueingMethod, disableSessionRenewal: event.disableSessionRenewal,
  turnstileMode: event.turnstileMode, turnstileAction: event.turnstileAction,
});

// =======================================================================================
// Bypass rules
// =======================================================================================

function RuleDialog({ zoneId, room, rule, onClose }: { zoneId: string; room: Room; rule?: WaitingRoomRule; onClose: () => void }) {
  const { t } = useTranslation();
  const [description, setDescription] = useState(rule?.description ?? '');
  const [expression, setExpression] = useState(rule?.expression ?? '');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const values = { description, expression, enabled };
  const save = useMutation({
    mutationFn: (input: typeof values) => (rule ? waitingRoomApi.updateRule(zoneId, room.id, rule.id, input) : waitingRoomApi.createRule(zoneId, room.id, input)),
    onSuccess: ({ rules }) => {
      queryClient.setQueryData<WaitingRoomDetail>(waitingRoomKeys.detail(zoneId, room.id), (data) => data && { ...data, rules });
      notify.success(rule ? t('saved') : t('wr_ruleAdded'), description || expression);
      onClose();
    },
  });
  const check = useFormCheck(WaitingRoomRuleSchema, values, save.error);
  return <Modal title={rule ? t('wr_editRule') : t('wr_addRule')} description={t('wr_ruleHint')} onClose={onClose} busy={save.isPending}
    dirty={description !== (rule?.description ?? '') || expression !== (rule?.expression ?? '') || enabled !== (rule?.enabled ?? true)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('wr_description')} value={description} autoFocus autoComplete="off" required={false} placeholder={t('wr_ruleDescriptionPlaceholder')}
        onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      <InputArea label={t('wr_expression')} className="fh-mono text-xs leading-5" rows={4} spellCheck={false} value={expression}
        placeholder={'ip.src in {203.0.113.0/24}'} description={t('wr_expressionHint')} onChange={(event) => setExpression(event.target.value)} {...check.field('expression')} />
      <Switch size="sm" label={t('wr_ruleEnabled')} checked={enabled} onCheckedChange={setEnabled} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={rule ? t('save') : t('wr_addRule')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RulesPanel({ zoneId, room, detail, canWrite, onEdit, onAdd }: {
  zoneId: string;
  room: Room;
  detail: WaitingRoomDetail;
  canWrite: boolean;
  onEdit: (rule: WaitingRoomRule) => void;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  const key = waitingRoomKeys.detail(zoneId, room.id);
  const apply = ({ rules }: { rules: WaitingRoomRule[] }) => queryClient.setQueryData<WaitingRoomDetail>(key, (data) => data && { ...data, rules });
  const toggle = useMutation(optimistic(key, (data: WaitingRoomDetail, v: { rule: WaitingRoomRule; enabled: boolean }) => ({
    ...data, rules: data.rules.map((item) => (item.id === v.rule.id ? { ...item, enabled: v.enabled } : item)),
  }), {
    mutationFn: ({ rule, enabled }) => waitingRoomApi.updateRule(zoneId, room.id, rule.id, { enabled }),
    failed: t('wr_ruleToggleFailed'),
    onSuccess: apply,
  }));
  const move = useMutation(optimistic(key, (data: WaitingRoomDetail, v: { rule: WaitingRoomRule; position: number }) => {
    const rest = data.rules.filter((item) => item.id !== v.rule.id);
    rest.splice(v.position - 1, 0, v.rule);
    return { ...data, rules: rest };
  }, {
    mutationFn: ({ rule, position }) => waitingRoomApi.updateRule(zoneId, room.id, rule.id, { position }),
    failed: t('wr_ruleMoveFailed'),
    onSuccess: apply,
  }));
  const remove = (rule: WaitingRoomRule) => deleteWithUndo<WaitingRoomDetail>({
    queryKey: key,
    hide: (data) => ({ ...data, rules: data.rules.filter((item) => item.id !== rule.id) }),
    message: t('ux_deleted', { name: rule.description || rule.expression }),
    commit: () => waitingRoomApi.removeRule(zoneId, room.id, rule.id),
  });

  return <Panel title={t('wr_rules')} description={t('wr_rulesHint')}
    actions={canWrite && <Button size="sm" icon={PlusIcon} onClick={onAdd}>{t('wr_addRule')}</Button>}>
    {!detail.rules.length
      ? <EmptyState compact icon={HourglassIcon} title={t('wr_noRules')} description={t('wr_noRulesHint')} />
      : <ol className="m-0 list-none p-0">
        {detail.rules.map((rule, index) => {
          const name = rule.description || t('wr_ruleUnnamed', { position: index + 1 });
          return <li key={rule.id} data-kb-row className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
            <div className="grid min-w-0 flex-1 basis-72 gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs tabular-nums text-kumo-subtle">#{index + 1}</span>
                {canWrite
                  ? <button type="button" className="truncate text-left text-sm font-medium hover:underline" {...rowAction('open')} onClick={() => onEdit(rule)}>{name}</button>
                  : <span className="truncate text-sm font-medium">{name}</span>}
                {!rule.enabled && <Badge variant="neutral">{t('wr_ruleOff')}</Badge>}
              </div>
              <ClampedCode text={rule.expression} lines={2} />
            </div>
            <div className="flex items-center gap-1">
              {canWrite && detail.rules.length > 1 && <>
                <Button size="sm" variant="ghost" shape="square" icon={ArrowUpIcon} aria-label={t('wr_moveUp', { name })} disabled={index === 0 || move.isPending}
                  onClick={() => move.mutate({ rule, position: index })} />
                <Button size="sm" variant="ghost" shape="square" icon={ArrowDownIcon} aria-label={t('wr_moveDown', { name })}
                  disabled={index === detail.rules.length - 1 || move.isPending} onClick={() => move.mutate({ rule, position: index + 2 })} />
              </>}
              <Switch aria-label={t('wr_ruleOn', { name })} checked={rule.enabled} disabled={!canWrite || toggle.isPending}
                onCheckedChange={(enabled) => toggle.mutate({ rule, enabled })} />
              {canWrite && <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('wr_editRuleOf', { name })}
                {...rowAction('edit')} onClick={() => onEdit(rule)} />}
              {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('wr_deleteRuleOf', { name })}
                {...rowAction('delete')} onClick={() => remove(rule)} />}
            </div>
          </li>;
        })}
      </ol>}
  </Panel>;
}

// =======================================================================================
// One room
// =======================================================================================

type Dialog = { kind: 'room'; room?: Room } | { kind: 'page'; room: Room } | { kind: 'event'; room: Room; event?: WaitingRoomEvent }
  | { kind: 'rule'; room: Room; rule?: WaitingRoomRule };

function RoomDetail({ zoneId, room, canWrite, onDialog, onDelete, onSuspend, suspending }: {
  zoneId: string;
  room: Room;
  canWrite: boolean;
  onDialog: (dialog: Dialog) => void;
  onDelete: () => void;
  onSuspend: (suspended: boolean) => void;
  suspending: boolean;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const detail = useQuery({ queryKey: waitingRoomKeys.detail(zoneId, room.id), queryFn: ({ signal }) => waitingRoomApi.detail(zoneId, room.id, signal) });
  const status = room.status;
  const routes = [room, ...room.additionalRoutes];
  const lines = room.customPageHtml ? room.customPageHtml.split('\n').length : 0;

  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{room.name}</span><RoomStatus room={room} /></span>}
      description={room.description || routes.map(routeOf).join(' · ')}
      actions={canWrite && <>
        <Button size="sm" icon={room.suspended ? PlayIcon : PauseIcon} loading={suspending} onClick={() => onSuspend(!room.suspended)}>
          {room.suspended ? t('wr_resume') : t('wr_suspend')}
        </Button>
        <RowActions actions={[
          { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => onDialog({ kind: 'room', room }) },
          { label: t('wr_editPage'), icon: CodeIcon, onSelect: () => onDialog({ kind: 'page', room }) },
          { label: t('wr_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
        ]} />
      </>}>
      <dl className="m-0 grid gap-x-6 gap-y-3 border-b border-kumo-hairline px-4 py-3 sm:grid-cols-2 xl:grid-cols-4">
        <Figure label={t('wr_queued')} value={status ? number(status.queuedUsers, locale) : '—'}
          hint={status?.status === 'queueing' && status.maxWaitMinutes ? t('wr_wait', { count: status.maxWaitMinutes }) : undefined} />
        <Figure label={t('wr_active')} value={status ? number(status.activeUsers, locale) : '—'} hint={t('wr_ofLimit', { limit: number(room.totalActiveUsers, locale) })} />
        <Figure label={t('wr_newUsers')} value={number(room.newUsersPerMinute, locale)} hint={t('wr_perMinute')} />
        <Figure label={t('wr_session')} value={t('wr_minutes', { count: room.sessionDuration })}
          hint={room.disableSessionRenewal ? t('wr_noRenewalShort') : t('wr_renewedShort')} />
      </dl>
      {room.suspended && <p className="m-0 border-b border-kumo-hairline bg-kumo-tint px-4 py-2 text-sm">{t('wr_suspendedHint')}</p>}
      {room.queueAll && !room.suspended && <p className="m-0 border-b border-kumo-hairline bg-kumo-warning-tint px-4 py-2 text-sm">{t('wr_queueAllOn')}</p>}
      {!status && <p className="m-0 border-b border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">{t('wr_statusUnknown')}</p>}
      <div className="px-4 py-3">
        <DetailList items={[
          [t('wr_routesLabel'), <span className="flex flex-wrap gap-1">
            {routes.map((item) => <code key={item.host + item.path} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{routeOf(item)}</code>)}
          </span>],
          [t('wr_method'), <>{t('wr_method_' + room.queueingMethod)}{room.queueingStatusCode !== 200 && <span className="text-kumo-subtle"> · HTTP {room.queueingStatusCode}</span>}</>],
          [t('wr_turnstile'), room.turnstileMode === 'off' ? t('wr_turnstile_off') : `${t('wr_turnstile_' + room.turnstileMode)} · ${t('wr_turnstileAction_' + room.turnstileAction)}`],
          Boolean(room.cookieSuffix) && [t('wr_cookie'), <code className="font-mono text-xs">__cf_waitingroom_{room.cookieSuffix}</code>],
          room.jsonResponseEnabled && [t('wr_jsonResponse'), t('trf_on')],
          room.nextEventStartTime ? [t('wr_nextEvent'), <span>{relative(room.nextEventStartTime, locale)} · <IsoDate value={room.nextEventStartTime} /></span>] : null,
          [t('created'), <IsoDate value={room.createdOn} />],
        ]} />
      </div>
    </Panel>

    <Panel title={t('wr_page')} description={room.customPageHtml ? t('wr_pageCustom', { count: lines }) : t('wr_pageDefault', { language: room.defaultTemplateLanguage })}
      actions={canWrite && <Button size="sm" icon={CodeIcon} onClick={() => onDialog({ kind: 'page', room })}>{t('wr_editPage')}</Button>}>
      {room.customPageHtml ? <div className="px-4 pb-4"><ClampedCode text={room.customPageHtml} lines={4} /></div> : null}
    </Panel>

    {detail.isPending ? <><SkeletonBlock className="h-40 rounded-xl" /><SkeletonBlock className="h-32 rounded-xl" /></>
      : detail.isError ? <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />
        : <>
          <EventsPanel zoneId={zoneId} room={room} detail={detail.data} canWrite={canWrite}
            onEdit={(event) => onDialog({ kind: 'event', room, event })} onAdd={() => onDialog({ kind: 'event', room })} />
          <RulesPanel zoneId={zoneId} room={room} detail={detail.data} canWrite={canWrite}
            onEdit={(rule) => onDialog({ kind: 'rule', room, rule })} onAdd={() => onDialog({ kind: 'rule', room })} />
        </>}
  </>;
}

// =======================================================================================
// Section
// =======================================================================================

/** Waiting Room section of the zone Traffic tab. `item` = the open room. */
export function WaitingRoomView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan(WRITE);
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const zones = useQuery(zonesQuery);
  const zoneName = findZoneByCfId(zones.data?.zones, zoneId)?.name ?? '';
  const key = waitingRoomKeys.overview(zoneId);
  const overview = useQuery({ queryKey: key, queryFn: ({ signal }) => waitingRoomApi.overview(zoneId, signal) });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const data = overview.data;
  const rooms = data?.available ? data.rooms : [];
  const selected = rooms.find((room) => room.id === item) ?? rooms[0];
  const select = (id: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'traffic' as const, view: 'waiting-room', item: id }), replace: true,
  });

  const suspend = useMutation(optimistic(key, (cached: WaitingRoomsOverview, v: { room: Room; suspended: boolean }) =>
    withRooms(cached, (list) => list.map((room) => (room.id === v.room.id ? { ...room, suspended: v.suspended } : room))), {
    mutationFn: ({ room, suspended }) => waitingRoomApi.update(zoneId, room.id, { suspended }),
    failed: t('wr_suspendFailed'),
    onSuccess: (_, v) => notifyWithUndo(t(v.suspended ? 'wr_suspended' : 'wr_resumed', { name: v.room.name }), () => suspend.mutate({ room: v.room, suspended: !v.suspended })),
  }));
  const crawlers = useMutation(optimistic(key, (cached: WaitingRoomsOverview, enabled: boolean) =>
    (cached.available ? { ...cached, settings: { searchEngineCrawlerBypass: enabled } } : cached), {
    mutationFn: (enabled) => waitingRoomApi.setSettings(zoneId, enabled),
    failed: t('wr_crawlersFailed'),
    onSuccess: (_, enabled) => notify.success(t(enabled ? 'wr_crawlersOn' : 'wr_crawlersOff')),
  }));
  const remove = (room: Room) => {
    select(rooms.find((candidate) => candidate.id !== room.id)?.id);
    deleteWithUndo<WaitingRoomsOverview>({
      queryKey: key,
      hide: (cached) => withRooms(cached, (list) => list.filter((entry) => entry.id !== room.id)),
      message: t('ux_deleted', { name: room.name }),
      commit: () => waitingRoomApi.remove(zoneId, room.id),
    });
  };

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-48 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!data!.available) return <TrafficUnavailable title={t('wr_unavailable')} hint={t('wr_unavailableHint')} message={data!.message} />;
  const settings = data!.settings;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setDialog({ kind: 'room' })}>{t('wr_create')}</Button>;
  return <div className="grid gap-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <ReadOnlyNote needs={WRITE} />
      <div className="ml-auto flex gap-2">
        <Button icon={ArrowsClockwiseIcon} {...hotkey('r')} loading={overview.isFetching} onClick={() => void overview.refetch()}>{t('refresh')}</Button>
        {rooms.length > 0 && createButton}
      </div>
    </div>
    {!rooms.length
      ? <div className="panel"><EmptyState icon={HourglassIcon} title={t('wr_none')} description={t('wr_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-16rem)] overflow-y-auto">
          {rooms.map((room) => <ListItem key={room.id} selected={room.id === selected?.id} onSelect={() => select(room.id)} title={room.name}
            meta={<span className="truncate">{routeOf(room)}{room.status && room.status.queuedUsers > 0 && ' · ' + t('wr_queuedShort', { count: room.status.queuedUsers })}</span>}
            trailing={<RoomStatus room={room} />} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('wr_count', { count: rooms.length })}</div>
      </div>}>
        {selected && <RoomDetail key={selected.id} zoneId={zoneId} room={selected} canWrite={canWrite} onDialog={setDialog} onDelete={() => remove(selected)}
          suspending={suspend.isPending && suspend.variables?.room.id === selected.id} onSuspend={(suspended) => suspend.mutate({ room: selected, suspended })} />}
      </SplitView>}

    <Panel>
      <SettingRow label={t('wr_crawlers')} description={t('wr_crawlersHint')}>
        <Switch aria-label={t('wr_crawlers')} checked={settings.searchEngineCrawlerBypass} disabled={!canWrite || crawlers.isPending}
          onCheckedChange={(enabled) => crawlers.mutate(enabled)} />
      </SettingRow>
    </Panel>

    {dialog?.kind === 'room' && canWrite && <RoomDialog zoneId={zoneId} zoneName={zoneName} room={dialog.room} onClose={() => setDialog(null)}
      onSaved={(saved) => { setDialog(null); select(saved.id); }} />}
    {dialog?.kind === 'page' && canWrite && <PageDialog zoneId={zoneId} room={dialog.room} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'event' && canWrite && <EventDialog zoneId={zoneId} room={dialog.room} event={dialog.event} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'rule' && canWrite && <RuleDialog zoneId={zoneId} room={dialog.room} rule={dialog.rule} onClose={() => setDialog(null)} />}
    {suspend.isError && <span className="sr-only">{describeError(suspend.error)}</span>}
  </div>;
}
