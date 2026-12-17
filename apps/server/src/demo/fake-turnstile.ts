import type { DemoAccount } from './data';
import { fail, notFound, page, route } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Turnstile widgets (`/accounts/{account_id}/challenges/widgets`). Lists leave out the secret, details carry it.
// Enterprise-only options (Bot Fight Mode, ephemeral IDs, no branding) are refused on accounts without an
// Enterprise zone. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Widget {
  sitekey: string;
  secret: string;
  name: string;
  domains: string[];
  mode: string;
  region: string;
  clearance_level: string;
  bot_fight_mode: boolean;
  ephemeral_id: boolean;
  offlabel: boolean;
  created_on: string;
  modified_on: string;
}

const store = new Map<string, Widget[]>();
const MODES = ['managed', 'non-interactive', 'invisible'];
const CLEARANCE = ['no_clearance', 'jschallenge', 'managed', 'interactive'];

const sitekeyFor = (seed: string) => `0x4AAAAAAA${hex(`ts-key:${seed}`, 14)}`;
const secretFor = (seed: string) => `0x4AAAAAAA${hex(`ts-secret:${seed}`, 24)}`;

function widget(account: DemoAccount, name: string, domains: string[], mode: string, age: number, extra: Partial<Widget> = {}): Widget {
  const seed = `${account.id}:${name}`;
  return {
    sitekey: sitekeyFor(seed), secret: secretFor(seed), name, domains, mode, region: 'world', clearance_level: 'no_clearance',
    bot_fight_mode: false, ephemeral_id: false, offlabel: false, created_on: daysAgo(age), modified_on: daysAgo(Math.max(0, age - 7)),
    ...extra,
  };
}

function widgetsOf(account: DemoAccount): Widget[] {
  let widgets = store.get(account.id);
  if (!widgets) {
    widgets = [];
    if (account.key === 'northwind') {
      widgets.push(
        widget(account, 'Storefront sign-in', ['northwind.example', 'northwind-shop.example'], 'managed', 180, { clearance_level: 'managed' }),
        widget(account, 'Newsletter signup', ['northwind.example'], 'invisible', 95),
        widget(account, 'Checkout fraud check', ['northwind-shop.example'], 'non-interactive', 40, { clearance_level: 'jschallenge', ephemeral_id: true }),
      );
    } else if (account.key === 'aurora') {
      widgets.push(widget(account, 'Contact form', ['aurora-studio.example'], 'managed', 30));
    }
    store.set(account.id, widgets);
  }
  return widgets;
}

const listed = ({ secret: _secret, ...rest }: Widget) => clone(rest);
const enterprise = (account: DemoAccount) => account.zones.some((zone) => zone.plan === 'enterprise');

function find(account: DemoAccount, sitekey: string): Widget {
  return widgetsOf(account).find((item) => item.sitekey === sitekey) ?? notFound('Widget');
}

/** Checks a create / update body the way Cloudflare does; returns the fields to store. */
function validated(account: DemoAccount, body: unknown, creating: boolean): Partial<Widget> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 254) fail(400, 10001, 'name is required (1-254 characters)');
  if (!Array.isArray(input.domains) || !input.domains.length || input.domains.length > 10 || !input.domains.every((d) => typeof d === 'string' && d)) {
    fail(400, 10002, 'domains must list 1 to 10 hosts');
  }
  if (typeof input.mode !== 'string' || !MODES.includes(input.mode)) fail(400, 10003, 'mode must be managed, non-interactive or invisible');
  if (input.clearance_level !== undefined && !CLEARANCE.includes(String(input.clearance_level))) fail(400, 10004, 'Unknown clearance_level');
  if (!creating && input.region !== undefined) fail(400, 10005, 'region cannot be changed after creation');
  if (creating && input.region !== undefined && !['world', 'china'].includes(String(input.region))) fail(400, 10006, 'region must be world or china');
  const enterpriseOnly = (['bot_fight_mode', 'ephemeral_id', 'offlabel'] as const).filter((key) => input[key] === true);
  if (enterpriseOnly.length && !enterprise(account)) fail(403, 10405, `${enterpriseOnly.join(', ')} requires an Enterprise plan`);
  const fields: Partial<Widget> = { name: input.name as string, domains: [...new Set(input.domains as string[])], mode: input.mode as string };
  if (input.clearance_level !== undefined) fields.clearance_level = String(input.clearance_level);
  for (const key of ['bot_fight_mode', 'ephemeral_id', 'offlabel'] as const) if (typeof input[key] === 'boolean') fields[key] = input[key] as boolean;
  if (creating && input.region !== undefined) fields.region = String(input.region);
  return fields;
}

export function registerTurnstileRoutes(): void {
  route('GET', '/accounts/:accountId/challenges/widgets', (req) => {
    const direction = req.query.get('direction') === 'asc' ? 1 : -1;
    const sorted = [...widgetsOf(req.account)].sort((a, b) => direction * a.created_on.localeCompare(b.created_on));
    return page(sorted.map(listed), req.query, 25);
  });
  route('POST', '/accounts/:accountId/challenges/widgets', (req) => {
    const fields = validated(req.account, req.body, true);
    const id = newId('turnstile', 14);
    const created: Widget = {
      ...widget(req.account, fields.name!, fields.domains!, fields.mode!, 0),
      sitekey: `0x4AAAAAAA${id}`, secret: secretFor(id), created_on: nowIso(), modified_on: nowIso(), ...fields,
    };
    widgetsOf(req.account).push(created);
    return clone(created);
  });
  route('GET', '/accounts/:accountId/challenges/widgets/:sitekey', (req) => clone(find(req.account, req.params.sitekey!)));
  route('PUT', '/accounts/:accountId/challenges/widgets/:sitekey', (req) => {
    const current = find(req.account, req.params.sitekey!);
    Object.assign(current, validated(req.account, req.body, false), { modified_on: nowIso() });
    return clone(current);
  });
  route('DELETE', '/accounts/:accountId/challenges/widgets/:sitekey', (req) => {
    const list = widgetsOf(req.account);
    const current = find(req.account, req.params.sitekey!);
    list.splice(list.indexOf(current), 1);
    return { sitekey: current.sitekey };
  });
  route('POST', '/accounts/:accountId/challenges/widgets/:sitekey/rotate_secret', (req) => {
    const current = find(req.account, req.params.sitekey!);
    current.secret = secretFor(newId('turnstile-rotation'));
    current.modified_on = nowIso();
    return clone(current);
  });
}
