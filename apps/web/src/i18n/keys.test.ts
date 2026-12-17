import { describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Each language is split into feature modules that index.ts spreads into one object, so a key defined in two modules
// silently takes the later module's text on every page that uses it. Keep every key in exactly one module.

async function modules(lang: string): Promise<Map<string, Record<string, string>>> {
  const dir = join(import.meta.dir, lang);
  const out = new Map<string, Record<string, string>>();
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts') && name !== 'index.ts').sort()) {
    const exported = Object.values(await import(join(dir, file))) as Record<string, string>[];
    expect(exported).toHaveLength(1);
    out.set(file, exported[0]!);
  }
  return out;
}

describe('i18n modules', () => {
  for (const lang of ['en', 'zh-CN']) {
    test(`${lang}: no key is defined in two modules`, async () => {
      const owners = new Map<string, string[]>();
      for (const [file, strings] of await modules(lang)) {
        for (const key of Object.keys(strings)) owners.set(key, [...(owners.get(key) ?? []), file]);
      }
      const duplicated = [...owners].filter(([, files]) => files.length > 1).map(([key, files]) => `${key}: ${files.join(', ')}`);
      expect(duplicated).toEqual([]);
    });
  }

  test('both languages define the same keys in the same modules', async () => {
    const en = await modules('en');
    const zh = await modules('zh-CN');
    expect([...zh.keys()]).toEqual([...en.keys()]);
    for (const [file, strings] of en) {
      const missing = Object.keys(strings).filter((key) => !(key in zh.get(file)!));
      const extra = Object.keys(zh.get(file)!).filter((key) => !(key in strings));
      expect({ file, missing, extra }).toEqual({ file, missing: [], extra: [] });
    }
  });
});
