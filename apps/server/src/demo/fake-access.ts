import type { DemoAccount } from './data';
import { fail, notFound, page, route, type FakeRequest } from './router';
import { clone, daysAgo, daysAhead, hex, hoursAgo, minutesAgo, newUuid, nowIso, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Cloudflare Zero Trust Access (`/accounts/{account_id}/access/...`): the organization, applications, reusable
// policies, Access groups, service tokens and identity providers.
//
// Northwind has an organization with seven apps of mixed types, four reusable policies (plus app-scoped policies on
// its SSH app and on the WARP app, whose policies decide who may enroll a device), three groups, three service tokens
// (one expiring in ten days, one expired) and three identity providers. Aurora has an organization with only the
// one-time PIN. Kite has no Zero Trust organization: every Access call is refused. Like Cloudflare, lists never carry
// a service token's client secret; unlike Cloudflare's masked value, identity provider details here carry
// `client_secret` verbatim, so the server must strip it. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Raw = Record<string, any>;

interface AccessState {
  org: Raw;
  apps: Raw[];
  /** Reusable policies. */
  policies: Raw[];
  /** App-scoped policies, by id; each names its app in `app_id`. */
  scoped: Map<string, Raw>;
  groups: Raw[];
  tokens: Raw[];
  idps: Raw[];
}

const store = new Map<string, AccessState | null>();

const DURATION = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/;
const APP_TYPES = ['self_hosted', 'end_user', 'saas', 'ssh', 'vnc', 'app_launcher', 'warp', 'biso', 'bookmark', 'dash_sso', 'infrastructure', 'rdp', 'mcp', 'mcp_portal', 'proxy_endpoint'];
const DECISIONS = ['allow', 'deny', 'non_identity', 'bypass'];
const IDP_TYPES = ['onetimepin', 'azureAD', 'saml', 'centrify', 'facebook', 'github', 'google-apps', 'google', 'linkedin', 'oidc', 'duo', 'okta', 'onelogin', 'pingone', 'yandex', 'cloudflare', 'passkeys'];
/** Rule selectors and the fields each needs. */
const RULE_FIELDS: Record<string, string[]> = {
  group: ['id'], any_valid_service_token: [], auth_context: ['ac_id', 'id', 'identity_provider_id'], auth_method: ['auth_method'],
  azureAD: ['id', 'identity_provider_id'], certificate: [], common_name: ['common_name'], geo: ['country_code'],
  device_posture: ['integration_uid'], email_domain: ['domain'], email_list: ['id'], email: ['email'], everyone: [],
  external_evaluation: ['evaluate_url', 'keys_url'], 'github-organization': ['identity_provider_id', 'name'],
  gsuite: ['email', 'identity_provider_id'], login_method: ['id'], ip_list: ['id'], ip: ['ip'], okta: ['identity_provider_id', 'name'],
  saml: ['attribute_name', 'attribute_value', 'identity_provider_id'], oidc: ['claim_name', 'claim_value', 'identity_provider_id'],
  service_token: ['token_id'], service_token_tag: ['key', 'value'], linked_app_token: ['app_uid'], user_risk_score: ['user_risk_score'],
  cloudflare_account_member: [],
};
const NON_IDENTITY = new Set(['everyone', 'ip', 'ip_list', 'service_token', 'any_valid_service_token', 'service_token_tag', 'geo', 'device_posture', 'certificate', 'common_name']);

const rule = (key: string, value: Raw = {}) => ({ [key]: value });
const durationHours = (duration: string) => {
  let hours = 0;
  for (const [, amount, unit] of duration.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g)) {
    hours += Number(amount) * ({ h: 1, m: 1 / 60, s: 1 / 3600 } as Record<string, number>)[unit!]! || 0;
  }
  return hours;
};
const expiryFor = (duration: string) => (duration === 'forever' ? null : new Date(Date.now() + durationHours(duration) * 3_600_000).toISOString());

function seed(account: DemoAccount): AccessState | null {
  if (account.key === 'kite') return null;
  const id = (name: string) => uuid(`access:${account.id}:${name}`);
  if (account.key !== 'northwind') {
    return {
      org: { name: account.name, auth_domain: 'aurora-studio.cloudflareaccess.com', session_duration: '24h', auto_redirect_to_identity: false, is_ui_read_only: false, login_design: {}, created_at: daysAgo(300), updated_at: daysAgo(300) },
      apps: [], policies: [], scoped: new Map(), groups: [], tokens: [],
      idps: [{ id: id('otp'), name: 'One-time PIN', type: 'onetimepin', config: {} }],
    };
  }
  const otp = id('otp');
  const github = id('github');
  const azure = id('azure');
  const idps = [
    { id: otp, name: 'One-time PIN', type: 'onetimepin', config: {} },
    { id: github, name: 'GitHub', type: 'github', config: { client_id: 'Iv1.6a0b9c2d4e8f1a3b', client_secret: `ghsecret_${hex('nw-github-secret', 32)}` } },
    {
      id: azure, name: 'Azure AD (Northwind)', type: 'azureAD',
      config: { client_id: uuid('nw-azure-client'), client_secret: `azsecret_${hex('nw-azure-secret', 32)}`, directory_id: uuid('nw-azure-tenant'), support_groups: true, conditional_access_enabled: false },
      scim_config: { enabled: true, secret: `scim_${hex('nw-scim', 24)}`, user_deprovision: true, seat_deprovision: false, identity_update_behavior: 'automatic' },
    },
  ];
  const engineering = id('group-engineering');
  const contractors = id('group-contractors');
  const offices = id('group-offices');
  const groups = [
    { id: engineering, name: 'Engineering', include: [rule('github-organization', { name: 'northwind-trading', team: 'engineering', identity_provider_id: github })], exclude: [], require: [], is_default: false, created_at: daysAgo(400), updated_at: daysAgo(60) },
    { id: contractors, name: 'Contractors', include: [rule('email', { email: 'dana@partner.example' }), rule('email', { email: 'li.wei@partner.example' })], exclude: [], require: [], is_default: false, created_at: daysAgo(200), updated_at: daysAgo(20) },
    { id: offices, name: 'Office networks', include: [rule('ip', { ip: '203.0.113.0/24' }), rule('ip', { ip: '2001:db8:1200::/48' })], exclude: [], require: [], is_default: false, created_at: daysAgo(380), updated_at: daysAgo(380) },
  ];
  const token = (name: string, created: number, expiresAt: string, lastSeen: string | null): Raw => ({
    id: id(`token-${name}`), name, client_id: `${hex(`nw-token-${name}`, 32)}.access`, client_secret: hex(`nw-token-secret-${name}`, 64),
    duration: '8760h', expires_at: expiresAt, last_seen_at: lastSeen, enabled: true, created_at: daysAgo(created), updated_at: daysAgo(created),
  });
  const ci = token('CI deploy', 65, daysAhead(300), hoursAgo(2));
  const probe = token('Uptime probe', 355, daysAhead(10), minutesAgo(5));
  const backup = token('Legacy backup job', 385, daysAgo(20), daysAgo(25));
  const policy = (name: string, decision: string, include: Raw[], extra: Raw = {}) => ({
    id: id(`policy-${name}`), name, decision, include, exclude: [], require: [], reusable: true, created_at: daysAgo(300), updated_at: daysAgo(30), ...extra,
  });
  const employees = policy('Employees', 'allow', [rule('email_domain', { domain: 'northwind.example' })], { exclude: [rule('group', { id: contractors })] });
  const engineers = policy('Engineering only', 'allow', [rule('group', { id: engineering })], { require: [rule('group', { id: offices })], session_duration: '12h' });
  const machines = policy('Machine access', 'non_identity', [rule('service_token', { token_id: ci.id }), rule('service_token', { token_id: probe.id })]);
  const embargo = policy('Block embargoed countries', 'deny', [rule('geo', { country_code: 'KP' }), rule('geo', { country_code: 'IR' }), rule('geo', { country_code: 'SY' })]);
  const oncall: Raw = {
    id: id('policy-oncall'), name: 'On-call engineers', decision: 'allow', include: [rule('group', { id: engineering })], exclude: [],
    require: [rule('login_method', { id: github })], purpose_justification_required: true, purpose_justification_prompt: 'Which incident are you working on?',
    created_at: daysAgo(500), updated_at: daysAgo(90),
  };
  const link = (policyId: string, precedence: number) => ({ id: policyId, precedence });
  const app = (name: string, type: string, age: number, fields: Raw) => ({
    id: id(`app-${name}`), aud: hex(`nw-aud-${name}`, 64), name, type, created_at: daysAgo(age), updated_at: daysAgo(Math.max(1, age - 40)), ...fields,
  });
  const bastion = app('Bastion SSH', 'ssh', 520, {
    domain: 'ssh.northwind.example', destinations: [{ type: 'public', uri: 'ssh.northwind.example' }], session_duration: '6h', allowed_idps: [github],
    auto_redirect_to_identity: true, app_launcher_visible: false, policies: [link(oncall.id, 1)],
  });
  oncall.app_id = bastion.id;
  const apps = [
    app('Grafana', 'self_hosted', 410, {
      domain: 'grafana.northwind.example', destinations: [{ type: 'public', uri: 'grafana.northwind.example' }], session_duration: '12h',
      allowed_idps: [github, azure], auto_redirect_to_identity: false, app_launcher_visible: true, policies: [link(engineers.id, 1), link(machines.id, 2)],
      logo_url: 'https://grafana.northwind.example/public/img/grafana_icon.svg', tags: ['observability'],
    }),
    app('Admin console', 'self_hosted', 600, {
      domain: 'admin.northwind.example',
      destinations: [{ type: 'public', uri: 'admin.northwind.example' }, { type: 'public', uri: 'northwind-shop.example/admin' }, { type: 'private', cidr: '10.20.0.0/16', port_range: '443' }],
      session_duration: '8h', allowed_idps: [azure], auto_redirect_to_identity: true, app_launcher_visible: true,
      cors_headers: { allowed_origins: ['https://northwind.example'], allowed_methods: ['GET', 'POST'], allow_credentials: true, max_age: 600 },
      http_only_cookie_attribute: true, same_site_cookie_attribute: 'lax', policies: [link(embargo.id, 1), link(employees.id, 2)],
    }),
    app('Northwind HR', 'saas', 330, {
      allowed_idps: [azure], auto_redirect_to_identity: true, app_launcher_visible: true, policies: [link(employees.id, 1)],
      saas_app: {
        auth_type: 'saml', sp_entity_id: 'https://hr.example.com/saml/northwind', consumer_service_url: 'https://hr.example.com/saml/acs', name_id_format: 'email',
        idp_entity_id: `https://northwind.cloudflareaccess.com/${hex('nw-hr-saml', 64)}`, sso_endpoint: `https://northwind.cloudflareaccess.com/cdn-cgi/access/sso/saml/${hex('nw-hr-saml', 64)}`,
        public_key: 'MIIDpDCCAoygAwIBAgIGAY...', created_at: daysAgo(330), updated_at: daysAgo(100),
      },
    }),
    bastion,
    app('Status page', 'bookmark', 150, { domain: 'https://status.northwind.example', app_launcher_visible: true, logo_url: 'https://status.northwind.example/favicon.svg', policies: [] }),
    app('App Launcher', 'app_launcher', 700, { domain: 'northwind.cloudflareaccess.com', session_duration: '24h', allowed_idps: [], policies: [link(employees.id, 1)] }),
  ];
  // WARP enrollment: who may register a device is decided by the `warp` app's own policies (the Devices page reads them).
  const warpStaff: Raw = {
    id: id('policy-warp-staff'), name: 'Northwind staff', decision: 'allow', include: [rule('email_domain', { domain: 'northwind.example' })],
    require: [rule('login_method', { id: azure })], exclude: [rule('email', { email: 'taylor@northwind.example' })], created_at: daysAgo(400), updated_at: daysAgo(35),
  };
  const warpContractors: Raw = {
    id: id('policy-warp-contractors'), name: 'Contractors on managed laptops', decision: 'allow',
    include: [rule('email', { email: 'dana@partner.example' }), rule('email', { email: 'lee@partner.example' })],
    require: [rule('device_posture', { integration_uid: id('posture-disk-encryption') })], exclude: [], created_at: daysAgo(400), updated_at: daysAgo(35),
  };
  const warp = app('Warp Login App', 'warp', 420, {
    domain: 'northwind.cloudflareaccess.com/warp', session_duration: '720h', policies: [link(warpStaff.id, 1), link(warpContractors.id, 2)],
  });
  warpStaff.app_id = warp.id;
  warpContractors.app_id = warp.id;
  apps.push(warp);
  return {
    org: {
      name: 'Northwind Trading', auth_domain: 'northwind.cloudflareaccess.com', session_duration: '24h', auto_redirect_to_identity: false, is_ui_read_only: false,
      allow_authenticate_via_warp: false, login_design: { background_color: '#0b1f3a', text_color: '#ffffff', header_text: 'Northwind Trading', footer_text: 'Need help? it@northwind.example' },
      created_at: daysAgo(700), updated_at: daysAgo(45),
    },
    apps, policies: [employees, engineers, machines, embargo], scoped: new Map([[oncall.id, oncall], [warpStaff.id, warpStaff], [warpContractors.id, warpContractors]]), groups, tokens: [ci, probe, backup], idps,
  };
}

function stateOf(account: DemoAccount): AccessState {
  if (!store.has(account.id)) store.set(account.id, seed(account));
  const state = store.get(account.id);
  if (!state) fail(404, 12130, 'access.api.error.not_found: this account has no Zero Trust organization');
  return state;
}

const body = (req: FakeRequest): Raw => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const nonEmpty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
const findIn = (list: Raw[], id: string, what: string) => list.find((item) => item.id === id) ?? notFound(what);

// ---------------------------------------------------------------------------------------
// Rules and policies
// ---------------------------------------------------------------------------------------

function checkRules(state: AccessState, value: unknown, field: string, required: boolean, decision?: string): Raw[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || (required && !value.length)) fail(400, 12001, `${field} must list at least one rule`);
  for (const item of value) {
    const keys = item && typeof item === 'object' ? Object.keys(item) : [];
    if (keys.length !== 1 || !(keys[0]! in RULE_FIELDS)) fail(400, 12002, `${field} has an unknown rule: ${JSON.stringify(item).slice(0, 80)}`);
    const key = keys[0]!;
    const inner = item[key] ?? {};
    for (const name of RULE_FIELDS[key]!) if (inner[name] === undefined || inner[name] === '') fail(400, 12003, `${field}: ${key}.${name} is required`);
    if (key === 'group' && !state.groups.some((group) => group.id === inner.id)) fail(400, 12004, `${field}: Access group ${inner.id} does not exist`);
    if (key === 'service_token' && !state.tokens.some((token) => token.id === inner.token_id)) fail(400, 12005, `${field}: service token ${inner.token_id} does not exist`);
    if (key === 'ip' && !String(inner.ip).includes('/')) fail(400, 12006, `${field}: ip must be a CIDR range`);
    if ('identity_provider_id' in inner && !state.idps.some((idp) => idp.id === inner.identity_provider_id)) fail(400, 12007, `${field}: identity provider ${inner.identity_provider_id} does not exist`);
    if (decision === 'non_identity' && !NON_IDENTITY.has(key)) fail(400, 12008, `non_identity policies cannot use the ${key} selector`);
  }
  return clone(value);
}

function checkPolicy(state: AccessState, input: Raw): Raw {
  if (!nonEmpty(input.name)) fail(400, 12010, 'name is required');
  if (!DECISIONS.includes(input.decision)) fail(400, 12011, 'decision must be allow, deny, non_identity or bypass');
  if (input.session_duration != null && !DURATION.test(String(input.session_duration))) fail(400, 12012, 'session_duration must be a duration such as 24h');
  const out: Raw = {
    name: String(input.name).trim(), decision: input.decision,
    include: checkRules(state, input.include, 'include', true, input.decision),
    exclude: checkRules(state, input.exclude, 'exclude', false, input.decision),
    require: checkRules(state, input.require, 'require', false, input.decision),
  };
  for (const key of ['session_duration', 'purpose_justification_required', 'purpose_justification_prompt', 'approval_required', 'approval_groups', 'isolation_required', 'mfa_config', 'connection_rules']) {
    if (input[key] !== undefined) out[key] = clone(input[key]);
  }
  return out;
}

const appsUsing = (state: AccessState, policyId: string) => state.apps.filter((app) => (app.policies ?? []).some((link: Raw) => link.id === policyId));
const listedPolicy = (state: AccessState, policy: Raw) => ({ ...clone(policy), app_count: appsUsing(state, policy.id).length, reusable: true });

/** The app's policies as Cloudflare returns them: full policy objects with their precedence. */
function expandedApp(state: AccessState, app: Raw): Raw {
  const policies = (app.policies ?? []).map((link: Raw) => {
    const reusable = state.policies.find((policy) => policy.id === link.id);
    const policy = reusable ?? state.scoped.get(link.id);
    if (!policy) return null;
    const { app_id: _app, ...rest } = policy;
    return { ...clone(rest), precedence: link.precedence, reusable: Boolean(reusable) };
  }).filter(Boolean).sort((a: Raw, b: Raw) => a.precedence - b.precedence);
  return { ...clone(app), policies };
}

// ---------------------------------------------------------------------------------------
// Applications
// ---------------------------------------------------------------------------------------

/** Checks a create / replace body; returns the stored app without its id and timestamps. */
function checkApp(state: AccessState, input: Raw, appId: string | null, current?: Raw): Raw {
  const type = input.type ?? current?.type;
  if (!APP_TYPES.includes(type)) fail(400, 12020, 'type is required and must be a known application type');
  if (current && type !== current.type) fail(400, 12021, 'the type of an application cannot be changed');
  if (!['app_launcher', 'warp', 'biso'].includes(type) && !nonEmpty(input.name)) fail(400, 12022, 'name is required');
  if (type === 'self_hosted') {
    const publicUris = (Array.isArray(input.destinations) ? input.destinations : []).filter((dest: Raw) => dest?.type === 'public' || dest?.type === undefined);
    if (!nonEmpty(input.domain) && !publicUris.length && !(input.self_hosted_domains ?? []).length) fail(400, 12023, 'self_hosted applications need a domain or destinations');
    if (publicUris.some((dest: Raw) => !nonEmpty(dest.uri))) fail(400, 12024, 'every public destination needs a uri');
  }
  if (type === 'bookmark' && !nonEmpty(input.domain)) fail(400, 12025, 'bookmark applications need a domain');
  if (input.session_duration !== undefined && !DURATION.test(String(input.session_duration))) fail(400, 12026, 'session_duration must be a duration such as 24h');
  const idps: string[] = Array.isArray(input.allowed_idps) ? input.allowed_idps : [];
  for (const idp of idps) if (!state.idps.some((item) => item.id === idp)) fail(400, 12027, `allowed_idps: identity provider ${idp} does not exist`);
  if (input.auto_redirect_to_identity === true && idps.length !== 1) fail(400, 12028, 'auto_redirect_to_identity requires exactly one identity provider in allowed_idps');
  if (input.cors_headers?.max_age !== undefined && (input.cors_headers.max_age < -1 || input.cors_headers.max_age > 86400)) fail(400, 12029, 'cors_headers.max_age must be between -1 and 86400');
  const links: Raw[] = [];
  (Array.isArray(input.policies) ? input.policies : []).forEach((entry: unknown, index: number) => {
    const ref = typeof entry === 'string' ? { id: entry } : (entry as Raw);
    if (!ref || typeof ref !== 'object') fail(400, 12030, 'policies must be ids or policy objects');
    let policyId = ref.id;
    if (!policyId) {
      // An inline policy becomes an app-scoped one.
      const created = { id: newUuid('access-policy'), ...checkPolicy(state, ref), app_id: appId, created_at: nowIso(), updated_at: nowIso() };
      state.scoped.set(created.id, created);
      policyId = created.id;
    } else if (!state.policies.some((policy) => policy.id === policyId) && state.scoped.get(policyId)?.app_id !== appId) {
      fail(400, 12031, `policies: policy ${policyId} does not exist or belongs to another application`);
    }
    links.push({ id: policyId, precedence: typeof ref.precedence === 'number' ? ref.precedence : index + 1 });
  });
  if (new Set(links.map((link) => link.precedence)).size !== links.length) fail(400, 12032, 'policy precedences must be unique');
  if (new Set(links.map((link) => link.id)).size !== links.length) fail(400, 12033, 'a policy is attached more than once');
  const { id: _id, aud: _aud, created_at: _c, updated_at: _u, policies: _p, ...rest } = clone(input);
  return { ...rest, type, policies: links };
}

// ---------------------------------------------------------------------------------------
// Identity providers and service tokens
// ---------------------------------------------------------------------------------------

function checkIdp(input: Raw, current?: Raw): Raw {
  const type = input.type ?? current?.type;
  if (!IDP_TYPES.includes(type)) fail(400, 12040, 'type is required and must be a known identity provider type');
  if (current && type !== current.type) fail(400, 12041, 'the type of an identity provider cannot be changed');
  if (!nonEmpty(input.name)) fail(400, 12042, 'name is required');
  const config: Raw = input.config && typeof input.config === 'object' ? clone(input.config) : fail(400, 12043, 'config is required');
  if (type !== 'onetimepin' && type !== 'passkeys') {
    if (!nonEmpty(config.client_id)) fail(400, 12044, 'config.client_id is required');
    if (!nonEmpty(config.client_secret)) fail(400, 12045, 'config.client_secret is required');
  }
  if (type === 'azureAD' && !nonEmpty(config.directory_id)) fail(400, 12046, 'config.directory_id is required');
  if (type === 'oidc') for (const key of ['auth_url', 'token_url', 'certs_url']) if (!nonEmpty(config[key])) fail(400, 12047, `config.${key} is required`);
  const out: Raw = { name: String(input.name).trim(), type, config };
  if (input.scim_config) out.scim_config = { ...(current?.scim_config ?? {}), ...clone(input.scim_config) };
  return out;
}

const listedToken = ({ client_secret: _secret, previous_client_secret_expires_at: _previous, ...rest }: Raw) => clone(rest);

function checkTokenFields(input: Raw, creating: boolean) {
  if ((creating || input.name !== undefined) && !nonEmpty(input.name)) fail(400, 12050, 'name is required');
  if (input.duration !== undefined && input.duration !== 'forever' && !DURATION.test(String(input.duration))) fail(400, 12051, 'duration must be a duration such as 8760h, or forever');
}

// ---------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------

const BASE = '/accounts/:accountId/access';
const PER_PAGE = 25;
const usedByGroups = (state: AccessState, groupId: string) => [
  ...state.policies, ...state.scoped.values(), ...state.groups.filter((group) => group.id !== groupId),
].filter((item) => JSON.stringify([item.include, item.exclude, item.require]).includes(`"id":"${groupId}"`));

export function registerAccessRoutes(): void {
  // Organization
  route('GET', `${BASE}/organizations`, (req) => clone(stateOf(req.account).org));
  route('PUT', `${BASE}/organizations`, (req) => {
    const state = stateOf(req.account);
    const input = body(req);
    if (input.name !== undefined && !nonEmpty(input.name)) fail(400, 12060, 'name cannot be empty');
    if (input.auth_domain !== undefined && input.auth_domain !== state.org.auth_domain) fail(400, 12061, 'auth_domain cannot be changed here');
    for (const key of ['background_color', 'text_color']) {
      const color = input.login_design?.[key];
      if (color !== undefined && !/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(String(color))) fail(400, 12062, `login_design.${key} must be a hex color`);
    }
    const { created_at: _c, updated_at: _u, trusted_accounts: _t, ...rest } = clone(input);
    state.org = { ...state.org, ...rest, created_at: state.org.created_at, updated_at: nowIso() };
    return clone(state.org);
  });

  // Applications
  route('GET', `${BASE}/apps`, (req) => {
    const state = stateOf(req.account);
    const search = (req.query.get('search') ?? req.query.get('name') ?? '').toLowerCase();
    const apps = state.apps.filter((app) => !search || `${app.name} ${app.domain ?? ''}`.toLowerCase().includes(search));
    return page(apps.map((app) => expandedApp(state, app)), req.query, PER_PAGE);
  });
  route('GET', `${BASE}/apps/:appId/policies`, (req) => {
    const state = stateOf(req.account);
    return page(expandedApp(state, findIn(state.apps, req.params.appId!, 'Application')).policies, req.query, 50);
  });
  route('POST', `${BASE}/apps`, (req) => {
    const state = stateOf(req.account);
    const id = newUuid('access-app');
    const app = { id, aud: hex(`aud:${id}`, 64), ...checkApp(state, body(req), id), created_at: nowIso(), updated_at: nowIso() };
    state.apps.push(app);
    return expandedApp(state, app);
  });
  route('GET', `${BASE}/apps/:appId`, (req) => {
    const state = stateOf(req.account);
    return expandedApp(state, findIn(state.apps, req.params.appId!, 'Application'));
  });
  route('PUT', `${BASE}/apps/:appId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.apps, req.params.appId!, 'Application');
    const next = checkApp(state, body(req), current.id, current);
    // App-scoped policies the app no longer lists are gone with it.
    for (const [id, policy] of state.scoped) if (policy.app_id === current.id && !next.policies.some((link: Raw) => link.id === id)) state.scoped.delete(id);
    state.apps[state.apps.indexOf(current)] = { id: current.id, aud: current.aud, ...next, created_at: current.created_at, updated_at: nowIso() };
    return expandedApp(state, state.apps.find((app) => app.id === current.id)!);
  });
  route('DELETE', `${BASE}/apps/:appId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.apps, req.params.appId!, 'Application');
    state.apps.splice(state.apps.indexOf(current), 1);
    for (const [id, policy] of state.scoped) if (policy.app_id === current.id) state.scoped.delete(id);
    return { id: current.id };
  });

  // Reusable policies
  route('GET', `${BASE}/policies`, (req) => {
    const state = stateOf(req.account);
    return page(state.policies.map((policy) => listedPolicy(state, policy)), req.query, PER_PAGE);
  });
  route('POST', `${BASE}/policies`, (req) => {
    const state = stateOf(req.account);
    const policy = { id: newUuid('access-policy'), ...checkPolicy(state, body(req)), created_at: nowIso(), updated_at: nowIso() };
    state.policies.push(policy);
    return listedPolicy(state, policy);
  });
  route('GET', `${BASE}/policies/:policyId`, (req) => {
    const state = stateOf(req.account);
    return listedPolicy(state, findIn(state.policies, req.params.policyId!, 'Policy'));
  });
  route('PUT', `${BASE}/policies/:policyId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.policies, req.params.policyId!, 'Policy');
    const next = { id: current.id, ...checkPolicy(state, body(req)), created_at: current.created_at, updated_at: nowIso() };
    state.policies[state.policies.indexOf(current)] = next;
    return listedPolicy(state, next);
  });
  route('DELETE', `${BASE}/policies/:policyId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.policies, req.params.policyId!, 'Policy');
    const using = appsUsing(state, current.id);
    if (using.length) fail(400, 12070, `policy is used by ${using.length} application(s); remove it from them first`);
    state.policies.splice(state.policies.indexOf(current), 1);
    return { id: current.id };
  });

  // Access groups
  route('GET', `${BASE}/groups`, (req) => page(clone(stateOf(req.account).groups), req.query, PER_PAGE));
  route('POST', `${BASE}/groups`, (req) => {
    const state = stateOf(req.account);
    const input = body(req);
    if (!nonEmpty(input.name)) fail(400, 12080, 'name is required');
    const group = {
      id: newUuid('access-group'), name: String(input.name).trim(), include: checkRules(state, input.include, 'include', true),
      exclude: checkRules(state, input.exclude, 'exclude', false), require: checkRules(state, input.require, 'require', false),
      is_default: input.is_default === true, created_at: nowIso(), updated_at: nowIso(),
    };
    state.groups.push(group);
    return clone(group);
  });
  route('GET', `${BASE}/groups/:groupId`, (req) => clone(findIn(stateOf(req.account).groups, req.params.groupId!, 'Access group')));
  route('PUT', `${BASE}/groups/:groupId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.groups, req.params.groupId!, 'Access group');
    const input = body(req);
    if (!nonEmpty(input.name)) fail(400, 12080, 'name is required');
    const include = checkRules(state, input.include, 'include', true);
    if (JSON.stringify(include).includes(`"id":"${current.id}"`)) fail(400, 12081, 'a group cannot include itself');
    Object.assign(current, {
      name: String(input.name).trim(), include, exclude: checkRules(state, input.exclude, 'exclude', false),
      require: checkRules(state, input.require, 'require', false), is_default: input.is_default === true, updated_at: nowIso(),
    });
    return clone(current);
  });
  route('DELETE', `${BASE}/groups/:groupId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.groups, req.params.groupId!, 'Access group');
    const using = usedByGroups(state, current.id);
    if (using.length) fail(400, 12082, `group is referenced by ${using.map((item) => item.name).join(', ')}; remove it there first`);
    state.groups.splice(state.groups.indexOf(current), 1);
    return { id: current.id };
  });

  // Service tokens
  route('GET', `${BASE}/service_tokens`, (req) => page(stateOf(req.account).tokens.map(listedToken), req.query, PER_PAGE));
  route('POST', `${BASE}/service_tokens`, (req) => {
    const state = stateOf(req.account);
    const input = body(req);
    checkTokenFields(input, true);
    const id = newUuid('access-token');
    const duration = input.duration ?? '8760h';
    const token = {
      id, name: String(input.name).trim(), client_id: `${hex(`client:${id}`, 32)}.access`, client_secret: hex(`secret:${id}`, 64),
      duration, expires_at: expiryFor(duration), last_seen_at: null, enabled: input.enabled !== false, created_at: nowIso(), updated_at: nowIso(),
    };
    state.tokens.push(token);
    // Like Cloudflare: the creation answer is the only one with the client secret.
    const { expires_at: _e, last_seen_at: _l, ...answer } = token;
    return clone(answer);
  });
  route('GET', `${BASE}/service_tokens/:tokenId`, (req) => listedToken(findIn(stateOf(req.account).tokens, req.params.tokenId!, 'Service token')));
  route('PUT', `${BASE}/service_tokens/:tokenId`, (req) => {
    const current = findIn(stateOf(req.account).tokens, req.params.tokenId!, 'Service token');
    const input = body(req);
    checkTokenFields(input, false);
    if (input.name !== undefined) current.name = String(input.name).trim();
    if (input.duration !== undefined) current.duration = input.duration;
    if (typeof input.enabled === 'boolean') current.enabled = input.enabled;
    current.updated_at = nowIso();
    return listedToken(current);
  });
  route('DELETE', `${BASE}/service_tokens/:tokenId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.tokens, req.params.tokenId!, 'Service token');
    state.tokens.splice(state.tokens.indexOf(current), 1);
    return listedToken(current);
  });
  route('POST', `${BASE}/service_tokens/:tokenId/refresh`, (req) => {
    const current = findIn(stateOf(req.account).tokens, req.params.tokenId!, 'Service token');
    current.expires_at = expiryFor(current.duration ?? '8760h');
    current.updated_at = nowIso();
    return listedToken(current);
  });
  route('POST', `${BASE}/service_tokens/:tokenId/rotate`, (req) => {
    const current = findIn(stateOf(req.account).tokens, req.params.tokenId!, 'Service token');
    const previous = body(req).previous_client_secret_expires_at;
    if (previous !== undefined && Number.isNaN(Date.parse(String(previous)))) fail(400, 12052, 'previous_client_secret_expires_at must be a timestamp');
    current.previous_client_secret_expires_at = previous ?? nowIso();
    current.client_secret = hex(`secret:${current.id}:${newUuid('access-rotation')}`, 64);
    current.updated_at = nowIso();
    const { expires_at: _e, last_seen_at: _l, previous_client_secret_expires_at: _p, ...answer } = current;
    return clone(answer);
  });

  // Identity providers
  route('GET', `${BASE}/identity_providers`, (req) => page(clone(stateOf(req.account).idps), req.query, PER_PAGE));
  route('POST', `${BASE}/identity_providers`, (req) => {
    const state = stateOf(req.account);
    const idp = { id: newUuid('access-idp'), ...checkIdp(body(req)) };
    state.idps.push(idp);
    return clone(idp);
  });
  route('GET', `${BASE}/identity_providers/:idpId`, (req) => clone(findIn(stateOf(req.account).idps, req.params.idpId!, 'Identity provider')));
  route('PUT', `${BASE}/identity_providers/:idpId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.idps, req.params.idpId!, 'Identity provider');
    if (current.read_only) fail(403, 12048, 'this identity provider is read-only');
    Object.assign(current, checkIdp(body(req), current));
    return clone(current);
  });
  route('DELETE', `${BASE}/identity_providers/:idpId`, (req) => {
    const state = stateOf(req.account);
    const current = findIn(state.idps, req.params.idpId!, 'Identity provider');
    if (current.read_only) fail(403, 12048, 'this identity provider is read-only');
    state.idps.splice(state.idps.indexOf(current), 1);
    for (const app of state.apps) if (Array.isArray(app.allowed_idps)) app.allowed_idps = app.allowed_idps.filter((id: string) => id !== current.id);
    return { id: current.id };
  });
}

/** Forgets runtime changes (tests restore the seed with this). */
export function resetAccessState(): void {
  store.clear();
}
