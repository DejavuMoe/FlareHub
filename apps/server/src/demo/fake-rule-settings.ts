import type { DemoPlan, DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, route } from './router';

// ---------------------------------------------------------------------------------------
// Managed Transforms and URL normalization per zone. Which transforms a zone lists depends on its plan, as on
// Cloudflare; adding True-Client-IP and removing the visitor IP headers exclude each other.
// ---------------------------------------------------------------------------------------

type Direction = 'request' | 'response';

interface Transform {
  id: string;
  direction: Direction;
  enabled: boolean;
}

const RANK: Record<DemoPlan, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };

/** id, direction, lowest plan listing it. */
const CATALOG: Array<[id: string, direction: Direction, plan: DemoPlan]> = [
  ['add_bot_protection_headers', 'request', 'enterprise'],
  ['add_client_certificate_headers', 'request', 'pro'],
  ['add_visitor_location_headers', 'request', 'free'],
  ['add_true_client_ip_headers', 'request', 'enterprise'],
  ['remove_visitor_ip_headers', 'request', 'free'],
  ['add_waf_credential_check_status_header', 'request', 'free'],
  ['add_waf_content_scan_status_header', 'request', 'enterprise'],
  ['add_security_headers', 'response', 'free'],
  ['remove_x-powered-by_header', 'response', 'free'],
];

const CONFLICTS: Record<string, string[]> = {
  add_true_client_ip_headers: ['remove_visitor_ip_headers'],
  remove_visitor_ip_headers: ['add_true_client_ip_headers'],
};

const ENABLED: Record<string, string[]> = {
  'northwind.example': ['add_visitor_location_headers', 'add_true_client_ip_headers', 'remove_x-powered-by_header'],
  'northwind-cdn.example': ['add_security_headers'],
  'aurora-studio.example': ['add_visitor_location_headers'],
};

const NORMALIZATION: Record<string, { type: string; scope: string }> = {
  'northwind.example': { type: 'rfc3986', scope: 'both' },
};

const transforms = new Map<string, Transform[]>();
const normalization = new Map<string, { type: string; scope: string }>();

onZoneDeleted((zone) => {
  transforms.delete(zone.id);
  normalization.delete(zone.id);
});

function transformsOf(zone: DemoZone): Transform[] {
  let entry = transforms.get(zone.id);
  if (!entry) {
    const on = new Set(ENABLED[zone.name] ?? []);
    entry = CATALOG.filter(([, , plan]) => RANK[zone.plan] >= RANK[plan])
      .map(([id, direction]) => ({ id, direction, enabled: on.has(id) }));
    transforms.set(zone.id, entry);
  }
  return entry;
}

function view(zone: DemoZone) {
  const list = transformsOf(zone);
  const on = new Set(list.filter((item) => item.enabled).map((item) => item.id));
  const shape = (item: Transform) => {
    const conflicts = CONFLICTS[item.id]?.filter((id) => list.some((other) => other.id === id));
    return {
      id: item.id,
      enabled: item.enabled,
      has_conflict: Boolean(conflicts?.some((id) => on.has(id))),
      ...(conflicts?.length ? { conflicts_with: conflicts } : {}),
    };
  };
  return {
    managed_request_headers: list.filter((item) => item.direction === 'request').map(shape),
    managed_response_headers: list.filter((item) => item.direction === 'response').map(shape),
  };
}

function normalizationOf(zone: DemoZone) {
  let entry = normalization.get(zone.id);
  if (!entry) {
    entry = { ...(NORMALIZATION[zone.name] ?? { type: 'cloudflare', scope: 'incoming' }) };
    normalization.set(zone.id, entry);
  }
  return entry;
}

export function registerRuleSettingRoutes(): void {
  route('GET', '/zones/:zoneId/managed_headers', (req) => view(req.zone));

  route('PATCH', '/zones/:zoneId/managed_headers', (req) => {
    const list = transformsOf(req.zone);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const toggles: Array<{ item: Transform; enabled: boolean }> = [];
    for (const [field, direction] of [['managed_request_headers', 'request'], ['managed_response_headers', 'response']] as const) {
      const items = body[field];
      if (items === undefined) continue;
      if (!Array.isArray(items)) fail(400, 20100, `${field} must be an array.`);
      for (const toggle of items as Array<Record<string, unknown>>) {
        if (typeof toggle?.id !== 'string' || typeof toggle.enabled !== 'boolean') fail(400, 20100, 'Each transform needs an id and enabled.');
        const item = list.find((entry) => entry.direction === direction && entry.id === toggle.id);
        if (!item) fail(400, 20101, `Unknown managed transform: ${String(toggle.id)}.`);
        toggles.push({ item, enabled: toggle.enabled as boolean });
      }
    }
    const after = new Map(list.map((item) => [item.id, item.enabled]));
    for (const { item, enabled } of toggles) after.set(item.id, enabled);
    for (const { item, enabled } of toggles) {
      const clash = enabled && CONFLICTS[item.id]?.find((id) => after.get(id));
      if (clash) fail(400, 20102, `Managed transform ${item.id} conflicts with ${clash}.`);
    }
    for (const { item, enabled } of toggles) item.enabled = enabled;
    return view(req.zone);
  });

  route('GET', '/zones/:zoneId/url_normalization', (req) => normalizationOf(req.zone));

  route('PUT', '/zones/:zoneId/url_normalization', (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.type !== 'cloudflare' && body.type !== 'rfc3986') fail(400, 1100, 'type must be cloudflare or rfc3986.');
    if (body.scope !== 'incoming' && body.scope !== 'both' && body.scope !== 'none') fail(400, 1100, 'scope must be incoming, both or none.');
    const entry = normalizationOf(req.zone);
    entry.type = body.type as string;
    entry.scope = body.scope as string;
    return entry;
  });
}
