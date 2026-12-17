import { PurgeCacheSchema, type PurgeCacheInput, type PurgeCacheResult } from '@flarehub/shared';
import { list } from '../args';
import { seg } from '../client';
import { type Command, resolveZone } from '../context';
import { usageError } from '../errors';
import { json } from '../format';

const SINGULAR: Record<PurgeCacheResult['purged'], string> = {
  purge_everything: 'everything', files: 'file', tags: 'tag', hosts: 'host', prefixes: 'prefix',
};

const cachePurge: Command = {
  name: 'cache purge',
  args: '<zone>',
  summary: 'Purge cached content of a zone: everything, or by URL, tag, host or prefix',
  help: 'Exactly one kind per run. Examples:\n' +
    '  flarehub cache purge example.com --url https://example.com/app.js --url https://example.com/app.css\n' +
    '  flarehub cache purge example.com --everything --yes',
  flags: {
    everything: { type: 'boolean', description: 'Purge everything (asks first unless --yes)' },
    url: { type: 'list', value: '<url>', description: 'A URL to purge (repeatable)' },
    tag: { type: 'list', value: '<tag>', description: 'A cache tag to purge (repeatable)' },
    host: { type: 'list', value: '<host>', description: 'A hostname to purge (repeatable)' },
    prefix: { type: 'list', value: '<prefix>', description: 'A URL prefix to purge, e.g. example.com/images (repeatable)' },
  },
  arity: [1, 1],
  async run(ctx, [ref]) {
    const body: PurgeCacheInput = {
      ...(ctx.flags.everything === true ? { purge_everything: true as const } : {}),
      ...(list(ctx.flags, 'url').length ? { files: list(ctx.flags, 'url') } : {}),
      ...(list(ctx.flags, 'tag').length ? { tags: list(ctx.flags, 'tag') } : {}),
      ...(list(ctx.flags, 'host').length ? { hosts: list(ctx.flags, 'host') } : {}),
      ...(list(ctx.flags, 'prefix').length ? { prefixes: list(ctx.flags, 'prefix') } : {}),
    };
    if (!Object.keys(body).length) throw usageError('What to purge? Pass --everything, --url, --tag, --host or --prefix');
    const parsed = PurgeCacheSchema.safeParse(body);
    if (!parsed.success) {
      throw usageError('Invalid purge', parsed.error.issues.map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message)));
    }
    const zone = await resolveZone(ctx, ref!);
    if (parsed.data.purge_everything) await ctx.confirm(`Purge everything cached for ${zone.name}?`);
    const res = await ctx.client().post<PurgeCacheResult>(`/zones/${seg(zone.cfZoneId)}/cache/purge`, parsed.data);
    if (ctx.json) return ctx.out(json(res));
    const noun = res.count === 1 ? SINGULAR[res.purged] : res.purged;
    ctx.out(res.purged === 'purge_everything' ? `Purged everything on ${zone.name}.\n` : `Purged ${res.count} ${noun} on ${zone.name}.\n`);
  },
};

export const cacheCommands = [cachePurge];
