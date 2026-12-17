import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTokenShape, configPath, normalizeServerUrl, readConfig, removeConfig, resolveCredentials, writeConfig } from '../config';

const dir = mkdtempSync(join(tmpdir(), 'flarehub-cli-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('config file', () => {
  test('lives in the platform config directory', () => {
    expect(configPath({ FLAREHUB_CONFIG: '/x/y.json' })).toBe('/x/y.json');
    expect(configPath({ XDG_CONFIG_HOME: '/xdg', HOME: '/home/a' }, 'linux')).toBe(join('/xdg', 'flarehub', 'config.json'));
    expect(configPath({ HOME: '/home/a' }, 'darwin')).toBe(join('/home/a', '.config', 'flarehub', 'config.json'));
    expect(configPath({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32')).toBe(join('C:\\Users\\a\\AppData\\Roaming', 'flarehub', 'config.json'));
  });

  test('is written 0600, read back, and removed', () => {
    const path = join(dir, 'nested', 'config.json');
    writeFileSync(join(dir, 'loose.json'), '{}', { mode: 0o644 });
    writeConfig(path, { url: 'https://hub.example', token: 't' });
    expect(readConfig(path)).toEqual({ url: 'https://hub.example', token: 't' });
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    // An existing file with looser permissions is tightened.
    writeConfig(join(dir, 'loose.json'), { url: 'https://hub.example', token: 't' });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'loose.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe('t');
    expect(removeConfig(path)).toBe(true);
    expect(removeConfig(path)).toBe(false);
    expect(readConfig(path)).toEqual({});
  });

  test('a broken file is an error, not an empty login', () => {
    const path = join(dir, 'broken.json');
    writeFileSync(path, '{nope');
    expect(() => readConfig(path)).toThrow('not valid JSON');
  });

  test('environment overrides the file', () => {
    expect(resolveCredentials({ FLAREHUB_TOKEN: 'env' }, { url: 'https://a', token: 'file' })).toEqual({ url: 'https://a', token: 'env' });
    expect(resolveCredentials({ FLAREHUB_URL: 'https://b' }, {})).toEqual({ url: 'https://b', token: undefined });
  });
});

test('server URLs are normalised and checked', () => {
  expect(normalizeServerUrl('https://hub.example.com/')).toBe('https://hub.example.com');
  expect(normalizeServerUrl(' http://10.0.0.5:3456 ')).toBe('http://10.0.0.5:3456');
  expect(normalizeServerUrl('https://example.com/flarehub/')).toBe('https://example.com/flarehub');
  expect(() => normalizeServerUrl('hub.example.com')).toThrow('Not a URL');
  expect(() => normalizeServerUrl('ftp://hub.example.com')).toThrow('http://');
  expect(() => normalizeServerUrl('https://user:pass@hub.example.com')).toThrow('credentials');
});

test('token shape', () => {
  const token = `fhpat_${'a'.repeat(43)}`;
  expect(checkTokenShape(` ${token}\n`)).toBe(token);
  expect(() => checkTokenShape(`fhmcp_${'a'.repeat(43)}`)).toThrow('not a FlareHub access token');
});
