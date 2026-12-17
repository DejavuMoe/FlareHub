import { describe, expect, test } from 'bun:test';
import { LoadBalancerSchema, type LbPool, type LoadBalancer } from '@flarehub/shared';
import { keptSettings, lbHealth, lbInput, lbPoolOrder, lbsUsingPool, move, numberOrUndefined, parseHeaders, splitList } from './lb-model';

const lb = (patch: Partial<LoadBalancer> = {}): LoadBalancer => ({
  id: 'lb1', name: 'app.example.com', description: '', enabled: true, proxied: true, ttl: 30, steeringPolicy: 'off',
  defaultPools: ['p1', 'p2'], fallbackPool: 'p3', sessionAffinity: 'none', sessionAffinityTtl: null,
  sessionAffinityAttributes: { samesite: 'Auto', secure: 'Auto', zeroDowntimeFailover: 'none', drainDuration: null, headers: [], requireAllHeaders: false },
  failoverAcrossPools: false, regionPools: {}, countryPools: {}, popPools: {}, locationStrategy: null, randomSteering: null, rules: [], poolSets: 0,
  networks: [], createdOn: null, modifiedOn: null, ...patch,
});
const pool = (id: string, state: 'healthy' | 'degraded' | 'unhealthy' | 'unknown' | null, enabled = true): LbPool => ({
  id, name: id, description: '', enabled, origins: [], monitorId: null, minimumOrigins: 1, originSteering: 'random', checkRegions: null,
  notificationEmail: '', notifyPool: 'all', notifyOrigin: 'all', createdOn: null, modifiedOn: null,
  health: state ? { state, origins: [], pops: [] } : null,
});

describe('lbHealth', () => {
  test('folds the health of the pools it uses', () => {
    expect(lbHealth(lb(), [pool('p1', 'healthy'), pool('p2', 'healthy')])).toBe('healthy');
    expect(lbHealth(lb(), [pool('p1', 'healthy'), pool('p2', 'unhealthy')])).toBe('degraded');
    expect(lbHealth(lb(), [pool('p1', 'unhealthy'), pool('p3', 'unhealthy')])).toBe('unhealthy');
  });
  test('leaves out unknown, disabled and unrelated pools', () => {
    expect(lbHealth(lb(), [pool('p1', 'unknown'), pool('p9', 'unhealthy'), pool('p2', null)])).toBe('unknown');
    expect(lbHealth(lb(), [pool('p1', 'healthy'), pool('p2', 'unhealthy', false)])).toBe('healthy');
  });
});

describe('lbPoolOrder', () => {
  test('lists the fallback last, once', () => {
    expect(lbPoolOrder(lb())).toEqual([{ id: 'p1', fallback: false }, { id: 'p2', fallback: false }, { id: 'p3', fallback: true }]);
    expect(lbPoolOrder(lb({ fallbackPool: 'p2' }))).toEqual([{ id: 'p1', fallback: false }, { id: 'p2', fallback: true }]);
  });
});

describe('lbsUsingPool', () => {
  test('counts every place a load balancer names a pool', () => {
    const lbs = [lb(), lb({ id: 'lb2', defaultPools: ['p5'], fallbackPool: 'p5', countryPools: { DE: ['p7'] } }), lb({ id: 'lb3', defaultPools: ['p5'], fallbackPool: 'p5', regionPools: { WEU: ['p8'] } })];
    expect(lbsUsingPool(lbs, 'p3').map((item) => item.id)).toEqual(['lb1']);
    expect(lbsUsingPool(lbs, 'p7').map((item) => item.id)).toEqual(['lb2']);
    expect(lbsUsingPool(lbs, 'p8').map((item) => item.id)).toEqual(['lb3']);
    expect(lbsUsingPool(lbs, 'p0')).toEqual([]);
  });
});

describe('keptSettings and lbInput', () => {
  test('names what the form leaves alone', () => {
    expect(keptSettings(lb())).toEqual([]);
    expect(keptSettings(lb({ countryPools: { DE: ['p1'] }, rules: [{ name: 'r', condition: 'true', disabled: false, priority: 0, terminates: false }] })))
      .toEqual(['countryPools', 'rules']);
  });
  test('an existing load balancer passes its own schema', () => {
    expect(LoadBalancerSchema.safeParse(lbInput(lb({ countryPools: { DE: ['p1'] } }))).success).toBe(true);
    expect(lbInput(lb()).ttl).toBeNull();
  });
});

describe('form text helpers', () => {
  test('headers', () => {
    expect(parseHeaders('Host: www.example.com\n\nX-Check:  yes \nBare')).toEqual([
      { name: 'Host', value: 'www.example.com' }, { name: 'X-Check', value: 'yes' }, { name: 'Bare', value: '' },
    ]);
  });
  test('numbers and lists', () => {
    expect(numberOrUndefined(' ')).toBeUndefined();
    expect(numberOrUndefined('42')).toBe(42);
    expect(Number.isNaN(numberOrUndefined('4x'))).toBe(true);
    expect(splitList('200, 2xx\n200 301')).toEqual(['200', '2xx', '301']);
  });
  test('move', () => {
    expect(move(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(move(['a', 'b', 'c'], 0, -1)).toEqual(['a', 'b', 'c']);
  });
});
