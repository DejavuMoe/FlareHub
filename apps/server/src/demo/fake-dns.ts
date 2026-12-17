import { ACCOUNTS, CATALOG, SHARED_IPS, allZones, type DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { emailSendingSeeds } from './data-email-sending';
import { fail, notFound, ok, page, raw, route } from './router';
import { clone, daysAgo, hex, minutesAgo, newId, nowIso, randInt } from './util';

/**
 * DNS records of the fake Cloudflare API: seeded per zone, fully stateful
 * (`/zones/:zoneId/dns_records` list / get / create / overwrite / patch / delete, `/batch`,
 * BIND `/export`).
 */

export interface FakeDnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  proxiable: boolean;
  proxied: boolean;
  /** `1` means automatic. */
  ttl: number;
  priority?: number;
  data?: Record<string, unknown>;
  comment: string | null;
  tags: string[];
  settings: Record<string, unknown>;
  meta: Record<string, unknown>;
  created_on: string;
  modified_on: string;
}

interface SeedOptions {
  proxied?: boolean;
  ttl?: number;
  priority?: number;
  data?: Record<string, unknown>;
  comment?: string;
  tags?: string[];
  /** Record created by a tunnel public hostname. */
  tunnel?: boolean;
}

type Seed = [type: string, name: string, content: string, options?: SeedOptions];

const PROXIABLE = new Set(['A', 'AAAA', 'CNAME']);

/** Deterministic base64 blob shaped like an RSA public key (not a real key). */
export function fakeDkimKey(seed: string): string {
  const body = Buffer.from(hex(`dkim:${seed}`, 540), 'hex').toString('base64');
  return `v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA${body}IDAQAB`;
}

function txt(value: string): string {
  return `"${value}"`;
}

/** Records every regular zone has: apex, www, mail plumbing, verification and policy records. */
function commonSeeds(zone: DemoZone, apexIps: string[], mailHost: string | null): Seed[] {
  const seeds: Seed[] = apexIps.map((ip, i): Seed => ['A', '@', ip, { proxied: true, comment: i === 0 ? 'Primary load balancer' : undefined }]);
  seeds.push(
    ['CNAME', 'www', zone.name, { proxied: true }],
    ['TXT', '_dmarc', txt(`v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@${zone.name}; adkim=s; aspf=s; pct=100`)],
    ['CAA', '@', '0 issue "pki.example"', { data: { flags: 0, tag: 'issue', value: 'pki.example' } }],
    ['CAA', '@', `0 iodef "mailto:security@${zone.name}"`, { data: { flags: 0, tag: 'iodef', value: `mailto:security@${zone.name}` } }],
    ['TXT', '@', txt(`site-verification=${hex(`verify:${zone.name}`, 43)}`), { comment: 'Search console ownership check' }]
  );
  if (mailHost) {
    seeds.push(
      ['MX', '@', mailHost, { priority: 10 }],
      ['MX', '@', `backup-${mailHost}`, { priority: 20 }],
      ['TXT', '@', txt(`v=spf1 ip4:${SHARED_IPS.mail} include:_spf.${zone.name} ~all`)],
      ['TXT', 'selector1._domainkey', txt(fakeDkimKey(zone.name)), { comment: 'DKIM key rotated quarterly' }]
    );
  }
  return seeds;
}

/** MX / SPF / DKIM records Cloudflare adds when Email Routing is enabled on a zone. */
function emailRoutingSeeds(zone: DemoZone): Seed[] {
  return [
    ['MX', '@', 'route1.mx.cloudflare.net', { priority: 14, comment: 'Email Routing' }],
    ['MX', '@', 'route2.mx.cloudflare.net', { priority: 32, comment: 'Email Routing' }],
    ['MX', '@', 'route3.mx.cloudflare.net', { priority: 86, comment: 'Email Routing' }],
    ['TXT', '@', txt('v=spf1 include:_spf.mx.cloudflare.net ~all'), { comment: 'Email Routing' }],
    ['TXT', 'cf2024-1._domainkey', txt(fakeDkimKey(`routing:${zone.name}`)), { comment: 'Email Routing DKIM' }],
  ];
}

/**
 * CNAME / AAAA records that belong to tunnels, Pages projects and Workers custom domains.
 * (R2 custom domains are not exposed as regular DNS records by the API.)
 */
function catalogSeeds(zone: DemoZone): Seed[] {
  const catalog = CATALOG[zone.accountKey];
  const seeds: Seed[] = [];
  const sub = (hostname: string) => (hostname === zone.name ? '@' : hostname.slice(0, -(zone.name.length + 1)));
  for (const tunnel of catalog.tunnels) {
    for (const host of tunnel.hostnames) {
      if (host.zone !== zone.name) continue;
      seeds.push(['CNAME', sub(host.hostname), `${tunnel.id}.cfargotunnel.com`, { proxied: true, tunnel: true, comment: `Tunnel ${tunnel.name}` }]);
    }
  }
  for (const project of catalog.pages) {
    for (const domain of project.domains) {
      if (domain === zone.name || !domain.endsWith(`.${zone.name}`)) continue;
      if (sub(domain) === 'www') continue; // replaces the generic `www` record, see seedsFor()
      seeds.push(['CNAME', sub(domain), project.subdomain, { proxied: true, comment: `Pages project ${project.name}` }]);
    }
  }
  for (const worker of catalog.workers) {
    for (const domain of worker.domains) {
      if (domain.zone !== zone.name) continue;
      seeds.push(['AAAA', sub(domain.hostname), '100::', { proxied: true, comment: `Workers custom domain (${worker.name})` }]);
    }
  }
  return seeds;
}

const ZONE_SEEDS: Record<string, (zone: DemoZone) => Seed[]> = {
  'northwind.example': (zone) => [
    ['A', '@', SHARED_IPS.lb, { proxied: true, comment: 'Primary load balancer' }],
    ['A', '@', '203.0.113.11', { proxied: true, comment: 'Secondary load balancer' }],
    ['AAAA', '@', SHARED_IPS.lbV6, { proxied: true }],
    ['CNAME', 'www', zone.name, { proxied: true }],
    ['A', 'origin-eu', SHARED_IPS.legacy, { comment: 'Legacy origin (Frankfurt), DNS only on purpose', tags: ['origin', 'legacy'] }],
    ['A', 'origin-us', '198.51.100.40', { tags: ['origin'] }],
    ['A', 'vpn', '192.0.2.80', { ttl: 300 }],
    ['A', 'smtp-out', SHARED_IPS.mail, { ttl: 3600, comment: 'Outbound mail gateway' }],
    ['A', 'status', '203.0.113.60', { proxied: true }],
    ['A', 'staging', '203.0.113.21', { proxied: true, tags: ['staging'] }],
    ['A', 'staging-api', '203.0.113.22', { proxied: false, ttl: 120, tags: ['staging'] }],
    ['AAAA', 'staging', '2001:db8:21::1', { proxied: true, tags: ['staging'] }],
    ['CNAME', '*.preview', 'staging.northwind.example', { proxied: true, comment: 'Wildcard for preview environments' }],
    ['CNAME', 'shop', 'northwind-shop.example', { proxied: true }],
    ['CNAME', 'cdn', 'northwind-cdn.example', { proxied: true }],
    ['CNAME', 'support', 'northwind.helpdesk.example', { proxied: false, ttl: 3600 }],
    [
      'CNAME',
      'very-long-subdomain-name-for-overflow-testing.internal-tools.eu-central-1.staging',
      'ingress-controller-7f9c4d6b8-xk2lp.cluster-eu-central-1.k8s.internal.northwind.example',
      { comment: 'Deliberately long name and target: checks that tables truncate or wrap instead of overflowing the layout' },
    ],
    ['SRV', '_sip._tcp', '60 5060 sip.northwind.example', { priority: 10, ttl: 3600, data: { priority: 10, weight: 60, port: 5060, target: 'sip.northwind.example' } }],
    ['A', 'sip', '192.0.2.61', {}],
    ['NS', 'dev', 'ns1.dev-dns.example', { ttl: 86400, comment: 'Delegated to the platform team' }],
    ['NS', 'dev', 'ns2.dev-dns.example', { ttl: 86400 }],
    ['TXT', '_dmarc', txt(`v=DMARC1; p=reject; rua=mailto:dmarc-reports@${zone.name}; ruf=mailto:dmarc-forensics@${zone.name}; fo=1; adkim=s; aspf=s; pct=100`)],
    ['TXT', 'selector1._domainkey', txt(fakeDkimKey(zone.name)), { comment: 'DKIM key rotated quarterly' }],
    ['TXT', '@', txt(`site-verification=${hex(`verify:${zone.name}`, 43)}`), { comment: 'Search console ownership check' }],
    ['TXT', '_acme-challenge', txt(hex(`acme:${zone.name}`, 43)), { ttl: 120 }],
    ['CAA', '@', '0 issue "pki.example"', { data: { flags: 0, tag: 'issue', value: 'pki.example' } }],
    ['CAA', '@', '0 issuewild "pki.example"', { data: { flags: 0, tag: 'issuewild', value: 'pki.example' } }],
    ['CAA', '@', `0 iodef "mailto:security@${zone.name}"`, { data: { flags: 0, tag: 'iodef', value: `mailto:security@${zone.name}` } }],
  ],
  'northwind-shop.example': (zone) => [
    ...commonSeeds(zone, [SHARED_IPS.lb, '203.0.113.12'], 'mx1.northwind-shop.example').filter(([type, name]) => !(type === 'CNAME' && name === 'www')),
    ['A', 'mx1', SHARED_IPS.mail, { ttl: 3600, comment: 'Shared mail gateway' }],
    ['A', 'backup-mx1', '192.0.2.26', { ttl: 3600 }],
    ['AAAA', '@', SHARED_IPS.lbV6, { proxied: true }],
    ['A', 'checkout', '203.0.113.30', { proxied: true, tags: ['pci'] }],
    ['A', 'payments', '203.0.113.31', { proxied: true, tags: ['pci'], comment: 'PCI scope: do not disable the proxy' }],
    ['A', 'origin', SHARED_IPS.legacy, { comment: 'Legacy origin shared with northwind.example' }],
    ['A', 'admin', '192.0.2.44', { ttl: 300 }],
    ['CNAME', 'img', 'img.northwind-cdn.example', { proxied: true }],
    ['CNAME', 'track', 'tracking.parcel-carrier.example', { ttl: 3600 }],
    ['CNAME', 'email', 'sendmail.campaigns.example', { ttl: 3600, comment: 'Marketing sender' }],
    ['SRV', '_imaps._tcp', '1 993 mx1.northwind-shop.example', { priority: 0, ttl: 3600, data: { priority: 0, weight: 1, port: 993, target: 'mx1.northwind-shop.example' } }],
    ['TXT', 'campaigns._domainkey', txt(fakeDkimKey(`campaigns:${zone.name}`))],
  ],
  'northwind-cdn.example': (zone) => [
    ...commonSeeds(zone, ['203.0.113.50', '203.0.113.51'], null),
    ['AAAA', '@', '2001:db8:50::1', { proxied: true }],
    ['A', 'img', '203.0.113.52', { proxied: true, comment: 'Routed through the image-resizer Worker' }],
    ['A', 'static', '203.0.113.53', { proxied: true }],
    ['A', 'video', '203.0.113.54', { proxied: true }],
    ['A', 'fonts', '203.0.113.55', { proxied: true }],
    ['A', 'origin-pull', SHARED_IPS.lb, { comment: 'Pulls from the primary load balancer' }],
    ['CNAME', 'downloads', 'static.northwind-cdn.example', { proxied: true }],
    ['CNAME', 'eu', 'static.northwind-cdn.example', { proxied: true }],
    ['CNAME', 'us', 'static.northwind-cdn.example', { proxied: true }],
    ['TXT', '_acme-challenge.static', txt(hex(`acme:static:${zone.name}`, 43)), { ttl: 120 }],
  ],
  'northwind-docs.example': (zone) => [
    ['CNAME', '@', 'northwind-docs.pages.dev', { proxied: true, comment: 'Pages project northwind-docs (apex, flattened)' }],
    ['CNAME', 'www', zone.name, { proxied: true }],
    ['A', 'legacy', SHARED_IPS.legacy, { comment: 'Old documentation server, kept for redirects' }],
    ['A', 'search', '203.0.113.70', { proxied: true }],
    ['CNAME', 'api-reference', 'northwind-docs.pages.dev', { proxied: true }],
    ['CNAME', 'changelog', 'northwind-docs.pages.dev', { proxied: true }],
    ['CNAME', 'v1', 'legacy.northwind-docs.example', { proxied: true }],
    ['CNAME', 'v2', 'northwind-docs.pages.dev', { proxied: true }],
    ['TXT', '_dmarc', txt(`v=DMARC1; p=reject; rua=mailto:dmarc-reports@northwind.example`)],
    ['TXT', '@', txt('v=spf1 -all'), { comment: 'Domain sends no mail' }],
    ['MX', '@', '.', { priority: 0, comment: 'Null MX (RFC 7505)' }],
    ['CAA', '@', '0 issue "pki.example"', { data: { flags: 0, tag: 'issue', value: 'pki.example' } }],
    ['TXT', '@', txt(`site-verification=${hex(`verify:${zone.name}`, 43)}`)],
    ['A', 'preview', '203.0.113.71', { proxied: true, ttl: 1 }],
    ['AAAA', 'preview', '2001:db8:71::1', { proxied: true }],
  ],
  'northwind-labs.example': (zone) => [
    ...commonSeeds(zone, ['203.0.113.90'], null),
    ['A', 'sandbox', '192.0.2.120', { ttl: 60, tags: ['ephemeral'] }],
    ['A', 'sandbox-2', '192.0.2.121', { ttl: 60, tags: ['ephemeral'] }],
    ['A', 'ci', '192.0.2.130', { ttl: 300 }],
    ['A', 'registry', '192.0.2.131', { ttl: 300 }],
    ['AAAA', 'ci', '2001:db8:130::1', { ttl: 300 }],
    ['CNAME', 'demo', 'launch-countdown.pages.dev', { proxied: true }],
    ['CNAME', 'feature-flags', 'northwind.example', { proxied: true }],
    ['TXT', 'experiment', txt('owner=platform-team; expires=2027-01-31; ticket=LAB-482; note=temporary record for the edge routing experiment, remove once the canary is promoted'), { comment: 'Long TXT value for overflow testing' }],
    ['NS', 'k8s', 'ns1.dev-dns.example', { ttl: 86400 }],
    ['NS', 'k8s', 'ns2.dev-dns.example', { ttl: 86400 }],
  ],
  'northwind-status.example': (zone) => [
    ...commonSeeds(zone, ['203.0.113.60'], null),
    ['A', 'probe-eu', '192.0.2.201', { ttl: 60 }],
    ['A', 'probe-us', '192.0.2.202', { ttl: 60 }],
    ['A', 'probe-ap', '192.0.2.203', { ttl: 60 }],
    ['AAAA', 'probe-eu', '2001:db8:201::1', { ttl: 60 }],
    ['CNAME', 'history', 'status-pages.hosting.example', { ttl: 3600 }],
    ['CNAME', 'api', 'status-pages.hosting.example', { ttl: 3600 }],
    ['CNAME', 'subscribe', 'status-pages.hosting.example', { ttl: 3600 }],
    ['TXT', 'status-page-verify', txt(hex(`status:${zone.name}`, 32))],
    ['TXT', '@', txt('v=spf1 -all')],
  ],
  'northwind-launch.example': (zone) => [
    // Imported by the quick scan when the zone was added; the zone is still pending.
    ...commonSeeds(zone, ['203.0.113.140'], 'mail.northwind-launch.example'),
    ['A', 'mail', '192.0.2.27', { ttl: 3600 }],
    ['A', 'backup-mail', '192.0.2.28', { ttl: 3600 }],
    ['CNAME', 'countdown', 'launch-countdown.pages.dev', { proxied: true }],
    ['CNAME', 'press', 'northwind.example', { proxied: true }],
    ['A', 'waitlist', '203.0.113.141', { proxied: true }],
    ['AAAA', '@', '2001:db8:140::1', { proxied: true }],
  ],
  'aurora-studio.example': (zone) => [
    ['A', '@', SHARED_IPS.lb, { proxied: true, comment: 'Shared hosting load balancer' }],
    ['AAAA', '@', SHARED_IPS.lbV6, { proxied: true }],
    ['A', 'portfolio', '203.0.113.150', { proxied: true }],
    ['A', 'clients', '203.0.113.151', { proxied: true, comment: 'Client review portal' }],
    ['A', 'render', '192.0.2.160', { ttl: 300, comment: 'Render farm head node' }],
    ['A', 'render-2', '192.0.2.161', { ttl: 300 }],
    ['A', 'old-site', SHARED_IPS.legacy, { comment: 'Previous hosting provider' }],
    ['CNAME', 'shop', 'aurora-studio.storefront.example', { proxied: false, ttl: 3600 }],
    ['CNAME', 'newsletter', 'lists.mailer.example', { ttl: 3600 }],
    ['CNAME', 'press', 'aurora-press.example', { proxied: true }],
    ['TXT', '_dmarc', txt(`v=DMARC1; p=quarantine; rua=mailto:dmarc@${zone.name}`)],
    ['TXT', '@', txt(`site-verification=${hex(`verify:${zone.name}`, 43)}`)],
    ['CAA', '@', '0 issue "pki.example"', { data: { flags: 0, tag: 'issue', value: 'pki.example' } }],
    ['SRV', '_caldavs._tcp', '1 443 calendar.aurora-studio.example', { priority: 0, ttl: 3600, data: { priority: 0, weight: 1, port: 443, target: 'calendar.aurora-studio.example' } }],
    ['A', 'calendar', '192.0.2.170', {}],
  ],
  'aurora-press.example': (zone) => [
    ...commonSeeds(zone, [SHARED_IPS.legacy], 'mail.aurora-press.example'),
    ['A', 'mail', '192.0.2.180', { ttl: 3600 }],
    ['A', 'backup-mail', '192.0.2.181', { ttl: 3600 }],
    ['A', 'cms', '203.0.113.180', { proxied: true }],
    ['A', 'preview', '203.0.113.181', { proxied: true, tags: ['staging'] }],
    ['AAAA', 'cms', '2001:db8:180::1', { proxied: true }],
    ['CNAME', 'feed', 'cms.aurora-press.example', { proxied: true }],
    ['CNAME', 'amp', 'cms.aurora-press.example', { proxied: true }],
    ['CNAME', 'archive-of-all-press-releases-and-media-kits-since-the-studio-was-founded', 'cms.aurora-press.example', { proxied: true, comment: 'Long label for overflow testing' }],
  ],
  'flaky.example': (zone) => [
    ...commonSeeds(zone, [SHARED_IPS.legacy], null),
    ['A', 'api', '203.0.113.200', { proxied: true }],
    ['A', 'beta', '203.0.113.201', { proxied: true }],
    ['A', 'origin', '192.0.2.210', { ttl: 300 }],
    ['AAAA', 'api', '2001:db8:200::1', { proxied: true }],
    ['CNAME', 'docs', 'flaky.example', { proxied: true }],
    ['CNAME', 'blog', 'flaky.example', { proxied: true }],
    ['CNAME', 'cdn', 'flaky.example', { proxied: true }],
    ['MX', '@', 'mx.mailhost.example', { priority: 10 }],
    ['TXT', '@', txt('v=spf1 include:_spf.mailhost.example ~all')],
  ],
  'kitelabs.example': (zone) => [
    ...commonSeeds(zone, [SHARED_IPS.lb], 'mail.kitelabs.example'),
    ['A', 'mail', SHARED_IPS.mail, { ttl: 3600, comment: 'Hosted mail gateway' }],
    ['A', 'backup-mail', '192.0.2.29', { ttl: 3600 }],
    ['AAAA', '@', '2001:db8:300::1', { proxied: true }],
    ['A', 'app', '203.0.113.220', { proxied: true }],
    ['A', 'api', '203.0.113.221', { proxied: true }],
    ['A', 'telemetry', '203.0.113.222', { proxied: false, ttl: 120, comment: 'Raw UDP ingest, cannot be proxied' }],
    ['A', 'bastion', '192.0.2.230', { ttl: 300 }],
    ['CNAME', 'docs', 'kitelabs.readme-host.example', { ttl: 3600 }],
    ['CNAME', 'status', 'kitelabs.status-host.example', { ttl: 3600 }],
    ['SRV', '_mqtt._tcp', '10 8883 telemetry.kitelabs.example', { priority: 5, ttl: 600, data: { priority: 5, weight: 10, port: 8883, target: 'telemetry.kitelabs.example' } }],
    ['NS', 'field', 'ns1.field-dns.example', { ttl: 86400 }],
    ['NS', 'field', 'ns2.field-dns.example', { ttl: 86400 }],
  ],
};

function seedsFor(zone: DemoZone): Seed[] {
  if (zone.emptyDns) return [];
  const catalog = CATALOG[zone.accountKey];
  const seeds = [...(ZONE_SEEDS[zone.name]?.(zone) ?? [])];
  // A Pages custom domain on `www` replaces the generic `www` CNAME.
  for (const project of catalog.pages) {
    if (!project.domains.includes(`www.${zone.name}`)) continue;
    const index = seeds.findIndex(([type, name]) => type === 'CNAME' && name === 'www');
    const pagesWww: Seed = ['CNAME', 'www', project.subdomain, { proxied: true, comment: `Pages project ${project.name}` }];
    if (index >= 0) seeds[index] = pagesWww;
    else seeds.push(pagesWww);
  }
  seeds.push(...catalogSeeds(zone));
  if (catalog.emailRoutingZones.includes(zone.name)) seeds.push(...emailRoutingSeeds(zone));
  seeds.push(...emailSendingSeeds(zone));
  return seeds;
}

function fqdn(zone: DemoZone, name: string): string {
  const n = name.trim().toLowerCase().replace(/\.$/, '');
  if (n === '@' || n === '' || n === zone.name) return zone.name;
  return n.endsWith(`.${zone.name}`) ? n : `${n}.${zone.name}`;
}

const store = new Map<string, FakeDnsRecord[]>();

/** Live record list of a zone (seeded on first use). */
export function dnsRecordsOf(zone: DemoZone): FakeDnsRecord[] {
  let records = store.get(zone.id);
  if (!records) {
    records = seedsFor(zone).map(([type, name, content, options = {}], index): FakeDnsRecord => {
      const id = hex(`dns:${zone.name}:${index}:${type}:${name}`);
      const ageDays = randInt(`dns-age:${id}`, 2, 700);
      const record: FakeDnsRecord = {
        id,
        name: fqdn(zone, name),
        type,
        content,
        proxiable: PROXIABLE.has(type),
        proxied: PROXIABLE.has(type) ? Boolean(options.proxied) : false,
        ttl: options.proxied ? 1 : (options.ttl ?? 1),
        comment: options.comment ?? null,
        tags: options.tags ?? [],
        settings: {},
        meta: { auto_added: false, managed_by_apps: false, managed_by_argo_tunnel: Boolean(options.tunnel) },
        created_on: daysAgo(ageDays),
        modified_on: daysAgo(randInt(`dns-mod:${id}`, 0, Math.min(ageDays, 60))),
      };
      if (options.priority !== undefined) record.priority = options.priority;
      if (options.data) record.data = options.data;
      return record;
    });
    store.set(zone.id, records);
  }
  return records;
}

/** Total number of seeded records across every zone (printed on start). */
export function seededDnsRecordCount(): number {
  return allZones().reduce((n, zone) => n + dnsRecordsOf(zone).length, 0);
}

function apiRecord(zone: DemoZone, record: FakeDnsRecord): Record<string, unknown> {
  return { ...clone(record), zone_id: zone.id, zone_name: zone.name };
}

function contentFromData(type: string, data: Record<string, unknown>): string | null {
  if (type === 'SRV') return `${data.weight ?? 0} ${data.port ?? 0} ${data.target ?? '.'}`;
  if (type === 'CAA') return `${data.flags ?? 0} ${data.tag ?? 'issue'} "${data.value ?? ''}"`;
  return null;
}

/** Validates and normalizes a create / overwrite payload the way the real API does. */
function buildRecord(zone: DemoZone, input: any, existing?: FakeDnsRecord): FakeDnsRecord {
  const type = String(input?.type ?? existing?.type ?? '').toUpperCase();
  if (!type) fail(400, 9005, "Content for record is invalid: missing field 'type'");
  const rawName = input?.name ?? existing?.name;
  if (typeof rawName !== 'string' || !rawName.trim()) fail(400, 9000, 'DNS name is invalid.');
  const name = fqdn(zone, rawName);
  const data = input?.data && typeof input.data === 'object' ? (input.data as Record<string, unknown>) : existing?.data;
  let content: unknown = input?.content ?? (input?.data ? contentFromData(type, input.data) : undefined) ?? existing?.content;
  if (typeof content !== 'string' || !content.trim()) fail(400, 9005, 'Content for record is invalid.');
  content = (content as string).trim();
  if (type === 'A' && !/^(\d{1,3}\.){3}\d{1,3}$/.test(content as string)) fail(400, 9005, 'Content for A record must be a valid IPv4 address.');
  if (type === 'AAAA' && !(content as string).includes(':')) fail(400, 9005, 'Content for AAAA record must be a valid IPv6 address.');
  const proxiable = PROXIABLE.has(type);
  const proxied = proxiable ? Boolean(input?.proxied ?? existing?.proxied ?? false) : false;
  const ttl = proxied ? 1 : Number(input?.ttl ?? existing?.ttl ?? 1) || 1;
  const record: FakeDnsRecord = {
    id: existing?.id ?? newId('dns'),
    name,
    type,
    content: content as string,
    proxiable,
    proxied,
    ttl,
    comment: input?.comment !== undefined ? (input.comment ? String(input.comment) : null) : (existing?.comment ?? null),
    tags: Array.isArray(input?.tags) ? input.tags.map(String) : (existing?.tags ?? []),
    settings: existing?.settings ?? {},
    meta: existing?.meta ?? { auto_added: false, managed_by_apps: false, managed_by_argo_tunnel: /\.cfargotunnel\.com$/.test(content as string) },
    created_on: existing?.created_on ?? nowIso(),
    modified_on: nowIso(),
  };
  const priority = input?.priority ?? (data?.priority as number | undefined) ?? existing?.priority;
  if (priority !== undefined && ['MX', 'SRV', 'URI'].includes(type)) record.priority = Number(priority);
  if (data && ['SRV', 'CAA'].includes(type)) record.data = data;
  return record;
}

function assertNoConflict(zone: DemoZone, candidate: FakeDnsRecord): void {
  const records = dnsRecordsOf(zone);
  for (const other of records) {
    if (other.id === candidate.id || other.name !== candidate.name) continue;
    if (other.type === candidate.type && other.content === candidate.content) {
      fail(400, 81058, 'An identical record already exists.');
    }
    const cname = other.type === 'CNAME' || candidate.type === 'CNAME';
    const addressLike = (t: string) => t === 'A' || t === 'AAAA' || t === 'CNAME';
    if (cname && addressLike(other.type) && addressLike(candidate.type)) {
      fail(400, 81053, 'An A, AAAA, or CNAME record with that host already exists.');
    }
  }
}

function createRecord(zone: DemoZone, input: unknown): FakeDnsRecord {
  const record = buildRecord(zone, input);
  assertNoConflict(zone, record);
  dnsRecordsOf(zone).push(record);
  return record;
}

function findRecord(zone: DemoZone, id: string): FakeDnsRecord {
  const record = dnsRecordsOf(zone).find((r) => r.id === id);
  if (!record) fail(404, 81044, 'Record does not exist.');
  return record;
}

function replaceRecord(zone: DemoZone, id: string, input: unknown, merge: boolean): FakeDnsRecord {
  const records = dnsRecordsOf(zone);
  const current = findRecord(zone, id);
  const next = merge ? buildRecord(zone, input, current) : buildRecord(zone, { ...(input as object) }, { ...current, comment: null, tags: [] });
  assertNoConflict(zone, next);
  records[records.indexOf(current)] = next;
  return next;
}

function deleteRecord(zone: DemoZone, id: string): FakeDnsRecord {
  const records = dnsRecordsOf(zone);
  const current = findRecord(zone, id);
  records.splice(records.indexOf(current), 1);
  return current;
}

// --- Record scan ----------------------------------------------------------------------------

interface ScannedEntry {
  record: FakeDnsRecord;
  /** When the background scan "finds" it (epoch ms). */
  visibleAt: number;
}

const SCAN_STEP_MS = 1500;
const scanStore = new Map<string, ScannedEntry[]>();

/** Common names a scan finds for a zone: some already in the zone, one clashing with it, the rest new. */
function scanCandidates(zone: DemoZone): FakeDnsRecord[] {
  const apex = dnsRecordsOf(zone).find((r) => r.type === 'A' && r.name === zone.name)?.content ?? '198.51.100.20';
  const seeds: Seed[] = [
    ['A', '@', apex],
    ['CNAME', 'www', 'sites.hosting.example'],
    ['A', 'ftp', apex],
    ['A', 'cpanel', apex],
    ['CNAME', 'autodiscover', 'autodiscover.mailhost.example'],
    ['MX', '@', 'mx1.mailhost.example', { priority: 10 }],
    ['MX', '@', 'mx2.mailhost.example', { priority: 20 }],
    ['TXT', '@', txt('v=spf1 include:_spf.mailhost.example ~all')],
    ['TXT', '_dmarc', txt('v=DMARC1; p=none')],
  ];
  return seeds.map(([type, name, content, options = {}]) => ({
    ...buildRecord(zone, { type, name, content, ttl: 3600, priority: options.priority }),
    meta: { auto_added: true, managed_by_apps: false, managed_by_argo_tunnel: false },
  }));
}

/** Scan results of a zone; the newly added `northwind-launch.example` starts with some waiting for review. */
function scanOf(zone: DemoZone): ScannedEntry[] {
  let entries = scanStore.get(zone.id);
  if (!entries) {
    // Apex A (already in the zone), www CNAME (clashes with the zone's), ftp and autodiscover (new).
    const candidates = zone.name === 'northwind-launch.example' ? scanCandidates(zone) : [];
    entries = [0, 1, 2, 4].flatMap((i) => (candidates[i] ? [{ record: candidates[i], visibleAt: 0 }] : []));
    scanStore.set(zone.id, entries);
  }
  return entries;
}

function visibleScan(zone: DemoZone): ScannedEntry[] {
  const now = Date.now();
  return scanOf(zone).filter((p) => p.visibleAt <= now);
}

function dropScanned(zone: DemoZone, entry: ScannedEntry): void {
  const entries = scanOf(zone);
  const index = entries.indexOf(entry);
  if (index >= 0) entries.splice(index, 1);
}

function sameRecord(a: FakeDnsRecord, b: FakeDnsRecord): boolean {
  return a.type === b.type && a.name === b.name && a.content === b.content;
}

function matchesFilters(record: FakeDnsRecord, query: URLSearchParams): boolean {
  const lower = (v: string | null) => v?.toLowerCase() ?? null;
  const type = query.get('type');
  if (type && record.type !== type.toUpperCase()) return false;
  const name = lower(query.get('name') ?? query.get('name.exact'));
  if (name && record.name !== name) return false;
  const nameContains = lower(query.get('name.contains'));
  if (nameContains && !record.name.includes(nameContains)) return false;
  const nameEnds = lower(query.get('name.endswith'));
  if (nameEnds && !record.name.endsWith(nameEnds)) return false;
  const nameStarts = lower(query.get('name.startswith'));
  if (nameStarts && !record.name.startsWith(nameStarts)) return false;
  const content = query.get('content') ?? query.get('content.exact');
  if (content && record.content.toLowerCase() !== content.toLowerCase()) return false;
  const contentContains = lower(query.get('content.contains'));
  if (contentContains && !record.content.toLowerCase().includes(contentContains)) return false;
  const proxied = query.get('proxied');
  if (proxied !== null && String(record.proxied) !== proxied) return false;
  const search = lower(query.get('search'));
  if (search && !`${record.name} ${record.content} ${record.comment ?? ''}`.toLowerCase().includes(search)) return false;
  const comment = lower(query.get('comment') ?? query.get('comment.contains'));
  if (comment && !(record.comment ?? '').toLowerCase().includes(comment)) return false;
  const tag = query.get('tag');
  if (tag && !record.tags.includes(tag)) return false;
  return true;
}

function bindExport(zone: DemoZone): string {
  const lines = [`;; Domain:     ${zone.name}.`, `;; Exported:   ${nowIso()}`, `$ORIGIN ${zone.name}.`, ''];
  for (const r of dnsRecordsOf(zone)) {
    const ttl = r.ttl === 1 ? 1 : r.ttl;
    const rdata = r.type === 'MX' || r.type === 'SRV' ? `${r.priority ?? 0} ${r.content}` : r.content;
    const target = ['CNAME', 'MX', 'NS', 'SRV'].includes(r.type) && !rdata.endsWith('.') ? `${rdata}.` : rdata;
    lines.push(`${r.name}.\t${ttl}\tIN\t${r.type}\t${target}${r.proxied ? ' ; cf_tags=cf-proxied:true' : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

export function registerDnsRoutes(): void {
  onZoneDeleted((zone) => {
    store.delete(zone.id);
    scanStore.delete(zone.id);
  });

  route('GET', '/zones/:zoneId/dns_records', (req) => {
    const order = req.query.get('order') ?? 'name';
    const direction = req.query.get('direction') === 'desc' ? -1 : 1;
    const records = dnsRecordsOf(req.zone)
      .filter((r) => matchesFilters(r, req.query))
      .sort((a, b) => {
        const left = String((a as unknown as Record<string, unknown>)[order] ?? a.name);
        const right = String((b as unknown as Record<string, unknown>)[order] ?? b.name);
        return (left.localeCompare(right) || a.type.localeCompare(b.type) || a.id.localeCompare(b.id)) * direction;
      })
      .map((r) => apiRecord(req.zone, r));
    return page(records, req.query, 100);
  });

  route('POST', '/zones/:zoneId/dns_records', (req) => apiRecord(req.zone, createRecord(req.zone, req.body)));

  route('GET', '/zones/:zoneId/dns_records/export', (req) => raw(bindExport(req.zone), 'text/plain; charset=utf-8'));

  route('POST', '/zones/:zoneId/dns_records/batch', (req) => {
    const zone = req.zone;
    const body = (req.body ?? {}) as Record<string, any[]>;
    // The batch is atomic: validate against a copy and only commit when every operation passed.
    const backup = clone(dnsRecordsOf(zone));
    try {
      const deletes = (body.deletes ?? []).map((item) => apiRecord(zone, deleteRecord(zone, String(item?.id))));
      const patches = (body.patches ?? []).map((item) => apiRecord(zone, replaceRecord(zone, String(item?.id), item, true)));
      const puts = (body.puts ?? []).map((item) => apiRecord(zone, replaceRecord(zone, String(item?.id), item, false)));
      const posts = (body.posts ?? []).map((item) => apiRecord(zone, createRecord(zone, item)));
      return { deletes, patches, puts, posts };
    } catch (err) {
      store.set(zone.id, backup);
      throw err;
    }
  });

  route('GET', '/zones/:zoneId/dns_records/:recordId', (req) => apiRecord(req.zone, findRecord(req.zone, req.params.recordId ?? '')));
  route('PUT', '/zones/:zoneId/dns_records/:recordId', (req) => apiRecord(req.zone, replaceRecord(req.zone, req.params.recordId ?? '', req.body, false)));
  route('PATCH', '/zones/:zoneId/dns_records/:recordId', (req) => apiRecord(req.zone, replaceRecord(req.zone, req.params.recordId ?? '', req.body, true)));
  route('DELETE', '/zones/:zoneId/dns_records/:recordId', (req) => ({ id: deleteRecord(req.zone, req.params.recordId ?? '').id }));

  // Deprecated synchronous quick scan: nothing to import for a made-up domain.
  route('POST', '/zones/:zoneId/dns_records/scan', () => ok({ recs_added: 0, total_records_parsed: 0 }));

  // --- Record scan --------------------------------------------------------------------------
  route('POST', '/zones/:zoneId/dns_records/scan/trigger', (req) => {
    const pending = scanOf(req.zone);
    const started = Date.now();
    let fresh = 0;
    for (const record of scanCandidates(req.zone)) {
      if (pending.some((p) => sameRecord(p.record, record))) continue;
      // The scan runs in the background: a few records at once, the rest over the next seconds.
      pending.push({ record, visibleAt: started + Math.max(0, fresh - 2) * SCAN_STEP_MS });
      fresh += 1;
    }
    return ok(null);
  });
  route('GET', '/zones/:zoneId/dns_records/scan/review', (req) =>
    ok(visibleScan(req.zone).map((p) => apiRecord(req.zone, p.record))));
  route('POST', '/zones/:zoneId/dns_records/scan/review', (req) => {
    const zone = req.zone;
    const body = (req.body ?? {}) as { accepts?: unknown[]; rejects?: Array<{ id?: unknown }> };
    const visible = visibleScan(zone);
    // All or nothing, like the batch endpoint.
    const backup = { records: clone(dnsRecordsOf(zone)), scan: clone(scanOf(zone)) };
    try {
      const rejects = (body.rejects ?? []).map((item) => {
        const id = String(item?.id ?? '');
        const found = visible.find((p) => p.record.id === id);
        if (!found) fail(404, 81044, 'Record does not exist.');
        dropScanned(zone, found);
        return id;
      });
      const accepts = (body.accepts ?? []).map((item) => {
        const wanted = buildRecord(zone, item);
        const found = visible.find((p) => sameRecord(p.record, wanted) && scanOf(zone).includes(p));
        if (!found) fail(400, 1004, `${wanted.type} ${wanted.name} is not among the scanned records.`);
        dropScanned(zone, found);
        return apiRecord(zone, createRecord(zone, item));
      });
      return { accepts, rejects };
    } catch (err) {
      store.set(zone.id, backup.records);
      scanStore.set(zone.id, backup.scan);
      throw err;
    }
  });

  // --- DNSSEC -------------------------------------------------------------------------------
  route('GET', '/zones/:zoneId/dnssec', (req) => clone(dnssecOf(req.zone)));
  route('PATCH', '/zones/:zoneId/dnssec', (req) => {
    const state = dnssecOf(req.zone);
    const status = req.body?.status;
    if (status === 'active' && state.status !== 'active') {
      // Signing starts immediately; the status stays pending until the DS record is published.
      Object.assign(state, signedDnssec(req.zone), { status: 'pending' });
    } else if (status === 'disabled') {
      Object.assign(state, unsignedDnssec(), { status: 'disabled' });
    }
    for (const key of ['dnssec_multi_signer', 'dnssec_presigned', 'dnssec_use_nsec3'] as const) {
      if (typeof req.body?.[key] === 'boolean') state[key] = req.body[key];
    }
    state.modified_on = nowIso();
    return clone(state);
  });

  // --- DNS settings ------------------------------------------------------------------------
  onZoneDeleted((zone) => dnsSettingsStore.delete(zone.id));
  route('GET', '/zones/:zoneId/dns_settings', (req) => clone(dnsSettingsOf(req.zone)));
  route('PATCH', '/zones/:zoneId/dns_settings', (req) => {
    const zone = req.zone;
    const body = (req.body ?? {}) as Record<string, any>;
    const enterprise = zone.plan === 'enterprise';
    if (body.flatten_all_cnames === true && zone.plan === 'free') fail(400, 1047, 'Flattening all CNAME records requires a paid plan');
    if (body.ns_ttl !== undefined && !enterprise) fail(403, 1048, 'Changing the nameserver TTL requires an Enterprise plan');
    if (body.soa !== undefined && !enterprise) fail(403, 1048, 'Changing the SOA record requires an Enterprise plan');
    if (body.secondary_overrides !== undefined && zone.type !== 'secondary') fail(400, 1049, 'Secondary overrides apply to secondary zones only');
    const type = body.nameservers?.type;
    if (type === 'cloudflare.advanced' && !enterprise) fail(403, 1048, 'Advanced nameservers require an Enterprise plan');
    if (type === 'custom.zone') fail(400, 1050, 'The zone has no custom nameservers configured');
    if (type === 'custom.account' && !(CUSTOM_NS[zone.accountId] ?? []).some((ns) => ns.ns_set === (body.nameservers.ns_set ?? 1))) {
      fail(400, 1051, 'No account custom nameserver set with that number');
    }
    const state = dnsSettingsOf(zone);
    for (const key of ['flatten_all_cnames', 'multi_provider', 'secondary_overrides', 'ns_ttl'] as const) {
      if (body[key] !== undefined) state[key] = body[key];
    }
    if (body.soa) state.soa = { ...state.soa, ...body.soa };
    if (type) state.nameservers = type === 'custom.account' ? { type, ns_set: body.nameservers.ns_set ?? 1 } : { type };
    return clone(state);
  });
  // Account custom nameservers: Northwind runs one set under its own domain.
  route('GET', '/accounts/:accountId/custom_ns', (req) => clone(CUSTOM_NS[req.params.accountId ?? ''] ?? []));
  route('POST', '/accounts/:accountId/custom_ns', (req) => {
    const accountId = req.params.accountId ?? '';
    const name = String(req.body?.ns_name ?? '').trim().toLowerCase().replace(/\.$/, '');
    const set = Number(req.body?.ns_set ?? 1);
    if (!Number.isInteger(set) || set < 1 || set > 5) fail(400, 1002, 'ns_set must be between 1 and 5');
    const host = allZones().find((z) => z.accountId === accountId && name.endsWith(`.${z.name}`));
    if (!host) fail(400, 1003, 'The nameserver must be a subdomain of a zone in this account');
    const list = (CUSTOM_NS[accountId] ??= []);
    if (list.some((ns) => ns.ns_name === name)) fail(400, 1004, 'A custom nameserver with that name already exists');
    const octet = 100 + randInt(`custom-ns:${name}`, 0, 99);
    const entry = {
      ns_name: name, ns_set: set, status: 'verified', zone_tag: host.id,
      dns_records: [{ type: 'A', value: `198.51.100.${octet}` }, { type: 'AAAA', value: `2001:db8::${octet.toString(16)}` }],
    };
    list.push(entry);
    return clone(entry);
  });
  route('DELETE', '/accounts/:accountId/custom_ns/:name', (req) => {
    const accountId = req.params.accountId ?? '';
    const list = CUSTOM_NS[accountId] ?? [];
    const index = list.findIndex((ns) => ns.ns_name === req.params.name?.toLowerCase());
    if (index < 0) fail(404, 1005, 'Custom nameserver not found');
    const set = list[index]!.ns_set;
    const inUse = allZones().some((z) => {
      const ns = z.accountId === accountId ? dnsSettingsStore.get(z.id)?.nameservers : undefined;
      return ns?.type === 'custom.account' && (ns.ns_set ?? 1) === set;
    });
    if (inUse) fail(400, 1006, `Nameserver set ${set} is in use by a zone of this account`);
    list.splice(index, 1);
    return [];
  });

  // --- Secondary DNS (zone transfers) ----------------------------------------------------------
  route('GET', '/accounts/:accountId/secondary_dns/peers', (req) => clone(PEERS[req.params.accountId ?? ''] ?? []));
  route('GET', '/accounts/:accountId/secondary_dns/tsigs', (req) => clone(TSIGS[req.params.accountId ?? ''] ?? []));
  route('GET', '/zones/:zoneId/secondary_dns/incoming', (req) => {
    if (req.zone.type !== 'secondary') fail(404, 1003, 'Secondary zone configuration not found');
    const primary = (PEERS[req.zone.accountId] ?? [])[0];
    return {
      id: req.zone.id, name: req.zone.name, peers: primary ? [primary.id] : [], auto_refresh_seconds: 86400,
      soa_serial: 2026121501, checked_time: minutesAgo(12), created_time: daysAgo(2), modified_time: daysAgo(2),
    };
  });
  route('GET', '/zones/:zoneId/secondary_dns/outgoing', (req) => outgoingOf(req.zone));
  route('GET', '/zones/:zoneId/secondary_dns/outgoing/status', (req) => {
    outgoingOf(req.zone);
    return 'Enabled';
  });
}

// ---------------------------------------------------------------------------------------
// Secondary DNS: Northwind sends its main zone to a backup provider, signed with a TSIG key
// ---------------------------------------------------------------------------------------

const NORTHWIND = ACCOUNTS.find((account) => account.key === 'northwind')!;
const PEERS: Record<string, Array<Record<string, unknown> & { id: string }>> = {
  [NORTHWIND.id]: [
    { id: hex('peer:legacy-primary'), name: 'legacy-primary', ip: '192.0.2.53', port: 53, ixfr_enable: false, tsig_id: hex('tsig:northwind-xfr') },
    { id: hex('peer:backup-secondary'), name: 'backup-secondary', ip: '198.51.100.153', port: 53, ixfr_enable: true, tsig_id: hex('tsig:northwind-xfr') },
    { id: hex('peer:monitoring'), name: 'monitoring-probe', ip: '203.0.113.153', port: 5353, ixfr_enable: false, tsig_id: null },
  ],
};
const TSIGS: Record<string, Array<Record<string, unknown>>> = {
  [NORTHWIND.id]: [{ id: hex('tsig:northwind-xfr'), name: 'northwind-xfr.', algo: 'hmac-sha256.', secret: Buffer.from(hex('tsig-secret', 64), 'hex').toString('base64') }],
};

function outgoingOf(zone: DemoZone): Record<string, unknown> {
  if (zone.name !== 'northwind.example') fail(404, 1003, 'Primary zone configuration not found');
  const peers = PEERS[zone.accountId] ?? [];
  return {
    id: zone.id, name: zone.name, peers: peers.slice(1).map((peer) => peer.id), soa_serial: 2026121602,
    checked_time: minutesAgo(4), created_time: daysAgo(400), last_transferred_time: minutesAgo(38),
  };
}

// ---------------------------------------------------------------------------------------
// DNS settings
// ---------------------------------------------------------------------------------------

type DnsSettingsState = Record<string, any> & { soa: Record<string, unknown> };
const dnsSettingsStore = new Map<string, DnsSettingsState>();

const CUSTOM_NS: Record<string, Array<{ ns_name: string; ns_set: number; status: string; zone_tag: string; dns_records: unknown[] }>> =
  Object.fromEntries(ACCOUNTS.filter((account) => account.key === 'northwind').map((account) => [account.id,
    ['ns1', 'ns2'].map((label, index) => ({
      ns_name: `${label}.northwind-dns.example`, ns_set: 1, status: 'verified', zone_tag: account.id,
      dns_records: [{ type: 'A', value: `198.51.100.${53 + index}` }, { type: 'AAAA', value: `2001:db8::${53 + index}` }],
    }))]));

function dnsSettingsOf(zone: DemoZone): DnsSettingsState {
  let state = dnsSettingsStore.get(zone.id);
  if (!state) {
    state = {
      flatten_all_cnames: false,
      foundation_dns: false,
      multi_provider: false,
      ns_ttl: 86400,
      secondary_overrides: false,
      zone_mode: 'standard',
      nameservers: { type: 'cloudflare.standard' },
      soa: { mname: null, rname: 'dns.cloudflare.com', refresh: 10000, retry: 2400, expire: 604800, min_ttl: 1800, ttl: 3600 },
      internal_dns: { reference_zone_id: null },
    };
    // A paid zone that already flattens every CNAME, so the demo shows both states.
    if (zone.name === 'northwind-cdn.example') state.flatten_all_cnames = true;
    dnsSettingsStore.set(zone.id, state);
  }
  return state;
}

// ---------------------------------------------------------------------------------------
// DNSSEC
// ---------------------------------------------------------------------------------------

type Dnssec = Record<string, unknown> & { status: string };

function unsignedDnssec(): Record<string, unknown> {
  return { flags: null, algorithm: null, key_type: null, digest_type: null, digest_algorithm: null, digest: null, ds: null, key_tag: null, public_key: null };
}

function signedDnssec(zone: DemoZone): Record<string, unknown> {
  const keyTag = randInt(`dnssec-tag:${zone.id}`, 1024, 65000);
  const digest = hex(`dnssec-digest:${zone.id}`, 64).toUpperCase();
  return {
    flags: 257,
    algorithm: '13',
    key_type: 'ECDSAP256SHA256',
    digest_type: '2',
    digest_algorithm: 'SHA256',
    digest,
    ds: `${zone.name}. 3600 IN DS ${keyTag} 13 2 ${digest}`,
    key_tag: keyTag,
    public_key: Buffer.from(hex(`dnssec-key:${zone.id}`, 128), 'hex').toString('base64'),
  };
}

const dnssecStore = new Map<string, Dnssec>();
/** Zones whose DNSSEC is active (`northwind-shop.example` is waiting for its DS record). */
const DNSSEC_STATUS: Record<string, string> = {
  'northwind.example': 'active',
  'northwind-cdn.example': 'active',
  'northwind-shop.example': 'pending',
  'aurora-studio.example': 'active',
};

function dnssecOf(zone: DemoZone): Dnssec {
  let state = dnssecStore.get(zone.id);
  if (!state) {
    const status = DNSSEC_STATUS[zone.name] ?? 'disabled';
    state = {
      status,
      ...(status === 'disabled' ? unsignedDnssec() : signedDnssec(zone)),
      dnssec_multi_signer: false,
      dnssec_presigned: false,
      dnssec_use_nsec3: false,
      modified_on: daysAgo(randInt(`dnssec-mod:${zone.id}`, 3, 300)),
    };
    dnssecStore.set(zone.id, state);
  }
  return state;
}

/** Zones (by name) that reuse one of the shared addresses; documented for the demo report. */
export function sharedIpUsage(): Record<string, string[]> {
  const usage: Record<string, string[]> = {};
  for (const account of ACCOUNTS) {
    for (const zone of account.zones) {
      for (const record of dnsRecordsOf(zone)) {
        if (!Object.values(SHARED_IPS).includes(record.content as (typeof SHARED_IPS)[keyof typeof SHARED_IPS])) continue;
        (usage[record.content] ??= []).push(`${record.name} (${account.name})`);
      }
    }
  }
  return usage;
}

/** Throws the standard 404 for a zone-scoped collection item. */
export function recordNotFound(): never {
  return notFound('DNS record');
}
