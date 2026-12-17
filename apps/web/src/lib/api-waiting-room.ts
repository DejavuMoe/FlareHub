/**
 * Waiting Room API client (/api/zones/:zoneId/waiting-rooms): the zone's rooms with their live status, each room's
 * events and bypass rules, the zone setting for search engine crawlers and the custom page preview.
 */
import type {
  CreateWaitingRoomInput, UpdateWaitingRoomInput, UpdateWaitingRoomRuleInput, WaitingRoomDetail, WaitingRoomEvent, WaitingRoomEventInput, WaitingRoomRule,
  WaitingRoomRuleInput, WaitingRoomsOverview, WaitingRoomView,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { WaitingRoomDetail, WaitingRoomEvent, WaitingRoomRule, WaitingRoomsOverview, WaitingRoomView };

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/waiting-rooms';
const room = (zoneId: string, roomId: string) => endpoint(base(zoneId) + '/rooms', roomId);

export const waitingRoomKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'waiting-rooms'] as const,
  detail: (zoneId: string, roomId: string) => ['zone', zoneId, 'waiting-rooms', roomId, 'detail'] as const,
};

export const waitingRoomApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<WaitingRoomsOverview>(base(zoneId), { signal }),
  create: (zoneId: string, input: CreateWaitingRoomInput) => api<{ room: WaitingRoomView }>(base(zoneId) + '/rooms', { method: 'POST', body: input }),
  update: (zoneId: string, roomId: string, input: UpdateWaitingRoomInput) =>
    api<{ room: WaitingRoomView }>(room(zoneId, roomId), { method: 'PATCH', body: input }),
  remove: (zoneId: string, roomId: string) => api<void>(room(zoneId, roomId), { method: 'DELETE' }),
  detail: (zoneId: string, roomId: string, signal?: AbortSignal) => api<WaitingRoomDetail>(room(zoneId, roomId) + '/detail', { signal }),
  createEvent: (zoneId: string, roomId: string, input: WaitingRoomEventInput) =>
    api<{ event: WaitingRoomEvent }>(room(zoneId, roomId) + '/events', { method: 'POST', body: input }),
  updateEvent: (zoneId: string, roomId: string, eventId: string, input: WaitingRoomEventInput) =>
    api<{ event: WaitingRoomEvent }>(endpoint(room(zoneId, roomId) + '/events', eventId), { method: 'PUT', body: input }),
  removeEvent: (zoneId: string, roomId: string, eventId: string) =>
    api<void>(endpoint(room(zoneId, roomId) + '/events', eventId), { method: 'DELETE' }),
  createRule: (zoneId: string, roomId: string, input: WaitingRoomRuleInput) =>
    api<{ rules: WaitingRoomRule[] }>(room(zoneId, roomId) + '/rules', { method: 'POST', body: input }),
  updateRule: (zoneId: string, roomId: string, ruleId: string, input: UpdateWaitingRoomRuleInput) =>
    api<{ rules: WaitingRoomRule[] }>(endpoint(room(zoneId, roomId) + '/rules', ruleId), { method: 'PATCH', body: input }),
  removeRule: (zoneId: string, roomId: string, ruleId: string) =>
    api<{ rules: WaitingRoomRule[] }>(endpoint(room(zoneId, roomId) + '/rules', ruleId), { method: 'DELETE' }),
  setSettings: (zoneId: string, searchEngineCrawlerBypass: boolean) =>
    api<{ settings: { searchEngineCrawlerBypass: boolean } }>(base(zoneId) + '/settings', { method: 'PATCH', body: { searchEngineCrawlerBypass } }),
  preview: (zoneId: string, customHtml: string) => api<{ previewUrl: string }>(base(zoneId) + '/preview', { method: 'POST', body: { customHtml } }),
};
