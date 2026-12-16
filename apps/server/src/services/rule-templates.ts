import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { MAX_EXPRESSION_LENGTH } from './rule-evaluator';
import { RULESET_PHASES, SUPPORTED_PHASES } from './rulesets';
import { normalizePlan, type Actor } from './zone-context';

// ---------------------------------------------------------------------------------------
// User-managed rule templates (table `rule_templates`, see db/rule-template-tables.ts)
// ---------------------------------------------------------------------------------------

/** The reusable rule a template inserts (writable Rulesets Engine fields only). */
export const TemplateRuleSchema = z.object({
  description: z.string().max(500).default(''),
  expression: z.string().trim().min(1).max(MAX_EXPRESSION_LENGTH),
  action: z.string().trim().min(1).max(64).regex(/^[a-z_]+$/, 'Action must be a Rulesets Engine action name'),
  action_parameters: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().default(true),
  ratelimit: z.record(z.string(), z.unknown()).optional(),
  logging: z.object({ enabled: z.boolean() }).optional(),
});

export const TemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).default(''),
  phase: z.string().refine((phase) => SUPPORTED_PHASES.includes(phase), 'Unsupported ruleset phase'),
  category: z.string().trim().max(40).default(''),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  rule: TemplateRuleSchema,
}).superRefine((value, ctx) => {
  if (value.phase === 'http_ratelimit' && !value.rule.ratelimit) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rule', 'ratelimit'], message: 'Rate limiting templates need a ratelimit configuration' });
  }
});

export type TemplateInput = z.output<typeof TemplateInputSchema>;
export type TemplateRule = z.output<typeof TemplateRuleSchema>;

export const MAX_IMPORT_TEMPLATES = 500;

export const TemplateImportSchema = z.object({
  templates: z.array(z.unknown()).min(1).max(MAX_IMPORT_TEMPLATES),
  onConflict: z.enum(['skip', 'overwrite', 'rename']).default('skip'),
});

export interface RuleTemplate {
  id: string;
  name: string;
  description: string;
  phase: string;
  category: string;
  tags: string[];
  rule: TemplateRule;
  createdBy: string | null;
  createdByName: string | null;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

interface TemplateRow {
  id: string;
  name: string;
  description: string;
  phase: string;
  category: string;
  tags_json: string;
  rule_json: string;
  created_by: string | null;
  created_by_name: string | null;
  updated_by: string | null;
  created_at: number;
  updated_at: number;
}

const SELECT = `SELECT t.*, u.display_name AS created_by_name FROM rule_templates t LEFT JOIN users u ON u.id = t.created_by`;

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function toTemplate(row: TemplateRow): RuleTemplate {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    phase: row.phase,
    category: row.category,
    tags: parseJson<string[]>(row.tags_json, []),
    rule: parseJson<TemplateRule>(row.rule_json, { description: '', expression: 'true', action: 'log', enabled: true }),
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Normalised rule JSON (drops empty optional parts so exports and comparisons stay stable). */
function ruleJson(rule: TemplateRule): string {
  const out: Record<string, unknown> = {
    description: rule.description,
    expression: rule.expression,
    action: rule.action,
    enabled: rule.enabled,
  };
  if (rule.action_parameters && Object.keys(rule.action_parameters).length) out.action_parameters = rule.action_parameters;
  if (rule.ratelimit) out.ratelimit = rule.ratelimit;
  if (rule.logging) out.logging = rule.logging;
  return JSON.stringify(out);
}

function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
}

export function listTemplates(): RuleTemplate[] {
  return sqlite.query<TemplateRow, []>(`${SELECT} ORDER BY t.phase, t.name COLLATE NOCASE LIMIT 5000`).all().map(toTemplate);
}

export function getTemplate(id: string): RuleTemplate | null {
  const row = sqlite.query<TemplateRow, [string]>(`${SELECT} WHERE t.id = ?`).get(id);
  return row ? toTemplate(row) : null;
}

function findByName(phase: string, name: string, exceptId?: string): RuleTemplate | null {
  const row = sqlite
    .query<TemplateRow, [string, string, string]>(`${SELECT} WHERE t.phase = ? AND t.name = ? COLLATE NOCASE AND t.id != ?`)
    .get(phase, name, exceptId ?? '');
  return row ? toTemplate(row) : null;
}

function conflict(input: TemplateInput): ApiError {
  return new ApiError(409, `A template named '${input.name}' already exists for ${RULESET_PHASES[input.phase]?.label ?? input.phase}`, {
    code: 'template_name_taken',
  });
}

function insert(input: TemplateInput, userId: string | null, now = Date.now()): RuleTemplate {
  const id = randomUUID();
  sqlite
    .query(`INSERT INTO rule_templates (id, name, description, phase, category, tags_json, rule_json, created_by, updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.name, input.description, input.phase, input.category, JSON.stringify(normalizeTags(input.tags)),
      ruleJson(input.rule), userId, userId, now, now);
  return getTemplate(id)!;
}

function update(id: string, input: TemplateInput, userId: string | null): RuleTemplate {
  sqlite
    .query(`UPDATE rule_templates SET name = ?, description = ?, phase = ?, category = ?, tags_json = ?, rule_json = ?,
      updated_by = ?, updated_at = ? WHERE id = ?`)
    .run(input.name, input.description, input.phase, input.category, JSON.stringify(normalizeTags(input.tags)),
      ruleJson(input.rule), userId, Date.now(), id);
  return getTemplate(id)!;
}

async function audit(actor: Actor, action: string, summary: string, status: 'ok' | 'error' = 'ok'): Promise<void> {
  await recordAudit({
    actorUserId: actor.userId,
    actorMcpTokenId: actor.mcpTokenId ?? null,
    action,
    targetScope: 'rules:templates',
    summary,
    status,
    ip: actor.ip ?? null,
  });
}

const label = (input: { name: string; phase: string }) => `'${input.name}' (${input.phase})`;

export async function createTemplate(input: TemplateInput, actor: Actor): Promise<RuleTemplate> {
  if (findByName(input.phase, input.name)) throw conflict(input);
  const template = insert(input, actor.userId);
  await audit(actor, 'rules.template.create', `Create rule template ${label(template)}`);
  return template;
}

export async function updateTemplate(id: string, input: TemplateInput, actor: Actor): Promise<RuleTemplate> {
  const existing = getTemplate(id);
  if (!existing) throw new ApiError(404, 'Rule template not found');
  if (findByName(input.phase, input.name, id)) throw conflict(input);
  const template = update(id, input, actor.userId);
  await audit(actor, 'rules.template.update', `Update rule template ${label(existing)}` +
    (existing.name !== template.name || existing.phase !== template.phase ? ` → ${label(template)}` : ''));
  return template;
}

export async function deleteTemplate(id: string, actor: Actor): Promise<void> {
  const existing = getTemplate(id);
  if (!existing) throw new ApiError(404, 'Rule template not found');
  sqlite.query('DELETE FROM rule_templates WHERE id = ?').run(id);
  await audit(actor, 'rules.template.delete', `Delete rule template ${label(existing)}`);
}

/** Portable export document (no ids, users or timestamps). */
export function exportTemplates(ids?: string[]) {
  const wanted = ids?.length ? new Set(ids) : null;
  const templates = listTemplates()
    .filter((template) => !wanted || wanted.has(template.id))
    .map(({ name, description, phase, category, tags, rule }) => ({ name, description, phase, category, tags, rule }));
  return { format: 'flarehub.rule-templates', version: 1, exportedAt: new Date().toISOString(), templates };
}

export interface ImportOutcome {
  index: number;
  name: string;
  phase: string | null;
  status: 'created' | 'updated' | 'skipped' | 'invalid';
  id?: string;
  error?: string;
}

function uniqueName(phase: string, name: string): string {
  for (let n = 2; n < 1000; n++) {
    const candidate = `${name.slice(0, 110)} (${n})`;
    if (!findByName(phase, candidate)) return candidate;
  }
  return `${name.slice(0, 80)} (${randomUUID().slice(0, 8)})`;
}

/**
 * Imports an export document (or any list of template objects). Invalid entries are reported and
 * skipped; name conflicts (same phase + name) are skipped, overwritten or renamed.
 */
export async function importTemplates(
  items: unknown[],
  onConflict: 'skip' | 'overwrite' | 'rename',
  actor: Actor
): Promise<{ results: ImportOutcome[]; created: number; updated: number; skipped: number; invalid: number }> {
  const results: ImportOutcome[] = [];
  const run = sqlite.transaction(() => {
    items.forEach((item, index) => {
      const parsed = TemplateInputSchema.safeParse(item);
      const raw = (item && typeof item === 'object' ? item : {}) as { name?: unknown; phase?: unknown };
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        results.push({
          index,
          name: typeof raw.name === 'string' ? raw.name.slice(0, 120) : '',
          phase: typeof raw.phase === 'string' ? raw.phase.slice(0, 64) : null,
          status: 'invalid',
          error: issue ? `${issue.path.join('.') || 'template'}: ${issue.message}` : 'Invalid template',
        });
        return;
      }
      const input = parsed.data;
      const existing = findByName(input.phase, input.name);
      if (!existing) {
        results.push({ index, name: input.name, phase: input.phase, status: 'created', id: insert(input, actor.userId).id });
      } else if (onConflict === 'overwrite') {
        results.push({ index, name: input.name, phase: input.phase, status: 'updated', id: update(existing.id, input, actor.userId).id });
      } else if (onConflict === 'rename') {
        const renamed = { ...input, name: uniqueName(input.phase, input.name) };
        results.push({ index, name: renamed.name, phase: input.phase, status: 'created', id: insert(renamed, actor.userId).id });
      } else {
        results.push({ index, name: input.name, phase: input.phase, status: 'skipped', id: existing.id });
      }
    });
  });
  run();
  const count = (status: ImportOutcome['status']) => results.filter((result) => result.status === status).length;
  const summary = { created: count('created'), updated: count('updated'), skipped: count('skipped'), invalid: count('invalid') };
  await audit(actor, 'rules.template.import',
    `Import ${items.length} rule template(s): ${summary.created} created, ${summary.updated} updated, ${summary.skipped} skipped, ${summary.invalid} invalid`);
  return { results, ...summary };
}

// ---------------------------------------------------------------------------------------
// Ruleset audit (quota, disabled rules, duplicate expressions)
// ---------------------------------------------------------------------------------------

interface AuditableRuleset {
  phase: string;
  rules: Array<Record<string, unknown>>;
}

function expressionKey(expression: unknown): string {
  return typeof expression === 'string' ? expression.trim() : '';
}

export function auditZoneRulesets(zonePlan: string, rulesets: AuditableRuleset[]) {
  const plan = normalizePlan(zonePlan);
  const disabledRules: { phase: string; ruleId: string }[] = [];
  const duplicateExpressions: { phase: string; expression: string; ruleIds: string[] }[] = [];
  const quota = rulesets.map(({ phase, rules }) => {
    const limit = Object.hasOwn(RULESET_PHASES, phase) ? RULESET_PHASES[phase]!.limits[plan] : null;
    const byExpression = new Map<string, string[]>();
    rules.forEach((rule, i) => {
      const ruleId = [rule.id, rule.ref].find((value): value is string => typeof value === 'string' && value.length > 0) ?? String(i + 1);
      if (rule.enabled === false) disabledRules.push({ phase, ruleId });
      const expression = expressionKey(rule.expression);
      if (!expression) return;
      const ids = byExpression.get(expression) ?? [];
      ids.push(ruleId);
      byExpression.set(expression, ids);
    });
    for (const [expression, ruleIds] of byExpression) {
      if (ruleIds.length > 1) duplicateExpressions.push({ phase, expression, ruleIds });
    }
    return {
      phase, used: rules.length, limit,
      remaining: limit === null ? null : Math.max(0, limit - rules.length),
      overQuota: limit !== null && rules.length > limit,
    };
  });
  return { plan, quota, disabledRules, duplicateExpressions };
}
