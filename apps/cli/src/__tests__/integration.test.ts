import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoHarness } from '../../../server/src/__tests__/harness';
import type { Io } from '../context';
import { run } from '../main';

// The CLI's commands against an in-process FlareHub (the server test harness: its own database, the demo's fake
// Cloudflare). Requests go through `app.request`, so nothing listens on a port.
const h = await demoHarness('cli');
const { zoneByName } = await import('../../../server/src/demo/data');
const zone = zoneByName('northwind.example');
const owner = await h.owner('northwind', 'aurora');
const viewer = await h.user('viewer', { zone: zone.id });

const SERVER = 'http://localhost:3456';
const dir = mkdtempSync(join(tmpdir(), 'flarehub-cli-'));
const configFile = join(dir, 'config.json');

afterAll(() => {
  h.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

async function mint(client: typeof owner, name: string) {
  const res = await client.post('/api/access-tokens', { name, expiresInDays: 7 });
  expect(res.status).toBe(201);
  return res.body as { id: string; token: string };
}

const ownerToken = await mint(owner, 'cli tests');
const viewerToken = await mint(viewer, 'viewer cli');

interface RunOptions {
  env?: Record<string, string | undefined>;
  files?: Record<string, string>;
  stdin?: string;
  tty?: boolean;
  answers?: string[];
}

/** Runs one command line with captured output; by default as the owner's token through the environment. */
async function cli(argv: string[], opts: RunOptions = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const written: Record<string, string> = {};
  const answers = [...(opts.answers ?? [])];
  const prompts: string[] = [];
  const io: Io = {
    stdout: (text) => void stdout.push(text),
    stderr: (text) => void stderr.push(text),
    env: { FLAREHUB_CONFIG: configFile, FLAREHUB_URL: SERVER, FLAREHUB_TOKEN: ownerToken.token, ...opts.env },
    stdinIsTTY: opts.tty ?? false,
    stdoutIsTTY: false,
    fetch: (input, init) => Promise.resolve(h.app.request(input, init)),
    prompt: async (question) => {
      prompts.push(question);
      return answers.shift() ?? '';
    },
    readStdin: async () => opts.stdin ?? '',
    readFile: async (path) => {
      if (opts.files?.[path] === undefined) throw new Error('no such file');
      return opts.files[path]!;
    },
    writeFile: async (path, text) => void (written[path] = text),
  };
  const code = await run(argv, io);
  return { code, out: stdout.join(''), err: stderr.join(''), written, prompts };
}

const parse = (text: string) => JSON.parse(text);

describe('login, whoami, logout', () => {
  test('login checks the token and saves it with 0600 permissions', async () => {
    const noEnv = { FLAREHUB_URL: undefined, FLAREHUB_TOKEN: undefined };
    const res = await cli(['login', '--url', `${SERVER}/`, '--token', ownerToken.token], { env: noEnv });
    expect(res.code).toBe(0);
    expect(res.out).toContain('Signed in to http://localhost:3456 as owner@harness.test with token "cli tests"');
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    expect(saved).toEqual({ url: SERVER, token: ownerToken.token });
    if (process.platform !== 'win32') expect(statSync(configFile).mode & 0o777).toBe(0o600);

    // The saved login is used without any environment.
    const me = await cli(['whoami', '--json'], { env: noEnv });
    expect(me.code).toBe(0);
    expect(parse(me.out)).toMatchObject({ url: SERVER, user: { email: 'owner@harness.test', isOwner: true }, accessToken: { id: ownerToken.id, name: 'cli tests' } });
    const human = await cli(['whoami'], { env: noEnv });
    expect(human.out).toMatch(/User:\s+.*owner@harness\.test/);
    expect(human.out).toMatch(/Token:\s+cli tests/);
  });

  test('login reads the token from stdin or the prompt, and refuses bad ones', async () => {
    const noEnv = { FLAREHUB_URL: undefined, FLAREHUB_TOKEN: undefined };
    expect((await cli(['login', '--url', SERVER], { env: noEnv, stdin: `${viewerToken.token}\n` })).code).toBe(0);
    expect((await cli(['whoami', '--json'], { env: noEnv })).out).toContain('viewer-1@harness.test');
    const prompted = await cli(['login', '--url', SERVER], { env: noEnv, tty: true, answers: [ownerToken.token] });
    expect(prompted.code).toBe(0);
    expect(prompted.prompts).toEqual(['Access token: ']);
    expect(prompted.err).toContain('/settings/security');

    const unknown = await cli(['login', '--url', SERVER, '--token', `fhpat_${'B'.repeat(43)}`], { env: noEnv });
    expect(unknown.code).toBe(3);
    expect(unknown.err).toContain('did not accept the token');
    expect((await cli(['login', '--url', SERVER, '--token', 'not-a-token'], { env: noEnv })).code).toBe(3);
    expect((await cli(['login', '--url', 'ftp://x'], { env: noEnv })).code).toBe(2);
    // The failed attempts left the earlier login alone.
    expect(JSON.parse(await readFile(configFile, 'utf8')).token).toBe(ownerToken.token);
  });

  test('without a login, commands exit 3', async () => {
    const res = await cli(['zones', 'ls'], { env: { FLAREHUB_CONFIG: join(dir, 'missing.json'), FLAREHUB_URL: undefined, FLAREHUB_TOKEN: undefined } });
    expect(res.code).toBe(3);
    expect(res.err).toContain('flarehub login');
  });
});

describe('zones', () => {
  test('lists and filters zones', async () => {
    const all = await cli(['zones', 'ls']);
    expect(all.code).toBe(0);
    expect(all.out.split('\n')[0]).toMatch(/^NAME\s+STATUS\s+PLAN\s+ACCOUNT\s+ZONE ID$/);
    expect(all.out).toContain('northwind.example');
    const json = parse((await cli(['zones', 'ls', '--json', '--account', 'northwind trading'])).out);
    expect(json.length).toBeGreaterThan(0);
    expect(json.every((z: any) => z.cfAccountId === zone.accountId)).toBe(true);
    expect(parse((await cli(['zones', 'ls', '--json', '--name', 'SHOP'])).out).map((z: any) => z.name)).toEqual(['northwind-shop.example']);
    expect((await cli(['zones', 'ls', '--account', 'nobody'])).code).toBe(4);
  });

  test('shows one zone by name or id', async () => {
    const byName = await cli(['zone', 'show', 'northwind.example.']);
    expect(byName.code).toBe(0);
    expect(byName.out).toMatch(new RegExp(`Zone ID:\\s+${zone.id}`));
    expect(parse((await cli(['zone', 'show', zone.id, '--json'])).out).name).toBe('northwind.example');
    const missing = await cli(['zone', 'show', 'nowhere.example']);
    expect(missing.code).toBe(4);
    expect(missing.err).toContain('No zone "nowhere.example"');
  });

  test('a viewer scoped to one zone sees only that zone', async () => {
    const res = await cli(['zones', 'ls', '--json'], { env: { FLAREHUB_TOKEN: viewerToken.token } });
    expect(parse(res.out).map((z: any) => z.name)).toEqual(['northwind.example']);
  });
});

describe('dns', () => {
  test('adds, lists, edits and removes a record through the UI routes', async () => {
    const added = await cli(['dns', 'add', 'northwind.example', 'A', 'cli-test.northwind.example', '192.0.2.10', '--ttl', '300', '--json']);
    expect(added.code).toBe(0);
    const record = parse(added.out).record;
    expect(record).toMatchObject({ type: 'A', name: 'cli-test.northwind.example', content: '192.0.2.10', ttl: 300 });

    const listed = await cli(['dns', 'ls', 'northwind.example', '--type', 'a', '--search', 'cli-test']);
    expect(listed.out).toMatch(/A\s+cli-test\.northwind\.example\s+192\.0\.2\.10\s+300/);

    // By relative name; only the given fields change.
    const edited = await cli(['dns', 'edit', 'northwind.example', 'cli-test', '--content', '192.0.2.20', '--proxied']);
    expect(edited.code).toBe(0);
    expect(edited.out).toContain('Updated A cli-test.northwind.example → 192.0.2.20');
    expect(h.writes('/dns_records/batch').at(-1)?.body.patches).toEqual([expect.objectContaining({ id: record.id, content: '192.0.2.20', proxied: true })]);
    const batches = h.writes('/dns_records/batch').length;

    // No terminal and no --yes: nothing is deleted.
    const refused = await cli(['dns', 'rm', 'northwind.example', record.id]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('pass --yes');
    // On a terminal the answer decides.
    expect((await cli(['dns', 'rm', 'northwind.example', 'cli-test'], { tty: true, answers: ['n'] })).code).toBe(1);
    expect(h.writes('/dns_records/batch')).toHaveLength(batches);

    const removed = await cli(['dns', 'rm', 'northwind.example', 'cli-test', '--yes']);
    expect(removed.code).toBe(0);
    expect(removed.out).toContain('Deleted A cli-test.northwind.example');
    expect(h.writes('/dns_records/batch').at(-1)?.body.deletes).toEqual([{ id: record.id }]);
    // Each write is in the audit log under the token that made it.
    const audit = parse((await cli(['audit', 'ls', '--action', 'dns.', '--json'])).out);
    expect(audit.entries.slice(0, 3).map((e: any) => [e.action, e.actorAccessTokenName])).toEqual([
      ['dns.delete', 'cli tests'], ['dns.update', 'cli tests'], ['dns.create', 'cli tests'],
    ]);
  });

  test('checks records before sending them', async () => {
    const before = h.writes('/dns_records').length;
    const bad = await cli(['dns', 'add', 'northwind.example', 'A', 'bad', 'not-an-ip']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('content: An A record holds an IPv4 address');
    expect((await cli(['dns', 'add', 'northwind.example', 'A', 'bad', '192.0.2.1', '--ttl', 'soon'])).code).toBe(2);
    expect((await cli(['dns', 'edit', 'northwind.example', 'www'])).code).toBe(2);
    expect(h.writes('/dns_records')).toHaveLength(before);
    expect((await cli(['dns', 'rm', 'northwind.example', 'no-such-record', '--yes'])).code).toBe(4);
  });

  test('a viewer is refused with the server message and request id', async () => {
    const res = await cli(['dns', 'add', 'northwind.example', 'TXT', 'x', 'hello'], { env: { FLAREHUB_TOKEN: viewerToken.token } });
    expect(res.code).toBe(3);
    expect(res.err).toContain("missing capability 'dns:write'");
    expect(res.err).toMatch(/request id: \S+/);
    const asJson = await cli(['dns', 'add', 'northwind.example', 'TXT', 'x', 'hello', '--json'], { env: { FLAREHUB_TOKEN: viewerToken.token } });
    expect(parse(asJson.err)).toMatchObject({ exitCode: 3, error: expect.stringContaining('dns:write'), requestId: expect.any(String) });
  });

  test('passes Cloudflare errors through', async () => {
    const restore = h.override('GET', /\/dns_records$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const res = await cli(['dns', 'ls', 'northwind.example', '--refresh']);
    restore();
    expect(res.code).toBe(1);
    expect(res.err).toContain('Authentication error');
  });

  test('exports BIND and JSON', async () => {
    const bind = await cli(['dns', 'export', 'northwind.example']);
    expect(bind.code).toBe(0);
    expect(bind.out).toMatch(/northwind\.example\.?\s+\d+\s+IN\s+/);
    const toFile = await cli(['dns', 'export', 'northwind.example', '--format', 'json', '-o', 'zone.json']);
    expect(parse(toFile.written['zone.json']!).zone).toBe('northwind.example');
    expect(toFile.err).toContain('Wrote northwind.example to zone.json');
  });

  test('imports a zone file after showing the changes', async () => {
    const file = '$ORIGIN northwind.example.\nimported-1 300 IN TXT "from the cli"\n';
    const dry = await cli(['dns', 'import', 'northwind.example', 'zone.txt', '--dry-run'], { files: { 'zone.txt': file } });
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/\+ add\s+TXT\s+imported-1\.northwind\.example/);
    expect(h.writes('/dns_records').filter((call) => JSON.stringify(call.body ?? '').includes('from the cli'))).toHaveLength(0);

    expect((await cli(['dns', 'import', 'northwind.example', 'zone.txt'], { files: { 'zone.txt': file } })).code).toBe(2);
    const applied = await cli(['dns', 'import', 'northwind.example', 'zone.txt', '--yes'], { files: { 'zone.txt': file } });
    expect(applied.code).toBe(0);
    expect(applied.out).toContain('1 created, 0 updated, 0 deleted');
    const again = await cli(['dns', 'import', 'northwind.example', 'zone.txt', '--yes'], { files: { 'zone.txt': file } });
    expect(again.out).toContain('Nothing to change.');

    const broken = await cli(['dns', 'import', 'northwind.example', 'bad.txt', '--dry-run'], { files: { 'bad.txt': 'imported-2 300 IN BOGUS "x"\n' } });
    expect(broken.code).toBe(1);
    expect(broken.err).toContain('line 1');
    expect((await cli(['dns', 'import', 'northwind.example', 'missing.txt'])).code).toBe(4);

    const id = parse((await cli(['dns', 'ls', 'northwind.example', '--search', 'imported-1', '--json'])).out).records[0].id;
    expect((await cli(['dns', 'rm', 'northwind.example', id, '--yes'])).code).toBe(0);
  });
});

describe('cache purge', () => {
  test('purges by URL, and asks before purging everything', async () => {
    const urls = await cli(['cache', 'purge', 'northwind.example', '--url', 'https://northwind.example/a.js', '--url', 'https://northwind.example/b.css']);
    expect(urls.code).toBe(0);
    expect(urls.out).toContain('Purged 2 files on northwind.example');
    expect(h.writes('/purge_cache').at(-1)?.body).toEqual({ files: ['https://northwind.example/a.js', 'https://northwind.example/b.css'] });

    const before = h.writes('/purge_cache').length;
    expect((await cli(['cache', 'purge', 'northwind.example', '--everything'])).code).toBe(2);
    expect((await cli(['cache', 'purge', 'northwind.example'])).code).toBe(2);
    expect((await cli(['cache', 'purge', 'northwind.example', '--tag', 'a', '--host', 'b.example'])).code).toBe(2);
    expect((await cli(['cache', 'purge', 'northwind.example', '--url', 'not a url'])).code).toBe(2);
    expect(h.writes('/purge_cache')).toHaveLength(before);

    const everything = await cli(['cache', 'purge', 'northwind.example', '--everything', '-y', '--json']);
    expect(parse(everything.out)).toMatchObject({ purged: 'purge_everything', count: null });
    expect(h.audits('cache.purge').at(-1)?.summary).toBe('Purged everything on northwind.example');
  });
});

describe('audit, jobs, snapshots, drift', () => {
  test('audit ls filters and labels the token', async () => {
    const res = await cli(['audit', 'ls', '--action', 'cache.purge', '--since', '1h', '--limit', '1']);
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/owner@harness\.test \(token cli tests\)\s+cache\.purge\s+ok\s+Purged everything/);
    expect(res.out).toContain('Page 1 of');
    expect((await cli(['audit', 'ls', '--status', 'maybe'])).code).toBe(2);
    expect((await cli(['audit', 'ls', '--since', 'yesterday-ish'])).code).toBe(2);
    expect(parse((await cli(['audit', 'ls', '--status', 'denied', '--json'])).out).entries.every((e: any) => e.status === 'denied')).toBe(true);
  });

  test('jobs ls and show', async () => {
    expect((await cli(['jobs', 'ls'])).out).toBe('No bulk jobs.\n');
    expect(parse((await cli(['jobs', 'ls', '--json', '--status', 'finished'])).out)).toEqual([]);
    expect((await cli(['jobs', 'ls', '--status', 'later'])).code).toBe(2);
    expect((await cli(['jobs', 'show', 'no-such-job'])).code).toBe(4);
  });

  test('snapshots of the DNS writes above', async () => {
    const list = parse((await cli(['snapshots', 'ls', 'northwind.example', '--json'])).out);
    expect(list.length).toBeGreaterThan(0);
    const shown = await cli(['snapshots', 'show', list[0].id]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Snapshot:`);
    expect(shown.out).toContain(list[0].id);
    expect((await cli(['snapshots', 'show', 'nope'])).code).toBe(4);
  });

  test('drift monitors', async () => {
    expect((await cli(['drift', 'ls'])).out).toBe('No drift monitors.\n');
    expect((await cli(['drift', 'runs', 'nope'])).code).toBe(4);
  });
});

describe('logout', () => {
  test('--revoke revokes the token and removes the config', async () => {
    const token = await mint(owner, 'short lived');
    const env = { FLAREHUB_URL: undefined, FLAREHUB_TOKEN: undefined };
    expect((await cli(['login', '--url', SERVER, '--token', token.token], { env })).code).toBe(0);
    const out = await cli(['logout', '--revoke'], { env });
    expect(out.code).toBe(0);
    expect(out.out).toContain('Revoked token "short lived"');
    expect((await owner.get('/api/access-tokens')).body.tokens.map((t: any) => t.id)).not.toContain(token.id);
    expect((await cli(['whoami'], { env })).code).toBe(3);
    expect((await cli(['whoami'], { env: { ...env, FLAREHUB_URL: SERVER, FLAREHUB_TOKEN: token.token } })).code).toBe(3);
    expect((await cli(['logout'], { env })).out).toContain('Not signed in');
  });
});
