import type { DemoZone } from './data';
import { fail, route } from './router';
import { clone, daysAgo, hex } from './util';

// ---------------------------------------------------------------------------------------
// Zaraz (`/zones/{zone_id}/settings/zaraz/*`), the reads FlareHub makes. Northwind's apex has three tools and four
// published versions; every other zone answers Cloudflare's default configuration (no tools) and an empty history,
// as a zone where Zaraz was never set up does. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Raw = Record<string, any>;

interface Version {
  id: number;
  description: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  config: Raw;
}

const PAGEVIEW = 'Pageview';

function baseConfig(zone: DemoZone): Raw {
  return {
    zarazVersion: 43,
    debugKey: hex(`zaraz-debug:${zone.id}`, 12),
    dataLayer: true,
    historyChange: false,
    settings: { autoInjectScript: true, ecommerce: false, hideExternalReferer: false, hideIPAddress: false, hideQueryParams: false, hideUserAgent: false, injectIframes: false },
    triggers: { [PAGEVIEW]: { name: 'Pageview', description: 'All page loads', system: 'pageload', loadRules: [], excludeRules: [] } },
    variables: {},
    tools: {},
    consent: { enabled: false },
    analytics: { enabled: true, defaultPurpose: '', sessionExpTime: 1800 },
  };
}

const ga = (measurementId: string) => ({
  type: 'component', component: 'google-analytics_v4', name: 'Google Analytics 4', enabled: true, permissions: ['access_client_kv', 'execute_unsafe_scripts'],
  settings: { tid: measurementId, hideOriginalIP: true }, defaultFields: {}, blockingTriggers: [],
  actions: { pageview: { actionType: 'pageview', firingTriggers: [PAGEVIEW], blockingTriggers: [], data: {} } },
});

/** Four versions, oldest first; each builds on the one before. */
function versionsFor(zone: DemoZone): Version[] {
  const user = hex('zaraz-user:riley', 32);
  const v1 = baseConfig(zone);
  v1.tools = { ga4: ga('G-NW1234567') };

  const v2 = clone(v1);
  v2.triggers.checkoutClick = {
    name: 'Checkout button', description: 'Clicks on the checkout button', loadRules: [{ id: 'r1', action: 'clickListener', settings: { selector: '#checkout', type: 'css', waitForTags: 0 } }],
    excludeRules: [{ id: 'r2', match: '{{ system.page.url.pathname }}', op: 'STARTS_WITH', value: '/admin' }],
  };
  v2.variables.fbToken = { name: 'Meta access token', type: 'secret', value: 'EAAB-demo-token-not-real' };
  v2.tools.fbPixel = {
    type: 'component', component: 'facebook-pixel', name: 'Meta Pixel', enabled: true, permissions: ['access_client_kv'], defaultPurpose: '',
    settings: { property: '1234567890', accessToken: '{{ variables.fbToken }}' }, defaultFields: {}, blockingTriggers: [],
    actions: {
      pageview: { actionType: 'event', firingTriggers: [PAGEVIEW], blockingTriggers: [], data: { ev: 'PageView' } },
      checkout: { actionType: 'event', firingTriggers: ['checkoutClick'], blockingTriggers: [], data: { ev: 'InitiateCheckout' } },
    },
  };

  const v3 = clone(v2);
  v3.settings.hideIPAddress = true;
  v3.tools.hotjar = {
    type: 'component', component: 'html', name: 'Hotjar (custom HTML)', enabled: true, permissions: ['execute_unsafe_scripts'],
    settings: {}, defaultFields: {}, blockingTriggers: ['checkoutClick'],
    actions: { snippet: { actionType: 'event', firingTriggers: [PAGEVIEW], blockingTriggers: [], data: { htmlCode: '<script>/* hotjar */</script>' } } },
  };

  const v4 = clone(v3);
  v4.tools.hotjar.enabled = false;
  v4.tools.ga4.settings.tid = 'G-NW7654321';
  v4.triggers.newsletter = {
    name: 'Newsletter signup', description: '', loadRules: [{ id: 'r3', action: 'formSubmission', settings: { selector: 'form.newsletter', validate: true } }], excludeRules: [],
  };
  v4.tools.ga4.actions.signup = { actionType: 'event', firingTriggers: ['newsletter'], blockingTriggers: [], data: { name: 'sign_up' } };

  const at = (days: number) => daysAgo(days);
  return [
    { id: 4101, description: 'Google Analytics 4 on every page', userId: user, createdAt: at(40), updatedAt: at(40), config: v1 },
    { id: 4102, description: 'Meta Pixel with a checkout event', userId: user, createdAt: at(25), updatedAt: at(25), config: v2 },
    { id: 4103, description: 'Hotjar for the spring redesign; trim IP addresses', userId: user, createdAt: at(10), updatedAt: at(10), config: v3 },
    { id: 4104, description: 'Pause Hotjar, track newsletter signups, new GA property', userId: user, createdAt: at(2), updatedAt: at(2), config: v4 },
  ];
}

const versions = new Map<string, Version[]>();
const historyOf = (zone: DemoZone) => {
  let list = versions.get(zone.id);
  if (!list) {
    list = zone.name === 'northwind.example' ? versionsFor(zone) : [];
    versions.set(zone.id, list);
  }
  return list;
};

const SORT_FIELDS: Record<string, keyof Version> = { id: 'id', user_id: 'userId', description: 'description', created_at: 'createdAt', updated_at: 'updatedAt' };

export function registerZarazRoutes(): void {
  const base = '/zones/:zoneId/settings/zaraz';
  route('GET', `${base}/config`, (req) => clone(historyOf(req.zone).at(-1)?.config ?? baseConfig(req.zone)));
  route('GET', `${base}/workflow`, () => 'realtime');
  route('GET', `${base}/history`, (req) => {
    const limit = Number(req.query.get('limit') ?? 10);
    const offset = Number(req.query.get('offset') ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) fail(400, 17001, 'limit and offset must be non-negative integers');
    const field = SORT_FIELDS[req.query.get('sortField') ?? 'id'];
    if (!field) fail(400, 17002, 'Unknown sortField');
    const direction = req.query.get('sortOrder') === 'ASC' ? 1 : -1;
    const sorted = [...historyOf(req.zone)].sort((a, b) => direction * String(a[field]).localeCompare(String(b[field]), undefined, { numeric: true }));
    return sorted.slice(offset, offset + limit).map(({ config: _config, ...entry }) => entry);
  });
  route('GET', `${base}/history/configs`, (req) => {
    const ids = req.query.getAll('ids').flatMap((value) => value.split(',')).map(Number);
    if (!ids.length || ids.some((id) => !Number.isInteger(id))) fail(400, 17003, 'ids must list configuration ids');
    const found = historyOf(req.zone).filter((version) => ids.includes(version.id));
    if (!found.length) fail(404, 17004, 'Configuration not found');
    return Object.fromEntries(found.map(({ description: _description, ...version }) => [String(version.id), clone(version)]));
  });
}
