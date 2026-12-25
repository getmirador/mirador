import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  mediaProviderBaseUrl,
  mediaProviderRootUrl,
  type DiscoveredMediaCapabilities,
  type DiscoveredMediaModel,
  type GeminiModelMethod,
  type MediaKind,
  type MediaProviderEndpoint,
  type MediaShapeFormat,
  type MediaVolumeDecoding,
} from "../shared/media-gen.ts";
import { isPrivateOrReservedIp } from "./room-gifs.ts";

export const MAX_MEDIA_IMAGE_BYTES = 25 * 1024 * 1024;
/** An upscale or cutout the library holds may be bigger than an image you upload. */
export const MAX_MEDIA_LIBRARY_IMAGE_REF_BYTES = 100 * 1024 * 1024;
export const MAX_MEDIA_VIDEO_BYTES = 500 * 1024 * 1024;
export const MAX_MEDIA_AUDIO_BYTES = 200 * 1024 * 1024;
export const MAX_MEDIA_SHAPE_BYTES = 200 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const replyBytesHolding = (mediaBytes: number) => Math.ceil((mediaBytes * 4) / 3) + 1024 * 1024;
const MAX_IMAGE_REPLY_BYTES = replyBytesHolding(MAX_MEDIA_LIBRARY_IMAGE_REF_BYTES);
const MAX_VIDEO_REPLY_BYTES = replyBytesHolding(MAX_MEDIA_VIDEO_BYTES);
const MAX_REDIRECTS = 3;
const DISCOVER_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 300_000;
const VIDEO_STATUS_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const AUDIO_REQUEST_TIMEOUT_MS = 30 * 60_000;
const AUDIO_IDLE_TIMEOUT_MS = 15 * 60_000;
const MAX_GEMINI_MODEL_PAGES = 5;

/** Error thrown for non-2xx HTTP responses from media providers, carrying the status code for retry decisions. */
export class MediaHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "MediaHttpError";
    this.status = status;
  }
}

/** Error thrown for permanent payload or protocol failures that should not be retried. */
export class MediaFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaFatalError";
  }
}

export interface DetectedMediaFormat {
  mimeType: string;
  ext: string;
}

export interface MediaBinaryAsset {
  bytes: Uint8Array;
  mimeType: string;
  ext: string;
}

export interface MediaRequestOptions {
  signal?: AbortSignal;
  forbiddenPorts?: number[];
  allowCrossOriginLoopback?: boolean;
}

export interface MediaImageRequestOptions extends MediaRequestOptions {
  onPartial?: (dataUrl: string, index: number) => void;
}

export interface OpenAIImageGenerateParams {
  model: string;
  prompt: string;
  size?: string;
  steps?: number;
  guidanceScale?: number;
  negativePrompt?: string;
  seed?: number;
  background?: "auto" | "transparent" | "opaque";
  outputFormat?: "png" | "webp" | "jpeg";
  rebalance?: boolean | string;
}

export interface OpenAIImageEditParams extends OpenAIImageGenerateParams {
  images: MediaBinaryAsset[];
  mask?: MediaBinaryAsset;
}

export interface OpenAIImageUpscaleParams {
  model: string;
  image: MediaBinaryAsset;
  scale?: number;
  outscale?: number;
  size?: string;
  creativity?: number;
  outputFormat?: "png" | "webp" | "jpeg";
}

export interface OpenAIImageMaskParams {
  model: string;
  image: MediaBinaryAsset;
  background?: "transparent" | "auto";
  outputFormat?: "png" | "webp" | "jpeg";
}

export interface OpenAIVideoUpscaleParams {
  model: string;
  video: MediaBinaryAsset;
  scale?: number;
  size?: string;
  seed?: number;
}

export interface MediaImageResult extends MediaBinaryAsset {
  revisedPrompt?: string;
  seed?: number;
  size?: string;
  scale?: number;
  creativity?: number;
}

export interface MediaVideoCreateParams {
  model: string;
  prompt: string;
  seconds?: number | "auto";
  size?: string;
  aspectRatio?: string;
  seed?: number;
  steps?: number;
  negativePrompt?: string;
  guidanceScale?: number;
  decoder?: string;
  latentUpscale?: number;
  upscaleRefineSteps?: number;
  sampler?: string;
  inputImage?: MediaBinaryAsset;
  lastFrame?: MediaBinaryAsset;
  useKeyframeForSingleImage?: boolean;
  referenceImages?: MediaBinaryAsset[];
  referenceVideos?: MediaBinaryAsset[];
  referenceAudios?: MediaBinaryAsset[];
  guideAudio?: MediaBinaryAsset;
  guideFrame?: number;
}

export interface OpenAIVideoJob {
  id: string;
  status: string;
  progress: number | null;
  seconds?: number | string | null;
  size?: string | null;
  error?: string | null;
}

export interface OpenAIVideoDownload {
  video: MediaBinaryAsset;
  thumbnail: MediaBinaryAsset | null;
}

export interface OpenAIAudioVoiceReference {
  audio: MediaBinaryAsset;
  text: string;
}

export interface OpenAIAudioParams {
  model: string;
  description?: string;
  lyrics: string;
  voice?: string;
  language?: string;
  splitGranularity?: "none" | "sentence" | "clause";
  references?: OpenAIAudioVoiceReference[];
  seconds?: number;
  steps?: number;
  guidanceScale?: number;
  seed?: number;
}

export interface OpenAIShapeParams {
  model?: string;
  image: MediaBinaryAsset;
  type?: MediaShapeFormat;
  seed?: number;
  octreeResolution?: number;
  steps?: number;
  guidanceScale?: number;
  volumeDecoding?: MediaVolumeDecoding;
}

export type OpenAIShapeStatus =
  | { status: "processing"; stepsDone?: number; steps?: number }
  | { status: "completed"; shape: MediaBinaryAsset }
  | { status: "error"; message: string };

export interface MediaAudioRequestOptions extends MediaRequestOptions {
  onAudioMade?: (seconds: number) => void;
}

export interface MediaAudioResult extends MediaBinaryAsset {
  seed?: number;
}

export interface GeminiImageParams {
  model: string;
  prompt: string;
  geminiMethod?: GeminiModelMethod;
  referenceImages?: MediaBinaryAsset[];
  mask?: MediaBinaryAsset;
  size?: string;
  aspectRatio?: string;
  negativePrompt?: string;
  seed?: number;
}

export interface GeminiVideoJobStatus {
  status: "in_progress" | "completed" | "failed";
  progress: number | null;
  error?: string;
  downloadUri?: string | null;
  inlineVideoBase64?: string | null;
}

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice(7);
    if (mapped === "0.0.0.0" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped)) return true;
  }
  return false;
};

/** Rejects loopback URLs pointing at Mirador's own HTTP or canvas asset ports while allowing other local/LAN/Tailscale servers. */
export function assertNotMiradorPort(rawUrl: string, forbiddenPorts: readonly number[] = []): URL {
  const parsed = URL.parse(rawUrl);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error("Invalid media server URL (expected http:// or https://).");
  }
  if (forbiddenPorts.length === 0) return parsed;
  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (isLoopbackHost(parsed.hostname) && forbiddenPorts.includes(effectivePort)) {
    throw new Error(`Refusing to call Mirador's own port (${effectivePort}).`);
  }
  return parsed;
}

/** Detects PNG, JPEG, WebP, or GIF from magic bytes. Never accepts SVG, HTML, text, or unknown formats. */
export function detectImageFormat(bytes: Uint8Array): DetectedMediaFormat | null {
  if (bytes.byteLength < 12) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: "png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return { mimeType: "image/webp", ext: "webp" };
  }
  const gif = ascii(bytes, 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") {
    return { mimeType: "image/gif", ext: "gif" };
  }
  return null;
}

const VIDEO_MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "avc1",
  "mp41",
  "mp42",
  "mmp4",
  "mp71",
  "f4v ",
  "M4V ",
  "3gp4",
  "3gp5",
  "3gp6",
  "3g2a",
]);

/** Detects MP4 or QuickTime MOV (ISO-BMFF `ftyp` with video major brand) or WebM (EBML header) from magic bytes. Never accepts HEIC, AVIF, M4A, HTML, text, or unknown formats. */
export function detectVideoFormat(bytes: Uint8Array): DetectedMediaFormat | null {
  if (bytes.byteLength >= 12 && ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (brand === "qt  ") return { mimeType: "video/quicktime", ext: "mov" };
    if (VIDEO_MP4_BRANDS.has(brand)) return { mimeType: "video/mp4", ext: "mp4" };
    return null;
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { mimeType: "video/webm", ext: "webm" };
  }
  return null;
}

/** Detects WAV, MP3, Ogg or FLAC from magic bytes. Never accepts HTML, text, or unknown formats. */
export function detectAudioFormat(bytes: Uint8Array): DetectedMediaFormat | null {
  if (bytes.byteLength >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE") {
    return { mimeType: "audio/wav", ext: "wav" };
  }
  if (bytes.byteLength >= 4 && ascii(bytes, 0, 4) === "fLaC") return { mimeType: "audio/flac", ext: "flac" };
  if (bytes.byteLength >= 4 && ascii(bytes, 0, 4) === "OggS") return { mimeType: "audio/ogg", ext: "ogg" };
  const isMpegFrame = bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  if ((bytes.byteLength >= 3 && ascii(bytes, 0, 3) === "ID3") || isMpegFrame) return { mimeType: "audio/mpeg", ext: "mp3" };
  return null;
}

const OBJ_VERTEX_LINE_PATTERN = /(?:^|\n)v\s+-?\d/;

/** Detects GLB, PLY, binary/ASCII STL, or OBJ 3D shape meshes. Rejects HTML, JSON, images, and arbitrary text. */
export function detectShapeFormat(bytes: Uint8Array): DetectedMediaFormat | null {
  if (bytes.byteLength === 0) return null;
  // GLB binary container header ("glTF" magic + version + length = 12 bytes minimum)
  if (bytes.byteLength >= 12 && ascii(bytes, 0, 4) === "glTF") {
    return { mimeType: "model/gltf-binary", ext: "glb" };
  }
  // Never misclassify known raster images as meshes.
  if (detectImageFormat(bytes)) return null;
  // PLY header starts with "ply\n" or "ply\r\n"
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x70 &&
    bytes[1] === 0x6c &&
    bytes[2] === 0x79 &&
    (bytes[3] === 0x0a || (bytes.byteLength >= 5 && bytes[3] === 0x0d && bytes[4] === 0x0a))
  ) {
    return { mimeType: "model/ply", ext: "ply" };
  }
  // Binary STL: 80-byte header + uint32LE triangle count + 50 bytes per triangle
  if (bytes.byteLength >= 84) {
    const triCount = readUint32(bytes, 80);
    if (triCount > 0 && 84 + triCount * 50 === bytes.byteLength) {
      return { mimeType: "model/stl", ext: "stl" };
    }
  }
  // Text-based mesh formats (ASCII STL, OBJ): decode UTF-8 strictly and reject NULs, HTML/XML, or JSON.
  const sampleLimit = Math.min(bytes.byteLength, 64 * 1024);
  const sample = bytes.subarray(0, sampleLimit);
  if (sample.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: sampleLimit < bytes.byteLength });
  } catch {
    return null;
  }
  const stripped = text.replace(/^\uFEFF/, "").trimStart();
  if (!stripped || stripped.startsWith("<") || stripped.startsWith("{")) return null;
  if (/^solid(?:\s|$)/i.test(stripped) && (/\bfacet\s+normal\b/i.test(text) || /\bendsolid\b/i.test(text))) {
    return { mimeType: "model/stl", ext: "stl" };
  }
  if (OBJ_VERTEX_LINE_PATTERN.test(text)) {
    return { mimeType: "model/obj", ext: "obj" };
  }
  return null;
}

interface WavLayout {
  dataOffset: number;
  byteRate: number;
}

const readUint32 = (bytes: Uint8Array, at: number) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);

/** Where a WAV's samples start and how many bytes a second takes, once enough of its header has arrived. */
export function wavLayout(bytes: Uint8Array): WavLayout | null {
  if (bytes.byteLength < 12 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WAVE") return null;
  let byteRate = 0;
  for (let at = 12; at + 8 <= bytes.byteLength; ) {
    const id = ascii(bytes, at, at + 4);
    const size = readUint32(bytes, at + 4);
    if (id === "data") return byteRate > 0 ? { dataOffset: at + 8, byteRate } : null;
    if (id === "fmt ") {
      if (at + 20 > bytes.byteLength) return null;
      byteRate = readUint32(bytes, at + 16);
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/** A streamed WAV's header states no length (0xFFFFFFFF), which some players refuse; this writes the real sizes in. */
export function withWavLengths(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const layout = wavLayout(bytes);
  if (!layout) return bytes;
  const fixed = new Uint8Array(bytes);
  const view = new DataView(fixed.buffer);
  view.setUint32(4, fixed.byteLength - 8, true);
  view.setUint32(layout.dataOffset - 4, fixed.byteLength - layout.dataOffset, true);
  return fixed;
}

async function assertSafeRedirectUrl(rawUrl: string): Promise<URL> {
  const url = URL.parse(rawUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password || !url.hostname) {
    throw new Error("Refused unsafe cross-origin media redirect URL.");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Refused cross-origin redirect to local host.");
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Refused cross-origin redirect to private or reserved IP address.");
    }
    return url;
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new Error("Could not resolve cross-origin media redirect host.");
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateOrReservedIp(address))) {
    throw new Error("Refused cross-origin redirect to private or reserved IP address.");
  }
  return url;
}

async function readResponseWithin(response: Response, maxBytes: number, label = "Downloaded media"): Promise<Uint8Array> {
  const tooLarge = () => new MediaFatalError(`${label} exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
  const announced = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(announced) && announced > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const bytes = await readStreamWithin(response.body, maxBytes);
  if (!bytes) throw tooLarge();
  return bytes;
}

/** The whole stream, or null as soon as it holds more than `maxBytes`. */
export async function readStreamWithin(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  const reader = stream?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Fetches a media URL with manual redirects, origin-scoped auth headers, SSRF guard on cross-origin hops, and a hard byte cap. */
export async function safeFetchDownload(
  url: string,
  options: {
    authHeaders: Record<string, string>;
    endpointOrigin: string;
    maxBytes: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    allowCrossOriginLoopback?: boolean;
    forbiddenPorts?: readonly number[];
  },
): Promise<{ bytes: Uint8Array; contentType: string; finalUrl: string }> {
  const signal = combineSignals(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS, options.signal);
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = assertNotMiradorPort(currentUrl, options.forbiddenPorts);
    const sameOrigin = parsed.origin === options.endpointOrigin;
    if (!sameOrigin && !options.allowCrossOriginLoopback) {
      await assertSafeRedirectUrl(currentUrl);
    }
    const headers: Record<string, string> = sameOrigin ? { ...options.authHeaders } : {};
    const response = await fetch(parsed.toString(), {
      redirect: "manual",
      headers,
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) {
        throw new Error(`Media download failed after too many or invalid redirects (HTTP ${response.status}).`);
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    if (!response.ok) {
      throw new Error(`Media download failed (HTTP ${response.status}).`);
    }
    const bytes = await readResponseWithin(response, options.maxBytes);
    return {
      bytes,
      contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
      finalUrl: parsed.toString(),
    };
  }
  throw new Error("Media download exceeded maximum redirect count.");
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function cleanErrorFromJson(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.error === "string" && record.error.trim()) return record.error.trim().slice(0, 400);
  if (typeof record.error === "object" && record.error !== null) {
    const nested = (record.error as Record<string, unknown>).message;
    if (typeof nested === "string" && nested.trim()) return nested.trim().slice(0, 400);
  }
  if (typeof record.message === "string" && record.message.trim()) return record.message.trim().slice(0, 400);
  return null;
}

async function readHttpError(label: string, response: Response): Promise<MediaHttpError> {
  const text = await readResponseWithin(response, MAX_ERROR_BODY_BYTES).then(
    (bytes) => new TextDecoder().decode(bytes),
    () => "",
  );
  if (text) {
    try {
      const message = cleanErrorFromJson(JSON.parse(text));
      if (message) return new MediaHttpError(`${label} (HTTP ${response.status}): ${message}`, response.status);
    } catch {
      // Never echo raw HTML or arbitrary non-JSON bodies in error messages.
    }
  }
  return new MediaHttpError(`${label} (HTTP ${response.status}).`, response.status);
}

async function parseJsonStrict(response: Response, label: string, maxBytes = MAX_IMAGE_REPLY_BYTES): Promise<unknown> {
  const text = new TextDecoder().decode(await readResponseWithin(response, maxBytes, `${label} response`));
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON (HTTP ${response.status}).`);
  }
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value.replace(/\s+/g, ""), "base64"));
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function toBlob(asset: MediaBinaryAsset): Blob {
  return new Blob([new Uint8Array(asset.bytes)], { type: asset.mimeType });
}

function toDataUrl(bytes: Uint8Array, mimeType: string): string {
  return `data:${mimeType};base64,${encodeBase64(bytes)}`;
}

function openAIAuthHeaders(endpoint: MediaProviderEndpoint): Record<string, string> {
  const key = endpoint.apiKey.trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

function geminiAuthHeaders(endpoint: MediaProviderEndpoint): Record<string, string> {
  const key = endpoint.apiKey.trim();
  return key ? { "x-goog-api-key": key } : {};
}

function requireBaseUrl(endpoint: MediaProviderEndpoint): string {
  const baseUrl = mediaProviderBaseUrl(endpoint);
  if (!baseUrl) {
    throw new Error(endpoint.provider === "gemini" ? "Gemini API base URL is invalid." : "Media server address is missing.");
  }
  return baseUrl;
}

function requireRootUrl(endpoint: MediaProviderEndpoint): string {
  const rootUrl = mediaProviderRootUrl(endpoint);
  if (!rootUrl) {
    throw new Error("Media server address is missing.");
  }
  return rootUrl;
}

const asBool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const asNum = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const asStr = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const asTuple2 = (value: unknown): [number, number] | undefined =>
  Array.isArray(value) && value.length === 2 && typeof value[0] === "number" && typeof value[1] === "number" && Number.isFinite(value[0]) && Number.isFinite(value[1])
    ? [value[0], value[1]]
    : undefined;
const asNumArray = (value: unknown): number[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const nums = value.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
  return nums.length > 0 ? nums : undefined;
};
const asStrArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const strs = value.map(asStr).filter((item): item is string => item !== undefined);
  return strs.length > 0 ? strs : undefined;
};
const asRebalanceArray = (value: unknown): (boolean | string)[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is boolean | string => typeof item === "boolean" || (typeof item === "string" && item.trim().length > 0));
  return items.length > 0 ? items : undefined;
};
const asAudioKind = (value: unknown): "speech" | "music" | undefined => (value === "speech" || value === "music" ? value : undefined);

function parseRadianceCapabilities(raw: Record<string, unknown>): DiscoveredMediaCapabilities {
  const caps: DiscoveredMediaCapabilities = {};
  const assign = <K extends keyof DiscoveredMediaCapabilities>(key: K, value: DiscoveredMediaCapabilities[K] | undefined) => {
    if (value !== undefined) caps[key] = value;
  };
  // Image
  assign("imageGeneration", asBool(raw.image_generation));
  assign("imageEdit", asBool(raw.image_edit));
  assign("imageEditMask", asBool(raw.image_edit_mask));
  assign("imageTransparent", asBool(raw.image_transparent));
  assign("imageMaxBatch", asNum(raw.image_max_batch));
  assign("imageMaxRefImages", asNum(raw.image_max_ref_images));
  assign("imageSizeMultiple", asNum(raw.image_size_multiple));
  assign("imageDefaultSize", asStr(raw.image_default_size));
  assign("imageDefaultSteps", asNum(raw.image_default_steps));
  assign("imageMaxSteps", asNum(raw.image_max_steps));
  assign("imageFixedSteps", asNum(raw.image_fixed_steps));
  assign("imageNegativePrompt", asBool(raw.image_negative_prompt));
  assign("imageDefaultGuidance", asNum(raw.image_default_guidance));
  assign("imageRecommendedSteps", asTuple2(raw.image_recommended_steps));
  assign("imageRecommendedGuidance", asTuple2(raw.image_recommended_guidance));
  assign("imageMaxOutputPixels", asNum(raw.image_max_output_pixels));
  assign("imageGuidanceOff", asNum(raw.image_guidance_off));
  assign("imageRebalance", asRebalanceArray(raw.image_rebalance));
  assign("imageUpscale", asBool(raw.image_upscale));
  assign("imageMask", asBool(raw.image_mask));
  assign("upscaleScales", asNumArray(raw.upscale_scales));
  assign("upscaleScale", asNum(raw.upscale_scale));
  assign("upscaleLevels", asNum(raw.upscale_levels));
  assign("upscaleDefaultLevel", asNum(raw.upscale_default_level));
  // Video
  assign("videoGeneration", asBool(raw.video_generation));
  assign("videoDefaultSize", asStr(raw.video_default_size));
  assign("videoMinFrames", asNum(raw.video_min_frames));
  assign("videoMaxFrames", asNum(raw.video_max_frames));
  assign("videoFrameStep", asNum(raw.video_frame_step));
  assign("videoFpsNum", asNum(raw.video_fps_num));
  assign("videoFpsDen", asNum(raw.video_fps_den));
  assign("videoImageCond", asBool(raw.video_image_cond));
  assign("videoKeyframes", asBool(raw.video_keyframes));
  assign("videoMaxRefImages", asNum(raw.video_max_ref_images));
  assign("videoMaxRefVideos", asNum(raw.video_max_ref_videos));
  assign("videoMaxRefAudios", asNum(raw.video_max_ref_audios));
  assign("videoGuideAudio", asBool(raw.video_guide_audio));
  assign("videoDefaultSteps", asNum(raw.video_default_steps));
  assign("videoMaxSteps", asNum(raw.video_max_steps));
  assign("videoFixedSteps", asNum(raw.video_fixed_steps));
  assign("videoLatentUpscaleMax", asNum(raw.video_latent_upscale_max));
  assign("videoUpscaleRefineSteps", asNum(raw.video_upscale_refine_steps));
  assign("videoSamplers", asStrArray(raw.video_samplers));
  assign("videoShift", asNum(raw.video_shift));
  assign("videoAudioShift", asNum(raw.video_audio_shift));
  assign("videoUpscale", asBool(raw.video_upscale));
  assign("upscaleMaxFrames", asNum(raw.upscale_max_frames));
  assign("upscaleMaxClipSide", asNum(raw.upscale_max_clip_side));
  assign("upscaleClipSizeMultiple", asNum(raw.upscale_clip_size_multiple));
  assign("videoRecommendedSteps", asTuple2(raw.video_recommended_steps));
  assign("videoRecommendedGuidance", asTuple2(raw.video_recommended_guidance));
  // Audio: `audio` alone is an input modality of chat models, not generation.
  assign("audioGeneration", asBool(raw.audio_generation));
  assign("audioKind", asAudioKind(raw.audio_kind));
  assign("audioMaxSeconds", asNum(raw.audio_max_seconds));
  assign("audioInstructions", asBool(raw.audio_instructions));
  assign("audioInstructionsRequired", asBool(raw.audio_instructions_required));
  assign("audioVoice", asBool(raw.audio_voice));
  assign("audioVoiceLibrary", asBool(raw.audio_voice_library));
  assign("audioMaxReferences", asNum(raw.audio_max_references));
  assign("audioResponseFormats", asStrArray(raw.audio_response_formats));
  // Shape
  assign("shapeGeneration", asBool(raw.shape_generation));
  assign("shapeMaxSteps", asNum(raw.shape_max_steps));
  assign("shapeResolutions", asTuple2(raw.shape_resolutions));
  assign("shapeFormats", asStrArray(raw.shape_formats));
  return caps;
}

const IMAGE_MODEL_PATTERN = /dall-e|gpt-image|qwen-image-edit|qwen-image|flux|sdxl|z-image|imagen|stable-diffusion|moss-image|krea|minimax-h3-image|(?<![a-z])anima(?![a-z])|ideogram/i;
const IMAGE_UPSCALE_PATTERN = /esrgan|realplksr|kandinsky.*(?:image)?sr|\bdat\b/i;
const VIDEO_UPSCALE_PATTERN = /flashvsr|kandinsky[-_. ]*6(?!.*image).*sr|seedvr2/i;
const IMAGE_MASK_PATTERN = /u2net|isnet|is-net/i;
const VIDEO_MODEL_PATTERN = /sora|ltx|wan|minimax-h3(?!-image)|fasth3|veo|kling|cogvideo/i;
const SPEECH_MODEL_PATTERN = /breeze[-_]?tts|fish|drama[-_]?3|ming[-_. ]*3.*tts|voxcpm|\btts\b/i;
const MUSIC_MODEL_PATTERN = /music|song|lyria|stable-audio|ace-step|audioldm/i;
const SHAPE_MODEL_PATTERN = /hunyuan3d/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Discovers image, video and sound models from an OpenAI-compatible or Radiance `/v1/models` endpoint. */
export async function discoverOpenAIModels(
  endpoint: MediaProviderEndpoint,
  source: "shared" | "video",
  options: MediaRequestOptions = {},
): Promise<DiscoveredMediaModel[]> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/models`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", ...openAIAuthHeaders(endpoint) },
    signal: combineSignals(DISCOVER_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("Model discovery failed", response);
  const payload = await parseJsonStrict(response, "Model discovery");
  const rawList = Array.isArray(payload) ? payload : isPlainObject(payload) && Array.isArray(payload.data) ? payload.data : null;
  if (!rawList) throw new Error("Model discovery returned an unexpected response shape.");

  const entries = rawList.filter((item): item is Record<string, unknown> => isPlainObject(item) && typeof item.id === "string" && item.id.trim().length > 0);
  const hasCapabilities = entries.some((entry) => isPlainObject(entry.capabilities));

  if (hasCapabilities) {
    const models: DiscoveredMediaModel[] = [];
    for (const entry of entries) {
      const id = (entry.id as string).trim();
      const rawCaps = isPlainObject(entry.capabilities) ? entry.capabilities : {};
      const capabilities = parseRadianceCapabilities(rawCaps);
      const kinds: MediaKind[] = [];
      if (capabilities.imageGeneration === true || capabilities.imageUpscale === true || capabilities.imageMask === true) {
        kinds.push("image");
      }
      if (capabilities.videoGeneration === true || capabilities.videoUpscale === true) kinds.push("video");
      if (capabilities.audioGeneration === true) kinds.push("audio");
      if (capabilities.shapeGeneration === true) kinds.push("shape");
      if (kinds.length === 0) continue;
      models.push({
        id,
        ...(asStr(entry.display_name ?? entry.label) && { label: asStr(entry.display_name ?? entry.label) }),
        ...(asStr(entry.owned_by) && { ownedBy: asStr(entry.owned_by) }),
        provider: "openai",
        source,
        kinds,
        capabilities,
      });
    }
    return models;
  }

  const classified: DiscoveredMediaModel[] = [];
  for (const entry of entries) {
    const id = (entry.id as string).trim();
    const kinds: MediaKind[] = [];
    const isImageGen = IMAGE_MODEL_PATTERN.test(id);
    const isVideoUpscale = VIDEO_UPSCALE_PATTERN.test(id);
    const isImageUpscale = IMAGE_UPSCALE_PATTERN.test(id) || isVideoUpscale;
    const isImageMask = IMAGE_MASK_PATTERN.test(id);
    const isVideoGen = VIDEO_MODEL_PATTERN.test(id);
    const isSpeechGen = SPEECH_MODEL_PATTERN.test(id);
    const isMusicGen = MUSIC_MODEL_PATTERN.test(id);
    const isShapeGen = SHAPE_MODEL_PATTERN.test(id);
    const isAudioGen = isSpeechGen || isMusicGen;
    const inferredAudioKind = isSpeechGen && !isMusicGen ? "speech" : isMusicGen && !isSpeechGen ? "music" : undefined;
    if (isImageGen || isImageUpscale || isImageMask) kinds.push("image");
    if (isVideoGen || isVideoUpscale) kinds.push("video");
    if (isAudioGen) kinds.push("audio");
    if (isShapeGen) kinds.push("shape");
    if (kinds.length === 0) continue;
    classified.push({
      id,
      ...(asStr(entry.display_name ?? entry.label) && { label: asStr(entry.display_name ?? entry.label) }),
      ...(asStr(entry.owned_by) && { ownedBy: asStr(entry.owned_by) }),
      provider: "openai",
      source,
      kinds,
      capabilities: {
        ...(isImageGen && { imageGeneration: true }),
        ...(isImageUpscale && { imageUpscale: true }),
        ...(isImageMask && { imageMask: true }),
        ...(isVideoGen && { videoGeneration: true }),
        ...(isVideoUpscale && { videoUpscale: true }),
        ...(isAudioGen && { audioGeneration: true }),
        ...(inferredAudioKind && { audioKind: inferredAudioKind }),
        ...(isShapeGen && { shapeGeneration: true }),
      },
    });
  }
  if (classified.length > 0) return classified;

  return entries.map((entry) => ({
    id: (entry.id as string).trim(),
    ...(asStr(entry.display_name ?? entry.label) && { label: asStr(entry.display_name ?? entry.label) }),
    ...(asStr(entry.owned_by) && { ownedBy: asStr(entry.owned_by) }),
    provider: "openai" as const,
    source,
    kinds: ["image", "video"] as MediaKind[],
    capabilities: { imageGeneration: true, videoGeneration: true },
  }));
}

interface ParsedImageStreamResult {
  b64Json: string | null;
  revisedPrompt?: string;
  seed?: number;
}

async function consumeOpenAIImageSse(
  response: Response,
  fallbackFormat: string | undefined,
  onPartial?: (dataUrl: string, index: number) => void,
): Promise<ParsedImageStreamResult> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Image generation stream ended with no response body.");
  const decoder = new TextDecoder();
  const frameEnd = /\r?\n\r?\n/;
  let buffer = "";
  // Searching all of the buffer on every chunk would take half a minute for a large image.
  let endOfPreviousText = "";
  let completed: ParsedImageStreamResult = { b64Json: null };

  const handleFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n").trim();
    if (rawData === "[DONE]") return;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawData);
      if (!isPlainObject(parsed)) return;
      payload = parsed;
    } catch {
      return;
    }
    const type = eventName || (typeof payload.type === "string" ? payload.type : "");
    if (type === "error") {
      throw new Error(cleanErrorFromJson(payload) ?? "Image generation stream failed.");
    }
    if (type === "image_generation.partial_image" || type === "image_edit.partial_image") {
      if (onPartial && typeof payload.b64_json === "string" && payload.b64_json.trim()) {
        const bytes = decodeBase64(payload.b64_json);
        const detected = detectImageFormat(bytes);
        if (!detected) return;
        const idx = typeof payload.partial_image_index === "number" ? payload.partial_image_index : 0;
        const mime = detected.mimeType || (fallbackFormat === "jpeg" ? "image/jpeg" : fallbackFormat === "webp" ? "image/webp" : "image/png");
        onPartial(toDataUrl(bytes, mime), idx);
      }
      return;
    }
    if (type === "image_generation.completed" || type === "image_edit.completed") {
      if (typeof payload.b64_json === "string" && payload.b64_json.trim()) {
        completed = {
          b64Json: payload.b64_json,
          ...(typeof payload.revised_prompt === "string" && { revisedPrompt: payload.revised_prompt }),
          ...(typeof payload.seed === "number" && Number.isFinite(payload.seed) && { seed: payload.seed }),
        };
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      buffer += text;
      const newestText = endOfPreviousText + text;
      endOfPreviousText = newestText.slice(-3);
      let match: RegExpExecArray | null;
      while (frameEnd.test(newestText) && (match = frameEnd.exec(buffer)) !== null) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        handleFrame(frame);
      }
      if (buffer.length > MAX_IMAGE_REPLY_BYTES) {
        await reader.cancel();
        throw new MediaFatalError("Image generation stream sent an event larger than an image may be.");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleFrame(buffer);
  } finally {
    reader.releaseLock();
  }
  return completed;
}

async function resolveOpenAIImageResponse(
  endpoint: MediaProviderEndpoint,
  response: Response,
  outputFormat: string | undefined,
  options: MediaImageRequestOptions,
): Promise<MediaImageResult> {
  const baseUrl = requireBaseUrl(endpoint);
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  let bytes: Uint8Array;
  let revisedPrompt: string | undefined;
  let seed: number | undefined;
  let size: string | undefined;
  let scale: number | undefined;
  let creativity: number | undefined;

  if (contentType.includes("text/event-stream")) {
    const streamed = await consumeOpenAIImageSse(response, outputFormat, options.onPartial);
    if (!streamed.b64Json) throw new Error("Image generation stream completed without image data.");
    bytes = decodeBase64(streamed.b64Json);
    revisedPrompt = streamed.revisedPrompt;
    seed = streamed.seed;
  } else {
    const payload = await parseJsonStrict(response, "Image generation");
    if (!isPlainObject(payload) || !Array.isArray(payload.data) || !isPlainObject(payload.data[0])) {
      throw new Error("Image generation returned no image data.");
    }
    if (typeof payload.size === "string" && payload.size.trim()) size = payload.size.trim();
    if (typeof payload.scale === "number" && Number.isFinite(payload.scale)) scale = payload.scale;
    if (typeof payload.creativity === "number" && Number.isFinite(payload.creativity)) creativity = payload.creativity;
    const first = payload.data[0];
    if (typeof first.revised_prompt === "string") revisedPrompt = first.revised_prompt;
    if (typeof first.seed === "number" && Number.isFinite(first.seed)) seed = first.seed;
    if (typeof first.b64_json === "string" && first.b64_json.trim()) {
      bytes = decodeBase64(first.b64_json);
    } else if (typeof first.url === "string" && first.url.trim()) {
      const downloaded = await safeFetchDownload(first.url.trim(), {
        authHeaders: openAIAuthHeaders(endpoint),
        endpointOrigin: new URL(baseUrl).origin,
        maxBytes: MAX_MEDIA_LIBRARY_IMAGE_REF_BYTES,
        signal: options.signal,
        allowCrossOriginLoopback: options.allowCrossOriginLoopback,
        forbiddenPorts: options.forbiddenPorts,
      });
      bytes = downloaded.bytes;
    } else {
      throw new Error("Image generation response contained neither image bytes nor URL.");
    }
  }

  const detected = detectImageFormat(bytes);
  if (!detected) throw new Error("Provider returned unsupported or invalid image data.");
  return {
    bytes,
    mimeType: detected.mimeType,
    ext: detected.ext,
    ...(revisedPrompt !== undefined && { revisedPrompt }),
    ...(seed !== undefined && { seed }),
    ...(size !== undefined && { size }),
    ...(scale !== undefined && { scale }),
    ...(creativity !== undefined && { creativity }),
  };
}

/** Generates an image via OpenAI / Radiance `POST /v1/images/generations` with optional SSE partial previews and automatic non-streaming fallback. */
export async function generateOpenAIImage(
  endpoint: MediaProviderEndpoint,
  params: OpenAIImageGenerateParams,
  options: MediaImageRequestOptions = {},
): Promise<MediaImageResult> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/images/generations`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const buildBody = (stream: boolean) => {
    const body: Record<string, unknown> = {
      model: params.model,
      prompt: params.prompt,
      n: 1,
    };
    if (params.size) body.size = params.size;
    if (params.steps !== undefined) body.num_inference_steps = params.steps;
    if (params.guidanceScale !== undefined) body.guidance_scale = params.guidanceScale;
    if (params.negativePrompt) body.negative_prompt = params.negativePrompt;
    if (params.seed !== undefined) body.seed = params.seed;
    if (params.background) body.background = params.background;
    if (params.outputFormat) body.output_format = params.outputFormat;
    if (params.rebalance !== undefined) body.rebalance = params.rebalance;
    if (stream) {
      body.stream = true;
      body.partial_images = 3;
    }
    return JSON.stringify(body);
  };

  const wantStream = Boolean(options.onPartial);
  let response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", ...openAIAuthHeaders(endpoint) },
    body: buildBody(wantStream),
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (wantStream && (response.status === 400 || response.status === 422)) {
    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...openAIAuthHeaders(endpoint) },
      body: buildBody(false),
      signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
    });
  }
  if (!response.ok) throw await readHttpError("Image generation failed", response);
  return resolveOpenAIImageResponse(endpoint, response, params.outputFormat, options);
}

/** Edits one or more images via OpenAI / Radiance `POST /v1/images/edits` with optional mask, SSE previews, and non-streaming fallback. */
export async function editOpenAIImage(
  endpoint: MediaProviderEndpoint,
  params: OpenAIImageEditParams,
  options: MediaImageRequestOptions = {},
): Promise<MediaImageResult> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/images/edits`;
  assertNotMiradorPort(url, options.forbiddenPorts);
  if (params.images.length === 0) throw new Error("At least one reference image is required for image editing.");

  const buildForm = (stream: boolean) => {
    const form = new FormData();
    form.append("model", params.model);
    form.append("prompt", params.prompt);
    form.append("n", "1");
    const fieldName = params.images.length === 1 ? "image" : "image[]";
    params.images.forEach((img, index) => {
      form.append(fieldName, toBlob(img), `image-${index}.${img.ext}`);
    });
    if (params.mask) {
      form.append("mask", toBlob(params.mask), `mask.${params.mask.ext}`);
    }
    if (params.size) form.append("size", params.size);
    if (params.steps !== undefined) form.append("num_inference_steps", String(params.steps));
    if (params.guidanceScale !== undefined) form.append("guidance_scale", String(params.guidanceScale));
    if (params.negativePrompt) form.append("negative_prompt", params.negativePrompt);
    if (params.seed !== undefined) form.append("seed", String(params.seed));
    if (params.background) form.append("background", params.background);
    if (params.outputFormat) form.append("output_format", params.outputFormat);
    if (params.rebalance !== undefined) form.append("rebalance", String(params.rebalance));
    if (stream) {
      form.append("stream", "true");
      form.append("partial_images", "3");
    }
    return form;
  };

  const wantStream = Boolean(options.onPartial);
  let response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { ...openAIAuthHeaders(endpoint) },
    body: buildForm(wantStream),
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (wantStream && (response.status === 400 || response.status === 422)) {
    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { ...openAIAuthHeaders(endpoint) },
      body: buildForm(false),
      signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
    });
  }
  if (!response.ok) throw await readHttpError("Image edit failed", response);
  return resolveOpenAIImageResponse(endpoint, response, params.outputFormat, options);
}

/** Upscales a single image via Radiance `POST /v1/images/edits` filter mode (no prompt, no stream, no partial_images, no n). */
export async function upscaleOpenAIImage(
  endpoint: MediaProviderEndpoint,
  params: OpenAIImageUpscaleParams,
  options: MediaRequestOptions = {},
): Promise<MediaImageResult> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/images/edits`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const form = new FormData();
  form.append("model", params.model);
  form.append("image", toBlob(params.image), `image.${params.image.ext}`);
  if (params.scale !== undefined) form.append("scale", String(params.scale));
  if (params.outscale !== undefined) form.append("outscale", String(params.outscale));
  else if (params.size) form.append("size", params.size);
  if (params.creativity !== undefined) form.append("creativity", String(params.creativity));
  if (params.outputFormat) form.append("output_format", params.outputFormat);

  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { ...openAIAuthHeaders(endpoint) },
    body: form,
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("Image upscale failed", response);
  return resolveOpenAIImageResponse(endpoint, response, params.outputFormat, options);
}

/** Creates a subject cutout or greyscale mask via Radiance `POST /v1/images/mask`. */
export async function maskOpenAIImage(
  endpoint: MediaProviderEndpoint,
  params: OpenAIImageMaskParams,
  options: MediaRequestOptions = {},
): Promise<MediaImageResult> {
  const background = params.background ?? "transparent";
  if (background === "transparent" && params.outputFormat === "jpeg") {
    throw new Error("JPEG does not support a transparent background. Use PNG or WebP.");
  }
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/images/mask`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const form = new FormData();
  form.append("model", params.model);
  form.append("image", toBlob(params.image), `image.${params.image.ext}`);
  form.append("background", background);
  if (params.outputFormat) form.append("output_format", params.outputFormat);
  form.append("response_format", "b64_json");

  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { ...openAIAuthHeaders(endpoint) },
    body: form,
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("Subject mask failed", response);
  return resolveOpenAIImageResponse(endpoint, response, params.outputFormat, options);
}

async function readAudioStream(response: Response, onAudioMade?: (seconds: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const announced = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(announced) && announced > MAX_MEDIA_AUDIO_BYTES) {
    throw new Error(`Generated sound exceeds maximum allowed size (${Math.round(MAX_MEDIA_AUDIO_BYTES / (1024 * 1024))} MB).`);
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let layout: WavLayout | null = null;
  let head = new Uint8Array();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_MEDIA_AUDIO_BYTES) {
        await reader.cancel();
        throw new Error(`Generated sound exceeds maximum allowed size (${Math.round(MAX_MEDIA_AUDIO_BYTES / (1024 * 1024))} MB).`);
      }
      chunks.push(value);
      if (!layout && head.byteLength < 4096) {
        head = concatBytes([head, value]);
        layout = wavLayout(head);
      }
      if (layout && onAudioMade && total > layout.dataOffset) onAudioMade((total - layout.dataOffset) / layout.byteRate);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Lists voice-library entries from OpenAI / Radiance `GET /v1/audio/voices?model=<id>`. Returns `[]` on 404/501. */
export async function listOpenAIAudioVoices(
  endpoint: MediaProviderEndpoint,
  model?: string,
  options: MediaRequestOptions = {},
): Promise<string[]> {
  const baseUrl = requireBaseUrl(endpoint);
  const trimmedModel = model?.trim() ?? "";
  const url = trimmedModel
    ? `${baseUrl}/audio/voices?model=${encodeURIComponent(trimmedModel)}`
    : `${baseUrl}/audio/voices`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", ...openAIAuthHeaders(endpoint) },
    signal: combineSignals(DISCOVER_TIMEOUT_MS, options.signal),
  });
  if (response.status === 404 || response.status === 501) return [];
  if (!response.ok) throw await readHttpError("Audio voice discovery failed", response);
  const payload = await parseJsonStrict(response, "Audio voice discovery");
  if (!isPlainObject(payload) || !Array.isArray(payload.voices)) return [];
  return payload.voices
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

/**
 * Makes a song or speech via OpenAI / Radiance `POST /v1/audio/speech`: `input` carries the lyrics (or the words
 * to speak), `instructions` the description (omitted when empty). Asks for the WAV as it is made, which keeps a long
 * song's connection busy and reports progress, and falls back to the whole file when the server refuses the stream
 * field. Sends only fields Radiance reads, since it refuses any other.
 */
export async function generateOpenAIAudio(
  endpoint: MediaProviderEndpoint,
  params: OpenAIAudioParams,
  options: MediaAudioRequestOptions = {},
): Promise<MediaAudioResult> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/audio/speech`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const buildBody = (stream: boolean) => {
    const body: Record<string, unknown> = {
      model: params.model,
      input: params.lyrics,
      response_format: "wav",
    };
    const instructions = params.description?.trim();
    if (instructions) body.instructions = instructions;
    const voice = params.voice?.trim();
    if (voice) body.voice = voice;
    const language = params.language?.trim();
    if (language) body.language = language;
    if (params.splitGranularity) body.split_granularity = params.splitGranularity;
    if (params.references && params.references.length > 0) {
      body.references = params.references.map((ref) => ({
        audio: toDataUrl(ref.audio.bytes, ref.audio.mimeType),
        text: ref.text,
      }));
    }
    if (params.seconds !== undefined) body.duration = params.seconds;
    if (params.steps !== undefined) body.num_inference_steps = params.steps;
    if (params.guidanceScale !== undefined) body.guidance_scale = params.guidanceScale;
    if (params.seed !== undefined) body.seed = params.seed;
    if (stream) body.stream_format = "audio";
    return JSON.stringify(body);
  };
  const post = (stream: boolean) =>
    fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...openAIAuthHeaders(endpoint) },
      body: buildBody(stream),
      signal: combineSignals(AUDIO_REQUEST_TIMEOUT_MS, options.signal),
      timeout: AUDIO_IDLE_TIMEOUT_MS,
    });

  let response = await post(true);
  if (response.status === 400 || response.status === 422) {
    await response.body?.cancel().catch(() => {});
    response = await post(false);
  }
  if (!response.ok) throw await readHttpError("Sound generation failed", response);

  const bytes = await readAudioStream(response, options.onAudioMade);
  const detected = detectAudioFormat(bytes);
  if (!detected) throw new Error("Provider returned unsupported or invalid audio data.");
  const seedHeader = response.headers.get("x-seed");
  const seed = seedHeader === null || seedHeader.trim() === "" ? Number.NaN : Number(seedHeader);
  return {
    bytes: detected.ext === "wav" ? withWavLengths(bytes) : bytes,
    mimeType: detected.mimeType,
    ext: detected.ext,
    ...(Number.isSafeInteger(seed) && { seed }),
  };
}

/** Builds strictly-vetted JSON body for Radiance 3D shape routes (`shapes.cpp:vet_known_fields`). */
function buildOpenAIShapeBody(params: OpenAIShapeParams): string {
  const body: Record<string, unknown> = {
    image: toDataUrl(params.image.bytes, params.image.mimeType),
    type: params.type ?? "glb",
  };
  const model = params.model?.trim();
  if (model) body.model = model;
  if (params.seed !== undefined) body.seed = Math.trunc(params.seed);
  if (params.octreeResolution !== undefined) body.octree_resolution = Math.trunc(params.octreeResolution);
  if (params.steps !== undefined) body.num_inference_steps = Math.trunc(params.steps);
  if (params.guidanceScale !== undefined && Number.isFinite(params.guidanceScale) && params.guidanceScale >= 0) {
    body.guidance_scale = params.guidanceScale;
  }
  if (params.volumeDecoding !== undefined) body.volume_decoding = params.volumeDecoding;
  return JSON.stringify(body);
}

/** Starts an async 3D shape job via Radiance `POST ${rootUrl}/send` (server root, NOT `/v1`). */
export async function sendOpenAIShape(
  endpoint: MediaProviderEndpoint,
  params: OpenAIShapeParams,
  options: MediaRequestOptions = {},
): Promise<{ uid: string }> {
  const rootUrl = requireRootUrl(endpoint);
  const url = `${rootUrl}/send`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", ...openAIAuthHeaders(endpoint) },
    body: buildOpenAIShapeBody(params),
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("3D shape generation failed", response);
  const payload = await parseJsonStrict(response, "3D shape generation");
  if (!isPlainObject(payload) || typeof payload.uid !== "string" || !payload.uid.trim()) {
    throw new Error("3D shape job response did not include a uid.");
  }
  return { uid: payload.uid.trim() };
}

/** Parses and validates a Radiance `/status/:uid` JSON payload with a hard decoded byte cap. */
export function parseOpenAIShapeStatus(payload: unknown, maxBytes = MAX_MEDIA_SHAPE_BYTES): OpenAIShapeStatus {
  if (!isPlainObject(payload) || typeof payload.status !== "string") {
    throw new MediaFatalError("3D shape status response did not include a status.");
  }
  const status = payload.status.toLowerCase();
  if (status === "processing" || status === "queued" || status === "pending") {
    const stepsDone = asNum(payload.steps_done);
    const steps = asNum(payload.steps);
    return {
      status: "processing",
      ...(stepsDone !== undefined && { stepsDone }),
      ...(steps !== undefined && { steps }),
    };
  }
  if (status === "completed") {
    if (typeof payload.model_base64 !== "string" || !payload.model_base64.trim()) {
      throw new MediaFatalError("3D shape completed without model_base64 data.");
    }
    const compact = payload.model_base64.replace(/\s+/g, "");
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    if (compact.length * 0.75 > maxBytes + 4) {
      throw new MediaFatalError(`Generated 3D shape exceeds maximum allowed size (${maxMb >= 1 ? `${maxMb} MB` : `${maxBytes} B`}).`);
    }
    const bytes = new Uint8Array(Buffer.from(compact, "base64"));
    if (bytes.byteLength > maxBytes) {
      throw new MediaFatalError(`Generated 3D shape exceeds maximum allowed size (${maxMb >= 1 ? `${maxMb} MB` : `${maxBytes} B`}).`);
    }
    const detected = detectShapeFormat(bytes);
    if (!detected) {
      throw new MediaFatalError("Provider returned unsupported or invalid 3D shape data.");
    }
    return {
      status: "completed",
      shape: { bytes, mimeType: detected.mimeType, ext: detected.ext },
    };
  }
  if (status === "error" || status === "failed") {
    return {
      status: "error",
      message: cleanErrorFromJson(payload) ?? "3D shape generation failed.",
    };
  }
  throw new MediaFatalError(`Unexpected 3D shape job status: ${payload.status}`);
}

/**
 * Polls a Radiance 3D shape job via `GET ${rootUrl}/status/${uid}` (NO `?model=` query param so
 * Radiance's `Front::forward` never wakes cold models).
 */
export async function getOpenAIShapeStatus(
  endpoint: MediaProviderEndpoint,
  uid: string,
  options: MediaRequestOptions = {},
): Promise<OpenAIShapeStatus> {
  const rootUrl = requireRootUrl(endpoint);
  const url = `${rootUrl}/status/${encodeURIComponent(uid)}`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", ...openAIAuthHeaders(endpoint) },
    signal: combineSignals(DOWNLOAD_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("3D shape status check failed", response);

  const maxResponseBytes = Math.ceil((MAX_MEDIA_SHAPE_BYTES * 4) / 3) + 64 * 1024;
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readResponseWithin(response, maxResponseBytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/exceeds maximum allowed size/i.test(message)) {
      throw new MediaFatalError(message);
    }
    throw error;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8").decode(rawBytes));
  } catch {
    throw new MediaFatalError(`3D shape status returned invalid JSON (HTTP ${response.status}).`);
  }
  return parseOpenAIShapeStatus(payload, MAX_MEDIA_SHAPE_BYTES);
}

/** Sync fallback for Radiance 3D shape generation via `POST ${rootUrl}/generate` (returns raw mesh bytes). */
export async function generateOpenAIShape(
  endpoint: MediaProviderEndpoint,
  params: OpenAIShapeParams,
  options: MediaRequestOptions = {},
): Promise<MediaBinaryAsset> {
  const rootUrl = requireRootUrl(endpoint);
  const url = `${rootUrl}/generate`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", ...openAIAuthHeaders(endpoint) },
    body: buildOpenAIShapeBody(params),
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("3D shape generation failed", response);
  const bytes = await readResponseWithin(response, MAX_MEDIA_SHAPE_BYTES);
  const detected = detectShapeFormat(bytes);
  if (!detected) {
    throw new Error("Provider returned unsupported or invalid 3D shape data.");
  }
  return { bytes, mimeType: detected.mimeType, ext: detected.ext };
}

function parseOpenAIVideoJob(payload: unknown): OpenAIVideoJob {
  if (!isPlainObject(payload) || typeof payload.id !== "string" || !payload.id.trim()) {
    throw new Error("Video job response did not include a job id.");
  }
  const error = cleanErrorFromJson(payload);
  return {
    id: payload.id.trim(),
    status: typeof payload.status === "string" ? payload.status : "queued",
    progress: typeof payload.progress === "number" && Number.isFinite(payload.progress) ? payload.progress : null,
    seconds: typeof payload.seconds === "number" || typeof payload.seconds === "string" ? payload.seconds : null,
    size: typeof payload.size === "string" ? payload.size : null,
    error,
  };
}

/** Creates an asynchronous video generation job via OpenAI / Radiance `POST /v1/videos`. */
export async function createOpenAIVideo(
  endpoint: MediaProviderEndpoint,
  params: MediaVideoCreateParams,
  options: MediaRequestOptions = {},
): Promise<OpenAIVideoJob> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/videos`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const hasFrames = Boolean(params.inputImage || params.lastFrame);
  const refImages = params.referenceImages ?? [];
  const refVideos = params.referenceVideos ?? [];
  const refAudios = params.referenceAudios ?? [];
  const hasRefs = refImages.length > 0 || refVideos.length > 0 || refAudios.length > 0;
  if (hasRefs && hasFrames) {
    throw new Error("Cannot mix keyframe images (first/last frame) with reference media (ref2va).");
  }
  const useMultipart = hasFrames || hasRefs || Boolean(params.guideAudio);
  const includeUpscaleRefineSteps =
    params.upscaleRefineSteps !== undefined && params.latentUpscale !== undefined && params.latentUpscale > 1;
  let response: Response;
  if (useMultipart) {
    const form = new FormData();
    form.append("model", params.model);
    form.append("prompt", params.prompt);
    if (params.inputImage && params.lastFrame) {
      form.append("first_frame", toBlob(params.inputImage), `first.${params.inputImage.ext}`);
      form.append("last_frame", toBlob(params.lastFrame), `last.${params.lastFrame.ext}`);
    } else if (params.inputImage) {
      const partName = params.useKeyframeForSingleImage ? "first_frame" : "input_reference";
      form.append(partName, toBlob(params.inputImage), `input.${params.inputImage.ext}`);
    } else if (params.lastFrame) {
      form.append("last_frame", toBlob(params.lastFrame), `last.${params.lastFrame.ext}`);
    }
    if (hasRefs) {
      form.append("task", "ref2va");
      refImages.forEach((img, index) => {
        form.append(`ref_image_${index + 1}`, toBlob(img), `ref-image-${index + 1}.${img.ext}`);
      });
      refVideos.forEach((vid, index) => {
        form.append(`ref_video_${index + 1}`, toBlob(vid), `ref-video-${index + 1}.${vid.ext}`);
      });
      refAudios.forEach((aud, index) => {
        form.append(`ref_audio_${index + 1}`, toBlob(aud), `ref-audio-${index + 1}.${aud.ext}`);
      });
    }
    if (params.guideAudio) {
      form.append("guide_audio", toBlob(params.guideAudio), `guide-audio.${params.guideAudio.ext}`);
      if (params.guideFrame !== undefined) form.append("guide_frame", String(Math.trunc(params.guideFrame)));
    }
    if (params.seconds !== undefined) form.append("seconds", String(params.seconds));
    if (params.size) form.append("size", params.size);
    else if (params.aspectRatio) form.append("target", JSON.stringify({ aspect_ratio: params.aspectRatio }));
    if (params.seed !== undefined) form.append("seed", String(params.seed));
    if (params.steps !== undefined) form.append("num_inference_steps", String(params.steps));
    if (params.negativePrompt) form.append("negative_prompt", params.negativePrompt);
    if (params.guidanceScale !== undefined) form.append("guidance_scale", String(params.guidanceScale));
    if (params.decoder) form.append("decoder", params.decoder);
    if (params.latentUpscale !== undefined) form.append("latent_upscale", String(params.latentUpscale));
    if (includeUpscaleRefineSteps) form.append("upscale_refine_steps", String(params.upscaleRefineSteps));
    if (params.sampler) form.append("sampler", params.sampler);

    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { ...openAIAuthHeaders(endpoint) },
      body: form,
      signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
    });
  } else {
    const body: Record<string, unknown> = {
      model: params.model,
      prompt: params.prompt,
    };
    if (params.seconds !== undefined) body.seconds = params.seconds;
    if (params.size) body.size = params.size;
    else if (params.aspectRatio) body.target = { aspect_ratio: params.aspectRatio };
    if (params.seed !== undefined) body.seed = params.seed;
    if (params.steps !== undefined) body.num_inference_steps = params.steps;
    if (params.negativePrompt) body.negative_prompt = params.negativePrompt;
    if (params.guidanceScale !== undefined) body.guidance_scale = params.guidanceScale;
    if (params.decoder) body.decoder = params.decoder;
    if (params.latentUpscale !== undefined) body.latent_upscale = params.latentUpscale;
    if (includeUpscaleRefineSteps) body.upscale_refine_steps = params.upscaleRefineSteps;
    if (params.sampler) body.sampler = params.sampler;

    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...openAIAuthHeaders(endpoint) },
      body: JSON.stringify(body),
      signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
    });
  }
  if (!response.ok) throw await readHttpError("Video generation failed", response);
  return parseOpenAIVideoJob(await parseJsonStrict(response, "Video generation"));
}

/** Upscales a single MP4 or MOV video clip via Radiance `POST /v1/videos` restoration mode (no prompt, no outscale). */
export async function upscaleOpenAIVideo(
  endpoint: MediaProviderEndpoint,
  params: OpenAIVideoUpscaleParams,
  options: MediaRequestOptions = {},
): Promise<OpenAIVideoJob> {
  if (params.scale !== undefined && (!Number.isInteger(params.scale) || ![1, 2, 4].includes(params.scale))) {
    throw new Error("Video upscale factor must be 1, 2, or 4.");
  }
  if (params.video.mimeType !== "video/mp4" && params.video.mimeType !== "video/quicktime") {
    throw new Error("Video upscaling requires an MP4 or MOV video (WebM is not supported).");
  }
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/videos`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const form = new FormData();
  form.append("model", params.model);
  form.append("input_reference", toBlob(params.video), `input.${params.video.ext}`);
  if (params.scale !== undefined) form.append("scale", String(params.scale));
  if (params.size) form.append("size", params.size);
  if (params.seed !== undefined) form.append("seed", String(params.seed));

  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { ...openAIAuthHeaders(endpoint) },
    body: form,
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("Video upscale failed", response);
  return parseOpenAIVideoJob(await parseJsonStrict(response, "Video upscale"));
}

/** Checks status/progress of an OpenAI / Radiance video generation job. */
export async function getOpenAIVideoJob(
  endpoint: MediaProviderEndpoint,
  jobId: string,
  options: MediaRequestOptions = {},
): Promise<OpenAIVideoJob> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/videos/${encodeURIComponent(jobId)}`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", ...openAIAuthHeaders(endpoint) },
    signal: combineSignals(VIDEO_STATUS_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("Video job status check failed", response);
  return parseOpenAIVideoJob(await parseJsonStrict(response, "Video job status"));
}

/** Best-effort cancel for an OpenAI / Radiance video generation job. */
export async function cancelOpenAIVideoJob(
  endpoint: MediaProviderEndpoint,
  jobId: string,
  options: MediaRequestOptions = {},
): Promise<void> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/videos/${encodeURIComponent(jobId)}`;
  try {
    assertNotMiradorPort(url, options.forbiddenPorts);
    await fetch(url, {
      method: "DELETE",
      redirect: "error",
      headers: { ...openAIAuthHeaders(endpoint) },
      signal: combineSignals(VIDEO_STATUS_TIMEOUT_MS, options.signal),
    });
  } catch {
    // Best-effort cancellation.
  }
}

/** Downloads a completed OpenAI / Radiance video and its optional thumbnail. */
export async function downloadOpenAIVideo(
  endpoint: MediaProviderEndpoint,
  jobId: string,
  options: MediaRequestOptions = {},
): Promise<OpenAIVideoDownload> {
  const baseUrl = requireBaseUrl(endpoint);
  const endpointOrigin = new URL(baseUrl).origin;
  const authHeaders = openAIAuthHeaders(endpoint);
  const encodedId = encodeURIComponent(jobId);

  const videoRes = await safeFetchDownload(`${baseUrl}/videos/${encodedId}/content`, {
    authHeaders,
    endpointOrigin,
    maxBytes: MAX_MEDIA_VIDEO_BYTES,
    signal: options.signal,
    allowCrossOriginLoopback: options.allowCrossOriginLoopback,
    forbiddenPorts: options.forbiddenPorts,
  });
  const videoFormat = detectVideoFormat(videoRes.bytes);
  if (!videoFormat) throw new Error("Provider returned unsupported or invalid video data.");

  let thumbnail: MediaBinaryAsset | null = null;
  try {
    const thumbRes = await safeFetchDownload(`${baseUrl}/videos/${encodedId}/content?variant=thumbnail`, {
      authHeaders,
      endpointOrigin,
      maxBytes: MAX_MEDIA_IMAGE_BYTES,
      signal: options.signal,
      allowCrossOriginLoopback: options.allowCrossOriginLoopback,
      forbiddenPorts: options.forbiddenPorts,
    });
    const thumbFormat = detectImageFormat(thumbRes.bytes);
    if (thumbFormat) {
      thumbnail = { bytes: thumbRes.bytes, mimeType: thumbFormat.mimeType, ext: thumbFormat.ext };
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
    thumbnail = null;
  }

  return {
    video: { bytes: videoRes.bytes, mimeType: videoFormat.mimeType, ext: videoFormat.ext },
    thumbnail,
  };
}

// ---------------------------------------------------------------------------
// Google Gemini API provider
// ---------------------------------------------------------------------------

const GEMINI_OPERATION_PATTERN = /^(models\/[a-zA-Z0-9_.-]+\/)?operations\/[a-zA-Z0-9_.-]+$/;

export function assertSafeGeminiOperationName(operationName: string): string {
  const trimmed = operationName.trim();
  if (!trimmed || trimmed.includes("..") || !GEMINI_OPERATION_PATTERN.test(trimmed)) {
    throw new Error("Invalid Gemini operation name.");
  }
  return trimmed;
}

const STANDARD_ASPECT_RATIOS: readonly { label: string; ratio: number }[] = [
  { label: "1:1", ratio: 1 },
  { label: "2:3", ratio: 2 / 3 },
  { label: "3:2", ratio: 3 / 2 },
  { label: "3:4", ratio: 3 / 4 },
  { label: "4:3", ratio: 4 / 3 },
  { label: "4:5", ratio: 4 / 5 },
  { label: "5:4", ratio: 5 / 4 },
  { label: "9:16", ratio: 9 / 16 },
  { label: "16:9", ratio: 16 / 9 },
  { label: "21:9", ratio: 21 / 9 },
];

export function inferAspectRatioFromSize(size?: string): string | undefined {
  if (!size) return undefined;
  const match = /^\s*(\d+)\s*[xX×]\s*(\d+)\s*$/.exec(size);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
  const ratio = width / height;
  let best = STANDARD_ASPECT_RATIOS[0]!;
  let bestDiff = Math.abs(Math.log(ratio / best.ratio));
  for (const candidate of STANDARD_ASPECT_RATIOS.slice(1)) {
    const diff = Math.abs(Math.log(ratio / candidate.ratio));
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return bestDiff <= 0.12 ? best.label : undefined;
}

/** Discovers image (Gemini native, Imagen, interactions) and video (Veo) models from Google Gemini API. */
export async function discoverGeminiModels(
  endpoint: MediaProviderEndpoint,
  source: "shared" | "video",
  options: MediaRequestOptions = {},
): Promise<DiscoveredMediaModel[]> {
  const baseUrl = requireBaseUrl(endpoint);
  const authHeaders = geminiAuthHeaders(endpoint);
  const models: DiscoveredMediaModel[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_GEMINI_MODEL_PAGES; page++) {
    const params = new URLSearchParams({ pageSize: "100" });
    if (pageToken) params.set("pageToken", pageToken);
    const url = `${baseUrl}/models?${params}`;
    assertNotMiradorPort(url, options.forbiddenPorts);

    const response = await fetch(url, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json", ...authHeaders },
      signal: combineSignals(DISCOVER_TIMEOUT_MS, options.signal),
    });
    if (!response.ok) throw await readHttpError("Gemini model discovery failed", response);
    const payload = await parseJsonStrict(response, "Gemini model discovery");
    if (!isPlainObject(payload)) throw new Error("Gemini model discovery returned an unexpected response shape.");

    const rawModels = Array.isArray(payload.models) ? payload.models : [];
    for (const raw of rawModels) {
      if (!isPlainObject(raw) || typeof raw.name !== "string") continue;
      const id = raw.name.replace(/^models\//, "").trim();
      if (!id) continue;
      const methods = Array.isArray(raw.supportedGenerationMethods)
        ? raw.supportedGenerationMethods.filter((m): m is string => typeof m === "string")
        : [];
      const label = asStr(raw.displayName);

      if (methods.includes("predictLongRunning") || /^veo-/i.test(id)) {
        models.push({
          id,
          ...(label && { label }),
          provider: "gemini",
          source,
          kinds: ["video"],
          geminiMethod: "predictLongRunning",
          capabilities: { videoGeneration: true, videoImageCond: true, videoKeyframes: true },
        });
      } else if (methods.includes("predict") && /^imagen-/i.test(id)) {
        models.push({
          id,
          ...(label && { label }),
          provider: "gemini",
          source,
          kinds: ["image"],
          geminiMethod: "predict",
          capabilities: { imageGeneration: true, imageEdit: false, imageNegativePrompt: true },
        });
      } else if (/image|nano-banana/i.test(id) && methods.includes("generateContent")) {
        models.push({
          id,
          ...(label && { label }),
          provider: "gemini",
          source,
          kinds: ["image"],
          geminiMethod: "generateContent",
          capabilities: { imageGeneration: true, imageEdit: true, imageMaxRefImages: 4, imageNegativePrompt: false },
        });
      } else if (/image|nano-banana/i.test(id) && methods.includes("createInteraction")) {
        models.push({
          id,
          ...(label && { label }),
          provider: "gemini",
          source,
          kinds: ["image"],
          geminiMethod: "interactions",
          capabilities: { imageGeneration: true, imageEdit: true, imageMaxRefImages: 4, imageNegativePrompt: false },
        });
      }
    }

    const next = typeof payload.nextPageToken === "string" && payload.nextPageToken.trim() ? payload.nextPageToken.trim() : undefined;
    if (!next) break;
    pageToken = next;
  }

  return models;
}

function extractInlineImageFromParts(parts: unknown): string | null {
  if (!Array.isArray(parts)) return null;
  for (const part of parts) {
    if (!isPlainObject(part)) continue;
    const inline = isPlainObject(part.inlineData) ? part.inlineData : isPlainObject(part.inline_data) ? part.inline_data : null;
    if (!inline) continue;
    const data = typeof inline.data === "string" ? inline.data.trim() : "";
    if (!data) continue;
    const mime = typeof inline.mimeType === "string" ? inline.mimeType : typeof inline.mime_type === "string" ? inline.mime_type : "";
    if (!mime || mime.toLowerCase().startsWith("image/")) return data;
  }
  return null;
}

function extractImageFromInteractionOutputs(outputs: unknown): string | null {
  if (!Array.isArray(outputs)) return null;
  for (const output of outputs) {
    if (!isPlainObject(output)) continue;
    const type = typeof output.type === "string" ? output.type.toLowerCase() : "";
    const mime = typeof output.mime_type === "string" ? output.mime_type : typeof output.mimeType === "string" ? output.mimeType : "";
    if (typeof output.data === "string" && output.data.trim() && (type === "image" || mime.toLowerCase().startsWith("image/") || !type)) {
      return output.data.trim();
    }
    const inline = isPlainObject(output.inlineData)
      ? output.inlineData
      : isPlainObject(output.inline_data)
        ? output.inline_data
        : isPlainObject(output.image)
          ? output.image
          : null;
    if (inline && typeof inline.data === "string" && inline.data.trim()) return inline.data.trim();
  }
  return null;
}

function extractImageFromInteractionPayload(payload: Record<string, unknown>): string | null {
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (!isPlainObject(step)) continue;
      const fromContent = extractImageFromInteractionOutputs(step.content) ?? extractInlineImageFromParts(step.content);
      if (fromContent) return fromContent;
    }
  }
  if (isPlainObject(payload.output_image)) {
    const outImg = payload.output_image;
    if (typeof outImg.data === "string" && outImg.data.trim()) return outImg.data.trim();
    const inline = isPlainObject(outImg.inlineData) ? outImg.inlineData : isPlainObject(outImg.inline_data) ? outImg.inline_data : null;
    if (inline && typeof inline.data === "string" && inline.data.trim()) return inline.data.trim();
  }
  return extractImageFromInteractionOutputs(payload.outputs);
}

/** Generates or edits an image using Google Gemini API (`generateContent`, Imagen `predict`, or `interactions`). */
export async function generateGeminiImage(
  endpoint: MediaProviderEndpoint,
  params: GeminiImageParams,
  options: MediaRequestOptions = {},
): Promise<MediaImageResult> {
  if (params.mask) throw new Error("Gemini image models do not support masks.");
  const baseUrl = requireBaseUrl(endpoint);
  const authHeaders = geminiAuthHeaders(endpoint);
  const method: GeminiModelMethod = params.geminiMethod ?? (/^imagen-/i.test(params.model) ? "predict" : "generateContent");
  const aspectRatio = params.aspectRatio?.trim() || inferAspectRatioFromSize(params.size);
  const refImages = params.referenceImages ?? [];

  let b64: string | null = null;

  if (method === "predict") {
    if (refImages.length > 0) throw new Error("Gemini Imagen models do not support reference images.");
    const url = `${baseUrl}/models/${encodeURIComponent(params.model)}:predict`;
    assertNotMiradorPort(url, options.forbiddenPorts);
    const parameters: Record<string, unknown> = { sampleCount: 1 };
    if (aspectRatio) parameters.aspectRatio = aspectRatio;
    if (params.negativePrompt) parameters.negativePrompt = params.negativePrompt;
    if (params.seed !== undefined) parameters.seed = params.seed;

    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({
        instances: [{ prompt: params.prompt }],
        parameters,
      }),
      signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
    });
    if (!response.ok) throw await readHttpError("Gemini Imagen generation failed", response);
    const payload = await parseJsonStrict(response, "Gemini Imagen generation");
    if (isPlainObject(payload) && Array.isArray(payload.predictions) && isPlainObject(payload.predictions[0])) {
      const encoded = payload.predictions[0].bytesBase64Encoded;
      if (typeof encoded === "string" && encoded.trim()) b64 = encoded.trim();
    }
  } else if (method === "interactions") {
    const url = `${baseUrl}/interactions`;
    assertNotMiradorPort(url, options.forbiddenPorts);
    const input: Record<string, unknown>[] = refImages.map((img) => ({
      type: "image",
      mime_type: img.mimeType,
      data: encodeBase64(img.bytes),
    }));
    input.push({ type: "text", text: params.prompt });

    const body: Record<string, unknown> = {
      model: params.model,
      input,
      response_format: {
        type: "image",
        ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
      },
    };

    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify(body),
      signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
    });
    if (!response.ok) throw await readHttpError("Gemini interactions image generation failed", response);
    const payload = await parseJsonStrict(response, "Gemini interactions image generation");
    if (isPlainObject(payload)) {
      b64 = extractImageFromInteractionPayload(payload);
    }
  } else {
    const url = `${baseUrl}/models/${encodeURIComponent(params.model)}:generateContent`;
    assertNotMiradorPort(url, options.forbiddenPorts);
    const parts: Record<string, unknown>[] = refImages.map((img) => ({
      inlineData: { mimeType: img.mimeType, data: encodeBase64(img.bytes) },
    }));
    parts.push({ text: params.prompt });

    const generationConfig: Record<string, unknown> = {
      responseModalities: ["IMAGE", "TEXT"],
    };
    if (aspectRatio) {
      generationConfig.imageConfig = { aspectRatio };
    }
    if (params.seed !== undefined) generationConfig.seed = params.seed;

    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig,
      }),
      signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
    });
    if (!response.ok) throw await readHttpError("Gemini image generation failed", response);
    const payload = await parseJsonStrict(response, "Gemini image generation");
    if (isPlainObject(payload) && Array.isArray(payload.candidates)) {
      for (const candidate of payload.candidates) {
        if (!isPlainObject(candidate) || !isPlainObject(candidate.content)) continue;
        b64 = extractInlineImageFromParts(candidate.content.parts);
        if (b64) break;
      }
    }
  }

  if (!b64) throw new Error("Gemini returned no image data.");
  const bytes = decodeBase64(b64);
  const detected = detectImageFormat(bytes);
  if (!detected) throw new Error("Gemini returned unsupported or invalid image data.");
  return { bytes, mimeType: detected.mimeType, ext: detected.ext };
}

/** Creates an asynchronous Veo video generation job via `:predictLongRunning`. */
export async function createGeminiVideo(
  endpoint: MediaProviderEndpoint,
  params: MediaVideoCreateParams,
  options: MediaRequestOptions = {},
): Promise<{ id: string; status: "queued" }> {
  const baseUrl = requireBaseUrl(endpoint);
  const url = `${baseUrl}/models/${encodeURIComponent(params.model)}:predictLongRunning`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const instance: Record<string, unknown> = { prompt: params.prompt };
  if (params.lastFrame && !params.inputImage) {
    throw new Error("Gemini Veo requires a starting image when a last frame is provided.");
  }
  if (params.inputImage) {
    instance.image = { inlineData: { mimeType: params.inputImage.mimeType, data: encodeBase64(params.inputImage.bytes) } };
  }
  if (params.lastFrame) {
    instance.lastFrame = { inlineData: { mimeType: params.lastFrame.mimeType, data: encodeBase64(params.lastFrame.bytes) } };
  }

  const parameters: Record<string, unknown> = {};
  const aspectRatio = params.aspectRatio?.trim() || inferAspectRatioFromSize(params.size);
  if (aspectRatio === "16:9" || aspectRatio === "9:16") parameters.aspectRatio = aspectRatio;
  if (typeof params.seconds === "number" && Number.isFinite(params.seconds)) parameters.durationSeconds = params.seconds;
  if (params.negativePrompt) parameters.negativePrompt = params.negativePrompt;
  if (params.size && /^(720p|1080p|4k)$/i.test(params.size.trim())) {
    parameters.resolution = params.size.trim().toLowerCase();
  }

  const body: Record<string, unknown> = { instances: [instance] };
  if (Object.keys(parameters).length > 0) body.parameters = parameters;

  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", ...geminiAuthHeaders(endpoint) },
    body: JSON.stringify(body),
    signal: combineSignals(REQUEST_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("Gemini video generation failed", response);
  const payload = await parseJsonStrict(response, "Gemini video generation");
  if (!isPlainObject(payload) || typeof payload.name !== "string") {
    throw new Error("Gemini video generation response did not include an operation name.");
  }
  const safeName = assertSafeGeminiOperationName(payload.name);
  return { id: safeName, status: "queued" };
}

/** Polls a Gemini Veo long-running operation. */
export async function getGeminiVideoJob(
  endpoint: MediaProviderEndpoint,
  operationName: string,
  options: MediaRequestOptions = {},
): Promise<GeminiVideoJobStatus> {
  const baseUrl = requireBaseUrl(endpoint);
  const safeName = assertSafeGeminiOperationName(operationName);
  const url = `${baseUrl}/${safeName}`;
  assertNotMiradorPort(url, options.forbiddenPorts);

  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", ...geminiAuthHeaders(endpoint) },
    signal: combineSignals(VIDEO_STATUS_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) throw await readHttpError("Gemini video status check failed", response);
  const payload = await parseJsonStrict(response, "Gemini video status", MAX_VIDEO_REPLY_BYTES);
  if (!isPlainObject(payload)) throw new Error("Gemini video status returned an unexpected response shape.");

  if (payload.done === true) {
    if (isPlainObject(payload.error)) {
      return {
        status: "failed",
        progress: null,
        error: typeof payload.error.message === "string" ? payload.error.message : "Gemini video generation failed.",
      };
    }
    const resp = isPlainObject(payload.response) ? payload.response : null;
    const genVideoResp = resp && isPlainObject(resp.generateVideoResponse) ? resp.generateVideoResponse : null;
    const samples = genVideoResp && Array.isArray(genVideoResp.generatedSamples) ? genVideoResp.generatedSamples : null;
    const generatedVideos = resp && Array.isArray(resp.generatedVideos) ? resp.generatedVideos : null;
    const firstSample = samples && isPlainObject(samples[0]) ? samples[0] : generatedVideos && isPlainObject(generatedVideos[0]) ? generatedVideos[0] : null;
    const videoObj = firstSample && isPlainObject(firstSample.video) ? firstSample.video : null;

    const downloadUri = videoObj && typeof videoObj.uri === "string" && videoObj.uri.trim() ? videoObj.uri.trim() : null;
    const inlineVideoBase64 =
      videoObj && typeof videoObj.bytesBase64Encoded === "string" && videoObj.bytesBase64Encoded.trim()
        ? videoObj.bytesBase64Encoded.trim()
        : null;

    return {
      status: "completed",
      progress: 100,
      downloadUri,
      inlineVideoBase64,
    };
  }

  const metadata = isPlainObject(payload.metadata) ? payload.metadata : null;
  const progress = metadata && typeof metadata.progressPercent === "number" && Number.isFinite(metadata.progressPercent) ? metadata.progressPercent : null;
  return { status: "in_progress", progress };
}

/** Best-effort cancel for a Gemini Veo long-running operation. */
export async function cancelGeminiVideoJob(
  endpoint: MediaProviderEndpoint,
  operationName: string,
  options: MediaRequestOptions = {},
): Promise<void> {
  const baseUrl = requireBaseUrl(endpoint);
  try {
    const safeName = assertSafeGeminiOperationName(operationName);
    const url = `${baseUrl}/${safeName}:cancel`;
    assertNotMiradorPort(url, options.forbiddenPorts);
    await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { ...geminiAuthHeaders(endpoint) },
      signal: combineSignals(VIDEO_STATUS_TIMEOUT_MS, options.signal),
    });
  } catch {
    // Best-effort cancellation.
  }
}

/** Downloads a completed Gemini Veo video from its URI (or decodes inline base64) and verifies magic bytes. */
export async function downloadGeminiVideo(
  endpoint: MediaProviderEndpoint,
  downloadUri: string | null | undefined,
  inlineVideoBase64: string | null | undefined,
  options: MediaRequestOptions = {},
): Promise<MediaBinaryAsset> {
  const baseUrl = requireBaseUrl(endpoint);
  let bytes: Uint8Array;
  if (inlineVideoBase64 && inlineVideoBase64.trim()) {
    bytes = decodeBase64(inlineVideoBase64);
  } else if (downloadUri && downloadUri.trim()) {
    const downloaded = await safeFetchDownload(downloadUri.trim(), {
      authHeaders: geminiAuthHeaders(endpoint),
      endpointOrigin: new URL(baseUrl).origin,
      maxBytes: MAX_MEDIA_VIDEO_BYTES,
      signal: options.signal,
      allowCrossOriginLoopback: options.allowCrossOriginLoopback,
      forbiddenPorts: options.forbiddenPorts,
    });
    bytes = downloaded.bytes;
  } else {
    throw new Error("Gemini video job completed without video data or download URI.");
  }

  const format = detectVideoFormat(bytes);
  if (!format) throw new Error("Gemini returned unsupported or invalid video data.");
  return { bytes, mimeType: format.mimeType, ext: format.ext };
}
