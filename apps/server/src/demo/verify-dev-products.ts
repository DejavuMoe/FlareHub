import type { VerifyContext } from './verify-lib';

/**
 * Hyperdrive, Vectorize and Secrets Store, part of the hub self-check: every account reads all three (Kite Labs owns
 * none), nothing write-only ever comes back, and on Northwind each product takes a create, an edit and a delete.
 */
export async function verifyDevProducts(ctx: VerifyContext): Promise<void> {
  const password = 'verify-db-password';
  const value = 'verify-secret-value';
  for (const account of ctx.accounts) {
    const hd = `/api/accounts/${account.cfAccountId}/hyperdrive`;
    const vz = `/api/accounts/${account.cfAccountId}/vectorize`;
    const ss = `/api/accounts/${account.cfAccountId}/secrets-store`;
    const configs = await ctx.get(hd);
    ctx.check(configs?.available === true && Array.isArray(configs.configs) && !/password|client_secret/i.test(JSON.stringify(configs)),
      `${account.name}: Hyperdrive configs, without passwords`, JSON.stringify(configs).slice(0, 160));
    const indexes = await ctx.get(vz);
    ctx.check(indexes?.available === true && Array.isArray(indexes.indexes), `${account.name}: Vectorize indexes`, JSON.stringify(indexes).slice(0, 160));
    const secrets = await ctx.get(ss);
    ctx.check(secrets?.available === true && Array.isArray(secrets.stores), `${account.name}: Secrets Store stores`, JSON.stringify(secrets).slice(0, 160));
    if (account.name === 'Kite Labs') {
      ctx.check(!configs.configs.length && !indexes.indexes.length && !secrets.stores.length, 'Kite Labs has no Hyperdrive, Vectorize or Secrets Store resources', '');
      continue;
    }
    if (account.name !== 'Northwind Trading') continue;

    // Hyperdrive: create (the password is not echoed), switch caching off, restart, delete.
    const orders = configs.configs.find((config: any) => config.name === 'orders-db');
    ctx.check(orders?.origin?.scheme === 'postgres' && orders.caching?.disabled === false, 'Northwind has the orders-db Hyperdrive', JSON.stringify(orders).slice(0, 160));
    const draft = { name: 'verify-db', scheme: 'postgres', database: 'verify', user: 'verify', password, kind: 'public', host: 'verify-db.northwind.example', port: 5432 };
    await ctx.send('POST', `${hd}/configs`, { ...draft, port: 0 }, { expect: 400 });
    const created = (await ctx.send('POST', `${hd}/configs`, draft, { expect: 201 }))?.config;
    ctx.check(created?.id && !JSON.stringify(created).includes(password), 'a Hyperdrive config is created without echoing its password', JSON.stringify(created).slice(0, 160));
    if (created?.id) {
      const edited = (await ctx.send('PATCH', `${hd}/configs/${created.id}`, { ...draft, password: '', cachingDisabled: true }))?.config;
      ctx.check(edited?.caching?.disabled === true, 'Hyperdrive caching is switched off', JSON.stringify(edited).slice(0, 160));
      await ctx.send('POST', `${hd}/configs/${created.id}/restart`);
      await ctx.send('DELETE', `${hd}/configs/${created.id}`, undefined, { expect: 204 });
    }

    // Vectorize: the docs-search index with its metadata indexes, a lookup by ID, and a throwaway index.
    const docs = await ctx.get(`${vz}/indexes/docs-search`);
    ctx.check(docs?.index?.dimensions === 768 && docs.index.vectorCount > 0 && docs.metadataIndexes?.length >= 2,
      'Northwind has the docs-search index with vectors and metadata indexes', JSON.stringify(docs).slice(0, 160));
    const ids = (await ctx.get(`${vz}/indexes/docs-search/vectors`))?.ids ?? [];
    const found = (await ctx.send('POST', `${vz}/indexes/docs-search/lookup`, { ids: ids.slice(0, 2) }))?.vectors ?? [];
    ctx.check(found.length === Math.min(2, ids.length) && found.every((vector: any) => vector.values?.length === 768), 'Vectorize vectors are looked up by ID', `${found.length} of ${ids.length}`);
    await ctx.send('POST', `${vz}/indexes`, { name: 'Verify Index', source: 'custom', dimensions: 8, metric: 'cosine' }, { expect: 400 });
    const index = (await ctx.send('POST', `${vz}/indexes`, { name: 'verify-index', source: 'custom', dimensions: 8, metric: 'cosine' }, { expect: 201 }))?.index;
    ctx.check(index?.dimensions === 8, 'a Vectorize index is created', JSON.stringify(index).slice(0, 160));
    if (index) {
      await ctx.send('POST', `${vz}/indexes/verify-index/metadata`, { propertyName: 'kind', indexType: 'string' }, { expect: 201 });
      await ctx.send('DELETE', `${vz}/indexes/verify-index/metadata/kind`);
      await ctx.send('DELETE', `${vz}/indexes/verify-index`, undefined, { expect: 204 });
    }

    // Secrets Store: a secret is created (its value not echoed), re-scoped, rotated and deleted.
    const store = secrets.stores[0];
    ctx.check(store?.id && secrets.quota?.limit > 0, 'Northwind has a secrets store and a secret quota', JSON.stringify(secrets).slice(0, 160));
    if (!store?.id) continue;
    const listed = await ctx.get(`${ss}/stores/${store.id}/secrets`);
    ctx.check(listed?.secrets?.length >= 3 && !JSON.stringify(listed).includes('"value"'), 'Northwind secrets are listed without values', JSON.stringify(listed).slice(0, 160));
    await ctx.send('POST', `${ss}/stores/${store.id}/secrets`, { name: 'VERIFY', value, scopes: [] }, { expect: 400 });
    const secret = (await ctx.send('POST', `${ss}/stores/${store.id}/secrets`, { name: 'VERIFY_SECRET', value, scopes: ['workers'] }, { expect: 201 }))?.secret;
    ctx.check(secret?.id && !JSON.stringify(secret).includes(value), 'a secret is created without echoing its value', JSON.stringify(secret).slice(0, 160));
    if (!secret?.id) continue;
    const scoped = (await ctx.send('PATCH', `${ss}/stores/${store.id}/secrets/${secret.id}`, { scopes: ['workers', 'ai_gateway'], comment: 'verify' }))?.secret;
    ctx.check(scoped?.scopes?.length === 2 && scoped.comment === 'verify', 'a secret is re-scoped', JSON.stringify(scoped).slice(0, 160));
    await ctx.send('POST', `${ss}/stores/${store.id}/secrets/${secret.id}/rotate`, { value: `${value}-2` });
    await ctx.send('DELETE', `${ss}/stores/${store.id}/secrets/${secret.id}`, undefined, { expect: 204 });
  }
}
