import { AuditQuerySchema, type AuditEntry, type AuditPage } from '@flarehub/shared';
import { int, str } from '../args';
import type { Command } from '../context';
import { usageError } from '../errors';
import { formatTime, json, statusColor, table, truncate } from '../format';

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

/** `90m`, `24h`, `7d`, `2w` (that long ago) or a date/time (`2026-12-01`, ISO 8601) → epoch milliseconds. */
export function parseWhen(raw: string, now = Date.now()): number {
  const relative = /^(\d+)([mhdw])$/.exec(raw.trim());
  if (relative) return now - Number(relative[1]) * UNIT_MS[relative[2]!]!;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) throw usageError(`Not a time: ${raw} (use 24h, 7d, 2026-12-01 or an ISO 8601 time)`);
  return parsed;
}

/** Who acted, in words: the user (and the token they used), an MCP token, or a scheduled job. */
export function actorLabel(entry: AuditEntry): string {
  if (entry.actorMcpTokenId) return `mcp:${entry.actorMcpTokenName ?? entry.actorMcpTokenId}`;
  const user = entry.actorEmail ?? entry.actorUserId;
  if (user && entry.actorAccessTokenId) return `${user} (token ${entry.actorAccessTokenName ?? entry.actorAccessTokenId})`;
  return user ?? 'system';
}

const auditLs: Command = {
  name: 'audit ls',
  summary: 'List FlareHub audit log entries, newest first',
  flags: {
    action: { type: 'string', value: '<prefix>', description: 'Only actions starting with this (dns., cache.purge, auth.)' },
    status: { type: 'string', value: 'ok|error|denied', description: 'Only entries with this outcome' },
    actor: { type: 'string', value: '<actor>', description: 'user:<id>, mcp:<token id> or system' },
    since: { type: 'string', value: '<when>', description: 'From this time: 24h, 7d, 2026-12-01, …' },
    until: { type: 'string', value: '<when>', description: 'Up to this time (exclusive)' },
    limit: { type: 'string', value: '<n>', description: 'Entries per page, 1-200 (default 50)' },
    page: { type: 'string', value: '<n>', description: 'Page number (default 1)' },
  },
  arity: [0, 0],
  async run(ctx) {
    const since = str(ctx.flags, 'since');
    const until = str(ctx.flags, 'until');
    const query = AuditQuerySchema.safeParse({
      action: str(ctx.flags, 'action'), status: str(ctx.flags, 'status'), actor: str(ctx.flags, 'actor'),
      from: since === undefined ? undefined : parseWhen(since), to: until === undefined ? undefined : parseWhen(until),
      pageSize: int(ctx.flags, 'limit', { min: 1, max: 200 }), page: int(ctx.flags, 'page', { min: 1 }),
    });
    if (!query.success) {
      throw usageError('Invalid filter', query.error.issues.map((issue) => `${issue.path.join('.') || 'filter'}: ${issue.message}`));
    }
    const page = await ctx.client().get<AuditPage>('/audit', query.data);
    if (ctx.json) return ctx.out(json(page));
    if (!page.entries.length) return ctx.out('No audit entries.\n');
    const wide = !ctx.io.stdoutIsTTY;
    ctx.out(table(['TIME', 'ACTOR', 'ACTION', 'STATUS', 'SUMMARY'], page.entries.map((e) => [
      formatTime(e.createdAt), actorLabel(e), e.action, statusColor(ctx.s, e.status), wide ? e.summary : truncate(e.summary, 80),
    ]), ctx.s));
    if (page.totalPages > 1) ctx.out(ctx.s.dim(`Page ${page.page} of ${page.totalPages} (${page.total} entries); --page for more\n`));
  },
};

export const auditCommands = [auditLs];
