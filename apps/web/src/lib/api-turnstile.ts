/**
 * Turnstile API client (/api/accounts/:accountId/turnstile): the account's widgets. Lists never carry secrets; a
 * secret comes back only when a widget is created, when it is rotated, and from an audited reveal.
 */
import type {
  CreatedTurnstileWidget, CreateTurnstileWidgetInput, TurnstileWidget, TurnstileWidgetWithSecret, UpdateTurnstileWidgetInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { TurnstileWidget };
export type { TurnstileWidgetWithSecret as WidgetWithSecret } from '@flarehub/shared';

const base = (accountId: string) => endpoint('/accounts', accountId) + '/turnstile';
const widgetBase = (accountId: string, sitekey: string) => endpoint(base(accountId) + '/widgets', sitekey);

export const turnstileKeys = {
  widgets: (accountId: string) => ['account', accountId, 'turnstile'] as const,
};

export const turnstileApi = {
  list: (accountId: string, signal?: AbortSignal) => api<{ widgets: TurnstileWidget[] }>(base(accountId), { signal }),
  create: (accountId: string, input: CreateTurnstileWidgetInput) =>
    api<CreatedTurnstileWidget>(base(accountId) + '/widgets', { method: 'POST', body: input }),
  update: (accountId: string, sitekey: string, input: UpdateTurnstileWidgetInput) =>
    api<{ widget: TurnstileWidget }>(widgetBase(accountId, sitekey), { method: 'PUT', body: input }),
  remove: (accountId: string, sitekey: string) => api<void>(widgetBase(accountId, sitekey), { method: 'DELETE' }),
  rotate: (accountId: string, sitekey: string, invalidateImmediately: boolean) =>
    api<TurnstileWidgetWithSecret>(widgetBase(accountId, sitekey) + '/rotate', { method: 'POST', body: { invalidateImmediately } }),
  reveal: (accountId: string, sitekey: string) =>
    api<{ secret: string }>(widgetBase(accountId, sitekey) + '/secret', { method: 'POST' }),
};
