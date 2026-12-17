import type { VerifyContext } from './verify-lib';

const enc = encodeURIComponent;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls a D1 transfer until it leaves `running` (the server polls Cloudflare about once a second). */
async function settle(ctx: VerifyContext, path: string): Promise<any> {
  for (let i = 0; i < 60; i++) {
    const transfer = (await ctx.get(path))?.transfer;
    if (transfer?.status !== 'running') return transfer;
    await sleep(500);
  }
  return null;
}

/**
 * Bulk transfers and Git deployments (Phase 7): Pages Git source and manual deployments, KV bulk write / preview /
 * export / bulk delete, D1 export and import through Cloudflare's polling flow. Writes run on throwaway resources
 * (or put seeded settings back) so a second run finds the same state.
 */
export async function verifyTransfer(ctx: VerifyContext): Promise<void> {
  const northwind = ctx.account('Northwind Trading');
  const base = `/api/accounts/${northwind.cfAccountId}`;

  // ---- Pages: Git source, triggers, manual deployment ----------------------------------------------------------
  const docs = (await ctx.get(`${base}/pages/northwind-docs`))?.project;
  ctx.check(docs?.source?.type === 'github' && docs.source.repoName === 'docs' && Array.isArray(docs.source.previewBranchIncludes),
    'a Pages project shows its Git repository and triggers', JSON.stringify(docs?.source).slice(0, 200));
  const before = docs?.source?.prCommentsEnabled;
  const toggled = await ctx.send('PATCH', `${base}/pages/northwind-docs/source`, { prCommentsEnabled: !before });
  ctx.check(toggled?.project?.source?.prCommentsEnabled === !before, 'a Git deployment trigger is changed', JSON.stringify(toggled?.project?.source).slice(0, 200));
  await ctx.send('PATCH', `${base}/pages/northwind-docs/source`, { prCommentsEnabled: before !== false });
  await ctx.send('PATCH', `${base}/pages/launch-countdown/source`, { prCommentsEnabled: true }, { expect: 409 });
  const deployed = await ctx.send('POST', `${base}/pages/northwind-docs/deployments`, {}, { expect: 201 });
  ctx.check(deployed?.environment === 'production' && deployed?.deployment?.trigger?.branch === 'main', 'a production deployment starts from the latest commit', JSON.stringify(deployed).slice(0, 200));
  const preview = await ctx.send('POST', `${base}/pages/northwind-docs/deployments`, { branch: 'feat/api-reference-v2' }, { expect: 201 });
  ctx.check(preview?.environment === 'preview', 'a branch deploys as a preview', JSON.stringify(preview).slice(0, 160));
  await ctx.send('POST', `${base}/pages/launch-countdown/deployments`, {}, { expect: 502 });

  // ---- KV: preview, bulk write, export, bulk delete -------------------------------------------------------------
  const created = await ctx.send('POST', `${base}/kv`, { title: 'verify-bulk' }, { expect: [200, 201] });
  const nsId: string | undefined = created?.namespace?.id;
  ctx.check(nsId, 'a scratch KV namespace for the bulk checks', JSON.stringify(created).slice(0, 160));
  if (nsId) {
    const one = `${base}/kv/${nsId}`;
    await ctx.send('PUT', `${one}/values/${enc('cfg:a')}`, { value: 'old' });
    const preview = await ctx.send('POST', `${one}/bulk/preview`, { keys: ['cfg:a', 'cfg:b', 'cfg:c'] });
    ctx.check(preview?.existing === 1 && preview?.fresh === 2, 'the bulk preview tells new keys from overwritten ones', JSON.stringify(preview));
    const written = await ctx.send('PUT', `${one}/bulk`, {
      entries: [
        { key: 'cfg:a', value: 'new' },
        { key: 'cfg:b', value: Buffer.from([0, 159, 255]).toString('base64'), base64: true },
        { key: 'cfg:c', value: '{"on":true}', expiration_ttl: 3600, metadata: { by: 'verify' } },
      ],
    });
    ctx.check(written?.written === 3, 'a bulk write stores every pair', JSON.stringify(written));
    await ctx.send('PUT', `${one}/bulk`, { entries: [{ key: 'x', value: '1', expiration_ttl: 5 }] }, { expect: 400 });
    const exported = await ctx.get(`${one}/export?prefix=${enc('cfg:')}`);
    const binary = (exported?.entries ?? []).find((e: any) => e.key === 'cfg:b');
    ctx.check(exported?.count === 3 && exported.truncated === null && binary?.base64 === true && binary.value === 'AJ//',
      'an export returns every value, binary ones as base64', JSON.stringify(exported).slice(0, 240));
    const names = await ctx.get(`${one}/key-names?prefix=${enc('cfg:')}`);
    ctx.check(names?.names?.length === 3 && names.capped === false, 'key names under a prefix', JSON.stringify(names));
    await ctx.send('POST', `${one}/bulk-delete`, { keys: names?.names ?? [] });
    ctx.check(((await ctx.get(`${one}/keys?limit=100`))?.keys ?? []).length === 0, 'a bulk delete of a prefix empties it');
    await ctx.send('DELETE', one);
  }

  // ---- D1: export, import -----------------------------------------------------------------------------------------
  const database = await ctx.send('POST', `${base}/d1`, { name: 'verify-transfer-db' }, { expect: [200, 201] });
  const dbId: string | undefined = database?.database?.uuid;
  ctx.check(dbId, 'a scratch D1 database for the transfer checks', JSON.stringify(database).slice(0, 160));
  if (dbId) {
    const one = `${base}/d1/${dbId}`;
    await ctx.send('POST', `${one}/import`, { filename: 'seed.sql', sql: 'SELECT 1;', confirmName: 'wrong-name' }, { expect: 400 });
    const started = await ctx.send('POST', `${one}/import`, {
      filename: 'seed.sql', confirmName: 'verify-transfer-db',
      sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);\nINSERT INTO items (label) VALUES ('one'), ('two;three');\n",
    }, { expect: 202 });
    const imported = started?.transfer ? await settle(ctx, `${one}/transfers/${started.transfer.id}`) : null;
    ctx.check(imported?.status === 'complete' && imported.result?.numQueries === 2 && imported.result?.rowsWritten === 2,
      'an SQL file is imported through upload, ingest and polling', JSON.stringify(imported).slice(0, 240));
    const exportStarted = await ctx.send('POST', `${one}/export`, {}, { expect: 202 });
    const exported = exportStarted?.transfer ? await settle(ctx, `${one}/transfers/${exportStarted.transfer.id}`) : null;
    ctx.check(exported?.status === 'complete' && exported.downloadable, 'a database is exported through the polling flow', JSON.stringify(exported).slice(0, 240));
    if (exported?.downloadable) {
      const file = await ctx.request('GET', `${one}/transfers/${exported.id}/download`);
      ctx.check(file.status === 200 && String(file.body).includes('CREATE TABLE items') && String(file.body).includes('two;three'),
        'the export downloads as a SQL dump', `status ${file.status} ${String(file.body).slice(0, 120)}`);
    }
    const listed = await ctx.get(`${one}/transfers`);
    ctx.check((listed?.transfers ?? []).length >= 2, 'the transfers of a database are listed', JSON.stringify(listed).slice(0, 160));
    await ctx.send('DELETE', one);
  }
}
