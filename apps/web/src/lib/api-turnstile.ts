/**
 * Turnstile API client (/api/accounts/:accountId/turnstile): the account's widgets. Lists never carry secrets; a
 * secret comes back only when a widget is created, when it is rotated, and from an audited reveal.
 */
import type { CreateTurnstileWidgetInput, TurnstileWidget, UpdateTurnstileWidgetInput } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { TurnstileWidget };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/turnstile';
const widgetBase = (accountId: string, sitekey: string) => endpoint(base(accountId) + '/widgets', sitekey);

export const turnstileKeys = {
  widgets: (accountId: string) => ['account', accountId, 'turnstile'] as const,
};

export interface WidgetWithSecret {
  widget: TurnstileWidget;
  secret: string;
}

export const turnstileApi = {
  list: (accountId: string, signal?: AbortSignal) => api<{ widgets: TurnstileWidget[] }>(base(accountId), { signal }),
  create: (accountId: string, input: CreateTurnstileWidgetInput) =>
    api<WidgetWithSecret>(base(accountId) + '/widgets', { method: 'POST', body: input }),
  update: (accountId: string, sitekey: string, input: UpdateTurnstileWidgetInput) =>
    api<{ widget: TurnstileWidget }>(widgetBase(accountId, sitekey), { method: 'PUT', body: input }),
  remove: (accountId: string, sitekey: string) => api<void>(widgetBase(accountId, sitekey), { method: 'DELETE' }),
  rotate: (accountId: string, sitekey: string, invalidateImmediately: boolean) =>
    api<WidgetWithSecret>(widgetBase(accountId, sitekey) + '/rotate', { method: 'POST', body: { invalidateImmediately } }),
  reveal: (accountId: string, sitekey: string) =>
    api<{ secret: string }>(widgetBase(accountId, sitekey) + '/secret', { method: 'POST' }),
};
