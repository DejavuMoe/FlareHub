import type { CreateHyperdriveInput, HyperdriveConfig, HyperdriveOrigin, HyperdriveOverview, UpdateHyperdriveInput } from '@flarehub/shared';
import { CreateHyperdriveSchema, HYPERDRIVE_SCHEMES, UpdateHyperdriveSchema } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import { unavailable, withoutEcho } from './dev-products';
import type { Actor } from './zone-context';

/**
 * Hyperdrive configurations (`/accounts/{account_id}/hyperdrive/configs`). The origin password and an Access client
 * secret are write-only: Cloudflare never returns them, they are sent only when the user types a new one, and no
 * audit summary or error message carries them.
 */

type Raw = Record<string, unknown>;
type Parsed = ReturnType<typeof UpdateHyperdriveSchema.parse>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const int = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);

function serializeOrigin(raw: Raw | null): HyperdriveOrigin {
  const o = raw ?? {};
  const kind = str(o.service_id) ? 'vpc' : str(o.access_client_id) ? 'access' : 'public';
  const scheme = (HYPERDRIVE_SCHEMES as readonly unknown[]).includes(o.scheme) ? (o.scheme as HyperdriveOrigin['scheme']) : 'postgres';
  return {
    kind, scheme, database: str(o.database) ?? '', user: str(o.user) ?? '',
    host: kind === 'vpc' ? null : str(o.host), port: kind === 'public' ? int(o.port) : null,
    accessClientId: kind === 'access' ? str(o.access_client_id) : null, serviceId: kind === 'vpc' ? str(o.service_id) : null,
  };
}

export function serializeConfig(raw: unknown): HyperdriveConfig | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const caching = obj(r.caching) ?? {};
  const mtls = obj(r.mtls);
  const integration = obj(r.integration);
  return {
    id,
    name: str(r.name) ?? id,
    origin: serializeOrigin(obj(r.origin)),
    caching: { disabled: caching.disabled === true, maxAge: int(caching.max_age), staleWhileRevalidate: int(caching.stale_while_revalidate) },
    mtls: mtls && (str(mtls.ca_certificate_id) || str(mtls.mtls_certificate_id) || str(mtls.sslmode))
      ? { caCertificateId: str(mtls.ca_certificate_id), mtlsCertificateId: str(mtls.mtls_certificate_id), sslmode: str(mtls.sslmode) }
      : null,
    originConnectionLimit: int(r.origin_connection_limit),
    integration: integration
      ? { provider: str(integration.provider) ?? 'planetscale', organization: str(integration.organization_name) ?? '', database: str(integration.database_name) ?? '', branch: str(integration.database_branch_name) ?? '' }
      : null,
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
    restartedOn: str(r.restarted_on),
  };
}

const configsPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/hyperdrive/configs${suffix}`);
const configPath = (ctx: AccountContext, id: string, suffix = '') => configsPath(ctx, `/${encodeURIComponent(id)}${suffix}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const PER_PAGE = 100;
const MAX_PAGES = 20;

export async function listConfigs(ctx: AccountContext): Promise<HyperdriveConfig[]> {
  const configs: HyperdriveConfig[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, configsPath(ctx), { priority: ctx.priority, query: { page, per_page: PER_PAGE } });
    const batch = Array.isArray(res.result) ? res.result : [];
    configs.push(...batch.map(serializeConfig).filter((config): config is HyperdriveConfig => config !== null));
    const total = (res.result_info as { total_count?: number } | undefined)?.total_count;
    if (batch.length < PER_PAGE || (total !== undefined && configs.length >= total)) break;
  }
  return configs.sort((a, b) => a.name.localeCompare(b.name));
}

/** The account's configurations, or why it cannot use Hyperdrive. */
export async function hyperdriveOverview(ctx: AccountContext): Promise<HyperdriveOverview> {
  try {
    return { available: true, configs: await listConfigs(ctx) };
  } catch (err) {
    return unavailable(ctx, err);
  }
}

export async function getConfig(ctx: AccountContext, id: string): Promise<HyperdriveConfig> {
  try {
    const config = serializeConfig((await cfFetch<unknown>(ctx.auth, configPath(ctx, id), { priority: ctx.priority })).result);
    if (config) return config;
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
  throw new ApiError(404, 'Hyperdrive configuration not found');
}

function location(input: Parsed): Raw {
  if (input.kind === 'access') return { host: input.host, access_client_id: input.accessClientId, access_client_secret: input.accessClientSecret };
  return { host: input.host, port: input.port };
}

function cachingBody(input: Parsed): Raw {
  if (input.cachingDisabled) return { disabled: true };
  return {
    disabled: false,
    ...(input.maxAge !== undefined ? { max_age: input.maxAge } : {}),
    ...(input.staleWhileRevalidate !== undefined ? { stale_while_revalidate: input.staleWhileRevalidate } : {}),
  };
}

const where = (origin: Pick<HyperdriveOrigin, 'kind' | 'host' | 'port' | 'serviceId'>) =>
  origin.kind === 'vpc' ? `VPC service ${origin.serviceId}` : origin.kind === 'access' ? `${origin.host} via Access` : `${origin.host}:${origin.port}`;

export async function createConfig(ctx: AccountContext, actor: Actor, input: CreateHyperdriveInput): Promise<HyperdriveConfig> {
  const parsed = CreateHyperdriveSchema.parse(input);
  const body = {
    name: parsed.name,
    origin: { scheme: parsed.scheme, database: parsed.database, user: parsed.user, password: parsed.password, ...location(parsed) },
    caching: cachingBody(parsed),
    ...(parsed.originConnectionLimit !== undefined ? { origin_connection_limit: parsed.originConnectionLimit } : {}),
  };
  const target = where({ kind: parsed.kind, host: parsed.host ?? null, port: parsed.port ?? null, serviceId: null });
  return auditedWrite(
    { actor, action: 'hyperdrive.config.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Created Hyperdrive ${parsed.name} (${parsed.scheme} ${target}/${parsed.database} as ${parsed.user}; caching ${parsed.cachingDisabled ? 'off' : 'on'})` },
    () => withoutEcho([parsed.password, parsed.accessClientSecret], async () => {
      const config = serializeConfig((await cfFetch<unknown>(ctx.auth, configsPath(ctx), { priority: ctx.priority, method: 'POST', body })).result);
      if (!config) throw new ApiError(502, 'Cloudflare did not return the new Hyperdrive configuration');
      return config;
    })
  );
}

const secretIssue = (path: string, message: string) => new ApiError(400, message, {
  issues: [{ path, code: 'custom', message, params: { key: 'required' } }],
});

/**
 * PATCH: only what changed is sent. The location (host, port, Access client) goes as a whole, as Cloudflare
 * replaces it, so changing an Access origin needs its client secret again; the password is sent only when typed.
 */
export async function updateConfig(ctx: AccountContext, actor: Actor, id: string, input: UpdateHyperdriveInput): Promise<HyperdriveConfig> {
  const current = await getConfig(ctx, id);
  const parsed = UpdateHyperdriveSchema.parse(input);
  const was = current.origin;
  if (parsed.kind === 'vpc' && was.kind !== 'vpc') throw new ApiError(400, 'A VPC Service origin can only be set up in the Cloudflare dashboard');
  const moved = parsed.kind !== was.kind || (parsed.kind !== 'vpc' && parsed.host !== was.host)
    || (parsed.kind === 'public' && parsed.port !== was.port) || (parsed.kind === 'access' && parsed.accessClientId !== was.accessClientId);
  if (moved && parsed.kind === 'access' && !parsed.accessClientSecret) {
    throw secretIssue('accessClientSecret', 'Enter the client secret again to change an Access origin');
  }
  const password = parsed.password || undefined;
  const origin: Raw = {
    scheme: parsed.scheme, database: parsed.database, user: parsed.user,
    ...(password ? { password } : {}),
    ...(moved && parsed.kind !== 'vpc' ? location(parsed) : {}),
  };
  const caching = cachingBody(parsed);
  const body: Raw = {
    ...(parsed.name !== current.name ? { name: parsed.name } : {}),
    origin,
    caching,
    ...(parsed.originConnectionLimit !== undefined && parsed.originConnectionLimit !== current.originConnectionLimit
      ? { origin_connection_limit: parsed.originConnectionLimit } : {}),
  };
  const cachingChanged = parsed.cachingDisabled !== current.caching.disabled
    || (!parsed.cachingDisabled && ((parsed.maxAge ?? null) !== current.caching.maxAge || (parsed.staleWhileRevalidate ?? null) !== current.caching.staleWhileRevalidate));
  const changes = [
    parsed.name !== current.name && `name ${parsed.name}`,
    moved && `origin ${where({ kind: parsed.kind, host: parsed.host ?? null, port: parsed.port ?? null, serviceId: was.serviceId })}`,
    parsed.scheme !== was.scheme && `scheme ${parsed.scheme}`,
    parsed.database !== was.database && `database ${parsed.database}`,
    parsed.user !== was.user && `user ${parsed.user}`,
    password && 'password changed',
    moved && parsed.kind === 'access' && 'Access client secret changed',
    cachingChanged && (parsed.cachingDisabled ? 'caching off'
      : `caching on (max age ${parsed.maxAge ?? 'default'}s, stale-while-revalidate ${parsed.staleWhileRevalidate ?? 'default'}s)`),
    body.origin_connection_limit !== undefined && `connection limit ${parsed.originConnectionLimit}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'hyperdrive.config.update', targetScope: scope(ctx), summary: `Hyperdrive ${current.name}: ${changes}`, secret: ctx.auth.secret },
    () => withoutEcho([password, parsed.accessClientSecret], async () => {
      const res = await cfFetch<unknown>(ctx.auth, configPath(ctx, id), { priority: ctx.priority, method: 'PATCH', body });
      return serializeConfig(res.result) ?? getConfig(ctx, id);
    })
  );
}

export async function deleteConfig(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const current = await getConfig(ctx, id);
  await auditedWrite(
    { actor, action: 'hyperdrive.config.delete', targetScope: scope(ctx), summary: `Deleted Hyperdrive ${current.name} (${id})`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, configPath(ctx, id), { priority: ctx.priority, method: 'DELETE' })
  );
}

/** Drains the connection pool and opens a new one, without changing the configuration. */
export async function restartConfig(ctx: AccountContext, actor: Actor, id: string): Promise<HyperdriveConfig> {
  const current = await getConfig(ctx, id);
  return auditedWrite(
    { actor, action: 'hyperdrive.config.restart', targetScope: scope(ctx), summary: `Restarted the connection pool of Hyperdrive ${current.name}`, secret: ctx.auth.secret },
    async () => serializeConfig((await cfFetch<unknown>(ctx.auth, configPath(ctx, id, '/restart'), { priority: ctx.priority, method: 'POST' })).result) ?? current
  );
}
