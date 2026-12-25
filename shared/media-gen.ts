import type { HostProblem } from "./host-problems.ts";

export type MediaProviderKind = "openai" | "gemini";

export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export interface MediaProviderEndpoint {
  provider: MediaProviderKind;
  url: string;
  apiKey: string;
}

export interface MediaGenSettings {
  server: MediaProviderEndpoint | null;
  videoServer: MediaProviderEndpoint | null;
  defaultImageModel: string;
  defaultImageUpscaleModel: string;
  defaultMaskModel: string;
  defaultVideoModel: string;
  defaultVideoUpscaleModel: string;
  defaultAudioModel: string;
  defaultSpeechModel: string;
  defaultShapeModel: string;
}

export const defaultMediaGenSettings: MediaGenSettings = {
  server: null,
  videoServer: null,
  defaultImageModel: "",
  defaultImageUpscaleModel: "",
  defaultMaskModel: "",
  defaultVideoModel: "",
  defaultVideoUpscaleModel: "",
  defaultAudioModel: "",
  defaultSpeechModel: "",
  defaultShapeModel: "",
};

/** The host's name for a picture that came without one, which pages show in their own language. */
export const UPLOADED_IMAGE_LABEL = "Uploaded image";

const isHttpUrl = (value: string) => URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);

const mediaProviderKinds: readonly MediaProviderKind[] = ["openai", "gemini"];

export function isMediaProviderConfigured(endpoint: MediaProviderEndpoint | null | undefined): boolean {
  if (!endpoint) return false;
  if (endpoint.provider === "gemini") return endpoint.apiKey.trim() !== "";
  return endpoint.url.trim() !== "";
}

export function isMediaGenConfigured(settings: MediaGenSettings): boolean {
  return isMediaProviderConfigured(settings.server) || isMediaProviderConfigured(settings.videoServer);
}

const endpointWithoutKey = (endpoint: MediaProviderEndpoint | null): MediaProviderEndpoint | null =>
  endpoint ? { ...endpoint, apiKey: "" } : null;

export const mediaGenSettingsWithoutKeys = (settings: MediaGenSettings): MediaGenSettings => ({
  ...settings,
  server: endpointWithoutKey(settings.server),
  videoServer: endpointWithoutKey(settings.videoServer),
});

export function mediaProviderBaseUrl(endpoint: Pick<MediaProviderEndpoint, "provider" | "url">): string {
  const trimmed = endpoint.url.trim().replace(/\/+$/, "");
  if (endpoint.provider === "gemini") return trimmed || GEMINI_DEFAULT_BASE_URL;
  if (!trimmed) return "";
  return `${trimmed.replace(/(\/v1)+$/i, "")}/v1`;
}

/** Server root URL without trailing `/v1`, preserving any reverse-proxy subpath prefix (for Radiance shape routes). */
export function mediaProviderRootUrl(endpoint: Pick<MediaProviderEndpoint, "provider" | "url">): string {
  const baseUrl = mediaProviderBaseUrl(endpoint);
  if (!baseUrl) return "";
  return baseUrl.replace(/\/v1$/i, "");
}

type MediaEndpointRole = "server" | "videoServer";

const PROVIDER_INVALID = {
  server: "media-server-provider-invalid",
  videoServer: "media-video-server-provider-invalid",
} as const satisfies Record<MediaEndpointRole, HostProblem["code"]>;

const ADDRESS_REQUIRED = {
  server: "media-server-needs-address",
  videoServer: "media-video-server-needs-address",
} as const satisfies Record<MediaEndpointRole, HostProblem["code"]>;

const ADDRESS_NOT_HTTP = {
  server: "media-server-address-not-http",
  videoServer: "media-video-server-address-not-http",
} as const satisfies Record<MediaEndpointRole, HostProblem["code"]>;

const API_KEY_REQUIRED = {
  server: "media-server-needs-api-key",
  videoServer: "media-video-server-needs-api-key",
} as const satisfies Record<MediaEndpointRole, HostProblem["code"]>;

function endpointProblem(role: MediaEndpointRole, endpoint: MediaProviderEndpoint | null): HostProblem | null {
  if (!endpoint) return null;
  if (!mediaProviderKinds.includes(endpoint.provider)) return { code: PROVIDER_INVALID[role] };
  const url = endpoint.url.trim();
  if (endpoint.provider === "openai") {
    if (url === "") return { code: ADDRESS_REQUIRED[role] };
    if (!isHttpUrl(url)) return { code: ADDRESS_NOT_HTTP[role] };
    return null;
  }
  if (url !== "" && !isHttpUrl(url)) return { code: ADDRESS_NOT_HTTP[role] };
  if (endpoint.apiKey.trim() === "") return { code: API_KEY_REQUIRED[role] };
  return null;
}

export function mediaGenSettingsProblem(settings: MediaGenSettings): HostProblem | null {
  return endpointProblem("server", settings.server) ?? endpointProblem("videoServer", settings.videoServer);
}

export type MediaKind = "image" | "video" | "audio" | "shape";
export type MediaGenerationMode =
  | "generate"
  | "edit"
  | "upscale_image"
  | "mask"
  | "t2v"
  | "i2v"
  | "upscale_video"
  | "t2a"
  | "speech"
  | "music"
  | "shape";
export type MediaShapeFormat = "glb" | "obj" | "ply" | "stl";
export type MediaVolumeDecoding = "hierarchical" | "dense";
export type MediaSplitGranularity = "none" | "sentence" | "clause";
export type MediaGenerationState = "queued" | "generating" | "ready" | "failed" | "cancelled";
export type GeminiModelMethod = "generateContent" | "predict" | "predictLongRunning" | "interactions";

export interface DiscoveredMediaCapabilities {
  // Image
  imageGeneration?: boolean;
  imageEdit?: boolean;
  imageEditMask?: boolean;
  imageTransparent?: boolean;
  imageMaxBatch?: number;
  imageMaxRefImages?: number;
  imageSizeMultiple?: number;
  imageDefaultSize?: string;
  imageDefaultSteps?: number;
  imageMaxSteps?: number;
  imageFixedSteps?: number;
  imageNegativePrompt?: boolean;
  imageDefaultGuidance?: number;
  imageRecommendedSteps?: [number, number];
  imageRecommendedGuidance?: [number, number];
  imageMaxOutputPixels?: number;
  imageGuidanceOff?: number;
  imageRebalance?: (boolean | string)[];
  imageUpscale?: boolean;
  imageMask?: boolean;
  upscaleScales?: number[];
  upscaleScale?: number;
  upscaleLevels?: number;
  upscaleDefaultLevel?: number;
  // Video
  videoGeneration?: boolean;
  videoDefaultSize?: string;
  videoMinFrames?: number;
  videoMaxFrames?: number;
  videoFrameStep?: number;
  videoFpsNum?: number;
  videoFpsDen?: number;
  videoImageCond?: boolean;
  videoKeyframes?: boolean;
  videoMaxRefImages?: number;
  videoMaxRefVideos?: number;
  videoMaxRefAudios?: number;
  videoGuideAudio?: boolean;
  videoDefaultSteps?: number;
  videoMaxSteps?: number;
  videoFixedSteps?: number;
  videoLatentUpscaleMax?: number;
  videoUpscaleRefineSteps?: number;
  videoSamplers?: string[];
  videoShift?: number;
  videoAudioShift?: number;
  videoUpscale?: boolean;
  upscaleMaxFrames?: number;
  upscaleMaxClipSide?: number;
  upscaleClipSizeMultiple?: number;
  videoRecommendedSteps?: [number, number];
  videoRecommendedGuidance?: [number, number];
  // Audio
  audioGeneration?: boolean;
  audioKind?: "speech" | "music";
  audioMaxSeconds?: number;
  audioInstructions?: boolean;
  audioInstructionsRequired?: boolean;
  audioVoice?: boolean;
  audioVoiceLibrary?: boolean;
  audioMaxReferences?: number;
  audioResponseFormats?: string[];
  // Shape
  shapeGeneration?: boolean;
  shapeMaxSteps?: number;
  shapeResolutions?: [number, number];
  shapeFormats?: string[];
}

export interface DiscoveredMediaModel {
  id: string;
  label?: string;
  ownedBy?: string;
  provider: MediaProviderKind;
  source: "shared" | "video";
  kinds: MediaKind[];
  capabilities: DiscoveredMediaCapabilities;
  geminiMethod?: GeminiModelMethod;
}

export interface MediaModelsSnapshot {
  models: DiscoveredMediaModel[];
  fetchedAt: number;
  error: string | null;
  videoError?: string | null;
}

export function mediaKindOfMode(mode: MediaGenerationMode): MediaKind {
  switch (mode) {
    case "generate":
    case "edit":
    case "upscale_image":
    case "mask":
      return "image";
    case "t2v":
    case "i2v":
    case "upscale_video":
      return "video";
    case "t2a":
    case "speech":
    case "music":
      return "audio";
    case "shape":
      return "shape";
  }
}

export function defaultMediaModel(settings: MediaGenSettings, kind: MediaKind): string {
  switch (kind) {
    case "image":
      return settings.defaultImageModel.trim();
    case "video":
      return settings.defaultVideoModel.trim();
    case "audio":
      return settings.defaultAudioModel.trim();
    case "shape":
      return settings.defaultShapeModel.trim();
  }
}

export function activeMediaEndpointSource(settings: MediaGenSettings, kind: MediaKind): "shared" | "video" | null {
  switch (kind) {
    case "video":
      if (isMediaProviderConfigured(settings.videoServer)) return "video";
      return isMediaProviderConfigured(settings.server) ? "shared" : null;
    case "image":
      return isMediaProviderConfigured(settings.server) ? "shared" : null;
    case "audio":
    case "shape":
      return settings.server?.provider === "openai" && isMediaProviderConfigured(settings.server) ? "shared" : null;
  }
}

export function activeVideoUpscaleEndpointSource(settings: MediaGenSettings): "shared" | "video" | null {
  if (settings.videoServer?.provider === "openai" && isMediaProviderConfigured(settings.videoServer)) return "video";
  if (settings.server?.provider === "openai" && isMediaProviderConfigured(settings.server)) return "shared";
  return null;
}

export function modelsForMediaKind(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
  kind: MediaKind,
): DiscoveredMediaModel[] {
  const source = activeMediaEndpointSource(settings, kind);
  if (!source || !snapshot) return [];
  return snapshot.models.filter((model) => model.source === source && model.kinds.includes(kind));
}

/** Shared image models that can generate (or are not pure upscalers/maskers). */
export function modelsForImageGenerate(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForMediaKind(settings, snapshot, "image").filter(
    (model) => model.capabilities.imageGeneration === true || (!model.capabilities.imageUpscale && !model.capabilities.imageMask),
  );
}

/** Shared image models that can edit a reference image (excluding pure upscalers/maskers). */
export function modelsForImageEdit(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForImageGenerate(settings, snapshot).filter((model) => model.capabilities.imageEdit !== false);
}

/** Shared image models that advertise image upscaling (`image_upscale: true`). */
export function modelsForImageUpscale(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForMediaKind(settings, snapshot, "image").filter((model) => model.capabilities.imageUpscale === true);
}

/** Shared image models that advertise subject masking/cutout (`image_mask: true`). */
export function modelsForImageMask(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForMediaKind(settings, snapshot, "image").filter((model) => model.capabilities.imageMask === true);
}

export function mediaImageGenerateAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  if (!isMediaProviderConfigured(settings.server)) return false;
  return (
    settings.defaultImageModel.trim() !== "" ||
    modelsForImageGenerate(settings, snapshot).length > 0 ||
    !snapshot ||
    snapshot.error !== null
  );
}

export function mediaImageEditAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  if (!isMediaProviderConfigured(settings.server)) return false;
  const allImageModels = modelsForMediaKind(settings, snapshot, "image");
  const models = modelsForImageGenerate(settings, snapshot);
  if (allImageModels.length > 0 && models.length === 0) return false;
  return models.length === 0 || models.some((model) => model.capabilities.imageEdit !== false);
}

export function mediaImageUpscaleAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  if (settings.server?.provider !== "openai" || !isMediaProviderConfigured(settings.server)) return false;
  return settings.defaultImageUpscaleModel.trim() !== "" || modelsForImageUpscale(settings, snapshot).length > 0;
}

export function mediaImageMaskAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  if (settings.server?.provider !== "openai" || !isMediaProviderConfigured(settings.server)) return false;
  return settings.defaultMaskModel.trim() !== "" || modelsForImageMask(settings, snapshot).length > 0;
}

/** Video-endpoint models that can generate (or are not pure video upscalers). */
export function modelsForVideoGenerate(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForMediaKind(settings, snapshot, "video").filter(
    (model) => model.capabilities.videoGeneration === true || !model.capabilities.videoUpscale,
  );
}

/** Video-endpoint models that accept image conditioning or keyframes (excluding pure video upscalers). */
export function modelsForVideoI2v(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForVideoGenerate(settings, snapshot).filter(
    (model) => model.capabilities.videoImageCond !== false || model.capabilities.videoKeyframes === true,
  );
}

/** Models on the active OpenAI-compatible video upscale endpoint that advertise video upscaling (`video_upscale: true`). */
export function modelsForVideoUpscale(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  const source = activeVideoUpscaleEndpointSource(settings);
  if (!source || !snapshot) return [];
  return snapshot.models.filter(
    (model) => model.source === source && model.kinds.includes("video") && model.capabilities.videoUpscale === true,
  );
}

export function mediaVideoGenerateAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  const source = activeMediaEndpointSource(settings, "video");
  if (!source) return false;
  if (settings.defaultVideoModel.trim() !== "") return true;
  const models = modelsForVideoGenerate(settings, snapshot);
  if (models.length > 0) return true;
  if (source === "video") {
    const allVideoModels = modelsForMediaKind(settings, snapshot, "video");
    return !(allVideoModels.length > 0 && models.length === 0);
  }
  return false;
}

export function mediaImageToVideoAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  if (!activeMediaEndpointSource(settings, "video")) return false;
  const allVideoModels = modelsForMediaKind(settings, snapshot, "video");
  const models = modelsForVideoGenerate(settings, snapshot);
  if (allVideoModels.length > 0 && models.length === 0) return false;
  return models.length === 0 || models.some((model) => model.capabilities.videoImageCond !== false || model.capabilities.videoKeyframes === true);
}

export function mediaVideoUpscaleAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  if (!activeVideoUpscaleEndpointSource(settings)) return false;
  return settings.defaultVideoUpscaleModel.trim() !== "" || modelsForVideoUpscale(settings, snapshot).length > 0;
}

/** True for models like MiniMax-H3 that accept a starting image through `first_frame` instead of `input_reference`. */
export function mediaVideoUsesKeyframes(model: DiscoveredMediaModel | null | undefined): boolean {
  return Boolean(model?.capabilities.videoKeyframes && model.capabilities.videoImageCond === false);
}

/** Shared audio models that can generate speech (`audioKind !== "music"`). */
export function modelsForSpeech(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForMediaKind(settings, snapshot, "audio").filter((model) => model.capabilities.audioKind !== "music");
}

/** Shared audio models that can generate music/sound (`audioKind !== "speech"`). */
export function modelsForMusic(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForMediaKind(settings, snapshot, "audio").filter((model) => model.capabilities.audioKind !== "speech");
}

/** Speech needs an OpenAI-compatible primary server and a default speech model or a discovered speech-capable audio model. */
export function mediaSpeechAvailable(settings: MediaGenSettings, snapshot: MediaModelsSnapshot | null | undefined): boolean {
  if (!activeMediaEndpointSource(settings, "audio")) return false;
  return settings.defaultSpeechModel.trim() !== "" || modelsForSpeech(settings, snapshot).length > 0;
}

/** Music/sound needs an OpenAI-compatible primary server and a default sound model or a discovered music-capable audio model. */
export function mediaMusicAvailable(settings: MediaGenSettings, snapshot: MediaModelsSnapshot | null | undefined): boolean {
  if (!activeMediaEndpointSource(settings, "audio")) return false;
  return settings.defaultAudioModel.trim() !== "" || modelsForMusic(settings, snapshot).length > 0;
}

/** Sound needs a positive sign that the server makes speech or music: a default model, or one discovered. */
export function mediaAudioAvailable(settings: MediaGenSettings, snapshot: MediaModelsSnapshot | null | undefined): boolean {
  return mediaSpeechAvailable(settings, snapshot) || mediaMusicAvailable(settings, snapshot);
}

/** Shared OpenAI-compatible models that can generate 3D shapes (`shape_generation: true`). */
export function modelsForShape(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): DiscoveredMediaModel[] {
  return modelsForMediaKind(settings, snapshot, "shape").filter(
    (model) => model.capabilities.shapeGeneration === true,
  );
}

/** 3D shape generation needs an OpenAI-compatible primary server and a default shape model or discovered shape model. */
export function mediaShapeAvailable(
  settings: MediaGenSettings,
  snapshot: MediaModelsSnapshot | null | undefined,
): boolean {
  if (!activeMediaEndpointSource(settings, "shape")) return false;
  return settings.defaultShapeModel.trim() !== "" || modelsForShape(settings, snapshot).length > 0;
}

export type MediaGenerationCaller = "studio" | "agent" | "slash";

export interface MediaGeneration {
  id: string;
  kind: MediaKind;
  mode: MediaGenerationMode;
  state: MediaGenerationState;
  progress: number | null;
  progressText: string | null;
  prompt: string;
  lyrics?: string;
  voice?: string;
  language?: string;
  splitGranularity?: MediaSplitGranularity;
  negativePrompt: string | null;
  model: string;
  provider: MediaProviderKind;
  size: string | null;
  resultSize?: string;
  aspectRatio: string | null;
  seconds: number | "auto" | null;
  steps: number | null;
  guidanceScale: number | null;
  seed: number | null;
  background: "auto" | "transparent" | "opaque" | null;
  decoder: string | null;
  latentUpscale: number | null;
  rebalance?: boolean | string;
  sampler?: string;
  upscaleRefineSteps?: number;
  guideFrame?: number;
  scale?: number;
  outscale?: number;
  creativity?: number;
  shapeFormat?: MediaShapeFormat;
  octreeResolution?: number;
  volumeDecoding?: MediaVolumeDecoding;
  removeBackground?: boolean;
  sourceMediaId: string | null;
  /** What it was made from: that one's prompt, a file's path, or `UPLOADED_IMAGE_LABEL`. */
  sourceLabel: string | null;
  remoteJobId: string | null;
  remoteEndpointSource: "shared" | "video";
  fileName: string | null;
  mimeType: string | null;
  byteSize: number | null;
  hasThumbnail: boolean;
  savedPaths: string[];
  workspaceId: string | null;
  conversationId: string | null;
  canvasItemId: string | null;
  caller: MediaGenerationCaller;
  resumeConversation: boolean;
  saveToOnComplete: string | null;
  error: string | null;
  createdAt: number;
  completedAt: number | null;
}

export type MediaReferenceItem =
  | { mediaId: string }
  | { uploadId: string }
  | { imageId: string }
  | { dataUrl: string };

export interface MediaVoiceReferenceInput {
  mediaId?: string;
  uploadId?: string;
  dataUrl?: string;
  text: string;
}

export interface MediaGenerateInput {
  kind: MediaKind;
  mode?: MediaGenerationMode;
  prompt?: string;
  lyrics?: string;
  voice?: string;
  language?: string;
  splitGranularity?: MediaSplitGranularity;
  voiceReferences?: MediaVoiceReferenceInput[];
  model?: string;
  size?: string;
  aspectRatio?: string;
  seconds?: number | "auto";
  steps?: number;
  guidanceScale?: number;
  negativePrompt?: string;
  seed?: number;
  background?: "auto" | "transparent" | "opaque";
  outputFormat?: "png" | "webp" | "jpeg";
  decoder?: string;
  latentUpscale?: number;
  rebalance?: boolean | string;
  sampler?: string;
  upscaleRefineSteps?: number;
  guideFrame?: number;
  scale?: number;
  outscale?: number;
  creativity?: number;
  shapeFormat?: MediaShapeFormat;
  octreeResolution?: number;
  volumeDecoding?: MediaVolumeDecoding;
  removeBackground?: boolean;
  referenceMediaId?: string;
  referenceMediaIds?: string[];
  referenceImageIds?: string[];
  referenceUploadId?: string;
  referenceUploadIds?: string[];
  referenceVideoMediaId?: string;
  referenceVideoUploadId?: string;
  referenceVideoIds?: string[];
  referenceVideoUploadIds?: string[];
  referenceAudioIds?: string[];
  referenceAudioUploadIds?: string[];
  orderedReferenceImages?: MediaReferenceItem[];
  orderedReferenceVideos?: MediaReferenceItem[];
  orderedReferenceAudios?: MediaReferenceItem[];
  guideAudioMediaId?: string;
  guideAudioUploadId?: string;
  lastFrameMediaId?: string;
  lastFrameUploadId?: string;
  maskMediaId?: string;
  maskUploadId?: string;
  maskDataUrl?: string;
  referenceDataUrl?: string;
  lastFrameDataUrl?: string;
  workspaceId?: string;
  conversationId?: string;
  saveTo?: string;
  title?: string;
  resume?: boolean;
  caller?: MediaGenerationCaller;
}

export const MEDIA_ID_PATTERN = /^[a-z0-9_-]{8,64}$/i;

export const isMediaId = (id: string) => MEDIA_ID_PATTERN.test(id);

export function mediaFilenameSlug(prompt: string, fallback = "media"): string {
  const slug = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || fallback;
}

export const IMAGE_COMMAND = "image";
export const UPSCALE_COMMAND = "upscale";
export const MASK_COMMAND = "mask";
export const VIDEO_COMMAND = "video";
export const SOUND_COMMAND = "sound";
export const SPEECH_COMMAND = "speech";
export const SHAPE_COMMAND = "3d";

export interface ParsedMediaSlashArgs {
  kind: MediaKind;
  prompt: string;
  lyrics?: string;
  instructions?: string;
  voice?: string;
  language?: string;
  splitGranularity?: MediaSplitGranularity;
  model?: string;
  size?: string;
  aspectRatio?: string;
  seconds?: number | "auto";
  steps?: number;
  guidanceScale?: number;
  seed?: number;
  background?: "auto" | "transparent" | "opaque";
  negativePrompt?: string;
  scale?: number;
  outscale?: number;
  creativity?: number;
  outputFormat?: "png" | "webp" | "jpeg";
  shapeFormat?: MediaShapeFormat;
  octreeResolution?: number;
  volumeDecoding?: MediaVolumeDecoding;
  removeBackground?: boolean;
}

const SLASH_OPTION_PATTERN = /(?:^|\s)([a-zA-Z_][a-zA-Z0-9_]*)=(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+))/g;
const IMAGE_TOKEN_PATTERN = /\[Image #\d+\]/gi;

const unescapeQuoted = (value: string) => value.replace(/\\(["'\\])/g, "$1");

const VALID_BACKGROUNDS = new Set<NonNullable<ParsedMediaSlashArgs["background"]>>(["auto", "transparent", "opaque"]);
const VALID_OUTPUT_FORMATS = new Set<NonNullable<ParsedMediaSlashArgs["outputFormat"]>>(["png", "webp", "jpeg"]);
const VALID_SHAPE_FORMATS = new Set<MediaShapeFormat>(["glb", "obj", "ply", "stl"]);
const VALID_VOLUME_DECODINGS = new Set<MediaVolumeDecoding>(["hierarchical", "dense"]);
const VALID_SPLIT_GRANULARITIES = new Set<MediaSplitGranularity>(["none", "sentence", "clause"]);

/** A sound's description is its first line; the lines after it are the lyrics, or the words to speak. */
export function parseMediaSlashArgs(kind: MediaKind, raw: string): ParsedMediaSlashArgs {
  if (kind === "audio") {
    const lineBreak = raw.indexOf("\n");
    const lyrics = lineBreak === -1 ? "" : raw.slice(lineBreak + 1).trim();
    const described = parseSlashPromptAndOptions(kind, lineBreak === -1 ? raw : raw.slice(0, lineBreak));
    return lyrics ? { ...described, lyrics } : described;
  }
  return parseSlashPromptAndOptions(kind, raw);
}

/** Parses `/speech [options] <text to speak>` into spoken text (`lyrics`) and optional voice design (`prompt`). */
export function parseSpeechSlashArgs(raw: string): ParsedMediaSlashArgs {
  const parsed = parseSlashPromptAndOptions("audio", raw, { stripImageTokens: false, preserveNewlines: true });
  const text = parsed.prompt;
  const instructions = parsed.instructions?.trim() ?? "";
  return {
    ...parsed,
    prompt: instructions,
    ...(text ? { lyrics: text } : {}),
  };
}

function parseSlashPromptAndOptions(
  kind: MediaKind,
  raw: string,
  options: { stripImageTokens?: boolean; preserveNewlines?: boolean } = {},
): ParsedMediaSlashArgs {
  const stripImageTokens = options.stripImageTokens ?? true;
  const parsed: ParsedMediaSlashArgs = { kind, prompt: "" };
  const promptParts: string[] = [];
  let cursor = 0;

  for (const match of raw.matchAll(SLASH_OPTION_PATTERN)) {
    const start = match.index ?? 0;
    const rawKey = match[1]!.toLowerCase();
    const value =
      match[2] !== undefined ? unescapeQuoted(match[2]) : match[3] !== undefined ? unescapeQuoted(match[3]) : match[4]!;
    const applied = applySlashOption(parsed, rawKey, value);
    if (!applied) continue;
    promptParts.push(raw.slice(cursor, start));
    cursor = start + match[0].length;
  }
  promptParts.push(raw.slice(cursor));

  const joined = promptParts.join(" ");
  const cleaned = stripImageTokens ? joined.replace(IMAGE_TOKEN_PATTERN, " ") : joined;
  parsed.prompt = options.preserveNewlines
    ? cleaned
        .split(/\r?\n/)
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .join("\n")
        .trim()
    : cleaned.replace(/\s+/g, " ").trim();

  return parsed;
}

function applySlashOption(target: ParsedMediaSlashArgs, key: string, value: string): boolean {
  const trimmed = value.trim();
  switch (key) {
    case "size":
      if (!trimmed) return false;
      target.size = trimmed;
      return true;
    case "aspect":
    case "aspect_ratio":
    case "aspectratio":
      if (!trimmed) return false;
      target.aspectRatio = trimmed;
      return true;
    case "seconds":
    case "duration": {
      if (trimmed.toLowerCase() === "auto") {
        target.seconds = "auto";
        return true;
      }
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return false;
      target.seconds = num;
      return true;
    }
    case "steps": {
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num <= 0) return false;
      target.steps = num;
      return true;
    }
    case "seed": {
      const num = Number(trimmed);
      if (!Number.isInteger(num)) return false;
      target.seed = num;
      return true;
    }
    case "cfg":
    case "guidance":
    case "guidance_scale": {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0) return false;
      target.guidanceScale = num;
      return true;
    }
    case "model":
      if (!trimmed) return false;
      target.model = trimmed;
      return true;
    case "bg":
    case "background": {
      const normalized = trimmed.toLowerCase() as NonNullable<ParsedMediaSlashArgs["background"]>;
      if (!VALID_BACKGROUNDS.has(normalized)) return false;
      target.background = normalized;
      return true;
    }
    case "negative":
    case "neg":
    case "negative_prompt":
      target.negativePrompt = value;
      return true;
    case "scale": {
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num <= 0) return false;
      target.scale = num;
      return true;
    }
    case "outscale": {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0 || num > 16) return false;
      target.outscale = num;
      return true;
    }
    case "creativity":
    case "level": {
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num < 0) return false;
      target.creativity = num;
      return true;
    }
    case "format":
    case "output_format": {
      if (target.kind === "shape") {
        const normalized = trimmed.toLowerCase() as MediaShapeFormat;
        if (!VALID_SHAPE_FORMATS.has(normalized)) return false;
        target.shapeFormat = normalized;
        return true;
      }
      const normalized = trimmed.toLowerCase() as NonNullable<ParsedMediaSlashArgs["outputFormat"]>;
      if (!VALID_OUTPUT_FORMATS.has(normalized)) return false;
      target.outputFormat = normalized;
      return true;
    }
    case "type": {
      if (target.kind !== "shape") return false;
      const normalized = trimmed.toLowerCase() as MediaShapeFormat;
      if (!VALID_SHAPE_FORMATS.has(normalized)) return false;
      target.shapeFormat = normalized;
      return true;
    }
    case "resolution":
    case "octree_resolution": {
      if (target.kind !== "shape") return false;
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num <= 0) return false;
      target.octreeResolution = num;
      return true;
    }
    case "volume":
    case "volume_decoding": {
      if (target.kind !== "shape") return false;
      const normalized = trimmed.toLowerCase() as MediaVolumeDecoding;
      if (!VALID_VOLUME_DECODINGS.has(normalized)) return false;
      target.volumeDecoding = normalized;
      return true;
    }
    case "cutout":
    case "remove_background": {
      if (target.kind !== "shape") return false;
      const normalized = trimmed.toLowerCase();
      if (normalized === "true" || normalized === "1" || normalized === "yes") {
        target.removeBackground = true;
        return true;
      }
      if (normalized === "false" || normalized === "0" || normalized === "no") {
        target.removeBackground = false;
        return true;
      }
      return false;
    }
    case "voice":
      if (target.kind !== "audio" || !trimmed) return false;
      target.voice = trimmed;
      return true;
    case "lang":
    case "language":
      if (target.kind !== "audio" || !trimmed) return false;
      target.language = trimmed;
      return true;
    case "instructions":
      if (target.kind !== "audio") return false;
      target.instructions = value;
      return true;
    case "split":
    case "split_granularity": {
      if (target.kind !== "audio") return false;
      const normalized = trimmed.toLowerCase() as MediaSplitGranularity;
      if (!VALID_SPLIT_GRANULARITIES.has(normalized)) return false;
      target.splitGranularity = normalized;
      return true;
    }
    default:
      return false;
  }
}
