import type { Database } from 'bun:sqlite';

/**
 * User-managed rule templates (rules feature). A template is one reusable Rulesets Engine rule
 * (`rule_json`: description, expression, action, action_parameters, enabled, ratelimit) for a
 * phase. Names are unique per phase (case-insensitive) so imports can detect conflicts.
 * Created idempotently on every startup.
 */
export function initRuleTemplateTables(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS rule_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      phase TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      rule_json TEXT NOT NULL,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rule_templates_phase_name ON rule_templates(phase, name COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_rule_templates_updated ON rule_templates(updated_at);
  `);
}
