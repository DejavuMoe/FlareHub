import { ZonesQuerySchema, type ZoneView } from '@flarehub/shared';
import { str } from '../args';
import { type Command, resolveAccount, resolveZone } from '../context';
import { usageError } from '../errors';
import { formatTime, json, keyValues, statusColor, table } from '../format';

const zonesLs: Command = {
  name: 'zones ls',
  summary: 'List the zones you can see (--account, --name to narrow)',
  flags: {
    name: { type: 'string', value: '<text>', description: 'Only zones whose name contains this' },
  },
  arity: [0, 0],
  async run(ctx) {
    const accountId = ctx.account ? (await resolveAccount(ctx, ctx.account)).cfAccountId : undefined;
    const query = ZonesQuerySchema.safeParse({ accountId, q: str(ctx.flags, 'name')?.toLowerCase() });
    if (!query.success) throw usageError('Invalid filter', query.error.issues.map((issue) => issue.message));
    const { zones } = await ctx.client().get<{ zones: ZoneView[] }>('/assets/zones', query.data);
    if (ctx.json) {
      ctx.out(json(zones));
      return;
    }
    if (!zones.length) {
      ctx.out('No zones.\n');
      return;
    }
    ctx.out(table(['NAME', 'STATUS', 'PLAN', 'ACCOUNT', 'ZONE ID'], zones.map((z) => [
      z.name, statusColor(ctx.s, z.paused ? 'paused' : z.status), z.planName, z.accountName ?? z.cfAccountId, z.cfZoneId,
    ]), ctx.s));
  },
};

const zoneShow: Command = {
  name: 'zone show',
  args: '<zone>',
  summary: 'Show one zone by name or id',
  arity: [1, 1],
  async run(ctx, [ref]) {
    const zone = await resolveZone(ctx, ref!);
    if (ctx.json) {
      ctx.out(json(zone));
      return;
    }
    ctx.out(keyValues([
      ['Name', zone.name],
      ['Zone ID', zone.cfZoneId],
      ['Status', statusColor(ctx.s, zone.status) + (zone.paused ? ctx.s.yellow(' (paused)') : '')],
      ['Plan', zone.planName],
      ['Account', `${zone.accountName ?? '-'} (${zone.cfAccountId})`],
      ['Name servers', zone.nameServers.join(', ') || '-'],
      ['Synced', formatTime(zone.syncedAt)],
    ], ctx.s));
  },
};

export const zoneCommands = [zonesLs, zoneShow];
