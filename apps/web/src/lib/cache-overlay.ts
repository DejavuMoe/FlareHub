/**
 * Pending changes drawn over server data.
 *
 * A query shows the server's last answer with every change that has not settled yet drawn over it: a toggle
 * whose request is in flight, a delete still inside its undo window. Each change is a layer. A refetch lands
 * under the layers, so it never makes a pending change flash back. A layer that settles is folded into the
 * server copy when the change happened and dropped when it did not, so a failed change takes back only itself,
 * never a neighbour whose request is still in flight.
 *
 * Layers are re-applied after every refetch, so they must be idempotent ("rule x is enabled", "record y is
 * gone"), never relative ("one more item").
 */
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';

export type Layer = {
  /** The change happened: keep it in the server copy until a refetch brings the server's own answer. */
  commit(): void;
  /** The change did not happen: drop it. Other pending changes stay. */
  drop(): void;
};

/** What an optimistic mutation's `onMutate` hands to its other callbacks. */
export type OptimisticContext = { layer: Layer };

type Item = { apply: (data: unknown) => unknown };
type Entry = { key: QueryKey; data: unknown; items: Item[] };

export function createCacheOverlay(client: QueryClient) {
  const entries = new Map<string, Entry>();
  /** Optimistic mutations in flight per query, and what to refetch once the last of them settles. */
  const inFlight = new Map<string, { count: number; refresh: QueryKey[] }>();
  let drawing = false;
  let watching = false;

  function draw(hash: string) {
    const entry = entries.get(hash);
    if (!entry || entry.data === undefined) return;
    const data = entry.items.reduce<unknown>((value, item) => item.apply(value), entry.data);
    drawing = true;
    try { client.setQueryData(entry.key, () => data as never); } finally { drawing = false; }
  }

  function watch() {
    if (watching) return;
    watching = true;
    // A refetch, or a server answer written into the cache, replaces the server copy; the layers go back on top.
    client.getQueryCache().subscribe((event) => {
      if (drawing || event.type !== 'updated' || event.action.type !== 'success') return;
      const entry = entries.get(event.query.queryHash);
      if (!entry) return;
      entry.data = event.query.state.data;
      draw(event.query.queryHash);
    });
  }

  /** Draws `apply` over the query's data until the returned layer is committed or dropped. */
  function layer<TData>(queryKey: QueryKey, apply: (data: TData) => TData): Layer {
    watch();
    const hash = hashKey(queryKey);
    let entry = entries.get(hash);
    if (!entry) {
      entry = { key: queryKey, data: client.getQueryData(queryKey), items: [] };
      entries.set(hash, entry);
    }
    const item: Item = { apply: apply as (data: unknown) => unknown };
    entry.items.push(item);
    draw(hash);

    const settle = (happened: boolean) => {
      const current = entries.get(hash);
      const index = current ? current.items.indexOf(item) : -1;
      if (!current || index < 0) return;
      current.items.splice(index, 1);
      if (happened && current.data !== undefined) current.data = item.apply(current.data);
      draw(hash);
      if (!current.items.length) entries.delete(hash);
    };
    return { commit: () => settle(true), drop: () => settle(false) };
  }

  /**
   * The query's data as the server last returned it, without pending layers: a delete inside its undo window
   * still lists the item. Writes that send a whole list must start from this, not from what is on screen.
   */
  function server<TData>(queryKey: QueryKey): TData | undefined {
    const entry = entries.get(hashKey(queryKey));
    return (entry ? entry.data : client.getQueryData(queryKey)) as TData | undefined;
  }

  /** Number of layers drawn over the query. */
  function pending(queryKey: QueryKey) {
    return entries.get(hashKey(queryKey))?.items.length ?? 0;
  }

  /**
   * Callbacks for an optimistic mutation. The change shows the moment it is made and is drawn as a layer while
   * its request is in flight; a failure drops only this layer. The query and `refresh` are refetched once every
   * optimistic mutation of the query has settled: refetching after each one would bring back answers in which
   * a neighbour's change has not happened yet.
   */
  function optimistic<TData, TVariables>(
    queryKey: QueryKey,
    update: (data: TData, variables: TVariables) => TData,
    refresh: QueryKey[] = [],
  ) {
    const hash = hashKey(queryKey);
    return {
      onMutate: async (variables: TVariables): Promise<OptimisticContext> => {
        const batch = inFlight.get(hash) ?? { count: 0, refresh: [] };
        batch.count += 1;
        batch.refresh.push(...refresh);
        inFlight.set(hash, batch);
        // A fetch already under way would land with an answer from before the change.
        await client.cancelQueries({ queryKey });
        return { layer: layer<TData>(queryKey, (data) => update(data, variables)) };
      },
      onSettled: (error: unknown, context: OptimisticContext | undefined) => {
        if (error) context?.layer.drop();
        else context?.layer.commit();
        const batch = inFlight.get(hash);
        if (batch && --batch.count > 0) return;
        inFlight.delete(hash);
        const keys = new Map([queryKey, ...(batch?.refresh ?? [])].map((key) => [hashKey(key), key] as const));
        for (const key of keys.values()) void client.invalidateQueries({ queryKey: key });
      },
    };
  }

  return { layer, server, pending, optimistic };
}

export type CacheOverlay = ReturnType<typeof createCacheOverlay>;
