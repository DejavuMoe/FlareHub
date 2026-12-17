import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { MediaSourceUrl } from './images';
import { FORMATS, keyed } from './validation';

/**
 * Cloudflare Stream of an account (`/accounts/{account_id}/stream`): videos, live inputs, the keys signed playback
 * URLs are made with, watermark profiles and the webhook Stream notifies. Stream is a paid subscription: an account
 * without it is answered with `available: false`.
 */

export const STREAM_STATES = ['pendingupload', 'downloading', 'queued', 'inprogress', 'ready', 'error', 'live-inprogress'] as const;
export type StreamState = (typeof STREAM_STATES)[number];

/** Videos per page of the list (Cloudflare's list returns up to 1000). */
export const STREAM_PAGE_SIZE = 50;
/** Largest file a basic direct upload takes; bigger files need a resumable (tus) upload. */
export const STREAM_DIRECT_UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
/** Longest video Stream accepts, in seconds (10 hours). */
export const STREAM_MAX_DURATION_SECONDS = 36_000;
/** Largest watermark image FlareHub relays. */
export const STREAM_WATERMARK_MAX_BYTES = 2 * 1024 * 1024;
export const STREAM_MAX_ALLOWED_ORIGINS = 50;
/** Live recordings are deleted this many days after the stream at the earliest. */
export const STREAM_MIN_RECORDING_RETENTION_DAYS = 30;

export const STREAM_RECORDING_MODES = ['off', 'automatic'] as const;
export type StreamRecordingMode = (typeof STREAM_RECORDING_MODES)[number];

export const STREAM_WATERMARK_POSITIONS = ['upperRight', 'upperLeft', 'lowerLeft', 'lowerRight', 'center'] as const;
export type StreamWatermarkPosition = (typeof STREAM_WATERMARK_POSITIONS)[number];

const VideoName = z.string().trim().max(1024);

/** Hosts allowed to embed the video (`*.example.com` covers subdomains); empty allows every host. */
const AllowedOrigins = z.array(z.string().trim().toLowerCase().max(253)
  .refine((value) => FORMATS.wildcardHostname.test(value) || /^localhost(:\d+)?$/.test(value), { message: 'Enter a hostname such as example.com or *.example.com', ...keyed('hostname') }))
  .max(STREAM_MAX_ALLOWED_ORIGINS, { message: `At most ${STREAM_MAX_ALLOWED_ORIGINS} hosts` })
  .transform((hosts) => [...new Set(hosts)]);

export const UpdateStreamVideoSchema = z.object({
  name: VideoName.optional(),
  requireSignedURLs: z.boolean().optional(),
  allowedOrigins: AllowedOrigins.optional(),
}).strict().refine((input) => Object.values(input).some((value) => value !== undefined), { message: 'Nothing to change', ...keyed('nothingToUpdate') });
export type UpdateStreamVideoInput = z.input<typeof UpdateStreamVideoSchema>;

export const StreamCopySchema = z.object({
  url: MediaSourceUrl,
  name: VideoName.optional(),
  requireSignedURLs: z.boolean().default(false),
}).strict();
export type StreamCopyInput = z.input<typeof StreamCopySchema>;

export const StreamDirectUploadSchema = z.object({
  name: VideoName.optional(),
  /** Stream refuses the upload when the video runs longer. */
  maxDurationSeconds: z.number().int().min(1).max(STREAM_MAX_DURATION_SECONDS).default(STREAM_MAX_DURATION_SECONDS),
  requireSignedURLs: z.boolean().default(false),
}).strict();
export type StreamDirectUploadInput = z.input<typeof StreamDirectUploadSchema>;

export const StreamVideosQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  /** `created` of the last video already shown: the next page starts after it. */
  before: z.iso.datetime({ offset: true }).optional(),
});

const LiveInputFields = {
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(200),
  recordingMode: z.enum(STREAM_RECORDING_MODES),
  /** Recordings are deleted this many days after the stream; empty keeps them. */
  deleteRecordingAfterDays: z.number().int().min(STREAM_MIN_RECORDING_RETENTION_DAYS).max(36_500).nullable().default(null),
  requireSignedURLs: z.boolean().default(false),
};

export const CreateLiveInputSchema = z.object(LiveInputFields).strict();
export type CreateLiveInputInput = z.input<typeof CreateLiveInputSchema>;
export const UpdateLiveInputSchema = z.object(LiveInputFields).strict();
export type UpdateLiveInputInput = z.input<typeof UpdateLiveInputSchema>;

const Fraction = z.number().min(0).max(1);

/** A watermark profile from an image URL (the file variant sends the same fields as form fields). */
export const CreateWatermarkSchema = z.object({
  name: z.string().trim().max(200).default(''),
  url: MediaSourceUrl.optional(),
  opacity: Fraction.default(1),
  padding: Fraction.default(0.05),
  scale: Fraction.default(0.15),
  position: z.enum(STREAM_WATERMARK_POSITIONS).default('upperRight'),
}).strict();
export type CreateWatermarkInput = z.input<typeof CreateWatermarkSchema>;

const isHttpsUrl = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname);
  } catch {
    return false;
  }
};

export const SetStreamWebhookSchema = z.object({
  notificationUrl: z.string().trim().min(1, { message: 'Enter a URL', ...keyed('required') }).max(2048)
    .refine(isHttpsUrl, { message: 'Use an HTTPS URL', ...keyed('httpsUrl') }),
}).strict();
export type SetStreamWebhookInput = z.input<typeof SetStreamWebhookSchema>;

export interface StreamVideo {
  uid: string;
  name: string | null;
  /** Thumbnail URL as Stream gives it. */
  thumbnail: string | null;
  state: StreamState;
  /** Encoding progress, 0 to 100, while the video is processed. */
  pctComplete: number | null;
  errorReason: string | null;
  /** Seconds; null until known. */
  duration: number | null;
  /** Bytes. */
  size: number | null;
  width: number | null;
  height: number | null;
  created: string | null;
  modified: string | null;
  readyToStream: boolean;
  requireSignedURLs: boolean;
  allowedOrigins: string[];
  meta: Record<string, unknown>;
  hls: string | null;
  dash: string | null;
  /** The Stream player page (`https://customer-<code>.cloudflarestream.com/<uid>/watch`). */
  preview: string | null;
  /** The player to embed in an iframe, built from the customer subdomain the API answered with. */
  iframe: string | null;
  liveInput: string | null;
}

export interface StreamVideosPage {
  videos: StreamVideo[];
  /** Videos matching the search, when Stream counts them. */
  total: number | null;
  /** Pass back as `before` for the next page; null on the last one. */
  cursor: string | null;
}

/** Created upload: the browser sends the file straight to `uploadUrl`, which works once and expires. */
export interface StreamDirectUpload {
  uid: string;
  uploadUrl: string;
}

export interface StreamLiveInputSummary {
  uid: string;
  name: string | null;
  created: string | null;
  modified: string | null;
  enabled: boolean;
  deleteRecordingAfterDays: number | null;
}

/** A live input without its secrets: the RTMPS stream key, the SRT passphrase and the WebRTC publish URL. */
export interface StreamLiveInput extends StreamLiveInputSummary {
  status: string | null;
  recordingMode: StreamRecordingMode;
  requireSignedURLs: boolean;
  rtmpsUrl: string | null;
  srtUrl: string | null;
  srtStreamId: string | null;
  hls: string | null;
  dash: string | null;
}

/** What an encoder needs to publish, shown on an audited reveal. */
export interface StreamLiveInputKeys {
  rtmps: { url: string | null; streamKey: string | null };
  srt: { url: string | null; streamId: string | null; passphrase: string | null };
  webRtc: { url: string | null };
}

export interface StreamSigningKey {
  id: string;
  created: string | null;
}

/** A new signing key: its private key is shown once. */
export interface CreatedStreamSigningKey {
  key: StreamSigningKey;
  pem: string;
  jwk: string;
}

export interface StreamWatermark {
  uid: string;
  name: string;
  created: string | null;
  downloadedFrom: string | null;
  width: number | null;
  height: number | null;
  size: number | null;
  opacity: number;
  padding: number;
  scale: number;
  position: string;
}

export interface StreamWebhook {
  notificationUrl: string;
  modified: string | null;
}

export type StreamOverview = {
  available: true;
  /** Stored minutes against the plan's allowance. */
  usage: { videoCount: number; minutes: number; minutesLimit: number | null };
} | ProductUnavailable;
