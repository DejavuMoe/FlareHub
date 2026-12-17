import { z } from 'zod';
import { keyed, pattern } from './validation';
import type { PlanTier } from './zone-settings';

/**
 * Snippets (`/zones/{zone_id}/snippets`): small JavaScript modules that run on requests matched by snippet rules.
 * Code is uploaded as multipart ES modules; the rules are one ordered list per zone, replaced as a whole.
 */

/** Snippets a zone may hold; Free zones have none. */
export const SNIPPET_LIMITS: Record<PlanTier, number> = { free: 0, pro: 25, business: 50, enterprise: 300 };
/** Total size of a snippet's modules. */
export const SNIPPET_MAX_BYTES = 32 * 1024;
export const SNIPPET_MAX_MODULES = 10;
/** Runtime limits Cloudflare enforces, shown next to the editor. */
export const SNIPPET_RUNTIME = { cpuMs: 5, memoryMb: 2 } as const;
export const SNIPPET_SUBREQUESTS: Record<PlanTier, number> = { free: 0, pro: 2, business: 3, enterprise: 5 };

/** Bytes of UTF-8 a set of modules takes. */
export function snippetBytes(modules: ReadonlyArray<{ content: string }>): number {
  const encoder = new TextEncoder();
  return modules.reduce((sum, module) => sum + encoder.encode(module.content).byteLength, 0);
}

// Snippet names follow the same rule as list names: lowercase letters, digits and `_`. `snippet_rules` is the path
// of the rules endpoint, so no snippet can have that name.
export const SnippetNameSchema = z.string().trim().min(1).max(50).regex(...pattern('listName'))
  .refine((name) => name !== 'snippet_rules', { message: 'This name is reserved', ...keyed('taken') });

const ModuleName = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_.-]+\.m?js$/, 'Use a .js or .mjs file name of letters, digits, ".", "_" or "-"');

export const SnippetModuleSchema = z.object({ name: ModuleName, content: z.string() }).strict();

const code = {
  modules: z.array(SnippetModuleSchema).min(1).max(SNIPPET_MAX_MODULES),
  mainModule: ModuleName,
};

interface Code {
  modules: Array<{ name: string; content: string }>;
  mainModule: string;
}

/** The checks Cloudflare would make on upload: the main module is one of the files, names unique, nothing empty, within the size. */
function codeChecks<T extends z.ZodType<Code>>(schema: T): T {
  return schema
    .refine((value) => value.modules.some((module) => module.name === value.mainModule), { path: ['mainModule'], message: 'The main module must be one of the modules' })
    .refine((value) => new Set(value.modules.map((module) => module.name)).size === value.modules.length,
      { path: ['modules'], message: 'Module names must be unique', ...keyed('duplicate') })
    .refine((value) => value.modules.every((module) => module.content.trim()), { path: ['modules'], message: 'A module is empty', ...keyed('required') })
    .refine((value) => snippetBytes(value.modules) <= SNIPPET_MAX_BYTES,
      { path: ['modules'], message: `The modules exceed ${SNIPPET_MAX_BYTES / 1024} KB`, ...keyed('tooBig') });
}

/** New code for an existing snippet. */
export const SaveSnippetSchema = codeChecks(z.object(code).strict());
export type SaveSnippetInput = z.input<typeof SaveSnippetSchema>;

const rule = {
  expression: z.string().trim().min(1).max(4096),
  description: z.string().trim().max(500).default(''),
  enabled: z.boolean().default(true),
};

export const SnippetRuleSchema = z.object({ snippet_name: SnippetNameSchema, ...rule }).strict();
export type SnippetRuleInput = z.input<typeof SnippetRuleSchema>;

/** A new snippet, with the rule that runs it (appended to the zone's rules) unless it starts unused. */
export const CreateSnippetSchema = codeChecks(z.object({ name: SnippetNameSchema, ...code, rule: z.object(rule).strict().optional() }).strict());
export type CreateSnippetInput = z.input<typeof CreateSnippetSchema>;

/** The whole ordered rule list, as Cloudflare replaces it. */
export const SnippetRulesSchema = z.object({ rules: z.array(SnippetRuleSchema).max(SNIPPET_LIMITS.enterprise) }).strict();

/** A starting point for a new snippet: a module that passes requests through and sets a response header. */
export const SNIPPET_TEMPLATE = `export default {
  async fetch(request) {
    const response = await fetch(request);
    const headers = new Headers(response.headers);
    headers.set('X-Snippet', 'hello');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
`;

// ---- Answers of `/api/zones/:zoneId/{snippets,snippet-rules}` ----------------------------------------

export interface SnippetSummary {
  name: string;
  created_on: string | null;
  modified_on: string | null;
}

export interface SnippetRule {
  id: string | null;
  snippet_name: string;
  expression: string;
  description: string;
  enabled: boolean;
  last_updated: string | null;
}

export interface SnippetsOverview {
  plan: PlanTier;
  /** Snippets this zone may hold (0 on Free). */
  limit: number;
  maxBytes: number;
  subrequests: number;
  snippets: SnippetSummary[];
  /** In execution order. */
  rules: SnippetRule[];
}

export interface SnippetModule {
  name: string;
  content: string;
}

export interface SnippetCode {
  name: string;
  mainModule: string;
  modules: SnippetModule[];
}
