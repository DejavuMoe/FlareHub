import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigError, configWarnings, loadConfig } from '../config';

const problems = (env: Record<string, string>) => {
  try {
    loadConfig(env, '/srv/flarehub/apps/server');
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
};

describe('configuration', () => {
  test('an empty environment gives the documented defaults', () => {
    const config = loadConfig({}, '/srv/flarehub/apps/server');
    expect(config).toMatchObject({
      port: 3456, host: '0.0.0.0', origin: 'http://localhost:3456', rpId: 'localhost', rpName: 'Flarehub',
      sessionTtlMs: 7 * 24 * 60 * 60 * 1000, trustProxy: 0, webhookAllowPrivate: false,
      retention: { auditDays: 365, snapshotDays: 180, driftRunDays: 90, approvalDays: 180, notificationDays: 90, bulkJobDays: 180 },
    });
    expect(config.dataDir).toBe(resolve('/srv/flarehub/apps/server', '../../data'));
    expect(config.dbPath).toBe(resolve(config.dataDir, 'flarehub.db'));
  });

  test('values are read, blanks count as unset, and the origin is normalized to what browsers send', () => {
    const config = loadConfig({
      PORT: '8080', FLAREHUB_PORT: '9999', FLAREHUB_ORIGIN: 'https://Hub.Example.com:443/', FLAREHUB_RP_ID: '  ',
      FLAREHUB_TRUST_PROXY: 'true', FLAREHUB_WEBHOOK_ALLOW_PRIVATE: 'TRUE', FLAREHUB_RETENTION_AUDIT_DAYS: '0',
      FLAREHUB_SESSION_TTL_DAYS: '0.5', FLAREHUB_RETENTION_SNAPSHOT_DAYS: '',
    });
    expect(config).toMatchObject({
      port: 8080, origin: 'https://hub.example.com', rpId: 'hub.example.com', trustProxy: 1, webhookAllowPrivate: true,
      sessionTtlMs: 12 * 60 * 60 * 1000,
    });
    expect(config.retention).toMatchObject({ auditDays: 0, snapshotDays: 180 });
    expect(loadConfig({ FLAREHUB_TRUST_PROXY: '2' }).trustProxy).toBe(2);
    expect(loadConfig({ FLAREHUB_PORT: '4000' })).toMatchObject({ port: 4000, origin: 'http://localhost:4000' });
  });

  test('every unusable value is reported, by name, instead of falling back', () => {
    const found = problems({
      PORT: 'http', FLAREHUB_ORIGIN: 'flarehub.example.com', FLAREHUB_RETENTION_AUDIT_DAYS: 'forever',
      FLAREHUB_TRUST_PROXY: '-1', FLAREHUB_WEBHOOK_ALLOW_PRIVATE: 'yes', FLAREHUB_SESSION_TTL_DAYS: '0',
      FLAREHUB_RP_ID: 'https://hub.example.com',
    });
    for (const name of ['PORT', 'FLAREHUB_ORIGIN', 'FLAREHUB_RETENTION_AUDIT_DAYS', 'FLAREHUB_TRUST_PROXY',
      'FLAREHUB_WEBHOOK_ALLOW_PRIVATE', 'FLAREHUB_SESSION_TTL_DAYS', 'FLAREHUB_RP_ID']) {
      expect(found.some((problem) => problem.startsWith(name + ':'))).toBe(true);
    }
    expect(found).toHaveLength(7);
  });

  test('an origin with a path or credentials is refused', () => {
    expect(problems({ FLAREHUB_ORIGIN: 'https://hub.example.com/flarehub' })[0]).toContain('without a path');
    expect(problems({ FLAREHUB_ORIGIN: 'https://user:pw@hub.example.com' })).toHaveLength(1);
    expect(problems({ FLAREHUB_ORIGIN: 'ftp://hub.example.com' })).toHaveLength(1);
  });

  test('warns about plain HTTP anywhere but on the local machine', () => {
    expect(configWarnings(loadConfig({}))).toEqual([]);
    expect(configWarnings(loadConfig({ FLAREHUB_ORIGIN: 'http://127.0.0.1:3456' }))).toEqual([]);
    expect(configWarnings(loadConfig({ FLAREHUB_ORIGIN: 'https://hub.example.com' }))).toEqual([]);
    expect(configWarnings(loadConfig({ FLAREHUB_ORIGIN: 'http://192.168.1.10:3456' }))[0]).toContain('unencrypted');
  });
});

describe('compose.yml', () => {
  const root = resolve(import.meta.dir, '../../../..');
  const compose = readFileSync(resolve(root, 'compose.yml'), 'utf8');
  const example = readFileSync(resolve(root, '.env.example'), 'utf8');
  // Compose passes only the variables it lists, so a setting documented in .env.example but missing here never
  // reaches the container. The part after "Runtime overrides" is set in the server environment on purpose.
  const documented = new Set(
    [...(example.split('# Runtime overrides')[0] ?? '').matchAll(/^#?\s*(FLAREHUB_[A-Z0-9_]+)=/gm)].map((match) => match[1]),
  );
  for (const setting of ['ALLOWED_DOMAINS', 'AUTO_PROVISION', 'DEFAULT_ROLE', 'ROLE_CLAIM', 'ROLE_MAP', 'SYNC_ROLES']) {
    documented.add(`FLAREHUB_ACCESS_${setting}`);
  }
  const passed = [...compose.matchAll(/^\s+(FLAREHUB_[A-Z0-9_]+): \$\{\1:-([^}]*)\}$/gm)];

  test('passes every variable .env.example documents', () => {
    expect(documented.size).toBeGreaterThan(20);
    const names = new Set(passed.map((match) => match[1]));
    expect([...documented].filter((name) => !names.has(name))).toEqual([]);
  });

  test('its defaults load cleanly and leave single sign-on off', () => {
    const env = Object.fromEntries(passed.map((match) => [match[1], match[2]]));
    const config = loadConfig({ ...env, FLAREHUB_DATA_DIR: '/app/data' }, '/srv/flarehub/apps/server');
    expect(config.sso).toEqual({ oidc: null, access: null, ssoOnly: false });
  });
});
