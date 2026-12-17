import type { DemoAccount } from './data';
import { fail, ok, route } from './router';
import { clone, daysAgo, daysAhead, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Cloudflare Registrar (`/accounts/{account_id}/registrar/registrations`). Cursor pagination (an opaque cursor,
// empty on the last page), sorting by registration date, expiry or name, and PATCH that changes `auto_renew` only
// and answers with the update workflow. Cloudflare reports most Registrar failures as code 10000.
// ---------------------------------------------------------------------------------------

interface Registration {
  domain_name: string;
  status: string;
  created_at: string;
  expires_at: string | null;
  auto_renew: boolean;
  locked: boolean;
  privacy_mode: 'off' | 'redaction';
}

interface Workflow {
  state: string;
  completed: boolean;
  created_at: string;
  updated_at: string;
  fields_updated: string[];
}

const store = new Map<string, Registration[]>();
const workflows = new Map<string, Workflow>();
const SORT_COLUMNS = ['registry_created_at', 'registry_expires_at', 'name'] as const;

function registration(domain: string, registeredDaysAgo: number, expiresInDays: number, extra: Partial<Registration> = {}): Registration {
  return {
    domain_name: domain, status: 'active', created_at: daysAgo(registeredDaysAgo), expires_at: daysAhead(expiresInDays),
    auto_renew: true, locked: true, privacy_mode: 'redaction', ...extra,
  };
}

function registrationsOf(account: DemoAccount): Registration[] {
  let list = store.get(account.id);
  if (!list) {
    list = [];
    if (account.key === 'northwind') {
      list.push(
        registration('northwind.example', 1460, 212),
        // Renews by itself: the 30-day reminder only says so.
        registration('northwind-shop.example', 1075, 20),
        // About to be lost: auto-renew is off and it expires within a week.
        registration('northwind-labs.example', 360, 5, { auto_renew: false }),
        registration('northwind-docs.example', 410, 143, { locked: false }),
        // Registered here, but its DNS is hosted elsewhere: no FlareHub zone of that name.
        registration('northwind-brand.example', 64, 301, { auto_renew: false, privacy_mode: 'off' }),
        registration('northwind-legacy.example', 1107, -12, { status: 'redemption_period', auto_renew: false }),
      );
    } else if (account.key === 'aurora') {
      list.push(registration('aurora-studio.example', 633, 97));
    }
    store.set(account.id, list);
  }
  return list;
}

function find(account: DemoAccount, domain: string): Registration {
  return registrationsOf(account).find((item) => item.domain_name === domain.toLowerCase()) ?? fail(404, 10000, 'Domain not found');
}

const cursorFor = (offset: number) => Buffer.from(`offset:${offset}`).toString('base64url');
function offsetOf(cursor: string): number {
  if (!cursor) return 0;
  const match = /^offset:(\d+)$/.exec(Buffer.from(cursor, 'base64url').toString());
  return match ? Number(match[1]) : fail(400, 10000, 'Invalid cursor');
}

function sortKey(item: Registration, column: string): string {
  return column === 'name' ? item.domain_name : column === 'registry_expires_at' ? item.expires_at ?? '' : item.created_at;
}

function workflowBody(account: DemoAccount, domain: string, workflow: Workflow, current?: Registration) {
  const base = `/accounts/${account.id}/registrar/registrations/${domain}`;
  return {
    state: workflow.state, completed: workflow.completed, created_at: workflow.created_at, updated_at: workflow.updated_at,
    context: { domain_name: domain, fields_updated: workflow.fields_updated, ...(current ? { registration: clone(current) } : {}) },
    links: { self: `${base}/update-status`, resource: base },
  };
}

export function registerRegistrarRoutes(): void {
  route('GET', '/accounts/:accountId/registrar/registrations', (req) => {
    const perPage = req.query.has('per_page') ? Number(req.query.get('per_page')) : 20;
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 50) fail(400, 10000, 'per_page must be between 1 and 50');
    const sortBy = req.query.get('sort_by') ?? 'registry_created_at';
    if (!(SORT_COLUMNS as readonly string[]).includes(sortBy)) fail(400, 10000, `sort_by must be one of ${SORT_COLUMNS.join(', ')}`);
    const direction = req.query.get('direction') ?? 'asc';
    if (direction !== 'asc' && direction !== 'desc') fail(400, 10000, 'direction must be asc or desc');
    const sign = direction === 'asc' ? 1 : -1;
    const sorted = [...registrationsOf(req.account)].sort((a, b) => sign * sortKey(a, sortBy).localeCompare(sortKey(b, sortBy)));
    const offset = offsetOf(req.query.get('cursor') ?? '');
    const slice = sorted.slice(offset, offset + perPage);
    const next = offset + perPage < sorted.length ? cursorFor(offset + perPage) : '';
    return ok(slice.map(clone), { result_info: { count: slice.length, cursor: next, per_page: perPage } });
  });

  route('GET', '/accounts/:accountId/registrar/registrations/:domain', (req) => clone(find(req.account, req.params.domain!)));

  route('PATCH', '/accounts/:accountId/registrar/registrations/:domain', (req) => {
    const current = find(req.account, req.params.domain!);
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length) {
      fail(400, 10000, 'Request body must include at least one field');
    }
    const unsupported = Object.keys(body).filter((key) => key !== 'auto_renew');
    if (unsupported.length) fail(400, 10000, `Only auto_renew can be updated (got ${unsupported.join(', ')})`);
    if (typeof body.auto_renew !== 'boolean') fail(400, 10000, 'Must be a boolean if present');
    if (current.status === 'pending_delete') fail(409, 10000, 'The registry has scheduled this domain for deletion');
    current.auto_renew = body.auto_renew;
    const at = nowIso();
    const workflow: Workflow = { state: 'succeeded', completed: true, created_at: at, updated_at: at, fields_updated: ['auto_renew'] };
    workflows.set(`${req.account.id}:${current.domain_name}`, workflow);
    // `Prefer: respond-async` skips the synchronous wait: the change is accepted and its status is polled.
    if (req.headers.get('prefer') === 'respond-async') {
      return ok(workflowBody(req.account, current.domain_name, { ...workflow, state: 'in_progress', completed: false }), { status: 202 });
    }
    return workflowBody(req.account, current.domain_name, workflow, current);
  });

  route('GET', '/accounts/:accountId/registrar/registrations/:domain/update-status', (req) => {
    const current = find(req.account, req.params.domain!);
    const workflow = workflows.get(`${req.account.id}:${current.domain_name}`) ?? fail(404, 10000, `No workflow found for ${current.domain_name}`);
    return workflowBody(req.account, current.domain_name, workflow);
  });
}
