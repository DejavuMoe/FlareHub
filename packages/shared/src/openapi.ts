import { z } from 'zod';
import type { RiskLevel } from './mcp';
import type { Capability } from './rbac';

/** The OpenAPI engine (`/api/openapi`): every Cloudflare API operation, searchable and executable with guardrails. */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** The product categories operations are grouped into. */
export const OPENAPI_CATEGORIES = [
  'dns', 'ssl_tls', 'caching_speed', 'security_waf', 'rules_redirects', 'dev_platform', 'network_email', 'account_admin',
] as const;
export type OpenApiCategory = (typeof OPENAPI_CATEGORIES)[number];

export interface OpenApiMeta {
  source: string;
  schemaCommitSha: string | null;
  syncedAt: number | null;
  operationCount: number;
  schemaUrl: string;
  tags: Array<{ tag: string; count: number }>;
  categories: Array<{ id: OpenApiCategory; count: number }>;
}

export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  description?: string;
  schema?: unknown;
}

export interface OperationSummary {
  operationId: string;
  method: string;
  path: string;
  tag: string;
  summary: string;
  riskLevel: RiskLevel;
  category: OpenApiCategory;
}

export interface OperationDetail extends OperationSummary {
  description: string;
  parameters: OpenApiParameter[];
  requestBody: unknown;
  permissions: string[];
  requiredCapability: Capability;
}

export interface OpenApiSearchResponse {
  query: string | null;
  tag: string | null;
  method: string | null;
  category: OpenApiCategory | null;
  total: number;
  results: OperationSummary[];
}

/** `POST /api/openapi/sync`: the index rebuilt from Cloudflare's published schema. */
export interface OpenApiSyncResult {
  operationCount: number;
  schemaCommitSha: string | null;
  durationMs: number;
  meta: OpenApiMeta;
}

const ScalarRecord = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
export const OpenApiExecuteSchema = z.object({
  operationId: z.string().trim().min(1).max(300),
  /** Path parameters; `zone_id` / `account_id` can also be passed as zoneId / accountId. */
  params: z
    .object({
      path: ScalarRecord.optional(),
      query: ScalarRecord.optional(),
    })
    .optional(),
  zoneId: z.string().trim().min(1).optional(),
  accountId: z.string().trim().min(1).optional(),
  credentialId: z.string().trim().min(1).optional(),
  body: z.unknown().optional(),
  reason: z.string().max(500).optional(),
});
export type OpenApiExecuteInput = z.input<typeof OpenApiExecuteSchema>;

interface ExecuteOutcomeBase {
  status: number;
  snapshotId: string | null;
  snapshotError: string | null;
  durationMs: number;
}

/** What calling Cloudflare gave; `code` is numeric for most APIs, a string for a few. */
export type OpenApiExecuteOutcome =
  | (ExecuteOutcomeBase & { ok: true; result: unknown; resultInfo: unknown; messages: unknown })
  | (ExecuteOutcomeBase & { ok: false; errors: Array<{ code: number | string; message: string }> });

export type OpenApiExecuteResult = OpenApiExecuteOutcome & {
  operation: { operationId: string; method: string; path: string; riskLevel: RiskLevel };
  request: { method: string; path: string; query: Record<string, string | number | boolean> | null };
  curl: string;
};
