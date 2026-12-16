import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-notify-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webhookAllowPrivate = false;

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();
const { assertPublicDestination, isPublicAddress, setWebhookResolver } = await import('../notifications/egress');
const { channelConfigIssues, driftEvent, encryptChannelConfig } = await import('../notifications/dispatcher');
const { deliver, flushOutbox, RETRY_DELAYS_MS } = await import('../notifications/outbox');
const { notificationChannels } = await import('../db/mcp-tables');

afterAll(() => {
  setWebhookResolver();
  try {
    dbModule.sqlite.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

describe('channel settings', () => {
  test('a wrong setting is reported on its field under config', () => {
    expect(channelConfigIssues('telegram', { botToken: '', chatId: 'abc' })).toEqual([
      expect.objectContaining({ path: 'config.botToken', code: 'too_small' }),
      expect.objectContaining({ path: 'config.chatId', code: 'invalid_format', format: 'telegramChatId' }),
    ]);
    expect(channelConfigIssues('slack', { webhookUrl: 'http://hooks.example.com/in' }))
      .toEqual([expect.objectContaining({ path: 'config.webhookUrl', params: { key: 'httpsUrl' } })]);
    // Feishu takes an app or a webhook; an app with missing fields is not reported as "matches neither".
    expect(channelConfigIssues('feishu', { appId: 'cli_x', appSecret: 's', chatId: 'oc_1' }))
      .toEqual([expect.objectContaining({ path: 'config.secret', code: 'invalid_type' })]);
    expect(channelConfigIssues('feishu', { webhookUrl: 'https://open.feishu.cn/hook/x' })).toBeNull();
  });
});

describe('webhook destinations', () => {
  test('private, loopback, link-local and their IPv6 forms are not public', () => {
    for (const address of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '198.18.0.1', '224.0.0.1', '255.255.255.255',
      '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1',
      'not-an-address', '',
    ]) {
      expect([address, isPublicAddress(address)]).toEqual([address, false]);
    }
    for (const address of ['1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.0.1', '203.0.113.10', '2606:4700:4700::1111', '::ffff:1.1.1.1']) {
      expect([address, isPublicAddress(address)]).toEqual([address, true]);
    }
  });

  test('a URL is refused when its host is, or resolves to, a private address', async () => {
    setWebhookResolver(async (hostname) => ({
      'hooks.example.com': ['203.0.113.10'],
      'intranet.example.com': ['10.0.0.5'],
      // One public answer does not make the name safe: the request may land on the other one.
      'mixed.example.com': ['203.0.113.10', '127.0.0.1'],
    }[hostname] ?? []));
    await assertPublicDestination('https://hooks.example.com/in');
    for (const url of ['https://intranet.example.com/x', 'https://mixed.example.com/x', 'https://nowhere.example.com/x',
      'https://127.0.0.1/x', 'https://[::1]/x', 'https://169.254.169.254/latest/meta-data']) {
      await expect(assertPublicDestination(url)).rejects.toThrow('not a public internet address');
    }
    config.webhookAllowPrivate = true;
    try {
      await assertPublicDestination('https://intranet.example.com/x');
    } finally {
      config.webhookAllowPrivate = false;
    }
  });
});

describe('notification outbox', () => {
  const NOW = Date.UTC(2026, 11, 16);
  const notification = { event: driftEvent, title: 'Drift on alpha.com', body: 'http3: off (expected on)' } as const;
  const outbox = () => dbModule.sqlite.query<{ attempts: number; next_attempt_at: number; last_error: string }, []>(
    'SELECT attempts, next_attempt_at, last_error FROM notification_outbox'
  ).all();

  function channel(events: string[] = [driftEvent]) {
    const id = crypto.randomUUID();
    dbModule.db.insert(notificationChannels).values({
      id, name: 'Hook', type: 'webhook', enabled: true, eventsJson: JSON.stringify(events), createdAt: NOW,
      configEnc: encryptChannelConfig(id, 'webhook', { webhookUrl: 'https://hooks.example.com/in' })!,
    }).run();
    return dbModule.db.select().from(notificationChannels).all().find((row) => row.id === id)!;
  }

  beforeEach(() => {
    dbModule.sqlite.run('DELETE FROM notification_channels');
    setWebhookResolver(async () => ['203.0.113.10']);
  });

  test('a channel that is not subscribed is skipped and nothing is queued', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    try {
      expect(await deliver(channel(['approval.pending']), notification)).toBe('skipped');
      expect(await deliver(channel(), notification)).toBe('sent');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outbox()).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('a failed delivery is queued, retried with growing delays, and sent once the receiver is back', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    try {
      const before = Date.now();
      expect(await deliver(channel(), notification)).toBe('queued');
      const [queued] = outbox();
      expect(queued).toMatchObject({ attempts: 1, last_error: 'Notification provider returned HTTP 503' });
      expect(queued!.next_attempt_at).toBeGreaterThanOrEqual(before + RETRY_DELAYS_MS[0]!);

      // Not due yet: nothing is tried.
      expect(await flushOutbox(before)).toEqual({ sent: 0, retrying: 0, dropped: 0 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const due = queued!.next_attempt_at + 1;
      expect(await flushOutbox(due)).toEqual({ sent: 0, retrying: 1, dropped: 0 });
      expect(outbox()[0]).toMatchObject({ attempts: 2, next_attempt_at: due + RETRY_DELAYS_MS[1]! });

      fetchSpy.mockResolvedValue(new Response(null, { status: 204 }));
      expect(await flushOutbox(due + RETRY_DELAYS_MS[1]! + 1)).toEqual({ sent: 1, retrying: 0, dropped: 0 });
      expect(outbox()).toEqual([]);
      expect(JSON.parse(String(fetchSpy.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ event: driftEvent, title: 'Drift on alpha.com' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('gives up after the last retry, and drops what a disabled or deleted channel was owed', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 500 }));
    try {
      await deliver(channel(), notification);
      let at = Date.now();
      for (let retry = 0; retry < RETRY_DELAYS_MS.length - 1; retry++) {
        at = outbox()[0]!.next_attempt_at + 1;
        expect(await flushOutbox(at)).toMatchObject({ retrying: 1 });
      }
      expect(outbox()[0]!.attempts).toBe(RETRY_DELAYS_MS.length);
      expect(await flushOutbox(outbox()[0]!.next_attempt_at + 1)).toEqual({ sent: 0, retrying: 0, dropped: 1 });
      expect(outbox()).toEqual([]);

      const paused = channel();
      await deliver(paused, notification);
      dbModule.sqlite.run('UPDATE notification_channels SET enabled = 0 WHERE id = ?', [paused.id]);
      const calls = fetchSpy.mock.calls.length;
      expect(await flushOutbox(Date.now() + RETRY_DELAYS_MS[0]! + 1)).toEqual({ sent: 0, retrying: 0, dropped: 1 });
      expect(fetchSpy.mock.calls.length).toBe(calls);

      const removed = channel();
      await deliver(removed, notification);
      dbModule.sqlite.run('DELETE FROM notification_channels WHERE id = ?', [removed.id]);
      expect(outbox()).toEqual([]); // rows go with their channel
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('a webhook pointed at a private address is never requested', async () => {
    setWebhookResolver(async () => ['192.168.1.20']);
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    try {
      expect(await deliver(channel(), notification)).toBe('queued');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(outbox()[0]!.last_error).toContain('not a public internet address');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
