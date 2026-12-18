import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('the rotation CLI re-encrypts every encrypted column and preserves plain approval payloads', async () => {
  const { encryptSecret, decryptSecret } = await import('../crypto/vault');
  const dir = mkdtempSync(join(tmpdir(), 'flarehub-rotate-key-'));
  const dbPath = join(dir, 'flarehub.db');
  const keyPath = join(dir, 'master.key');
  const cliPath = fileURLToPath(new URL('../cli/rotate-key.ts', import.meta.url));
  const rotate = () => {
    const result = Bun.spawnSync([process.execPath, cliPath], {
      env: {
        ...process.env,
        FLAREHUB_DATA_DIR: dir,
        FLAREHUB_DB_PATH: dbPath,
        FLAREHUB_MASTER_KEY_FILE: keyPath,
        FLAREHUB_MASTER_KEY: '',
      },
    });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  };
  const readKey = () => Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'hex');
  const operation = JSON.stringify({ action: 'test' });
  const plainPayload = '{"legacy":true}';

  try {
    rotate();
    const oldKey = readKey();
    using sqlite = new Database(dbPath);
    sqlite.run(`INSERT INTO users (id, email, display_name, password_hash, totp_secret_enc, created_at, updated_at)
      VALUES ('user', 'owner@example.test', 'Owner', '', ?, 0, 0)`, [encryptSecret('totp', 'user_totp:user', oldKey)]);
    sqlite.run(`INSERT INTO cf_credentials (id, name, auth_type, encrypted_secret, created_at, updated_at)
      VALUES ('cred', 'Test', 'user_token', ?, 0, 0)`, [encryptSecret('credential', 'cf_cred:cred', oldKey)]);
    sqlite.run(`INSERT INTO notification_channels (id, name, type, config_enc, events_json, created_at)
      VALUES ('channel', 'Test', 'webhook', ?, '[]', 0)`, [encryptSecret('{}', 'notif_ch:channel', oldKey)]);
    const insertApproval = sqlite.query(`INSERT INTO approval_requests
      (id, cf_account_id, action_type, risk_level, reason, request_payload_json, dry_run_diff_json, expires_at, created_at)
      VALUES (?, 'account', 'test', 'L2', 'test', ?, '{}', 0, 0)`);
    insertApproval.run('approval', JSON.stringify({ encrypted: encryptSecret(operation, 'approval:approval', oldKey) }));
    insertApproval.run('legacy', plainPayload);
    const exportUrl = 'https://d1-exports.example.com/signed?sig=abc';
    sqlite.run(`INSERT INTO d1_transfers (id, kind, cf_account_id, database_id, database_name, status, phase, audit_summary,
      signed_url_enc, started_at, finished_at) VALUES ('job', 'export', 'account', 'db', 'orders', 'succeeded', 'done', 'test', ?, 0, 0)`,
      [encryptSecret(exportUrl, 'd1_transfers:job:signed_url', oldKey)]);
    const uploadTokenAad = 'r2_upload_tokens:upload-token:account:token-id';
    sqlite.run(`INSERT INTO r2_upload_tokens (id, credential_id, cf_account_id, token_id, token_name, encrypted_value, created_at)
      VALUES ('upload-token', 'cred', 'account', 'token-id', 'FlareHub R2 uploads', ?, 0)`, [encryptSecret('r2-token-value', uploadTokenAad, oldKey)]);
    sqlite.run(`INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, oidc_id_token_enc)
      VALUES ('session', 'user', 'hash', 0, 0, ?)`, [encryptSecret('id-token', 'sessions:session:oidc_id_token', oldKey)]);

    rotate();
    const newKey = readKey();
    expect(newKey.equals(oldKey)).toBe(false);
    const totp = sqlite.query<{ totp_secret_enc: string }, []>('SELECT totp_secret_enc FROM users').get()!;
    const credential = sqlite.query<{ encrypted_secret: string }, []>('SELECT encrypted_secret FROM cf_credentials').get()!;
    const channel = sqlite.query<{ config_enc: string }, []>('SELECT config_enc FROM notification_channels').get()!;
    const approval = sqlite.query<{ request_payload_json: string }, [string]>(
      'SELECT request_payload_json FROM approval_requests WHERE id = ?'
    );
    const { encrypted } = JSON.parse(approval.get('approval')!.request_payload_json) as { encrypted: string };
    expect(decryptSecret(totp.totp_secret_enc, 'user_totp:user', newKey)).toBe('totp');
    expect(decryptSecret(credential.encrypted_secret, 'cf_cred:cred', newKey)).toBe('credential');
    expect(decryptSecret(channel.config_enc, 'notif_ch:channel', newKey)).toBe('{}');
    expect(decryptSecret(encrypted, 'approval:approval', newKey)).toBe(operation);
    expect(() => decryptSecret(encrypted, 'approval:approval', oldKey)).toThrow();
    expect(approval.get('legacy')?.request_payload_json).toBe(plainPayload);
    const job = sqlite.query<{ signed_url_enc: string }, []>('SELECT signed_url_enc FROM d1_transfers').get()!;
    expect(decryptSecret(job.signed_url_enc, 'd1_transfers:job:signed_url', newKey)).toBe(exportUrl);
    const uploadToken = sqlite.query<{ encrypted_value: string }, []>('SELECT encrypted_value FROM r2_upload_tokens').get()!;
    expect(decryptSecret(uploadToken.encrypted_value, uploadTokenAad, newKey)).toBe('r2-token-value');
    expect(() => decryptSecret(uploadToken.encrypted_value, uploadTokenAad, oldKey)).toThrow();
    const session = sqlite.query<{ oidc_id_token_enc: string }, []>('SELECT oidc_id_token_enc FROM sessions').get()!;
    expect(decryptSecret(session.oidc_id_token_enc, 'sessions:session:oidc_id_token', newKey)).toBe('id-token');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
