import type { VerifyContext } from './verify-lib';

const enc = encodeURIComponent;
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

/**
 * Storage area: Workers KV (namespaces, keys, values), D1 (databases, tables, schema, rows,
 * console, time travel) and R2 (buckets, objects, domains, CORS, lifecycle, lock rules, event
 * notifications) and Queues (queues, consumers, messages, purges). Writes run on throwaway resources that are
 * deleted again.
 */
export async function verifyStorage(ctx: VerifyContext): Promise<void> {
  const expected: Record<string, [kv: number, d1: number, r2: number]> = {
    'Northwind Trading': [3, 2, 3],
    'Kite Labs': [0, 0, 0],
  };
  let totalKeys = 0;

  // ---- Reads: every account, every namespace / database / bucket --------------------------------
  for (const account of ctx.accounts) {
    const base = `/api/accounts/${account.cfAccountId}`;
    const want = expected[account.name];

    // Workers KV
    const namespaces: any[] = (await ctx.get(`${base}/kv`))?.namespaces ?? [];
    if (want) ctx.check(namespaces.length === want[0], `${account.name}: KV namespace count`, `got ${namespaces.length}`);
    else ctx.check(namespaces.length > 0, `${account.name}: has KV namespaces`);
    for (const namespace of namespaces) {
      const one = `${base}/kv/${namespace.id}`;
      const keys: any[] = [];
      let cursor: string | null = null;
      // Small pages on purpose: the cursor has to work.
      for (let pageNo = 0; pageNo < 20; pageNo++) {
        const listed: any = await ctx.get(`${one}/keys?limit=10${cursor ? `&cursor=${enc(cursor)}` : ''}`);
        keys.push(...(listed?.keys ?? []));
        cursor = listed?.cursor ?? null;
        if (!cursor) break;
      }
      ctx.check(keys.length > 0 && new Set(keys.map((k) => k.name)).size === keys.length, `${namespace.title}: keys page without repeats`, `got ${keys.length}`);
      totalKeys += keys.length;
      const prefix = String(keys[0]?.name ?? '').split(/[:/]/)[0];
      if (prefix) await ctx.get(`${one}/keys?limit=100&prefix=${enc(prefix)}`);
      for (const key of keys) await ctx.get(`${one}/values/${enc(key.name)}`);
      if (keys[0]) await ctx.get(`${one}/raw/${enc(keys[0].name)}`);
    }

    // D1
    const databases: any[] = (await ctx.get(`${base}/d1`))?.databases ?? [];
    if (want) ctx.check(databases.length === want[1], `${account.name}: D1 database count`, `got ${databases.length}`);
    else ctx.check(databases.length > 0, `${account.name}: has D1 databases`);
    for (const database of databases) {
      const one = `${base}/d1/${database.uuid}`;
      await ctx.get(one);
      const tables: any[] = (await ctx.get(`${one}/tables`))?.tables ?? [];
      ctx.check(tables.length >= 3, `${database.name}: has tables`, `got ${tables.length}`);
      const counts = await ctx.get(`${one}/row-counts`);
      ctx.check(counts && JSON.stringify(counts).length > 20, `${database.name}: row counts`, JSON.stringify(counts).slice(0, 160));
      await ctx.get(`${one}/bookmark`);
      await ctx.get(`${one}/bookmark?timestamp=${enc(new Date(Date.now() - 3_600_000).toISOString())}`);
      for (const table of tables) {
        await ctx.get(`${one}/tables/${enc(table.name)}/schema`);
        const rows = await ctx.get(`${one}/tables/${enc(table.name)}/rows?limit=25&offset=0`);
        ctx.check(Array.isArray(rows?.rows) && Array.isArray(rows?.columns), `${database.name}.${table.name}: rows and columns`, JSON.stringify(rows).slice(0, 160));
      }
      if (tables[0]) await ctx.get(`${one}/tables/${enc(tables[0].name)}/rows?limit=5&offset=5&direction=desc`);
      const sample = await ctx.send('POST', `${one}/query`, { sql: 'SELECT name, type FROM sqlite_master WHERE type IN (?, ?) ORDER BY name', params: ['table', 'view'] });
      ctx.check((sample?.rows ?? sample?.results ?? []).length > 0, `${database.name}: console query returns rows`, JSON.stringify(sample).slice(0, 160));
    }

    // R2
    const buckets: any[] = (await ctx.get(`${base}/r2?perPage=100`))?.buckets ?? [];
    await ctx.get(`${base}/r2-queues`);
    await ctx.get(`${base}/r2?perPage=2&nameContains=${enc(String(buckets[0]?.name ?? 'none').slice(0, 6))}`);
    if (want) ctx.check(buckets.length === want[2], `${account.name}: R2 bucket count`, `got ${buckets.length}`);
    else ctx.check(buckets.length > 0, `${account.name}: has R2 buckets`);
    for (const bucket of buckets) {
      const one = `${base}/r2/${bucket.name}`;
      await ctx.get(one);
      const top = await ctx.get(`${one}/objects?delimiter=${enc('/')}&perPage=100`);
      const folders: string[] = top?.prefixes ?? top?.folders ?? top?.delimitedPrefixes ?? [];
      ctx.check((top?.objects ?? []).length + folders.length > 0, `${bucket.name}: lists objects or folders`, JSON.stringify(top).slice(0, 200));
      const flat = await ctx.get(`${one}/objects?perPage=5`);
      if (flat?.cursor) await ctx.get(`${one}/objects?perPage=5&cursor=${enc(flat.cursor)}`);
      if (folders[0]) await ctx.get(`${one}/objects?delimiter=${enc('/')}&prefix=${enc(folders[0])}&perPage=100`);
      const small = (flat?.objects ?? []).find((o: any) => Number(o.size) < 200_000);
      if (small) {
        const download = await ctx.request('GET', `${one}/raw/${enc(small.key)}`);
        ctx.check(download.status === 200, `${bucket.name}: download ${small.key}`, `status ${download.status}`);
      }
      for (const part of ['managed-domain', 'domains', 'cors', 'lifecycle', 'lock', 'notifications']) await ctx.get(`${one}/${part}`);
    }
  }
  ctx.check(totalKeys >= 30, 'the KV fixtures hold at least 30 keys', `got ${totalKeys}`);

  const northwind = ctx.account('Northwind Trading');
  const labs = ctx.zone('northwind-labs.example');
  const base = `/api/accounts/${northwind.cfAccountId}`;

  // Leftovers of an interrupted earlier run would make the creates below fail.
  for (const stale of ((await ctx.get(`${base}/kv`))?.namespaces ?? []).filter((n: any) => /^verify-namespace/.test(n.title))) {
    await ctx.request('DELETE', `${base}/kv/${stale.id}`);
  }
  for (const stale of ((await ctx.get(`${base}/d1`))?.databases ?? []).filter((d: any) => d.name === 'verify-db')) {
    await ctx.request('DELETE', `${base}/d1/${stale.uuid}`);
  }

  // ---- Writes: Workers KV ---------------------------------------------------------------------------------
  const namespace = await ctx.send('POST', `${base}/kv`, { title: 'verify-namespace' }, { expect: [200, 201] });
  const namespaceId: string | undefined = namespace?.namespace?.id;
  ctx.check(namespaceId, 'KV namespace create returns an id', JSON.stringify(namespace).slice(0, 200));
  if (namespaceId) {
    const one = `${base}/kv/${namespaceId}`;
    const key = 'verify/key one?x=1';
    await ctx.send('PUT', `${one}/values/${enc(key)}`, { value: '{"hello":"world"}', expirationTtl: 3600, metadata: { owner: 'verify', revision: 2 } });
    await ctx.send('PUT', `${one}/values/${enc('plain')}`, { value: 'just text' });
    await ctx.send('PUT', `${one}/values/${enc('doomed')}`, { value: 'x' });
    const value = await ctx.get(`${one}/values/${enc(key)}`);
    ctx.check(JSON.stringify(value).includes('hello'), 'a written KV value reads back', JSON.stringify(value).slice(0, 200));
    const listed: any[] = (await ctx.get(`${one}/keys?limit=100`))?.keys ?? [];
    const entry = listed.find((k) => k.name === key);
    ctx.check(listed.length === 3 && entry?.expiration && entry?.metadata?.owner === 'verify', 'the key list shows expiry and metadata', JSON.stringify(listed).slice(0, 240));
    const rawValue = await ctx.request('GET', `${one}/raw/${enc('plain')}`);
    ctx.check(rawValue.status === 200 && rawValue.body === 'just text', 'raw KV download', `status ${rawValue.status}`);
    await ctx.send('DELETE', `${one}/values/${enc('doomed')}`);
    const bulk = await ctx.send('POST', `${one}/bulk-delete`, { keys: [key, 'plain'] });
    ctx.check(((await ctx.get(`${one}/keys?limit=100`))?.keys ?? []).length === 0, 'bulk delete empties the namespace', JSON.stringify(bulk).slice(0, 160));
    await ctx.send('PUT', one, { title: 'verify-namespace-renamed' });
    await ctx.send('DELETE', one);
  }
  // Representative write on a seeded namespace: put and delete.
  const flags = ((await ctx.get(`${base}/kv`))?.namespaces ?? []).find((n: any) => /flag/i.test(n.title));
  if (flags) {
    await ctx.send('PUT', `${base}/kv/${flags.id}/values/${enc('verify:probe')}`, { value: 'on' });
    await ctx.send('DELETE', `${base}/kv/${flags.id}/values/${enc('verify:probe')}`);
  }

  // ---- Writes: D1 --------------------------------------------------------------------------------------------
  const database = await ctx.send('POST', `${base}/d1`, { name: 'verify-db' }, { expect: [200, 201] });
  const databaseId: string | undefined = database?.database?.uuid;
  ctx.check(databaseId, 'D1 create returns a uuid', JSON.stringify(database).slice(0, 200));
  if (databaseId) {
    const one = `${base}/d1/${databaseId}`;
    const before = await ctx.get(`${one}/bookmark`);
    await ctx.send('POST', `${one}/execute`, {
      allowWrite: true,
      sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);\nINSERT INTO notes (title, body) VALUES ('first', 'semi;colon in a string'), ('second', NULL);\nCREATE INDEX idx_notes_title ON notes (title);",
    });
    await ctx.send('POST', `${one}/execute`, { allowWrite: true, sql: 'UPDATE notes SET body = ? WHERE id = ?', params: ['edited', 2] });
    const selected = await ctx.send('POST', `${one}/query`, { sql: 'SELECT id, title, body FROM notes WHERE id >= ? ORDER BY id', params: [1] });
    const selectedRows: any[] = selected?.rows ?? selected?.results ?? [];
    ctx.check(selectedRows.length === 2, 'inserted rows are selected', JSON.stringify(selected).slice(0, 240));
    const rows = await ctx.get(`${one}/tables/notes/rows?limit=10&orderBy=title&direction=desc`);
    ctx.check((rows?.rows ?? []).length === 2, 'the table browser shows the rows', JSON.stringify(rows).slice(0, 200));
    await ctx.get(`${one}/tables/notes/schema`);
    await ctx.get(`${one}/row-counts`);
    // The read-only console must refuse writes; a syntax error is an upstream error, not a crash.
    const refused = await ctx.request('POST', `${one}/query`, { sql: 'DELETE FROM notes' });
    ctx.check(refused.status >= 400 && refused.status < 500, 'the read-only console refuses a write', `status ${refused.status}`);
    const broken = await ctx.request('POST', `${one}/execute`, { allowWrite: true, sql: 'SELEC nonsense FROM' });
    ctx.check(broken.status >= 400 && broken.status !== 500, 'a SQL syntax error is reported cleanly', `status ${broken.status}`);
    await ctx.send('PATCH', one, { readReplicationMode: 'auto' });
    if (before?.bookmark) {
      await ctx.send('POST', `${one}/restore`, { bookmark: before.bookmark });
      const tables = (await ctx.get(`${one}/tables`))?.tables ?? [];
      ctx.check(!tables.some((t: any) => t.name === 'notes'), 'time travel restores the earlier state', JSON.stringify(tables).slice(0, 160));
    }
    await ctx.send('DELETE', one);
  }

  // ---- Writes: R2 ----------------------------------------------------------------------------------------------
  const bucket = `${base}/r2/verify-bucket`;
  const cleanup = await ctx.request('GET', `${bucket}/objects?perPage=100`);
  if (cleanup.status === 200) {
    await ctx.request('PUT', `${bucket}/lock`, { rules: [] });
    const stale = (cleanup.body?.objects ?? []).map((o: any) => o.key);
    if (stale.length) await ctx.request('POST', `${bucket}/delete-objects`, { keys: stale });
    await ctx.request('DELETE', bucket);
  }
  await ctx.send('POST', `${base}/r2`, { name: 'verify-bucket', locationHint: 'weur' }, { expect: [200, 201] });
  await ctx.send('PUT', `${bucket}/objects/${enc('folder/hello world.txt')}`, { contentBase64: base64('hello from verify\n'), contentType: 'text/plain' });
  await ctx.send('PUT', `${bucket}/objects/${enc('folder/data.json')}`, { contentBase64: base64('{"ok":true}'), contentType: 'application/json' });
  await ctx.send('PUT', `${bucket}/objects/${enc('root.bin')}`, { contentBase64: Buffer.from([0, 1, 2, 3, 254, 255]).toString('base64') });
  const listed = await ctx.get(`${bucket}/objects?delimiter=${enc('/')}&perPage=100`);
  ctx.check((listed?.objects ?? []).length === 1, 'the delimiter folds folders at the bucket root', JSON.stringify(listed).slice(0, 240));
  const inFolder = await ctx.get(`${bucket}/objects?delimiter=${enc('/')}&prefix=${enc('folder/')}&perPage=100`);
  ctx.check((inFolder?.objects ?? []).length === 2, 'a folder lists its objects', JSON.stringify(inFolder).slice(0, 240));
  const download = await ctx.request('GET', `${bucket}/raw/${enc('folder/hello world.txt')}`);
  ctx.check(download.status === 200 && download.body === 'hello from verify\n', 'an uploaded object downloads unchanged', `status ${download.status} ${JSON.stringify(download.body).slice(0, 80)}`);

  await ctx.send('PUT', `${bucket}/cors`, {
    rules: [{ allowed: { origins: ['https://northwind.example'], methods: ['GET', 'HEAD'], headers: ['content-type'] }, exposeHeaders: ['etag'], maxAgeSeconds: 600 }],
  });
  ctx.check(((await ctx.get(`${bucket}/cors`))?.rules ?? []).length === 1, 'the CORS policy is stored');
  await ctx.send('PUT', `${bucket}/cors`, { rules: [] });
  await ctx.send('PUT', `${bucket}/lifecycle`, {
    rules: [
      { id: 'expire-tmp', enabled: true, conditions: { prefix: 'tmp/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } } },
      { id: 'abort-uploads', enabled: true, conditions: { prefix: '' }, abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604800 } } },
    ],
  });
  ctx.check(((await ctx.get(`${bucket}/lifecycle`))?.rules ?? []).length === 2, 'lifecycle rules are stored');

  // A lock rule makes deletes fail without failing the request.
  await ctx.send('PUT', `${bucket}/lock`, { rules: [{ id: 'hold-folder', enabled: true, prefix: 'folder/', condition: { type: 'Age', maxAgeSeconds: 86400 } }] });
  const blocked = await ctx.send('POST', `${bucket}/delete-objects`, { keys: ['folder/data.json', 'root.bin'] });
  ctx.check(blocked?.deleted === 1 && blocked?.failed === 1, 'a locked object survives a bulk delete', JSON.stringify(blocked).slice(0, 240));
  const single = await ctx.request('DELETE', `${bucket}/objects/${enc('folder/data.json')}`);
  ctx.check(single.status >= 400 && single.status !== 500, 'deleting a locked object is refused', `status ${single.status}`);
  await ctx.send('PUT', `${bucket}/lock`, { rules: [] });
  await ctx.send('DELETE', `${bucket}/objects/${enc('folder/data.json')}`);

  const managed = await ctx.send('PUT', `${bucket}/managed-domain`, { enabled: true });
  ctx.check(JSON.stringify(managed).includes('.r2.dev'), 'the managed domain is reported', JSON.stringify(managed).slice(0, 200));
  await ctx.send('PUT', `${bucket}/managed-domain`, { enabled: false });
  const domainName = 'verify-bucket.northwind-labs.example';
  await ctx.send('POST', `${bucket}/domains`, { domain: domainName, zoneId: labs.cfZoneId, enabled: true, minTls: '1.2' }, { expect: [200, 201] });
  await ctx.send('PUT', `${bucket}/domains/${domainName}`, { minTls: '1.3' });
  ctx.check(((await ctx.get(`${bucket}/domains`))?.domains ?? []).length === 1, 'the custom domain is listed');
  await ctx.send('DELETE', `${bucket}/domains/${domainName}`);

  const queue = ((await ctx.get(`${base}/r2-queues`))?.queues ?? [])[0];
  if (queue) {
    await ctx.send('PUT', `${bucket}/notifications/${queue.id}`, { actions: ['PutObject', 'DeleteObject'], prefix: 'folder/', description: 'verify rule' });
    ctx.check(((await ctx.get(`${bucket}/notifications`))?.queues ?? []).length === 1, 'the event notification is stored');
    await ctx.send('POST', `${bucket}/notifications/${queue.id}/delete`, {});
  }
  ctx.check(queue, 'the account lists queues for event notifications');
  await ctx.send('PATCH', bucket, { storageClass: 'InfrequentAccess' });

  const notEmpty = await ctx.request('DELETE', bucket);
  ctx.check(notEmpty.status >= 400 && notEmpty.status !== 500, 'a bucket with objects cannot be deleted', `status ${notEmpty.status}`);
  await ctx.send('POST', `${bucket}/delete-objects`, { keys: ['folder/hello world.txt', 'root.bin'] });
  await ctx.send('DELETE', bucket);

  // The seeded backups bucket holds objects under a lock rule: a delete there reports failures.
  const backups = `${base}/r2/northwind-backups`;
  const rules: any[] = (await ctx.get(`${backups}/lock`))?.rules ?? [];
  const indefinite = rules.find((r) => r.enabled && r.condition?.type === 'Indefinite');
  ctx.check(indefinite, 'the backups bucket has an indefinite lock rule', JSON.stringify(rules).slice(0, 200));
  if (indefinite) {
    const held = ((await ctx.get(`${backups}/objects?prefix=${enc(indefinite.prefix ?? '')}&perPage=5`))?.objects ?? [])[0];
    if (held) {
      const kept = await ctx.send('POST', `${backups}/delete-objects`, { keys: [held.key] });
      ctx.check(kept?.deleted === 0 && kept?.failed === 1, 'a legally held backup cannot be deleted', JSON.stringify(kept).slice(0, 240));
    }
    ctx.check(held, 'the indefinite lock rule covers at least one object');
  }

  // ---- Queues: every account lists its queues with backlog; Northwind walks a throwaway queue's whole life ----------
  const expectedQueues: Record<string, number> = { 'Northwind Trading': 3, 'Aurora Studio': 1, 'Kite Labs': 0 };
  for (const account of ctx.accounts) {
    const queues: any[] = (await ctx.get(`/api/accounts/${account.cfAccountId}/queues`))?.queues ?? [];
    if (account.name in expectedQueues) ctx.check(queues.length === expectedQueues[account.name], `${account.name}: queue count`, `got ${queues.length}`);
    for (const queue of queues) {
      ctx.check(queue.metrics && typeof queue.metrics.backlogCount === 'number', `${queue.name}: backlog is reported`, JSON.stringify(queue.metrics));
      await ctx.get(`/api/accounts/${account.cfAccountId}/queues/${queue.id}`);
      await ctx.get(`/api/accounts/${account.cfAccountId}/queues/${queue.id}/purge`);
    }
    if (account.name === 'Kite Labs') {
      await ctx.send('POST', `/api/accounts/${account.cfAccountId}/queues`, { name: 'verify-kite', messageRetentionPeriod: 345_600 }, { expect: 502 });
    }
  }
  const queuesBase = `${base}/queues`;
  const orders = (((await ctx.get(queuesBase))?.queues ?? []) as any[]).find((queue) => queue.name === 'order-events');
  if (orders) {
    const peeked = await ctx.send('POST', `${queuesBase}/${orders.id}/messages/peek`, { batchSize: 3 });
    const after = await ctx.get(`${queuesBase}/${orders.id}`);
    ctx.check(peeked?.messages?.length === 3 && after?.queue?.metrics?.backlogCount === orders.metrics?.backlogCount, 'a queue preview leases nothing', JSON.stringify(after?.queue?.metrics));
  }
  ctx.check(orders?.consumers?.[0]?.scriptName === 'order-webhooks', 'order-events is consumed by order-webhooks', JSON.stringify(orders?.consumers));
  await ctx.send('POST', queuesBase, { name: 'Not A Queue' }, { expect: 400 });
  const made = await ctx.send('POST', queuesBase, { name: 'verify-queue', deliveryDelay: 0 }, { expect: 201 });
  const queueId = made?.queue?.id;
  ctx.check(queueId, 'a queue is created', JSON.stringify(made).slice(0, 160));
  if (queueId) {
    const one = `${queuesBase}/${queueId}`;
    const paused = await ctx.send('PATCH', one, { deliveryPaused: true });
    ctx.check(paused?.queue?.settings?.deliveryPaused === true, 'queue delivery is paused', JSON.stringify(paused?.queue?.settings));
    await ctx.send('PATCH', one, { deliveryPaused: false });
    const consumer = await ctx.send('POST', `${one}/consumers`, { type: 'http_pull', visibilityTimeoutMs: 30_000 }, { expect: 201 });
    await ctx.send('POST', `${one}/messages`, { contentType: 'text', body: 'verify text' }, { expect: 201 });
    await ctx.send('POST', `${one}/messages`, { contentType: 'json', body: '{"verify":true}' }, { expect: 201 });
    await ctx.send('POST', `${one}/messages`, { contentType: 'json', body: '{"verify":' }, { expect: 400 });
    const pulled = await ctx.send('POST', `${one}/messages/pull`, { batchSize: 1, visibilityTimeoutMs: 5_000 });
    const lease = pulled?.messages?.[0]?.leaseId;
    ctx.check(lease, 'a pulled message carries a lease', JSON.stringify(pulled).slice(0, 160));
    if (lease) {
      const acked = await ctx.send('POST', `${one}/messages/ack`, { acks: [lease] });
      ctx.check(acked?.acked === 1, 'a pulled message is acknowledged', JSON.stringify(acked));
    }
    const left = await ctx.send('POST', `${one}/messages/peek`, {});
    ctx.check(left?.messages?.length === 1, 'one message is left after the acknowledgement', JSON.stringify(left).slice(0, 160));
    if (left?.messages?.[0]?.ref) await ctx.send('POST', `${one}/messages/remove`, { refs: [left.messages[0].ref] });
    await ctx.send('POST', `${one}/messages`, { contentType: 'text', body: 'purge me' }, { expect: 201 });
    await ctx.send('POST', `${one}/purge`, {}, { expect: 400 });
    const purged = await ctx.send('POST', `${one}/purge`, { deleteMessagesPermanently: true });
    ctx.check(purged?.status?.completed === true, 'a purge completes', JSON.stringify(purged));
    ctx.check((await ctx.get(one))?.queue?.metrics?.backlogCount === 0, 'a purged queue is empty');
    if (consumer?.consumer?.id) await ctx.send('DELETE', `${one}/consumers/${consumer.consumer.id}`, undefined, { expect: 204 });
    await ctx.send('DELETE', one, undefined, { expect: 204 });
  }
}
