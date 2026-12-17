/**
 * Cloudflare alerts API client (/api/accounts/:accountId/alerts): the account's notification policies, the webhook
 * and PagerDuty destinations they send to, the delivery history and silences. Webhook secrets go up once and never
 * come back. FlareHub's own notification channels live in ./api (notificationsApi).
 */
import type {
  AlertHistoryPage, AlertHistoryRange, AlertPolicy, AlertPolicyInput, AlertSilence, AlertsOverview, AlertType, AlertWebhook,
  CreateAlertSilenceInput, CreateAlertWebhookInput, PagerDutyService,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { AlertHistoryPage, AlertPolicy, AlertSilence, AlertsOverview, AlertType, AlertWebhook, PagerDutyService };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/alerts';

export const alertKeys = {
  overview: (accountId: string) => ['account', accountId, 'alerts'] as const,
  history: (accountId: string, range: AlertHistoryRange, page: number) => ['account', accountId, 'alerts', 'history', range, page] as const,
  silences: (accountId: string) => ['account', accountId, 'alerts', 'silences'] as const,
};

export const alertsApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<AlertsOverview>(base(accountId), { signal }),
  createPolicy: (accountId: string, input: AlertPolicyInput) =>
    api<{ policy: AlertPolicy }>(base(accountId) + '/policies', { method: 'POST', body: input }),
  updatePolicy: (accountId: string, id: string, input: AlertPolicyInput) =>
    api<{ policy: AlertPolicy }>(endpoint(base(accountId) + '/policies', id), { method: 'PUT', body: input }),
  setEnabled: (accountId: string, id: string, enabled: boolean) =>
    api<{ policy: AlertPolicy }>(endpoint(base(accountId) + '/policies', id), { method: 'PATCH', body: { enabled } }),
  removePolicy: (accountId: string, id: string) => api<void>(endpoint(base(accountId) + '/policies', id), { method: 'DELETE' }),
  testPolicy: (accountId: string, id: string) =>
    api<{ destinations: number }>(endpoint(base(accountId) + '/policies', id) + '/test', { method: 'POST' }),
  createWebhook: (accountId: string, input: CreateAlertWebhookInput) =>
    api<{ webhook: AlertWebhook }>(base(accountId) + '/webhooks', { method: 'POST', body: input }),
  renameWebhook: (accountId: string, id: string, name: string) =>
    api<{ webhook: AlertWebhook }>(endpoint(base(accountId) + '/webhooks', id), { method: 'PUT', body: { name } }),
  removeWebhook: (accountId: string, id: string) => api<void>(endpoint(base(accountId) + '/webhooks', id), { method: 'DELETE' }),
  disconnectPagerDuty: (accountId: string) => api<void>(base(accountId) + '/pagerduty', { method: 'DELETE' }),
  history: (accountId: string, range: AlertHistoryRange, page: number, perPage: number, signal?: AbortSignal) =>
    api<AlertHistoryPage>(`${base(accountId)}/history?range=${range}&page=${page}&perPage=${perPage}`, { signal }),
  silences: (accountId: string, signal?: AbortSignal) => api<{ silences: AlertSilence[] }>(base(accountId) + '/silences', { signal }),
  createSilence: (accountId: string, input: CreateAlertSilenceInput) =>
    api<{ silences: AlertSilence[] }>(base(accountId) + '/silences', { method: 'POST', body: input }),
  removeSilence: (accountId: string, id: string) => api<void>(endpoint(base(accountId) + '/silences', id), { method: 'DELETE' }),
};
