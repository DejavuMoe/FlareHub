import type { DemoPlan, DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, notFound, ok, route, upstreamFailure } from './router';
import { isoAgo, newId, nowIso, rand } from './util';

// ---------------------------------------------------------------------------------------
// Observatory speed tests (`/zones/{zone_id}/speed_api`): pages with their tests, per-page schedules and the plan's
// quotas and regions. A new test runs for RUN_MS and then completes with metrics derived from the page; a path
// containing `/missing` fails as unreachable. Quotas and the per-plan region lists are the fake's own.
// ---------------------------------------------------------------------------------------

const REGION_LABELS: Record<string, string> = {
  'asia-east1': 'Taiwan', 'asia-northeast1': 'Tokyo, Japan', 'asia-northeast2': 'Osaka, Japan', 'asia-south1': 'Mumbai, India',
  'asia-southeast1': 'Singapore', 'australia-southeast1': 'Sydney, Australia', 'europe-north1': 'Hamina, Finland',
  'europe-southwest1': 'Madrid, Spain', 'europe-west1': 'St. Ghislain, Belgium', 'europe-west2': 'London, England',
  'europe-west3': 'Frankfurt, Germany', 'europe-west4': 'Eemshaven, Netherlands', 'europe-west8': 'Milan, Italy',
  'europe-west9': 'Paris, France', 'me-west1': 'Tel Aviv, Israel', 'southamerica-east1': 'São Paulo, Brazil',
  'us-central1': 'Iowa, USA', 'us-east1': 'South Carolina, USA', 'us-east4': 'North Virginia, USA', 'us-south1': 'Dallas, USA',
  'us-west1': 'Oregon, USA',
};
const FREE_REGIONS = ['us-central1', 'us-east4', 'europe-west2', 'asia-northeast1', 'australia-southeast1'];
const TEST_QUOTA: Record<DemoPlan, number> = { free: 10, pro: 50, business: 100, enterprise: 200 };
const SCHEDULE_QUOTA: Record<DemoPlan, number> = { free: 1, pro: 5, business: 10, enterprise: 20 };
const RUN_MS = 12_000;

type Frequency = 'DAILY' | 'WEEKLY';

interface Report {
  state: 'RUNNING' | 'COMPLETE' | 'FAILED';
  deviceType: 'MOBILE' | 'DESKTOP';
  performanceScore?: number;
  fcp?: number;
  lcp?: number;
  cls?: number;
  tbt?: number;
  si?: number;
  tti?: number;
  ttfb?: number;
  error?: { code: string; detail: string; finalDisplayedUrl: string };
}

interface Test {
  id: string;
  date: string;
  url: string;
  region: string;
  scheduleFrequency?: Frequency;
  mobileReport: Report;
  desktopReport: Report;
}

interface Page {
  url: string;
  region: string;
  frequency: Frequency | null;
  tests: Test[];
}

interface ZoneSpeed {
  pages: Page[];
  /** Tests started in the current quota period. */
  used: number;
}

const store = new Map<string, ZoneSpeed>();
onZoneDeleted((zone) => store.delete(zone.id));

const frequencyFor = (plan: DemoPlan): Frequency => (plan === 'free' ? 'WEEKLY' : 'DAILY');
const regionOf = (value: string) => ({ value, label: REGION_LABELS[value] ?? value });

/** Lighthouse-like metrics; `quality` 0–1 shifts every metric together, `device` makes mobile slower. */
function report(seed: string, device: 'MOBILE' | 'DESKTOP', quality: number, url: string): Report {
  if (url.includes('/missing')) {
    return { state: 'FAILED', deviceType: device, error: { code: 'NOT_REACHABLE', detail: 'The page returned 404 to the test agent.', finalDisplayedUrl: `https://${url}` } };
  }
  const r = (key: string) => rand(`${seed}:${device}:${key}`);
  const slow = device === 'MOBILE' ? 2.4 : 1;
  const q = Math.max(0, Math.min(1, quality + (r('q') - 0.5) * 0.12));
  return {
    state: 'COMPLETE',
    deviceType: device,
    performanceScore: Math.round(Math.max(18, Math.min(100, (device === 'MOBILE' ? 30 : 48) + q * (device === 'MOBILE' ? 62 : 52)))),
    ttfb: Math.round((90 + (1 - q) * 520) * (0.8 + r('ttfb') * 0.4)),
    fcp: Math.round((700 + (1 - q) * 1600) * slow),
    lcp: Math.round((1100 + (1 - q) * 3200) * slow),
    si: Math.round((1000 + (1 - q) * 2600) * slow),
    tti: Math.round((1400 + (1 - q) * 4800) * slow),
    tbt: Math.round((20 + (1 - q) * 640) * (device === 'MOBILE' ? 3 : 1)),
    cls: Number(((1 - q) * 0.28 * (0.5 + r('cls'))).toFixed(3)),
  };
}

function completedTest(url: string, region: string, date: string, quality: number, frequency?: Frequency): Test {
  const id = newId('speed-test', 32);
  return { id, date, url, region, scheduleFrequency: frequency, mobileReport: report(id, 'MOBILE', quality, url), desktopReport: report(id, 'DESKTOP', quality, url) };
}

/** `count` tests, `stepHours` apart, newest first, getting a little better over time. */
function history(url: string, region: string, count: number, stepHours: number, from: number, frequency?: Frequency): Test[] {
  return Array.from({ length: count }, (_, i) => completedTest(url, region, isoAgo((i * stepHours + 1) * 3_600_000), from + (count - i) * 0.03, frequency));
}

function seed(zone: DemoZone): Page[] {
  switch (zone.name) {
    case 'northwind.example': {
      const pricing = history('northwind.example/pricing', 'europe-west2', 2, 30, 0.55);
      pricing[1]!.mobileReport = { state: 'FAILED', deviceType: 'MOBILE', error: { code: 'LIGHTHOUSE_TIMEOUT', detail: 'Lighthouse did not finish within 60 seconds.', finalDisplayedUrl: 'https://northwind.example/pricing' } };
      return [
        { url: 'northwind.example', region: 'us-central1', frequency: 'DAILY', tests: history('northwind.example', 'us-central1', 8, 24, 0.5, 'DAILY') },
        { url: 'northwind.example/pricing', region: 'europe-west2', frequency: null, tests: pricing },
      ];
    }
    case 'northwind-shop.example':
      return [{ url: 'northwind-shop.example/cart', region: 'asia-northeast1', frequency: 'DAILY', tests: history('northwind-shop.example/cart', 'asia-northeast1', 3, 24, 0.3, 'DAILY') }];
    case 'aurora-studio.example':
      return [{ url: 'aurora-studio.example', region: 'us-east4', frequency: null, tests: history('aurora-studio.example', 'us-east4', 4, 72, 0.62) }];
    default:
      return [];
  }
}

function speedOf(zone: DemoZone): ZoneSpeed {
  let speed = store.get(zone.id);
  if (!speed) {
    const pages = seed(zone);
    speed = { pages, used: pages.reduce((sum, page) => sum + Math.min(page.tests.length, 3), 0) };
    store.set(zone.id, speed);
  }
  for (const page of speed.pages) for (const test of page.tests) settle(test);
  return speed;
}

/** A running test completes once RUN_MS has passed. */
function settle(test: Test): void {
  if (test.mobileReport.state !== 'RUNNING') return;
  if (Date.now() - Date.parse(test.date) < RUN_MS) return;
  const quality = 0.45 + rand(test.id) * 0.4;
  test.mobileReport = report(test.id, 'MOBILE', quality, test.url);
  test.desktopReport = report(test.id, 'DESKTOP', quality, test.url);
}

function regionsFor(plan: DemoPlan): string[] {
  return plan === 'free' ? FREE_REGIONS : Object.keys(REGION_LABELS);
}

function requireRegion(zone: DemoZone, value: string | null): string {
  if (!value || !(value in REGION_LABELS)) fail(400, 1002, 'region must be one of the Observatory test regions');
  if (!regionsFor(zone.plan).includes(value!)) fail(403, 1003, `The ${value} region is not available on the ${zone.plan} plan`);
  return value!;
}

function findPage(speed: ZoneSpeed, url: string, region: string): Page | undefined {
  return speed.pages.find((page) => page.url === url && page.region === region);
}

const testResult = (test: Test) => ({ ...test, region: regionOf(test.region) });

export function registerObservatoryRoutes(): void {
  route('GET', '/zones/:zoneId/speed_api/availabilities', (req) => {
    const speed = speedOf(req.zone);
    const scheduled = speed.pages.filter((page) => page.frequency).length;
    const plans: DemoPlan[] = ['free', 'pro', 'business', 'enterprise'];
    return {
      quota: {
        plan: req.zone.plan,
        quotasPerPlan: { value: { ...TEST_QUOTA } },
        remainingTests: Math.max(0, TEST_QUOTA[req.zone.plan] - speed.used),
        remainingSchedules: Math.max(0, SCHEDULE_QUOTA[req.zone.plan] - scheduled),
        scheduleQuotasPerPlan: { value: { ...SCHEDULE_QUOTA } },
      },
      regions: Object.keys(REGION_LABELS).map(regionOf),
      regionsPerPlan: Object.fromEntries(plans.map((plan) => [plan, regionsFor(plan).map(regionOf)])),
    };
  });

  route('GET', '/zones/:zoneId/speed_api/pages', (req) => {
    if (req.zone.flaky) upstreamFailure();
    return speedOf(req.zone).pages.map((page) => ({
      url: page.url,
      region: regionOf(page.region),
      scheduleFrequency: page.frequency ?? undefined,
      tests: page.tests.slice(0, 1).map(testResult),
    }));
  });

  route('GET', '/zones/:zoneId/speed_api/pages/:url/tests', (req) => {
    const region = requireRegion(req.zone, req.query.get('region'));
    const tests = findPage(speedOf(req.zone), req.params.url!, region)?.tests ?? [];
    const perPage = Math.max(1, Math.min(50, Number(req.query.get('per_page') ?? 20)));
    const page = Math.max(1, Number(req.query.get('page') ?? 1));
    const slice = tests.slice((page - 1) * perPage, page * perPage);
    return ok(slice.map(testResult), { result_info: { page, per_page: perPage, count: slice.length, total_count: tests.length } });
  });

  route('POST', '/zones/:zoneId/speed_api/pages/:url/tests', (req) => {
    const speed = speedOf(req.zone);
    const region = requireRegion(req.zone, typeof req.body?.region === 'string' ? req.body.region : 'us-central1');
    if (speed.used >= TEST_QUOTA[req.zone.plan]) fail(429, 1004, 'Speed test quota exceeded for this zone');
    const url = req.params.url!;
    let page = findPage(speed, url, region);
    if (!page) {
      page = { url, region, frequency: null, tests: [] };
      speed.pages.push(page);
    }
    const test: Test = {
      id: newId('speed-test', 32), date: nowIso(), url, region, scheduleFrequency: page.frequency ?? undefined,
      mobileReport: { state: 'RUNNING', deviceType: 'MOBILE' }, desktopReport: { state: 'RUNNING', deviceType: 'DESKTOP' },
    };
    page.tests.unshift(test);
    speed.used += 1;
    return testResult(test);
  });

  route('DELETE', '/zones/:zoneId/speed_api/pages/:url/tests', (req) => {
    const speed = speedOf(req.zone);
    const region = requireRegion(req.zone, req.query.get('region'));
    const page = findPage(speed, req.params.url!, region);
    const count = page?.tests.length ?? 0;
    if (page) {
      page.tests = [];
      if (!page.frequency) speed.pages.splice(speed.pages.indexOf(page), 1);
    }
    return { count };
  });

  route('GET', '/zones/:zoneId/speed_api/pages/:url/tests/:testId', (req) => {
    for (const page of speedOf(req.zone).pages) {
      const test = page.tests.find((item) => item.id === req.params.testId && page.url === req.params.url);
      if (test) return testResult(test);
    }
    notFound('Speed test');
  });

  route('GET', '/zones/:zoneId/speed_api/schedule/:url', (req) => {
    const region = requireRegion(req.zone, req.query.get('region'));
    const page = findPage(speedOf(req.zone), req.params.url!, region);
    if (!page?.frequency) notFound('Schedule');
    return { url: page!.url, region: page!.region, frequency: page!.frequency };
  });

  route('POST', '/zones/:zoneId/speed_api/schedule/:url', (req) => {
    const speed = speedOf(req.zone);
    const region = requireRegion(req.zone, req.query.get('region') ?? 'us-central1');
    const url = req.params.url!;
    let page = findPage(speed, url, region);
    if (page?.frequency) fail(409, 1005, 'This page is already scheduled in this region');
    if (speed.pages.filter((item) => item.frequency).length >= SCHEDULE_QUOTA[req.zone.plan]) fail(429, 1006, 'Schedule quota exceeded for this zone');
    if (!page) {
      page = { url, region, frequency: null, tests: [] };
      speed.pages.push(page);
    }
    page.frequency = frequencyFor(req.zone.plan);
    const test: Test = {
      id: newId('speed-test', 32), date: nowIso(), url, region, scheduleFrequency: page.frequency,
      mobileReport: { state: 'RUNNING', deviceType: 'MOBILE' }, desktopReport: { state: 'RUNNING', deviceType: 'DESKTOP' },
    };
    page.tests.unshift(test);
    return { schedule: { url, region, frequency: page.frequency }, test: testResult(test) };
  });

  route('DELETE', '/zones/:zoneId/speed_api/schedule/:url', (req) => {
    const speed = speedOf(req.zone);
    const region = requireRegion(req.zone, req.query.get('region'));
    const page = findPage(speed, req.params.url!, region);
    if (!page?.frequency) notFound('Schedule');
    page!.frequency = null;
    if (!page!.tests.length) speed.pages.splice(speed.pages.indexOf(page!), 1);
    return { count: 1 };
  });
}
