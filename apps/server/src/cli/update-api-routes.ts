/**
 * Refreshes `src/data/cloudflare-api-routes.json`: every method and path of Cloudflare's public REST API, from the
 * `openapi.json` of github.com/cloudflare/api-schemas. A test checks every route of the demo's fake Cloudflare (and
 * the curated operations of the API explorer) against it, so the fake cannot answer a call Cloudflare would reject.
 *
 *   bun run api:routes                                 latest schema from GitHub
 *   bun run api:routes ./openapi.json [--commit <sha>] a copy downloaded earlier
 */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const REPO = 'cloudflare/api-schemas';
const METHODS = ['get', 'put', 'post', 'patch', 'delete', 'head'] as const;
const target = fileURLToPath(new URL('../data/cloudflare-api-routes.json', import.meta.url));

const args = process.argv.slice(2);
const commitFlag = args.indexOf('--commit');
const pinned = commitFlag >= 0 ? args.splice(commitFlag, 2)[1] : undefined;
const file = args[0];

async function download(): Promise<{ text: string; commit: string }> {
  const head = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, { headers: { Accept: 'application/vnd.github.sha' } });
  if (!head.ok) throw new Error(`GitHub answered ${head.status} for the latest commit of ${REPO}`);
  const commit = (await head.text()).trim();
  // Read the schema at that commit, so the recorded commit is the one the routes come from.
  const schema = await fetch(`https://raw.githubusercontent.com/${REPO}/${commit}/openapi.json`);
  if (!schema.ok) throw new Error(`GitHub answered ${schema.status} for openapi.json at ${commit}`);
  return { text: await schema.text(), commit };
}

const { text, commit } = file ? { text: await Bun.file(file).text(), commit: pinned ?? null } : await download();
const document = JSON.parse(text) as { paths?: Record<string, Record<string, unknown>> };
if (!document.paths) throw new Error('No "paths" in the schema: is this an OpenAPI document?');

const paths: Record<string, string> = {};
let operations = 0;
for (const path of Object.keys(document.paths).sort()) {
  const methods = METHODS.filter((method) => document.paths![path]![method]).map((method) => method.toUpperCase());
  if (!methods.length) continue;
  paths[path] = methods.join(' ');
  operations += methods.length;
}

const output = { source: `github.com/${REPO} openapi.json`, commit, operations, paths };
// One path per line keeps refreshes reviewable as a diff.
await writeFile(target, JSON.stringify(output, null, 1) + '\n');
console.log(`${operations} operations on ${Object.keys(paths).length} paths${commit ? ` @ ${commit.slice(0, 12)}` : ''} → ${target}`);
