import { describe, expect, test } from 'bun:test';
import { MutationObserver, QueryClient, type QueryKey } from '@tanstack/react-query';
import { createCacheOverlay } from './cache-overlay';

type Rule = { id: string; enabled: boolean };
type Rules = { rules: Rule[] };
type Toggle = { id: string; enabled: boolean };

const key = ['zone', 'z1', 'rules'];
const setEnabled = (data: Rules, { id, enabled }: Toggle): Rules => ({ ...data, rules: data.rules.map((rule) => rule.id === id ? { ...rule, enabled } : rule) });
const without = (id: string) => (data: Rules): Rules => ({ ...data, rules: data.rules.filter((rule) => rule.id !== id) });
const rules = (...entries: Array<[string, boolean]>): Rules => ({ rules: entries.map(([id, enabled]) => ({ id, enabled })) });

function setup(initial?: Rules) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  if (initial) client.setQueryData(key, initial);
  return { client, overlay: createCacheOverlay(client) };
}

const shown = (client: QueryClient) => Object.fromEntries(client.getQueryData<Rules>(key)!.rules.map((rule) => [rule.id, rule.enabled]));
const ids = (data: Rules | undefined) => data?.rules.map((rule) => rule.id);
const invalidated = (client: QueryClient, queryKey: QueryKey) => client.getQueryState(queryKey)?.isInvalidated ?? false;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

/** A toggle mutation wired the way `optimistic()` wires it; each call answers with the given promise. */
function toggler(client: QueryClient, overlay: ReturnType<typeof createCacheOverlay>, refresh: QueryKey[] = []) {
  const callbacks = overlay.optimistic(key, setEnabled, refresh);
  return (variables: Toggle, answer: Promise<unknown>) => new MutationObserver(client, {
    mutationFn: () => answer,
    onMutate: callbacks.onMutate,
    onSettled: (_data, error, _variables, context) => callbacks.onSettled(error, context),
  }).mutate(variables).catch(() => undefined);
}

describe('optimistic changes', () => {
  test('show at once and stay after the request succeeds', async () => {
    const { client, overlay } = setup(rules(['a', false]));
    const answer = deferred();
    const done = toggler(client, overlay)({ id: 'a', enabled: true }, answer.promise);
    await tick();
    expect(shown(client)).toEqual({ a: true });
    answer.resolve({});
    await done;
    expect(shown(client)).toEqual({ a: true });
    expect(overlay.pending(key)).toBe(0);
    expect(invalidated(client, key)).toBe(true);
  });

  test('a failed change takes back only itself', async () => {
    const { client, overlay } = setup(rules(['a', false], ['b', false]));
    const run = toggler(client, overlay);
    const a = deferred();
    const b = deferred();
    const doneA = run({ id: 'a', enabled: true }, a.promise);
    const doneB = run({ id: 'b', enabled: true }, b.promise);
    await tick();
    expect(shown(client)).toEqual({ a: true, b: true });

    a.reject(new Error('refused'));
    await doneA;
    expect(shown(client)).toEqual({ a: false, b: true });

    b.resolve({});
    await doneB;
    expect(shown(client)).toEqual({ a: false, b: true });
  });

  test('a refetch lands under the changes still in flight', async () => {
    const { client, overlay } = setup(rules(['a', false], ['b', false]));
    const answer = deferred();
    const done = toggler(client, overlay)({ id: 'a', enabled: true }, answer.promise);
    await tick();
    await client.fetchQuery({ queryKey: key, queryFn: () => rules(['a', false], ['b', true], ['c', true]), staleTime: 0 });
    expect(shown(client)).toEqual({ a: true, b: true, c: true });
    expect(overlay.server<Rules>(key)).toEqual(rules(['a', false], ['b', true], ['c', true]));
    answer.resolve({});
    await done;
  });

  test('refetching waits for the last concurrent change and covers every change', async () => {
    const { client, overlay } = setup(rules(['a', false], ['b', false]));
    client.setQueryData(['snapshots'], []);
    client.setQueryData(['audit'], []);
    const a = deferred();
    const b = deferred();
    const doneA = toggler(client, overlay, [['snapshots']])({ id: 'a', enabled: true }, a.promise);
    const doneB = toggler(client, overlay, [['audit']])({ id: 'b', enabled: true }, b.promise);
    await tick();

    a.resolve({});
    await doneA;
    expect(invalidated(client, key)).toBe(false);
    expect(invalidated(client, ['snapshots'])).toBe(false);

    b.reject(new Error('refused'));
    await doneB;
    expect(invalidated(client, key)).toBe(true);
    expect(invalidated(client, ['snapshots'])).toBe(true);
    expect(invalidated(client, ['audit'])).toBe(true);
  });

  test('a server answer written while a neighbour is in flight keeps the neighbour', async () => {
    const { client, overlay } = setup(rules(['a', false], ['b', false]));
    const run = toggler(client, overlay);
    const a = deferred();
    const b = deferred();
    const doneA = run({ id: 'a', enabled: true }, a.promise);
    const doneB = run({ id: 'b', enabled: true }, b.promise);
    await tick();
    // What a panel's onSuccess does with the server's answer to the first request.
    client.setQueryData<Rules>(key, () => rules(['a', true], ['b', false]));
    expect(shown(client)).toEqual({ a: true, b: true });
    a.resolve({});
    b.resolve({});
    await Promise.all([doneA, doneB]);
  });
});

describe('layers', () => {
  test('a hidden item stays hidden through refetches and comes back at once when dropped', async () => {
    const { client, overlay } = setup(rules(['a', true], ['b', true]));
    const layer = overlay.layer(key, without('a'));
    expect(ids(client.getQueryData(key))).toEqual(['b']);
    expect(ids(overlay.server(key))).toEqual(['a', 'b']);

    await client.fetchQuery({ queryKey: key, queryFn: () => rules(['a', true], ['b', true], ['c', true]), staleTime: 0 });
    expect(ids(client.getQueryData(key))).toEqual(['b', 'c']);

    layer.drop();
    expect(ids(client.getQueryData(key))).toEqual(['a', 'b', 'c']);
    expect(overlay.pending(key)).toBe(0);
  });

  test('a committed layer stays in the server copy', () => {
    const { client, overlay } = setup(rules(['a', true], ['b', true]));
    const first = overlay.layer(key, without('a'));
    const second = overlay.layer(key, without('b'));
    first.commit();
    expect(ids(client.getQueryData(key))).toEqual([]);
    expect(ids(overlay.server(key))).toEqual(['b']);
    second.drop();
    expect(ids(client.getQueryData(key))).toEqual(['b']);
    first.drop();
    expect(ids(client.getQueryData(key))).toEqual(['b']);
  });

  test('a layer drawn before the data arrives applies when it lands', async () => {
    const { client, overlay } = setup();
    overlay.layer(key, without('a'));
    expect(client.getQueryData(key)).toBeUndefined();
    await client.fetchQuery({ queryKey: key, queryFn: () => rules(['a', true], ['b', true]) });
    expect(ids(client.getQueryData(key))).toEqual(['b']);
  });
});
