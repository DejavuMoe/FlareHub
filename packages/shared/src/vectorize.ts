import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { keyed } from './validation';

/**
 * Vectorize indexes of an account (`/accounts/{account_id}/vectorize/v2/indexes`): their shape (dimensions, distance
 * metric), the metadata properties they index for filtering, and the vectors they hold, looked up by ID.
 */

export const VECTORIZE_METRICS = ['cosine', 'euclidean', 'dot-product'] as const;
export type VectorizeMetric = (typeof VECTORIZE_METRICS)[number];

/** Embedding models an index can be created for; Cloudflare derives the dimensions and metric. */
export const VECTORIZE_PRESETS = [
  '@cf/baai/bge-small-en-v1.5', '@cf/baai/bge-base-en-v1.5', '@cf/baai/bge-large-en-v1.5', 'openai/text-embedding-ada-002', 'cohere/embed-multilingual-v2.0',
] as const;
export type VectorizePreset = (typeof VECTORIZE_PRESETS)[number];
/** Output size of each preset model, to show what an index made from it will hold. */
export const VECTORIZE_PRESET_DIMENSIONS: Record<VectorizePreset, number> = {
  '@cf/baai/bge-small-en-v1.5': 384,
  '@cf/baai/bge-base-en-v1.5': 768,
  '@cf/baai/bge-large-en-v1.5': 1024,
  'openai/text-embedding-ada-002': 1536,
  'cohere/embed-multilingual-v2.0': 768,
};

export const VECTORIZE_METADATA_TYPES = ['string', 'number', 'boolean'] as const;
export type VectorizeMetadataType = (typeof VECTORIZE_METADATA_TYPES)[number];

export const VECTORIZE_MAX_DIMENSIONS = 1536;
/** Cloudflare's index name rule: lowercase letters first, then letters, digits, `-` or `_`, ending in a letter or digit. */
export const VECTORIZE_INDEX_NAME = /^([a-z]+[a-z0-9_-]*[a-z0-9]+)$/;
/** Vector IDs are at most 64 characters. */
export const VECTORIZE_MAX_ID_LENGTH = 64;
/** FlareHub's own cap on one lookup, to keep the answer readable. */
export const VECTORIZE_MAX_LOOKUP_IDS = 20;

export const VectorizeIndexName = z.string().trim().min(2).max(255).regex(VECTORIZE_INDEX_NAME, 'Use lowercase letters, digits, "-" and "_"; start with a letter, end with a letter or digit');

export const CreateVectorizeIndexSchema = z.object({
  name: VectorizeIndexName,
  description: z.string().trim().max(1024).optional(),
  /** `custom`: the dimensions and metric given here; `preset`: those of an embedding model. */
  source: z.enum(['custom', 'preset']),
  dimensions: z.number().int().min(1).max(VECTORIZE_MAX_DIMENSIONS).optional(),
  metric: z.enum(VECTORIZE_METRICS).optional(),
  preset: z.enum(VECTORIZE_PRESETS).optional(),
}).strict().superRefine((value, ctx) => {
  const missing = (path: string) => ctx.addIssue({ code: 'custom', path: [path], message: 'Required', ...keyed('required') });
  if (value.source === 'preset' && !value.preset) missing('preset');
  if (value.source === 'custom' && value.dimensions === undefined) missing('dimensions');
  if (value.source === 'custom' && !value.metric) missing('metric');
});
export type CreateVectorizeIndexInput = z.input<typeof CreateVectorizeIndexSchema>;

export const CreateVectorizeMetadataIndexSchema = z.object({
  propertyName: z.string().trim().min(1).max(512),
  indexType: z.enum(VECTORIZE_METADATA_TYPES),
}).strict();
export type CreateVectorizeMetadataIndexInput = z.input<typeof CreateVectorizeMetadataIndexSchema>;

export const DeleteVectorizeMetadataIndexSchema = z.object({ propertyName: z.string().trim().min(1).max(512) }).strict();

const VectorId = z.string().trim().min(1).max(VECTORIZE_MAX_ID_LENGTH);
export const VectorizeLookupSchema = z.object({
  ids: z.array(VectorId).min(1).max(VECTORIZE_MAX_LOOKUP_IDS).transform((ids) => [...new Set(ids)]),
}).strict();
export type VectorizeLookupInput = z.input<typeof VectorizeLookupSchema>;

export interface VectorizeIndex {
  name: string;
  description: string | null;
  dimensions: number | null;
  metric: VectorizeMetric | null;
  preset: VectorizePreset | null;
  createdOn: string | null;
  modifiedOn: string | null;
  /** From the index's `/info`; null when it could not be read. */
  vectorCount: number | null;
  /** When the last batch of inserts, upserts or deletes was applied. */
  processedUpTo: string | null;
}

export interface VectorizeMetadataIndex {
  propertyName: string;
  indexType: VectorizeMetadataType;
}

export interface VectorizeIndexDetail {
  index: VectorizeIndex;
  metadataIndexes: VectorizeMetadataIndex[];
}

export interface VectorizeVector {
  id: string;
  namespace: string | null;
  metadata: Record<string, unknown> | null;
  values: number[];
}

export interface VectorizeVectorIds {
  ids: string[];
  totalCount: number | null;
  nextCursor: string | null;
}

export type VectorizeOverview = { available: true; indexes: VectorizeIndex[] } | ProductUnavailable;
