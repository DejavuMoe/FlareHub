import { SPEED_REGIONS, pageInZone, type IssueKey, type SpeedRegion } from '@flarehub/shared';
import { cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { auditedWrite } from './dev-platform';
import type { Actor, ZoneContext } from './zone-context';
import { zonePath } from './zone-resources';

/**
 * Observatory speed tests (`/zones/{zone_id}/speed_api`): Lighthouse runs of a page, on demand or on a schedule,
 * each from one test region. Tests and schedules belong to a page and region together.
 */

export const SPEED_PATH = '/speed_api';

export type ReportState = 'RUNNING' | 'COMPLETE' | 'FAILED';

export interface SpeedReport {
  state: ReportState;
  performanceScore: number | null;
  fcp: number | null;
  lcp: number | null;
  cls: number | null;
  tbt: number | null;
  si: number | null;
  tti: number | null;
  ttfb: number | null;
  error: { code: string; detail: string | null } | null;
}

export interface SpeedTest {
  id: string;
  date: string | null;
  url: string;
  region: { value: string; label: string };
  frequency: 'DAILY' | 'WEEKLY' | null;
  mobile: SpeedReport | null;
  desktop: SpeedReport | null;
}

export interface SpeedPage {
  url: string;
  region: { value: string; label: string };
  /** Set while the page is tested on a schedule. */
  frequency: 'DAILY' | 'WEEKLY' | null;
  latest: SpeedTest | null;
}

type Raw = Record<string, unknown>;
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);

function region(raw: unknown): { value: string; label: string } {
  if (typeof raw === 'string') return { value: raw, label: raw };
  const r = (raw ?? {}) as Raw;
  const value = str(r.value) ?? '';
  return { value, label: str(r.label) ?? value };
}

function frequency(raw: unknown): SpeedTest['frequency'] {
  return raw === 'DAILY' || raw === 'WEEKLY' ? raw : null;
}

export function serializeReport(raw: unknown): SpeedReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const error = r.error && typeof r.error === 'object' ? (r.error as Raw) : null;
  const state = r.state === 'RUNNING' || r.state === 'FAILED' ? r.state : 'COMPLETE';
  return {
    state: error && str(error.code) ? 'FAILED' : state,
    performanceScore: num(r.performanceScore),
    fcp: num(r.fcp),
    lcp: num(r.lcp),
    cls: num(r.cls),
    tbt: num(r.tbt),
    si: num(r.si),
    tti: num(r.tti),
    ttfb: num(r.ttfb),
    error: error && str(error.code) ? { code: str(error.code)!, detail: str(error.detail) } : null,
  };
}

export function serializeTest(raw: unknown): SpeedTest | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    date: str(r.date),
    url: str(r.url) ?? '',
    region: region(r.region),
    frequency: frequency(r.scheduleFrequency),
    mobile: serializeReport(r.mobileReport),
    desktop: serializeReport(r.desktopReport),
  };
}

export function serializePage(raw: unknown): SpeedPage | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const url = str(r.url);
  if (!url) return null;
  const tests = (Array.isArray(r.tests) ? r.tests : []).map(serializeTest).filter((test): test is SpeedTest => test !== null)
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  return { url, region: region(r.region), frequency: frequency(r.scheduleFrequency), latest: tests[0] ?? null };
}

/** Quotas and regions for the zone's plan. */
export interface SpeedAvailability {
  tests: { remaining: number | null; perPlan: number | null };
  schedules: { remaining: number | null; perPlan: number | null };
  regions: Array<{ value: string; label: string; available: boolean }>;
}

export function serializeAvailability(raw: unknown, plan: string): SpeedAvailability {
  const r = (raw ?? {}) as Raw;
  const quota = (r.quota ?? {}) as Raw;
  const perPlan = (key: string) => num(((((quota[key] ?? {}) as Raw).value ?? {}) as Raw)[plan]);
  const labels = new Map((Array.isArray(r.regions) ? r.regions : []).map((item) => region(item)).map((item) => [item.value, item.label]));
  const allowedRaw = ((r.regionsPerPlan ?? {}) as Raw)[plan];
  const allowed = Array.isArray(allowedRaw) ? new Set(allowedRaw.map((item) => region(item).value)) : null;
  const values = labels.size ? [...labels.keys()] : [...SPEED_REGIONS];
  return {
    tests: { remaining: num(quota.remainingTests), perPlan: perPlan('quotasPerPlan') },
    schedules: { remaining: num(quota.remainingSchedules), perPlan: perPlan('scheduleQuotasPerPlan') },
    regions: values.map((value) => ({ value, label: labels.get(value) ?? value, available: allowed ? allowed.has(value) : true })),
  };
}

const pagePath = (ctx: ZoneContext, url: string, suffix = '') => zonePath(ctx, `${SPEED_PATH}/pages/${encodeURIComponent(url)}${suffix}`);
const schedulePath = (ctx: ZoneContext, url: string) => zonePath(ctx, `${SPEED_PATH}/schedule/${encodeURIComponent(url)}`);

export async function readAvailability(ctx: ZoneContext): Promise<SpeedAvailability> {
  const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, `${SPEED_PATH}/availabilities`), { priority: ctx.priority });
  return serializeAvailability(res.result, ctx.plan);
}

export async function speedOverview(ctx: ZoneContext) {
  const [availability, pages] = await Promise.all([
    readAvailability(ctx),
    cfFetch<unknown[]>(ctx.auth, zonePath(ctx, `${SPEED_PATH}/pages`), { priority: ctx.priority }),
  ]);
  return {
    ...availability,
    pages: (Array.isArray(pages.result) ? pages.result : []).map(serializePage).filter((page): page is SpeedPage => page !== null),
  };
}

export async function listTests(ctx: ZoneContext, url: string, regionValue: SpeedRegion): Promise<SpeedTest[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, pagePath(ctx, url, '/tests'), {
    priority: ctx.priority,
    query: { region: regionValue, per_page: 50, page: 1 },
  });
  return (Array.isArray(res.result) ? res.result : []).map(serializeTest).filter((test): test is SpeedTest => test !== null)
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
}

function requireZonePage(ctx: ZoneContext, url: string) {
  if (!pageInZone(url, ctx.zone.name)) {
    throw fieldProblem('url', 'outsideZone', `Only pages of ${ctx.zone.name} and its subdomains can be tested here`);
  }
}

/** A 400 shaped like a schema issue, so the form shows it at the field. */
function fieldProblem(path: string, key: IssueKey, message: string) {
  return new ApiError(400, message, { issues: [{ path, code: 'custom', message, params: { key } }] });
}

const describe = (url: string, regionValue: string) => `${url} from ${regionValue}`;

export async function startTest(ctx: ZoneContext, actor: Actor, url: string, regionValue: SpeedRegion): Promise<SpeedTest> {
  requireZonePage(ctx, url);
  const availability = await readAvailability(ctx);
  if (!availability.regions.find((item) => item.value === regionValue)?.available) {
    throw fieldProblem('region', 'regionNotInPlan', 'This region is not available on the zone\'s plan');
  }
  if (availability.tests.remaining === 0) throw new ApiError(409, 'No speed tests left in the current quota', { code: 'quota' });
  return auditedWrite(
    { actor, action: 'speed.test', targetScope: `zone:${ctx.zone.cfZoneId}`, summary: `Started a speed test of ${describe(url, regionValue)}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, pagePath(ctx, url, '/tests'), { priority: ctx.priority, method: 'POST', body: { region: regionValue } });
      return serializeTest(res.result) ?? { id: '', date: new Date().toISOString(), url, region: { value: regionValue, label: regionValue }, frequency: null, mobile: null, desktop: null };
    }
  );
}

export async function deleteTests(ctx: ZoneContext, actor: Actor, url: string, regionValue: SpeedRegion): Promise<number> {
  return auditedWrite(
    { actor, action: 'speed.delete_tests', targetScope: `zone:${ctx.zone.cfZoneId}`, summary: `Deleted the speed tests of ${describe(url, regionValue)}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<{ count?: number }>(ctx.auth, pagePath(ctx, url, '/tests'), { priority: ctx.priority, method: 'DELETE', query: { region: regionValue } });
      return num(res.result?.count) ?? 0;
    }
  );
}

export async function createSchedule(ctx: ZoneContext, actor: Actor, url: string, regionValue: SpeedRegion) {
  requireZonePage(ctx, url);
  const availability = await readAvailability(ctx);
  if (availability.schedules.remaining === 0) throw new ApiError(409, 'No scheduled tests left in the current quota', { code: 'schedule_quota' });
  return auditedWrite(
    { actor, action: 'speed.schedule', targetScope: `zone:${ctx.zone.cfZoneId}`, summary: `Scheduled speed tests of ${describe(url, regionValue)}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<{ schedule?: Raw; test?: unknown }>(ctx.auth, schedulePath(ctx, url), { priority: ctx.priority, method: 'POST', query: { region: regionValue } });
      return { frequency: frequency(res.result?.schedule?.frequency), test: serializeTest(res.result?.test) };
    }
  );
}

export async function deleteSchedule(ctx: ZoneContext, actor: Actor, url: string, regionValue: SpeedRegion) {
  return auditedWrite(
    { actor, action: 'speed.unschedule', targetScope: `zone:${ctx.zone.cfZoneId}`, summary: `Stopped scheduled speed tests of ${describe(url, regionValue)}`, secret: ctx.auth.secret },
    async () => {
      await cfFetch(ctx.auth, schedulePath(ctx, url), { priority: ctx.priority, method: 'DELETE', query: { region: regionValue } });
    }
  );
}
