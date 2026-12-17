/**
 * Worker bindings editor, the account's workers.dev subdomain and Durable Objects
 * (`/api/accounts/:accountId/{workers/:name/bindings, workers-binding-resources, workers-subdomain, durable-objects}`).
 * A secret binding's value is write-only: it is sent once and never comes back.
 */
import type {
  BindingResources, DurableObjectNamespacePage, DurableObjectPage, WorkerBindingInput,
} from '@flarehub/shared';
import { DO_NAMESPACES_PAGE_SIZE, DO_OBJECTS_PAGE_SIZE } from '@flarehub/shared';
import { api, endpoint } from './api';
import { computeKeys, type WorkerSettingsDetail } from './api-compute';

export type { BindingResources, DurableObjectNamespacePage, DurableObjectPage, WorkerBindingInput };
export { DO_NAMESPACES_PAGE_SIZE, DO_OBJECTS_PAGE_SIZE };

const account = (accountId: string) => endpoint('/accounts', accountId);
const worker = (accountId: string, name: string) => endpoint(account(accountId) + '/workers', name);

export const workerBindingKeys = {
  resources: (accountId: string) => ['compute', accountId, 'binding-resources'] as const,
  namespaces: (accountId: string) => ['compute', accountId, 'durable-objects'] as const,
  objects: (accountId: string, namespaceId: string) => ['compute', accountId, 'durable-objects', namespaceId, 'objects'] as const,
  settings: (accountId: string, name: string) => computeKeys.worker(accountId, name, 'settings'),
};

export const workerBindingApi = {
  resources: (accountId: string, signal?: AbortSignal) =>
    api<BindingResources>(account(accountId) + '/workers-binding-resources', { signal }),
  /** Adds a binding, or replaces the one named `previousName`. Answers the Worker's settings. */
  upsert: (accountId: string, name: string, input: WorkerBindingInput) =>
    api<WorkerSettingsDetail>(worker(accountId, name) + '/bindings', { method: 'PUT', body: input }),
  remove: (accountId: string, name: string, bindingName: string) =>
    api<WorkerSettingsDetail>(endpoint(worker(accountId, name) + '/bindings', bindingName), { method: 'DELETE' }),
  setAccountSubdomain: (accountId: string, subdomain: string) =>
    api<{ subdomain: string }>(account(accountId) + '/workers-subdomain', { method: 'PUT', body: { subdomain } }),
  namespaces: (accountId: string, page: number, signal?: AbortSignal) =>
    api<DurableObjectNamespacePage>(account(accountId) + `/durable-objects/namespaces?page=${page}`, { signal }),
  objects: (accountId: string, namespaceId: string, cursor: string | null, signal?: AbortSignal) =>
    api<DurableObjectPage>(endpoint(account(accountId) + '/durable-objects/namespaces', namespaceId)
      + `/objects?limit=${DO_OBJECTS_PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { signal }),
};
