import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  activeMediaEndpointSource,
  activeVideoUpscaleEndpointSource,
  defaultMediaModel,
  isMediaGenConfigured,
  isMediaId,
  isMediaProviderConfigured,
  mediaAudioAvailable,
  mediaGenSettingsProblem,
  mediaImageGenerateAvailable,
  mediaImageMaskAvailable,
  mediaImageUpscaleAvailable,
  mediaMusicAvailable,
  mediaShapeAvailable,
  mediaSpeechAvailable,
  mediaVideoGenerateAvailable,
  mediaVideoUpscaleAvailable,
  mediaVideoUsesKeyframes,
  modelsForImageEdit,
  modelsForImageGenerate,
  modelsForImageMask,
  modelsForImageUpscale,
  modelsForMediaKind,
  modelsForMusic,
  modelsForShape,
  modelsForSpeech,
  modelsForVideoGenerate,
  modelsForVideoI2v,
  modelsForVideoUpscale,
  type DiscoveredMediaModel,
  type MediaGenerateInput,
  type MediaGeneration,
  type MediaGenerationMode,
  type MediaGenSettings,
  type MediaKind,
  type MediaModelsSnapshot,
  type MediaProviderEndpoint,
  type MediaReferenceItem,
  type MediaShapeFormat,
  type MediaSplitGranularity,
  type MediaVolumeDecoding,
  UPLOADED_IMAGE_LABEL,
} from "../shared/media-gen.ts";
import { HostProblemError } from "../shared/host-problems.ts";
import type { Conversation, Workspace } from "../shared/model.ts";
import { assertNotLeadingOut, saveBytesIntoWorkspace } from "./canvas/save-to-project.ts";
import type { CanvasService } from "./canvas/service.ts";
import type { Hub } from "./hub.ts";
import type { ImageStore } from "./images.ts";
import {
  cancelGeminiVideoJob,
  cancelOpenAIVideoJob,
  createGeminiVideo,
  createOpenAIVideo,
  detectAudioFormat,
  detectImageFormat,
  detectShapeFormat,
  detectVideoFormat,
  discoverGeminiModels,
  discoverOpenAIModels,
  downloadGeminiVideo,
  downloadOpenAIVideo,
  editOpenAIImage,
  generateGeminiImage,
  generateOpenAIAudio,
  generateOpenAIImage,
  generateOpenAIShape,
  getGeminiVideoJob,
  getOpenAIShapeStatus,
  getOpenAIVideoJob,
  listOpenAIAudioVoices,
  maskOpenAIImage,
  MAX_MEDIA_AUDIO_BYTES,
  MAX_MEDIA_IMAGE_BYTES,
  MAX_MEDIA_LIBRARY_IMAGE_REF_BYTES,
  MAX_MEDIA_SHAPE_BYTES,
  MAX_MEDIA_VIDEO_BYTES,
  MediaFatalError,
  MediaHttpError,
  sendOpenAIShape,
  upscaleOpenAIImage,
  upscaleOpenAIVideo,
  type DetectedMediaFormat,
  type MediaBinaryAsset,
  type OpenAIAudioVoiceReference,
} from "./media-gen-client.ts";
import { openRegularFile } from "./shown-files.ts";
import type { Store } from "./store.ts";
import { workingCopyOf } from "./worktrees.ts";

const DEFAULT_POLL_INTERVAL_MS = 2_500;
export const MAX_UPLOADED_IMAGE_REF_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOADED_VIDEO_REF_BYTES = 100 * 1024 * 1024;
export const MAX_UPLOADED_AUDIO_REF_BYTES = 50 * 1024 * 1024;
export const MAX_VOICE_REFERENCES = 8;
export const MAX_VOICE_REFERENCES_TOTAL_BYTES = 100 * 1024 * 1024;
const STALLED_JOB = "The server reported no progress for hours, so Mirador stopped waiting.";
const LONGEST_TIME_WITHOUT_PROGRESS_MS = 3 * 60 * 60 * 1000;
const REF_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_TRANSIENT_POLL_ERRORS = 5;
const THUMB_EXTENSIONS: readonly { ext: string; mimeType: string }[] = [
  { ext: "webp", mimeType: "image/webp" },
  { ext: "png", mimeType: "image/png" },
  { ext: "jpg", mimeType: "image/jpeg" },
  { ext: "jpeg", mimeType: "image/jpeg" },
  { ext: "gif", mimeType: "image/gif" },
];
const VIDEO_REF_EXTENSIONS = ["mp4", "webm", "mov"] as const;
const AUDIO_REF_EXTENSIONS = ["wav", "mp3", "ogg", "flac"] as const;
const SHAPE_REF_EXTENSIONS = ["glb", "obj", "ply", "stl"] as const;
const IMAGE_SAVE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif"] as const;
const VIDEO_SAVE_EXTENSIONS = [".mp4", ".webm", ".mov"] as const;
const AUDIO_SAVE_EXTENSIONS = [".wav", ".mp3", ".ogg", ".flac"] as const;
const SHAPE_SAVE_EXTENSIONS = [".glb", ".obj", ".ply", ".stl"] as const;

const maxUploadedRefBytesOf = (kind: MediaKind): number => {
  switch (kind) {
    case "image":
      return MAX_UPLOADED_IMAGE_REF_BYTES;
    case "video":
      return MAX_UPLOADED_VIDEO_REF_BYTES;
    case "audio":
      return MAX_UPLOADED_AUDIO_REF_BYTES;
    case "shape":
      return MAX_MEDIA_SHAPE_BYTES;
  }
};

const maxAssetBytesOf = (kind: MediaKind): number => {
  switch (kind) {
    case "image":
      return MAX_MEDIA_IMAGE_BYTES;
    case "video":
      return MAX_MEDIA_VIDEO_BYTES;
    case "audio":
      return MAX_MEDIA_AUDIO_BYTES;
    case "shape":
      return MAX_MEDIA_SHAPE_BYTES;
  }
};

const refExtensionsOf = (kind: MediaKind): readonly string[] => {
  switch (kind) {
    case "image":
      return THUMB_EXTENSIONS.map((entry) => entry.ext);
    case "video":
      return VIDEO_REF_EXTENSIONS;
    case "audio":
      return AUDIO_REF_EXTENSIONS;
    case "shape":
      return SHAPE_REF_EXTENSIONS;
  }
};

const detectFormatOf = (kind: MediaKind, bytes: Uint8Array): DetectedMediaFormat | null => {
  switch (kind) {
    case "image":
      return detectImageFormat(bytes);
    case "video":
      return detectVideoFormat(bytes);
    case "audio":
      return detectAudioFormat(bytes);
    case "shape":
      return detectShapeFormat(bytes);
  }
};

const supportedFormatsTextOf = (kind: MediaKind): string => {
  switch (kind) {
    case "image":
      return "PNG, JPEG, WebP, or GIF";
    case "video":
      return "MP4, WebM, or MOV";
    case "audio":
      return "WAV, MP3, OGG, or FLAC";
    case "shape":
      return "GLB, OBJ, PLY, or STL";
  }
};

const saveExtensionsOf = (kind: MediaKind): readonly string[] => {
  switch (kind) {
    case "image":
      return IMAGE_SAVE_EXTENSIONS;
    case "video":
      return VIDEO_SAVE_EXTENSIONS;
    case "audio":
      return AUDIO_SAVE_EXTENSIONS;
    case "shape":
      return SHAPE_SAVE_EXTENSIONS;
  }
};

function generationModeOf(kind: MediaKind, requested: MediaGenerationMode | undefined, startsFromImage: boolean): MediaGenerationMode {
  switch (kind) {
    case "image":
      if (requested === "upscale_image" || requested === "mask") return requested;
      return requested === "edit" || startsFromImage ? "edit" : "generate";
    case "video":
      return requested === "i2v" || startsFromImage ? "i2v" : "t2v";
    case "audio":
      if (requested === "speech" || requested === "music") return requested;
      return "t2a";
    case "shape":
      return "shape";
  }
}

const startedStateOf = (kind: MediaKind): Pick<MediaGeneration, "state" | "progress"> => {
  switch (kind) {
    case "image":
    case "audio":
      return { state: "generating", progress: null };
    case "video":
    case "shape":
      return { state: "queued", progress: 0 };
  }
};

export interface MediaAvailability {
  configured: boolean;
  image: boolean;
  imageUpscale: boolean;
  imageMask: boolean;
  video: boolean;
  videoUpscale: boolean;
  audio: boolean;
  speech: boolean;
  music: boolean;
  shape: boolean;
  imageModels: DiscoveredMediaModel[];
  imageUpscaleModels: DiscoveredMediaModel[];
  imageMaskModels: DiscoveredMediaModel[];
  videoModels: DiscoveredMediaModel[];
  videoUpscaleModels: DiscoveredMediaModel[];
  audioModels: DiscoveredMediaModel[];
  shapeModels: DiscoveredMediaModel[];
}

export type MediaWorkspaceReferenceItem = MediaReferenceItem | { workspacePath: string };

export interface MediaWorkspaceVoiceReference {
  workspacePath: string;
  text: string;
}

export interface MediaGenerationContext {
  workspace?: Workspace;
  conversation?: Conversation;
  workspaceImagePaths?: string[];
  workspaceVideoPath?: string;
  workspaceVideoPaths?: string[];
  workspaceAudioPaths?: string[];
  workspaceVoiceReferences?: MediaWorkspaceVoiceReference[];
  orderedWorkspaceImageRefs?: MediaWorkspaceReferenceItem[];
  orderedWorkspaceVideoRefs?: MediaWorkspaceReferenceItem[];
  orderedWorkspaceAudioRefs?: MediaWorkspaceReferenceItem[];
  guideAudioWorkspacePath?: string;
  lastFrameWorkspacePath?: string;
  maskWorkspacePath?: string;
}

interface VideoGenerationBuffers {
  inputImage?: MediaBinaryAsset;
  lastFrame?: MediaBinaryAsset;
  upscaleVideo?: MediaBinaryAsset;
  referenceImages?: MediaBinaryAsset[];
  referenceVideos: MediaBinaryAsset[];
  referenceAudios: MediaBinaryAsset[];
  guideAudio?: MediaBinaryAsset;
}

export interface MediaGenServiceOptions {
  store: Store;
  canvas: CanvasService;
  hub: Hub;
  images: ImageStore;
  dataDir: string;
  forbiddenPorts?: number[];
  pollIntervalMs?: number;
  /** How many polls in a row may bring nothing new before a job counts as stuck. */
  maxUnchangedPolls?: number;
  onAvailabilityChanged?: (availability: MediaAvailability) => void;
  /** A video or sound the agent asked to be woken for has finished or failed. */
  onGenerationFinished?: (generation: MediaGeneration) => void;
  allowCrossOriginLoopback?: boolean;
}

const isTerminalState = (state: MediaGeneration["state"]) => state === "ready" || state === "failed" || state === "cancelled";
/** The server makes it on its own, so a restarted host only asks for it again; any other is lost with the request that makes it. */
const outlastsARestart = ({ kind, remoteJobId }: MediaGeneration) => (kind === "video" || kind === "shape") && Boolean(remoteJobId);

/** Counts polls, not hours, so a computer that slept overnight doesn't give up on a job that slept with it. */
const stalledAfter = (unchangedPolls: number) => {
  let last: string | null = null;
  let unchanged = 0;
  return (...seen: unknown[]): boolean => {
    const now = JSON.stringify(seen);
    unchanged = now === last ? unchanged + 1 : 0;
    last = now;
    return unchanged >= unchangedPolls;
  };
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isTransientPollError = (error: unknown): boolean => {
  if (error instanceof MediaFatalError) return false;
  if (error instanceof MediaHttpError) {
    return error.status === 429 || error.status >= 500;
  }
  return true;
};

const escapes = (relativePath: string) => relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);

const VALID_SPLIT_GRANULARITIES = new Set<MediaSplitGranularity>(["none", "sentence", "clause"]);
const VALID_SHAPE_FORMATS = new Set<MediaShapeFormat>(["glb", "obj", "ply", "stl"]);
const VALID_VOLUME_DECODINGS = new Set<MediaVolumeDecoding>(["hierarchical", "dense"]);

function decodeImageDataUrl(dataUrl: string, label: string): MediaBinaryAsset {
  const match = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i.exec(dataUrl.trim());
  if (!match) throw new Error(`${label} must be a base64 image data URL.`);
  const bytes = new Uint8Array(Buffer.from(match[1]!.replace(/\s+/g, ""), "base64"));
  if (bytes.byteLength > MAX_MEDIA_IMAGE_BYTES) {
    throw new Error(`${label} exceeds the ${Math.round(MAX_MEDIA_IMAGE_BYTES / (1024 * 1024))} MB limit.`);
  }
  const detected = detectImageFormat(bytes);
  if (!detected) throw new Error(`${label} is not a supported image format (PNG, JPEG, WebP, or GIF).`);
  return { bytes, mimeType: detected.mimeType, ext: detected.ext };
}

function decodeAudioDataUrl(dataUrl: string, label: string): MediaBinaryAsset {
  const match = /^data:audio\/[a-z0-9.+-]+;base64,([\s\S]+)$/i.exec(dataUrl.trim());
  if (!match) throw new Error(`${label} must be a base64 audio data URL.`);
  const rawBase64 = match[1]!.replace(/\s+/g, "");
  if (rawBase64.length * 0.75 > MAX_UPLOADED_AUDIO_REF_BYTES) {
    throw new Error(`${label} exceeds the ${Math.round(MAX_UPLOADED_AUDIO_REF_BYTES / (1024 * 1024))} MB limit.`);
  }
  const bytes = new Uint8Array(Buffer.from(rawBase64, "base64"));
  if (bytes.byteLength > MAX_UPLOADED_AUDIO_REF_BYTES) {
    throw new Error(`${label} exceeds the ${Math.round(MAX_UPLOADED_AUDIO_REF_BYTES / (1024 * 1024))} MB limit.`);
  }
  const detected = detectAudioFormat(bytes);
  if (!detected) throw new Error(`${label} is not a supported audio format (WAV, MP3, OGG, or FLAC).`);
  return { bytes, mimeType: detected.mimeType, ext: detected.ext };
}

function writeAtomic(targetPath: string, bytes: Uint8Array): void {
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, bytes, { mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Missing files are fine.
  }
}

/** Coordinates image, video & sound generation, model discovery, file storage, async video polling, and safe workspace saving. */
export class MediaGenService {
  private readonly store: Store;
  private readonly canvas: CanvasService;
  private readonly hub: Hub;
  private readonly images: ImageStore;
  private readonly mediaDir: string;
  private readonly forbiddenPorts: number[];
  private readonly pollIntervalMs: number;
  private readonly maxUnchangedPolls: number;
  private readonly onAvailabilityChanged?: (availability: MediaAvailability) => void;
  private readonly onGenerationFinished?: (generation: MediaGeneration) => void;
  private readonly allowCrossOriginLoopback: boolean;

  private modelsSnapshot: MediaModelsSnapshot | null = null;
  private discoveryEpoch = 0;
  private lastAvailabilityKey = "";
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly completionPromises = new Map<string, Promise<MediaGeneration>>();
  private stopped = false;

  constructor(options: MediaGenServiceOptions) {
    this.store = options.store;
    this.canvas = options.canvas;
    this.hub = options.hub;
    this.images = options.images;
    this.mediaDir = resolve(join(options.dataDir, "media"));
    this.forbiddenPorts = options.forbiddenPorts ?? [];
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxUnchangedPolls = options.maxUnchangedPolls ?? Math.ceil(LONGEST_TIME_WITHOUT_PROGRESS_MS / this.pollIntervalMs);
    this.onAvailabilityChanged = options.onAvailabilityChanged;
    this.onGenerationFinished = options.onGenerationFinished;
    this.allowCrossOriginLoopback = options.allowCrossOriginLoopback ?? false;
    this.lastAvailabilityKey = this.availabilityKey(this.availability());
  }

  settings(): MediaGenSettings {
    return this.store.mediaGenSettings();
  }

  saveSettings(next: MediaGenSettings): MediaGenSettings {
    const problem = mediaGenSettingsProblem(next);
    if (problem) throw new HostProblemError(problem);
    this.store.saveMediaGenSettings(next);
    this.discoveryEpoch += 1;
    if (!isMediaGenConfigured(next)) {
      this.modelsSnapshot = null;
    }
    this.emitAvailabilityIfChanged();
    return next;
  }

  cachedModels(): MediaModelsSnapshot | null {
    return this.modelsSnapshot;
  }

  availability(): MediaAvailability {
    const settings = this.settings();
    if (!isMediaGenConfigured(settings)) {
      return {
        configured: false,
        image: false,
        imageUpscale: false,
        imageMask: false,
        video: false,
        videoUpscale: false,
        audio: false,
        speech: false,
        music: false,
        shape: false,
        imageModels: [],
        imageUpscaleModels: [],
        imageMaskModels: [],
        videoModels: [],
        videoUpscaleModels: [],
        audioModels: [],
        shapeModels: [],
      };
    }
    const snapshot = this.modelsSnapshot;
    const imageModels = modelsForImageGenerate(settings, snapshot);
    const imageUpscaleModels = modelsForImageUpscale(settings, snapshot);
    const imageMaskModels = modelsForImageMask(settings, snapshot);
    const videoModels = modelsForVideoGenerate(settings, snapshot);
    const videoUpscaleModels = modelsForVideoUpscale(settings, snapshot);
    const audioModels = modelsForMediaKind(settings, snapshot, "audio");
    const shapeModels = modelsForShape(settings, snapshot);

    const image = mediaImageGenerateAvailable(settings, snapshot);
    const imageUpscale = mediaImageUpscaleAvailable(settings, snapshot);
    const imageMask = mediaImageMaskAvailable(settings, snapshot);
    const video = mediaVideoGenerateAvailable(settings, snapshot);
    const videoUpscale = mediaVideoUpscaleAvailable(settings, snapshot);

    const speech = mediaSpeechAvailable(settings, snapshot);
    const music = mediaMusicAvailable(settings, snapshot);
    const audio = mediaAudioAvailable(settings, snapshot);
    const shape = mediaShapeAvailable(settings, snapshot);

    return {
      configured: true,
      image,
      imageUpscale,
      imageMask,
      video,
      videoUpscale,
      audio,
      speech,
      music,
      shape,
      imageModels,
      imageUpscaleModels,
      imageMaskModels,
      videoModels,
      videoUpscaleModels,
      audioModels,
      shapeModels,
    };
  }

  async discoverModels(overrideSettings?: MediaGenSettings): Promise<MediaModelsSnapshot> {
    const targetSettings = overrideSettings ?? this.settings();
    const epoch = overrideSettings ? -1 : ++this.discoveryEpoch;
    const requestOptions = { forbiddenPorts: this.forbiddenPorts };

    const discoverEndpoint = async (endpoint: MediaProviderEndpoint, source: "shared" | "video"): Promise<{ models: DiscoveredMediaModel[]; error: string | null }> => {
      try {
        const models =
          endpoint.provider === "gemini"
            ? await discoverGeminiModels(endpoint, source, requestOptions)
            : await discoverOpenAIModels(endpoint, source, requestOptions);
        return { models, error: null };
      } catch (error) {
        return { models: [], error: errorText(error) };
      }
    };

    const sharedTask = isMediaProviderConfigured(targetSettings.server)
      ? discoverEndpoint(targetSettings.server!, "shared")
      : Promise.resolve({ models: [] as DiscoveredMediaModel[], error: null });
    const videoTask = isMediaProviderConfigured(targetSettings.videoServer)
      ? discoverEndpoint(targetSettings.videoServer!, "video")
      : Promise.resolve({ models: [] as DiscoveredMediaModel[], error: null });

    const [sharedResult, videoResult] = await Promise.all([sharedTask, videoTask]);
    const videoModels = videoResult.models
      .filter((model) => model.kinds.includes("video"))
      .map((model): DiscoveredMediaModel => ({ ...model, kinds: ["video"] }));
    const merged: DiscoveredMediaModel[] = [];
    const seen = new Set<string>();
    for (const model of [...sharedResult.models, ...videoModels]) {
      const key = `${model.source}:${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(model);
    }

    const snapshot: MediaModelsSnapshot = {
      models: merged,
      fetchedAt: Date.now(),
      error: sharedResult.error,
      ...(isMediaProviderConfigured(targetSettings.videoServer) && { videoError: videoResult.error }),
    };

    if (!overrideSettings && epoch === this.discoveryEpoch) {
      this.modelsSnapshot = snapshot;
      this.emitAvailabilityIfChanged();
    }
    return snapshot;
  }

  async listAudioVoices(model?: string): Promise<{ model: string; voices: string[] }> {
    const settings = this.settings();
    const { endpoint } = this.resolveEndpoint(settings, "audio");
    const speechModels = modelsForSpeech(settings, this.modelsSnapshot);
    const targetModel =
      model?.trim() ||
      settings.defaultSpeechModel.trim() ||
      speechModels.find((entry) => entry.capabilities.audioVoiceLibrary === true)?.id ||
      speechModels[0]?.id ||
      "";
    const voices = await listOpenAIAudioVoices(endpoint, targetModel, { forbiddenPorts: this.forbiddenPorts });
    return { model: targetModel, voices };
  }

  async refreshModelsIfConfigured(): Promise<MediaModelsSnapshot | null> {
    if (!isMediaGenConfigured(this.settings())) return null;
    const snapshot = await this.discoverModels();
    if (!this.stopped && snapshot === this.modelsSnapshot) {
      this.hub.broadcast({ type: "media.models", models: snapshot });
    }
    return snapshot;
  }

  async storeUploadedReference(bytes: Uint8Array, expectedKind: MediaKind = "image"): Promise<{ refId: string; mimeType: string }> {
    const maxBytes = maxUploadedRefBytesOf(expectedKind);
    if (bytes.byteLength === 0) {
      throw new Error(`Reference ${expectedKind} is empty.`);
    }
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Reference ${expectedKind} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
    }
    const detected = detectFormatOf(expectedKind, bytes);
    if (!detected) {
      throw new Error(`Reference ${expectedKind} is not a supported ${expectedKind} format (${supportedFormatsTextOf(expectedKind)}).`);
    }
    const refsDir = this.ensureRefsDir();
    this.cleanupExpiredRefs(refsDir);
    const refId = crypto.randomUUID().replaceAll("-", "");
    const targetPath = this.resolveInRefsDir(`${refId}.${detected.ext}`);
    if (!targetPath) throw new Error(`Invalid reference ${expectedKind} path.`);
    writeAtomic(targetPath, bytes);
    return { refId, mimeType: detected.mimeType };
  }

  async loadUploadedReference(refId: string, expectedKind: MediaKind = "image"): Promise<MediaBinaryAsset> {
    if (!isMediaId(refId)) {
      throw new Error("Invalid uploaded reference id.");
    }
    const maxBytes = maxUploadedRefBytesOf(expectedKind);
    for (const ext of refExtensionsOf(expectedKind)) {
      const candidate = this.resolveInRefsDir(`${refId}.${ext}`);
      if (!candidate || !existsSync(candidate)) continue;
      const bytes = new Uint8Array(await readFile(candidate));
      if (bytes.byteLength > maxBytes) {
        throw new Error(`Reference ${expectedKind} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
      }
      const detected = detectFormatOf(expectedKind, bytes);
      if (!detected) {
        throw new Error(`Uploaded reference is not a supported ${expectedKind} format (${supportedFormatsTextOf(expectedKind)}).`);
      }
      return { bytes, mimeType: detected.mimeType, ext: detected.ext };
    }
    throw new Error(`Uploaded reference ${expectedKind} not found or expired.`);
  }

  async startGeneration(input: MediaGenerateInput, context: MediaGenerationContext = {}): Promise<MediaGeneration> {
    const isVideoUpscaleMode = input.kind === "video" && input.mode === "upscale_video";
    const isImageFilterMode = input.kind === "image" && (input.mode === "upscale_image" || input.mode === "mask");
    const isShapeKind = input.kind === "shape" || input.mode === "shape";
    const isAudioKind = input.kind === "audio";
    const isFilterMode = isImageFilterMode || isVideoUpscaleMode;
    const prompt = (input.prompt ?? "").trim();
    if (!isFilterMode && !isAudioKind && !isShapeKind && !prompt) throw new Error("Prompt cannot be empty.");
    const lyrics = input.lyrics?.trim() ?? "";
    if (isAudioKind && !lyrics) throw new Error("Lyrics, or the words to speak, cannot be empty.");

    const settings = this.settings();
    const { endpoint, source } = this.resolveEndpoint(
      settings,
      isShapeKind ? "shape" : input.kind,
      isVideoUpscaleMode ? "upscale_video" : input.mode,
    );

    if (input.kind === "image" && input.mode === "upscale_image" && endpoint.provider !== "openai") {
      throw new Error("Image upscaling requires an OpenAI-compatible media server such as Radiance.");
    }
    if (input.kind === "image" && input.mode === "mask" && endpoint.provider !== "openai") {
      throw new Error("Subject masks require an OpenAI-compatible media server such as Radiance.");
    }
    if (isVideoUpscaleMode && endpoint.provider !== "openai") {
      throw new Error("Video upscaling requires an OpenAI-compatible media server such as Radiance.");
    }
    if (isShapeKind && endpoint.provider !== "openai") {
      throw new Error("3D shape generation requires an OpenAI-compatible media server such as Radiance.");
    }

    const workspace = context.workspace ?? (input.workspaceId ? this.store.findWorkspace(input.workspaceId) : undefined);
    const conversation = context.conversation ?? (input.conversationId ? this.store.findConversation(input.conversationId) : undefined);

    if (isShapeKind) {
      const model = this.resolveModel(settings, "shape", source, "shape", input.model);
      const discoveredModel = this.findDiscoveredModel(model, endpoint.provider, source);

      const shapeFormat: MediaShapeFormat = input.shapeFormat ?? "glb";
      if (!VALID_SHAPE_FORMATS.has(shapeFormat)) {
        throw new Error('3D shape format must be "glb", "obj", "ply", or "stl".');
      }
      const advertisedFormats = discoveredModel?.capabilities.shapeFormats;
      if (advertisedFormats && advertisedFormats.length > 0 && !advertisedFormats.includes(shapeFormat)) {
        throw new Error(`Model ${model} supports 3D shape formats: ${advertisedFormats.join(", ")}.`);
      }

      if (input.octreeResolution !== undefined) {
        if (!Number.isInteger(input.octreeResolution) || input.octreeResolution <= 0) {
          throw new Error("Octree resolution must be a positive integer.");
        }
        const range = discoveredModel?.capabilities.shapeResolutions;
        if (range && (input.octreeResolution < range[0] || input.octreeResolution > range[1])) {
          throw new Error(`Model ${model} supports octree resolution between ${range[0]} and ${range[1]}.`);
        }
      }

      if (input.steps !== undefined) {
        if (!Number.isInteger(input.steps) || input.steps < 2) {
          throw new Error("3D shape inference steps must be an integer of at least 2.");
        }
        const maxSteps = discoveredModel?.capabilities.shapeMaxSteps;
        if (maxSteps !== undefined && input.steps > maxSteps) {
          throw new Error(`Model ${model} supports at most ${maxSteps} inference steps.`);
        }
      }

      if (input.guidanceScale !== undefined && (!Number.isFinite(input.guidanceScale) || input.guidanceScale < 0)) {
        throw new Error("Guidance scale must be a non-negative number.");
      }

      if (input.volumeDecoding !== undefined && !VALID_VOLUME_DECODINGS.has(input.volumeDecoding)) {
        throw new Error('Volume decoding must be "hierarchical" or "dense".');
      }

      let maskModel: string | undefined;
      if (input.removeBackground === true) {
        if (!mediaImageMaskAvailable(settings, this.modelsSnapshot)) {
          throw new Error("Background removal requires a configured or discovered subject mask model.");
        }
        maskModel = this.resolveModel(settings, "image", "shared", "mask");
      }

      const referenceImages: MediaBinaryAsset[] = [];
      let sourceMediaId: string | null = input.referenceMediaId ?? null;
      let sourceLabel: string | null = null;

      if (input.referenceMediaId) {
        const loaded = await this.loadMediaImage(input.referenceMediaId);
        referenceImages.push(loaded.asset);
        sourceLabel = loaded.label;
      }
      if (input.referenceUploadId) {
        referenceImages.push(await this.loadUploadedReference(input.referenceUploadId, "image"));
        sourceLabel ??= UPLOADED_IMAGE_LABEL;
      }
      if (input.referenceDataUrl) {
        referenceImages.push(decodeImageDataUrl(input.referenceDataUrl, "Reference image"));
        sourceLabel ??= UPLOADED_IMAGE_LABEL;
      }
      if (input.referenceImageIds && input.referenceImageIds.length > 0) {
        if (!conversation) throw new Error("A conversation is required when using conversation reference images.");
        for (const imageId of input.referenceImageIds) {
          referenceImages.push(await this.loadConversationImage(conversation.id, imageId));
        }
        sourceLabel ??= UPLOADED_IMAGE_LABEL;
      }
      if (context.workspaceImagePaths && context.workspaceImagePaths.length > 0) {
        if (!workspace) throw new Error("A workspace is required when referencing workspace image files.");
        for (const relPath of context.workspaceImagePaths) {
          referenceImages.push(await this.loadWorkspaceImage(workspace, conversation, relPath));
        }
        sourceLabel ??= context.workspaceImagePaths[0]!;
      }
      if (referenceImages.length !== 1) {
        throw new Error("3D shape generation requires exactly one reference image.");
      }

      const sourceImage = referenceImages[0]!;
      const id = crypto.randomUUID().replaceAll("-", "");
      let hasThumbnail = false;
      try {
        this.ensureMediaDir();
        writeAtomic(join(this.mediaDir, `${id}.thumb.${sourceImage.ext}`), sourceImage.bytes);
        hasThumbnail = true;
      } catch {
        hasThumbnail = false;
      }

      const now = Date.now();
      const gen: MediaGeneration = {
        id,
        kind: "shape",
        mode: "shape",
        ...startedStateOf("shape"),
        progressText: null,
        prompt: "",
        negativePrompt: null,
        model,
        provider: endpoint.provider,
        size: null,
        aspectRatio: null,
        seconds: null,
        steps: input.steps ?? null,
        guidanceScale: input.guidanceScale ?? null,
        seed: input.seed ?? null,
        background: null,
        decoder: null,
        latentUpscale: null,
        shapeFormat,
        ...(input.octreeResolution !== undefined && { octreeResolution: input.octreeResolution }),
        ...(input.volumeDecoding !== undefined && { volumeDecoding: input.volumeDecoding }),
        ...(input.removeBackground !== undefined && { removeBackground: input.removeBackground }),
        sourceMediaId,
        sourceLabel,
        remoteJobId: null,
        remoteEndpointSource: source,
        fileName: null,
        mimeType: null,
        byteSize: null,
        hasThumbnail,
        savedPaths: [],
        workspaceId: workspace?.id ?? input.workspaceId ?? null,
        conversationId: conversation?.id ?? null,
        canvasItemId: null,
        caller: input.caller ?? "studio",
        resumeConversation: Boolean(input.resume && conversation?.id),
        saveToOnComplete: input.saveTo?.trim() || null,
        error: null,
        createdAt: now,
        completedAt: null,
      };

      const shapeBuffers: { image?: MediaBinaryAsset } = { image: sourceImage };
      return this.launchGenerationRecord(gen, input.title, (started) =>
        this.runShapeGeneration(started, endpoint, shapeBuffers, maskModel),
      );
    }

    if (isVideoUpscaleMode) {
      if (input.outscale !== undefined) {
        throw new Error("Video upscaling uses scale (1, 2, or 4), not outscale.");
      }
      if (input.scale !== undefined && (!Number.isInteger(input.scale) || ![1, 2, 4].includes(input.scale))) {
        throw new Error("Video upscale factor must be 1, 2, or 4.");
      }
      const model = this.resolveModel(settings, "video", source, "upscale_video", input.model);
      const discoveredModel = this.findDiscoveredModel(model, endpoint.provider, source);
      if (input.scale !== undefined) {
        const supportedScales = discoveredModel?.capabilities.upscaleScales;
        if (supportedScales && supportedScales.length > 0 && !supportedScales.includes(input.scale)) {
          throw new Error(`Model ${model} supports upscale scales ${supportedScales.join(", ")}.`);
        }
      }

      const videoInputs: { asset: MediaBinaryAsset; sourceMediaId: string | null; label: string }[] = [];
      if (input.referenceVideoMediaId) {
        const loaded = await this.loadMediaAsset(input.referenceVideoMediaId, "video");
        videoInputs.push({ asset: loaded.asset, sourceMediaId: input.referenceVideoMediaId, label: loaded.label });
      }
      if (input.referenceVideoUploadId) {
        const asset = await this.loadUploadedReference(input.referenceVideoUploadId, "video");
        videoInputs.push({ asset, sourceMediaId: null, label: "Uploaded video" });
      }
      if (context.workspaceVideoPath) {
        if (!workspace) throw new Error("A workspace is required when referencing workspace video files.");
        const asset = await this.loadWorkspaceAsset(workspace, conversation, context.workspaceVideoPath, "video");
        videoInputs.push({ asset, sourceMediaId: null, label: context.workspaceVideoPath });
      }
      if (videoInputs.length !== 1) {
        throw new Error("Video upscaling requires exactly one video.");
      }
      const chosen = videoInputs[0]!;
      if (chosen.asset.mimeType !== "video/mp4" && chosen.asset.mimeType !== "video/quicktime") {
        throw new Error("Video upscaling requires an MP4 or MOV video (WebM is not supported).");
      }

      const id = crypto.randomUUID().replaceAll("-", "");
      const now = Date.now();
      let gen: MediaGeneration = {
        id,
        kind: "video",
        mode: "upscale_video",
        ...startedStateOf("video"),
        progressText: null,
        prompt: "",
        negativePrompt: null,
        model,
        provider: endpoint.provider,
        size: input.size?.trim() || null,
        aspectRatio: null,
        seconds: null,
        steps: null,
        guidanceScale: null,
        seed: input.seed ?? null,
        background: null,
        decoder: null,
        latentUpscale: null,
        ...(input.scale !== undefined && { scale: input.scale }),
        sourceMediaId: chosen.sourceMediaId,
        sourceLabel: chosen.label,
        remoteJobId: null,
        remoteEndpointSource: source,
        fileName: null,
        mimeType: null,
        byteSize: null,
        hasThumbnail: false,
        savedPaths: [],
        workspaceId: workspace?.id ?? input.workspaceId ?? null,
        conversationId: conversation?.id ?? null,
        canvasItemId: null,
        caller: input.caller ?? "studio",
        resumeConversation: Boolean(input.resume && conversation?.id),
        saveToOnComplete: input.saveTo?.trim() || null,
        error: null,
        createdAt: now,
        completedAt: null,
      };

      return this.launchGenerationRecord(gen, input.title, (started) =>
        this.runVideoGeneration(started, endpoint, discoveredModel, {
          upscaleVideo: chosen.asset,
          referenceVideos: [],
          referenceAudios: [],
        }),
      );
    }

    const hasVideoKeyframe =
      input.kind === "video" &&
      Boolean(
        input.mode === "i2v" ||
          input.referenceMediaId ||
          input.referenceUploadId ||
          input.referenceDataUrl ||
          input.lastFrameMediaId ||
          input.lastFrameUploadId ||
          input.lastFrameDataUrl ||
          context.lastFrameWorkspacePath,
      );
    const orderedImageRefs: MediaWorkspaceReferenceItem[] | undefined =
      context.orderedWorkspaceImageRefs !== undefined
        ? context.orderedWorkspaceImageRefs
        : input.orderedReferenceImages;
    const orderedVideoRefs: MediaWorkspaceReferenceItem[] | undefined =
      context.orderedWorkspaceVideoRefs !== undefined
        ? context.orderedWorkspaceVideoRefs
        : input.orderedReferenceVideos;
    const orderedAudioRefs: MediaWorkspaceReferenceItem[] | undefined =
      context.orderedWorkspaceAudioRefs !== undefined
        ? context.orderedWorkspaceAudioRefs
        : input.orderedReferenceAudios;

    const hasVideoRefImages =
      input.kind === "video" &&
      Boolean(
        (orderedImageRefs?.length ?? 0) > 0 ||
          (input.referenceMediaIds?.length ?? 0) > 0 ||
          (input.referenceUploadIds?.length ?? 0) > 0 ||
          (!hasVideoKeyframe && (input.referenceImageIds?.length ?? 0) > 0) ||
          (!hasVideoKeyframe && (context.workspaceImagePaths?.length ?? 0) > 0),
      );
    const hasVideoRefVideos =
      input.kind === "video" &&
      Boolean(
        (orderedVideoRefs?.length ?? 0) > 0 ||
          (input.referenceVideoIds?.length ?? 0) > 0 ||
          (input.referenceVideoUploadIds?.length ?? 0) > 0 ||
          (context.workspaceVideoPaths?.length ?? 0) > 0,
      );
    const hasVideoRefAudios =
      input.kind === "video" &&
      Boolean(
        (orderedAudioRefs?.length ?? 0) > 0 ||
          (input.referenceAudioIds?.length ?? 0) > 0 ||
          (input.referenceAudioUploadIds?.length ?? 0) > 0 ||
          (context.workspaceAudioPaths?.length ?? 0) > 0,
      );
    const hasGuideAudio =
      input.kind === "video" &&
      Boolean(input.guideAudioMediaId || input.guideAudioUploadId || context.guideAudioWorkspacePath);
    const hasVideoRef2va = hasVideoRefImages || hasVideoRefVideos || hasVideoRefAudios;

    if (hasVideoKeyframe && hasVideoRef2va) {
      throw new Error("Cannot mix keyframe images (input_image/last_frame) with reference media (ref2va).");
    }
    if (endpoint.provider === "gemini" && (hasVideoRef2va || hasGuideAudio)) {
      throw new Error("Gemini video models do not support reference images, reference videos, reference audio, or guide audio. Use a starting image instead.");
    }

    const hasAnyImageRef = Boolean(
      (orderedImageRefs?.length ?? 0) > 0 ||
        input.referenceMediaId ||
        input.referenceUploadId ||
        input.referenceDataUrl ||
        (input.referenceMediaIds?.length ?? 0) > 0 ||
        (input.referenceUploadIds?.length ?? 0) > 0 ||
        (input.referenceImageIds?.length ?? 0) > 0 ||
        (context.workspaceImagePaths?.length ?? 0) > 0 ||
        input.lastFrameMediaId ||
        input.lastFrameUploadId ||
        input.lastFrameDataUrl ||
        context.lastFrameWorkspacePath,
    );
    const initialMode = generationModeOf(input.kind, input.mode, input.kind === "video" ? hasVideoKeyframe : hasAnyImageRef);
    const model = this.resolveModel(settings, input.kind, source, initialMode, input.model);
    const discoveredModel = this.findDiscoveredModel(model, endpoint.provider, source);
    const mode: MediaGenerationMode =
      input.kind === "audio" && !input.mode && discoveredModel?.capabilities.audioKind === "speech" ? "speech" : initialMode;

    if (input.kind === "audio") {
      const hasSpeechOnlyField = Boolean(
        input.voice?.trim() ||
          input.language?.trim() ||
          input.splitGranularity !== undefined ||
          (input.voiceReferences?.length ?? 0) > 0 ||
          (context.workspaceVoiceReferences?.length ?? 0) > 0,
      );
      if (hasSpeechOnlyField && (mode === "music" || discoveredModel?.capabilities.audioKind === "music")) {
        throw new Error(`Speech-only options (voice, language, split granularity, reference voices) cannot be used with music generation or model ${model}.`);
      }
      const takesNoVoice = discoveredModel?.capabilities.audioVoice === false && discoveredModel.capabilities.audioVoiceLibrary !== true;
      if (input.voice?.trim() && takesNoVoice) {
        throw new Error(`Model ${model} has no voices to choose from.`);
      }
      if (discoveredModel?.capabilities.audioInstructions === false && prompt) {
        throw new Error(`Model ${model} does not accept voice instructions.`);
      }
      const instructionsRequired =
        discoveredModel?.capabilities.audioInstructionsRequired === true ||
        (mode !== "speech" && discoveredModel?.capabilities.audioInstructionsRequired !== false);
      if (instructionsRequired && !prompt) {
        throw new Error(mode === "speech" ? `Model ${model} requires voice instructions.` : "Prompt cannot be empty.");
      }
      if (input.seconds !== undefined) {
        if (typeof input.seconds !== "number" || !Number.isFinite(input.seconds) || input.seconds <= 0) {
          throw new Error("Audio duration must be a positive number of seconds.");
        }
        const maxSeconds = discoveredModel?.capabilities.audioMaxSeconds;
        if (maxSeconds !== undefined && input.seconds > maxSeconds) {
          throw new Error(`Model ${model} supports audio up to ${maxSeconds} seconds.`);
        }
      }
      if (input.guidanceScale !== undefined && (!Number.isFinite(input.guidanceScale) || input.guidanceScale < 1 || input.guidanceScale > 30)) {
        throw new Error("Audio guidance scale must be between 1 and 30.");
      }
      if (input.splitGranularity !== undefined && !VALID_SPLIT_GRANULARITIES.has(input.splitGranularity)) {
        throw new Error('Split granularity must be "none", "sentence", or "clause".');
      }
    }

    const fixedSteps =
      input.kind === "image"
        ? discoveredModel?.capabilities.imageFixedSteps
        : input.kind === "video"
          ? discoveredModel?.capabilities.videoFixedSteps
          : undefined;
    if (!isFilterMode && fixedSteps !== undefined && fixedSteps > 0 && input.steps !== undefined && input.steps !== fixedSteps) {
      throw new Error(`Model ${model} uses a fixed step count of ${fixedSteps}.`);
    }

    if (mode === "upscale_image") {
      if (input.scale !== undefined) {
        if (!Number.isInteger(input.scale) || ![1, 2, 4, 8].includes(input.scale)) {
          throw new Error("Upscale factor must be 1, 2, 4, or 8.");
        }
        const supportedScales = discoveredModel?.capabilities.upscaleScales;
        if (supportedScales && supportedScales.length > 0 && !supportedScales.includes(input.scale)) {
          throw new Error(`Model ${model} supports upscale scales ${supportedScales.join(", ")}.`);
        }
      }
      if (input.outscale !== undefined) {
        if (!Number.isFinite(input.outscale) || input.outscale <= 0 || input.outscale > 16) {
          throw new Error("Target outscale must be greater than 0 and at most 16.");
        }
      }
      if (input.creativity !== undefined) {
        if (!Number.isInteger(input.creativity) || input.creativity < 0) {
          throw new Error("Creativity level must be a non-negative integer.");
        }
        const levels = discoveredModel?.capabilities.upscaleLevels;
        if (levels === 0) {
          throw new Error(`Model ${model} does not support creativity levels.`);
        }
        if (levels !== undefined && levels > 0 && input.creativity >= levels) {
          throw new Error(`Model ${model} creativity level must be between 0 and ${levels - 1}.`);
        }
      }
    }

    let maskBackground: "transparent" | "auto" | undefined;
    if (mode === "mask") {
      const requestedBg = input.background ?? "transparent";
      if (requestedBg !== "transparent" && requestedBg !== "auto") {
        throw new Error('Mask background must be "transparent" or "auto".');
      }
      if (requestedBg === "transparent" && input.outputFormat === "jpeg") {
        throw new Error("JPEG does not support a transparent background. Use PNG or WebP.");
      }
      maskBackground = requestedBg;
    }

    const referenceImages: MediaBinaryAsset[] = [];
    let sourceMediaId: string | null = input.kind === "video" && hasVideoRef2va ? null : (input.referenceMediaId ?? null);
    let sourceLabel: string | null = null;

    if (orderedImageRefs !== undefined) {
      for (let i = 0; i < orderedImageRefs.length; i++) {
        const ref = orderedImageRefs[i]!;
        if ("mediaId" in ref) {
          const loaded = await this.loadMediaImage(ref.mediaId);
          referenceImages.push(loaded.asset);
          if (i === 0 && !sourceMediaId && !(input.kind === "video" && hasVideoRef2va)) sourceMediaId = ref.mediaId;
          sourceLabel ??= loaded.label;
        } else if ("uploadId" in ref) {
          referenceImages.push(await this.loadUploadedReference(ref.uploadId, "image"));
          sourceLabel ??= UPLOADED_IMAGE_LABEL;
        } else if ("imageId" in ref) {
          if (!conversation) throw new Error("A conversation is required when using conversation reference images.");
          referenceImages.push(await this.loadConversationImage(conversation.id, ref.imageId));
          sourceLabel ??= UPLOADED_IMAGE_LABEL;
        } else if ("dataUrl" in ref) {
          referenceImages.push(decodeImageDataUrl(ref.dataUrl, "Reference image"));
          sourceLabel ??= UPLOADED_IMAGE_LABEL;
        } else {
          if (!workspace) throw new Error("A workspace is required when referencing workspace image files.");
          referenceImages.push(await this.loadWorkspaceImage(workspace, conversation, ref.workspacePath));
          sourceLabel ??= ref.workspacePath;
        }
      }
    } else {
      if (input.referenceMediaId) {
        const loaded = await this.loadMediaImage(input.referenceMediaId);
        referenceImages.push(loaded.asset);
        sourceLabel = loaded.label;
      }
      if (input.referenceUploadId) {
        referenceImages.push(await this.loadUploadedReference(input.referenceUploadId, "image"));
        sourceLabel ??= UPLOADED_IMAGE_LABEL;
      }
      if (input.referenceDataUrl) {
        referenceImages.push(decodeImageDataUrl(input.referenceDataUrl, "Reference image"));
        sourceLabel ??= UPLOADED_IMAGE_LABEL;
      }
      if (input.referenceMediaIds && input.referenceMediaIds.length > 0) {
        for (const mediaId of input.referenceMediaIds) {
          const loaded = await this.loadMediaImage(mediaId);
          referenceImages.push(loaded.asset);
          if (!(input.kind === "video" && hasVideoRef2va)) sourceMediaId ??= mediaId;
          sourceLabel ??= loaded.label;
        }
      }
      if (input.referenceImageIds && input.referenceImageIds.length > 0) {
        if (!conversation) throw new Error("A conversation is required when using conversation reference images.");
        for (const imageId of input.referenceImageIds) {
          referenceImages.push(await this.loadConversationImage(conversation.id, imageId));
        }
        sourceLabel ??= UPLOADED_IMAGE_LABEL;
      }
      if (input.referenceUploadIds && input.referenceUploadIds.length > 0) {
        for (const uploadId of input.referenceUploadIds) {
          referenceImages.push(await this.loadUploadedReference(uploadId, "image"));
        }
        sourceLabel ??= UPLOADED_IMAGE_LABEL;
      }
      if (context.workspaceImagePaths && context.workspaceImagePaths.length > 0) {
        if (!workspace) throw new Error("A workspace is required when referencing workspace image files.");
        for (const relPath of context.workspaceImagePaths) {
          referenceImages.push(await this.loadWorkspaceImage(workspace, conversation, relPath));
        }
        sourceLabel ??= context.workspaceImagePaths[0]!;
      }
    }

    if (isFilterMode && referenceImages.length !== 1) {
      throw new Error(
        mode === "upscale_image"
          ? "Image upscaling requires exactly one image."
          : "Subject masking requires exactly one image.",
      );
    }

    if (input.kind === "video" && !hasVideoRef2va && referenceImages.length > 1) {
      throw new Error("Image-to-video takes one starting image.");
    }

    const maxImageRefImages = discoveredModel?.capabilities.imageMaxRefImages;
    if (!isFilterMode && input.kind === "image" && maxImageRefImages !== undefined && maxImageRefImages > 0 && referenceImages.length > maxImageRefImages) {
      throw new Error(`Model ${model} accepts at most ${maxImageRefImages} reference ${maxImageRefImages === 1 ? "image" : "images"}.`);
    }

    const loadOrderedExtraAssets = async (
      ordered: MediaWorkspaceReferenceItem[] | undefined,
      mediaIds: string[] | undefined,
      uploadIds: string[] | undefined,
      workspacePaths: string[] | undefined,
      assetKind: "video" | "audio",
    ): Promise<MediaBinaryAsset[]> => {
      const assets: MediaBinaryAsset[] = [];
      if (ordered !== undefined) {
        for (const ref of ordered) {
          if ("mediaId" in ref) {
            assets.push((await this.loadMediaAsset(ref.mediaId, assetKind)).asset);
          } else if ("uploadId" in ref) {
            assets.push(await this.loadUploadedReference(ref.uploadId, assetKind));
          } else if ("workspacePath" in ref) {
            if (!workspace) throw new Error(`A workspace is required when referencing workspace ${assetKind} files.`);
            assets.push(await this.loadWorkspaceAsset(workspace, conversation, ref.workspacePath, assetKind));
          } else {
            throw new Error(`Unsupported reference type for ${assetKind}.`);
          }
        }
        return assets;
      }
      if (mediaIds && mediaIds.length > 0) {
        for (const mediaId of mediaIds) {
          assets.push((await this.loadMediaAsset(mediaId, assetKind)).asset);
        }
      }
      if (uploadIds && uploadIds.length > 0) {
        for (const uploadId of uploadIds) {
          assets.push(await this.loadUploadedReference(uploadId, assetKind));
        }
      }
      if (workspacePaths && workspacePaths.length > 0) {
        if (!workspace) throw new Error(`A workspace is required when referencing workspace ${assetKind} files.`);
        for (const relPath of workspacePaths) {
          assets.push(await this.loadWorkspaceAsset(workspace, conversation, relPath, assetKind));
        }
      }
      return assets;
    };

    const referenceVideos = await loadOrderedExtraAssets(
      orderedVideoRefs,
      input.referenceVideoIds,
      input.referenceVideoUploadIds,
      context.workspaceVideoPaths,
      "video",
    );
    const referenceAudios = await loadOrderedExtraAssets(
      orderedAudioRefs,
      input.referenceAudioIds,
      input.referenceAudioUploadIds,
      context.workspaceAudioPaths,
      "audio",
    );

    let guideAudio: MediaBinaryAsset | undefined;
    if (input.guideAudioMediaId) {
      guideAudio = (await this.loadMediaAsset(input.guideAudioMediaId, "audio")).asset;
    } else if (input.guideAudioUploadId) {
      guideAudio = await this.loadUploadedReference(input.guideAudioUploadId, "audio");
    } else if (context.guideAudioWorkspacePath) {
      if (!workspace) throw new Error("A workspace is required when referencing a workspace guide audio file.");
      guideAudio = await this.loadWorkspaceAsset(workspace, conversation, context.guideAudioWorkspacePath, "audio");
    }

    let mask: MediaBinaryAsset | undefined;
    if (input.maskMediaId) {
      mask = (await this.loadMediaImage(input.maskMediaId)).asset;
    } else if (input.maskUploadId) {
      mask = await this.loadUploadedReference(input.maskUploadId, "image");
    } else if (input.maskDataUrl) {
      mask = decodeImageDataUrl(input.maskDataUrl, "Mask image");
    } else if (context.maskWorkspacePath) {
      if (!workspace) throw new Error("A workspace is required when referencing a workspace mask image.");
      mask = await this.loadWorkspaceImage(workspace, conversation, context.maskWorkspacePath);
    }

    let lastFrame: MediaBinaryAsset | undefined;
    if (input.lastFrameMediaId) {
      lastFrame = (await this.loadMediaImage(input.lastFrameMediaId)).asset;
    } else if (input.lastFrameUploadId) {
      lastFrame = await this.loadUploadedReference(input.lastFrameUploadId, "image");
    } else if (input.lastFrameDataUrl) {
      lastFrame = decodeImageDataUrl(input.lastFrameDataUrl, "Last frame image");
    } else if (context.lastFrameWorkspacePath) {
      if (!workspace) throw new Error("A workspace is required when referencing a workspace last-frame image.");
      lastFrame = await this.loadWorkspaceImage(workspace, conversation, context.lastFrameWorkspacePath);
    }

    const voiceReferences: OpenAIAudioVoiceReference[] = [];
    if (input.kind === "audio") {
      const requestedVoiceRefs = input.voiceReferences ?? [];
      const workspaceVoiceRefs = context.workspaceVoiceReferences ?? [];
      const totalVoiceRefs = requestedVoiceRefs.length + workspaceVoiceRefs.length;
      const maxAudioRefs = Math.min(discoveredModel?.capabilities.audioMaxReferences ?? MAX_VOICE_REFERENCES, MAX_VOICE_REFERENCES);
      let voiceReferenceBytes = 0;
      const addVoiceReference = (audio: MediaBinaryAsset, text: string) => {
        voiceReferenceBytes += audio.bytes.byteLength;
        if (audio.bytes.byteLength > MAX_UPLOADED_AUDIO_REF_BYTES) {
          throw new Error(`Each reference voice can be at most ${MAX_UPLOADED_AUDIO_REF_BYTES / (1024 * 1024)} MB.`);
        }
        if (voiceReferenceBytes > MAX_VOICE_REFERENCES_TOTAL_BYTES) {
          throw new Error(`Reference voices can be at most ${MAX_VOICE_REFERENCES_TOTAL_BYTES / (1024 * 1024)} MB together.`);
        }
        voiceReferences.push({ audio, text });
      };
      if (totalVoiceRefs > maxAudioRefs) {
        if (maxAudioRefs === 0) {
          throw new Error(`Model ${model} does not support reference voices.`);
        }
        throw new Error(`Model ${model} accepts at most ${maxAudioRefs} reference ${maxAudioRefs === 1 ? "voice" : "voices"}.`);
      }
      for (const ref of requestedVoiceRefs) {
        const text = ref.text.trim();
        if (!text) throw new Error("Each reference voice requires a non-empty transcript.");
        const sources = [ref.mediaId, ref.uploadId, ref.dataUrl].filter(Boolean).length;
        if (sources !== 1) {
          throw new Error("Each reference voice must specify exactly one audio source.");
        }
        if (ref.mediaId) {
          addVoiceReference((await this.loadMediaAsset(ref.mediaId, "audio")).asset, text);
        } else if (ref.uploadId) {
          addVoiceReference(await this.loadUploadedReference(ref.uploadId, "audio"), text);
        } else {
          addVoiceReference(decodeAudioDataUrl(ref.dataUrl!, "Reference voice"), text);
        }
      }
      for (const ref of workspaceVoiceRefs) {
        const text = ref.text.trim();
        if (!text) throw new Error("Each reference voice requires a non-empty transcript.");
        if (!workspace) throw new Error("A workspace is required when referencing workspace voice files.");
        addVoiceReference(await this.loadWorkspaceAsset(workspace, conversation, ref.workspacePath, "audio"), text);
      }
    }

    const id = crypto.randomUUID().replaceAll("-", "");
    const now = Date.now();
    const audioVoice = input.kind === "audio" ? input.voice?.trim() || undefined : undefined;
    const audioLanguage = input.kind === "audio" ? input.language?.trim() || undefined : undefined;
    const audioSplit = input.kind === "audio" ? input.splitGranularity : undefined;
    let gen: MediaGeneration = {
      id,
      kind: input.kind,
      mode,
      ...startedStateOf(input.kind),
      progressText: null,
      prompt,
      ...(input.kind === "audio" && { lyrics }),
      ...(audioVoice !== undefined && { voice: audioVoice }),
      ...(audioLanguage !== undefined && { language: audioLanguage }),
      ...(audioSplit !== undefined && { splitGranularity: audioSplit }),
      negativePrompt: input.negativePrompt?.trim() || null,
      model,
      provider: endpoint.provider,
      size: mode === "upscale_image" && input.outscale !== undefined ? null : input.size?.trim() || null,
      aspectRatio: input.aspectRatio?.trim() || null,
      seconds: input.seconds ?? null,
      steps: input.steps ?? null,
      guidanceScale: input.guidanceScale ?? null,
      seed: input.seed ?? null,
      background: mode === "mask" ? (maskBackground ?? "transparent") : (input.background ?? null),
      decoder: input.decoder?.trim() || null,
      latentUpscale: input.latentUpscale ?? null,
      ...(input.rebalance !== undefined && { rebalance: input.rebalance }),
      ...(input.sampler?.trim() && { sampler: input.sampler.trim() }),
      ...(input.upscaleRefineSteps !== undefined && { upscaleRefineSteps: input.upscaleRefineSteps }),
      ...(input.guideFrame !== undefined && { guideFrame: input.guideFrame }),
      ...(mode === "upscale_image" && input.scale !== undefined && { scale: input.scale }),
      ...(mode === "upscale_image" && input.outscale !== undefined && { outscale: input.outscale }),
      ...(mode === "upscale_image" && input.creativity !== undefined && { creativity: input.creativity }),
      sourceMediaId,
      sourceLabel,
      remoteJobId: null,
      remoteEndpointSource: source,
      fileName: null,
      mimeType: null,
      byteSize: null,
      hasThumbnail: false,
      savedPaths: [],
      workspaceId: workspace?.id ?? input.workspaceId ?? null,
      conversationId: conversation?.id ?? null,
      canvasItemId: null,
      caller: input.caller ?? "studio",
      resumeConversation: Boolean(input.resume && conversation?.id),
      saveToOnComplete: input.saveTo?.trim() || null,
      error: null,
      createdAt: now,
      completedAt: null,
    };

    return this.launchGenerationRecord(gen, input.title, (started) =>
      this.runGeneration(
        started,
        endpoint,
        discoveredModel,
        input,
        referenceImages,
        mask,
        lastFrame,
        {
          useRef2va: hasVideoRef2va && !hasVideoKeyframe,
          referenceVideos,
          referenceAudios,
          guideAudio,
          voiceReferences,
        },
      ),
    );
  }

  async awaitGeneration(id: string, timeoutMs?: number): Promise<{ generation: MediaGeneration; timedOut: boolean }> {
    const current = this.store.findMediaGeneration(id);
    if (!current) throw new Error(`Media generation ${id} not found.`);
    if (isTerminalState(current.state)) return { generation: current, timedOut: false };

    const active = this.completionPromises.get(id);
    if (!active) return { generation: current, timedOut: false };

    if (timeoutMs === undefined || timeoutMs <= 0) {
      const generation = await active;
      return { generation, timedOut: false };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        active.then((generation) => ({ generation, timedOut: false as const })),
        new Promise<{ generation: MediaGeneration; timedOut: true }>((resolveTimeout) => {
          timer = setTimeout(() => {
            resolveTimeout({ generation: this.store.findMediaGeneration(id) ?? current, timedOut: true });
          }, timeoutMs);
        }),
      ]);
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** The conversations with media in the making that a restart would lose; media no conversation asked for stands for itself. */
  atWorkForARestart(): string[] {
    return this.store
      .pendingMediaGenerations()
      .filter((generation) => !outlastsARestart(generation))
      .map(({ id, conversationId }) => conversationId ?? id);
  }

  resumePendingJobs(): void {
    const pending = this.store.pendingMediaGenerations();
    for (const gen of pending) {
      if (gen.kind === "video" && gen.remoteJobId) {
        const task = this.pollVideoJob(gen.id).catch((error) => {
          console.error("media generation task failed:", error);
          return this.store.findMediaGeneration(gen.id) ?? gen;
        });
        this.completionPromises.set(gen.id, task);
        void task.finally(() => {
          this.completionPromises.delete(gen.id);
        });
      } else if (gen.kind === "shape" && gen.remoteJobId) {
        const task = this.pollShapeJob(gen.id).catch((error) => {
          console.error("media generation task failed:", error);
          return this.store.findMediaGeneration(gen.id) ?? gen;
        });
        this.completionPromises.set(gen.id, task);
        void task.finally(() => {
          this.completionPromises.delete(gen.id);
        });
      } else {
        this.failGeneration(gen, "Mirador restarted before generation finished.");
      }
    }
  }

  async cancel(id: string): Promise<MediaGeneration | null> {
    const gen = this.store.findMediaGeneration(id);
    if (!gen) return null;
    if (isTerminalState(gen.state)) return gen;

    const timer = this.pollTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.pollTimers.delete(id);
    }
    this.activeControllers.get(id)?.abort();
    this.activeControllers.delete(id);

    const updated = this.persistAndBroadcast({
      ...gen,
      state: "cancelled",
      completedAt: Date.now(),
    });

    if (gen.kind === "video" && gen.remoteJobId) {
      const endpoint = this.endpointBySource(this.settings(), gen.remoteEndpointSource);
      if (endpoint && isMediaProviderConfigured(endpoint)) {
        const reqOpts = { forbiddenPorts: this.forbiddenPorts };
        if (gen.provider === "gemini") {
          void cancelGeminiVideoJob(endpoint, gen.remoteJobId, reqOpts);
        } else {
          void cancelOpenAIVideoJob(endpoint, gen.remoteJobId, reqOpts);
        }
      }
    }

    return updated;
  }

  async delete(id: string): Promise<boolean> {
    const gen = this.store.findMediaGeneration(id);
    if (!gen) return false;
    if (!isTerminalState(gen.state)) {
      await this.cancel(id);
    }
    if (isMediaId(id)) {
      if (gen.fileName) {
        const mainPath = this.resolveInMediaDir(gen.fileName);
        if (mainPath) removeIfPresent(mainPath);
      }
      for (const { ext } of THUMB_EXTENSIONS) {
        const thumbPath = this.resolveInMediaDir(`${id}.thumb.${ext}`);
        if (thumbPath) removeIfPresent(thumbPath);
      }
    }
    const deleted = this.store.deleteMediaGeneration(id);
    if (deleted) {
      if (gen.canvasItemId && gen.conversationId && this.store.findConversation(gen.conversationId)) {
        try {
          this.canvas.upsertMedia(gen.conversationId, {
            ...gen,
            state: "cancelled",
            fileName: null,
            hasThumbnail: false,
            error: "Deleted from media library",
          });
        } catch (error) {
          console.warn("media canvas upsert skipped:", error);
        }
      }
      this.hub.broadcast({ type: "media.deleted", id });
    }
    return deleted;
  }

  async saveToWorkspace(
    id: string,
    workspace: Workspace,
    conversation: Conversation | undefined,
    relativePath: string,
    options: { replace?: boolean } = {},
  ): Promise<{ path: string; savedPaths: string[] }> {
    if (conversation?.sideChatOf && !conversation.sideChatMayChangeFiles) {
      throw new Error("Read-only side chats cannot save files to the workspace.");
    }
    const gen = this.store.findMediaGeneration(id);
    if (!gen) throw new Error(`Media generation ${id} not found.`);
    if (gen.state !== "ready" || !gen.fileName) {
      throw new Error("Media generation is not ready to save yet.");
    }
    const file = this.mediaFile(id, "main");
    if (!file) throw new Error("Generated media file is missing from disk.");

    const bytes = new Uint8Array(await readFile(file.path));
    const targetWorkspace = conversation ? workingCopyOf(workspace, conversation) : workspace;
    const savedPath = await saveBytesIntoWorkspace(targetWorkspace.path, relativePath, bytes, {
      allowedExtensions: [...saveExtensionsOf(gen.kind)],
      replace: options.replace ?? false,
    });

    const latest = this.store.findMediaGeneration(id);
    if (!latest) return { path: savedPath, savedPaths: [savedPath] };
    const savedPaths = latest.savedPaths.includes(savedPath) ? latest.savedPaths : [...latest.savedPaths, savedPath];
    this.persistAndBroadcast({ ...latest, savedPaths, error: null });
    return { path: savedPath, savedPaths };
  }

  mediaFile(id: string, variant: "main" | "thumbnail" = "main"): { path: string; mimeType: string } | null {
    if (!isMediaId(id)) return null;
    const gen = this.store.findMediaGeneration(id);
    if (!gen) return null;

    if (variant === "thumbnail") {
      if (!gen.hasThumbnail) return null;
      for (const { ext, mimeType } of THUMB_EXTENSIONS) {
        const candidate = this.resolveInMediaDir(`${id}.thumb.${ext}`);
        if (candidate && existsSync(candidate)) {
          return { path: candidate, mimeType };
        }
      }
      return null;
    }

    if (!gen.fileName || !gen.mimeType) return null;
    const resolved = this.resolveInMediaDir(gen.fileName);
    if (!resolved || !existsSync(resolved)) return null;
    return { path: resolved, mimeType: gen.mimeType };
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.pollTimers.values()) {
      clearTimeout(timer);
    }
    this.pollTimers.clear();
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  // -------------------------------------------------------------------------
  // Internal execution
  // -------------------------------------------------------------------------

  private runGeneration(
    gen: MediaGeneration,
    endpoint: MediaProviderEndpoint,
    discoveredModel: DiscoveredMediaModel | undefined,
    input: MediaGenerateInput,
    referenceImages: MediaBinaryAsset[],
    mask: MediaBinaryAsset | undefined,
    lastFrame: MediaBinaryAsset | undefined,
    videoExtras: {
      useRef2va: boolean;
      referenceVideos: MediaBinaryAsset[];
      referenceAudios: MediaBinaryAsset[];
      guideAudio: MediaBinaryAsset | undefined;
      voiceReferences: OpenAIAudioVoiceReference[];
    },
  ): Promise<MediaGeneration> {
    switch (gen.kind) {
      case "image":
        return this.runImageGeneration(gen, endpoint, discoveredModel, input, referenceImages, mask);
      case "video":
        return this.runVideoGeneration(gen, endpoint, discoveredModel, {
          inputImage: videoExtras.useRef2va ? undefined : referenceImages[0],
          lastFrame: videoExtras.useRef2va ? undefined : lastFrame,
          referenceImages: videoExtras.useRef2va ? referenceImages : undefined,
          referenceVideos: videoExtras.referenceVideos,
          referenceAudios: videoExtras.referenceAudios,
          guideAudio: videoExtras.guideAudio,
        });
      case "audio":
        return this.runAudioGeneration(gen, endpoint, videoExtras.voiceReferences);
      case "shape":
        return Promise.resolve(this.failGeneration(gen, "3D shape generation must be started through the shape pipeline."));
    }
  }

  private async submitShapeJob(
    initial: MediaGeneration,
    endpoint: MediaProviderEndpoint,
    buffers: { image?: MediaBinaryAsset },
    maskModel: string | undefined,
    controller: AbortController,
  ): Promise<{ mode: "polling"; generation: MediaGeneration } | { mode: "completed"; shape: MediaBinaryAsset } | { mode: "cancelled" }> {
    const reqOpts = {
      signal: controller.signal,
      forbiddenPorts: this.forbiddenPorts,
      allowCrossOriginLoopback: this.allowCrossOriginLoopback,
    };
    let shapeInput = buffers.image!;
    if (initial.removeBackground === true && maskModel) {
      const latestBeforeMask = this.store.findMediaGeneration(initial.id);
      if (latestBeforeMask && !isTerminalState(latestBeforeMask.state)) {
        this.persistAndBroadcast({ ...latestBeforeMask, state: "generating", progressText: "cutout" });
      }
      const cutout = await maskOpenAIImage(
        endpoint,
        {
          model: maskModel,
          image: shapeInput,
          background: "transparent",
          outputFormat: "png",
        },
        reqOpts,
      );
      if (controller.signal.aborted || this.stopped) return { mode: "cancelled" };
      const latestAfterMask = this.store.findMediaGeneration(initial.id);
      if (!latestAfterMask || latestAfterMask.state === "cancelled") return { mode: "cancelled" };
      shapeInput = { bytes: cutout.bytes, mimeType: cutout.mimeType, ext: cutout.ext };
      buffers.image = shapeInput;
      this.persistAndBroadcast({ ...latestAfterMask, state: "generating", progressText: null });
    }

    const params = {
      model: initial.model,
      image: shapeInput,
      type: initial.shapeFormat ?? "glb",
      seed: initial.seed ?? undefined,
      octreeResolution: initial.octreeResolution,
      steps: initial.steps ?? undefined,
      guidanceScale: initial.guidanceScale ?? undefined,
      volumeDecoding: initial.volumeDecoding,
    };

    let uid: string | null = null;
    try {
      const submitted = await sendOpenAIShape(endpoint, params, reqOpts);
      uid = submitted.uid;
    } catch (error) {
      if (error instanceof MediaHttpError && (error.status === 404 || error.status === 501)) {
        const shape = await generateOpenAIShape(endpoint, params, reqOpts);
        if (controller.signal.aborted || this.stopped) return { mode: "cancelled" };
        return { mode: "completed", shape };
      }
      throw error;
    }

    const latest = this.store.findMediaGeneration(initial.id);
    if (controller.signal.aborted || !latest || latest.state === "cancelled") {
      return { mode: "cancelled" };
    }
    const updated = this.persistAndBroadcast({
      ...latest,
      state: "generating",
      remoteJobId: uid,
      progress: 0,
      progressText: null,
    });
    return { mode: "polling", generation: updated };
  }

  private async runShapeGeneration(
    initial: MediaGeneration,
    endpoint: MediaProviderEndpoint,
    buffers: { image?: MediaBinaryAsset },
    maskModel: string | undefined,
  ): Promise<MediaGeneration> {
    const controller = new AbortController();
    this.activeControllers.set(initial.id, controller);
    let outcome:
      | { mode: "polling"; generation: MediaGeneration }
      | { mode: "completed"; shape: MediaBinaryAsset }
      | { mode: "cancelled" };
    try {
      outcome = await this.submitShapeJob(initial, endpoint, buffers, maskModel, controller);
    } catch (error) {
      this.activeControllers.delete(initial.id);
      const latest = this.store.findMediaGeneration(initial.id);
      if (!latest || latest.state === "cancelled" || (this.stopped && controller.signal.aborted)) {
        return latest ?? initial;
      }
      return this.failGeneration(latest, errorText(error));
    } finally {
      // Release input/cutout image bytes before polling starts.
      buffers.image = undefined;
    }

    this.activeControllers.delete(initial.id);
    if (outcome.mode === "cancelled") return this.store.findMediaGeneration(initial.id) ?? initial;
    if (outcome.mode === "completed") {
      return await this.finishShape(this.store.findMediaGeneration(initial.id) ?? initial, outcome.shape);
    }
    if (this.stopped) return outcome.generation;
    return await this.pollShapeJob(outcome.generation.id);
  }

  private async pollShapeJob(id: string): Promise<MediaGeneration> {
    const controller = new AbortController();
    this.activeControllers.set(id, controller);
    let consecutiveTransientErrors = 0;
    const isStalled = stalledAfter(this.maxUnchangedPolls);
    try {
      while (!this.stopped) {
        const current = this.store.findMediaGeneration(id);
        if (!current || isTerminalState(current.state) || !current.remoteJobId) {
          return current ?? ({ id } as MediaGeneration);
        }

        const endpoint = this.endpointBySource(this.settings(), current.remoteEndpointSource);
        if (!endpoint || !isMediaProviderConfigured(endpoint) || endpoint.provider !== "openai") {
          return this.failGeneration(current, "The 3D shape generation server is no longer configured.");
        }

        const reqOpts = {
          signal: controller.signal,
          forbiddenPorts: this.forbiddenPorts,
          allowCrossOriginLoopback: this.allowCrossOriginLoopback,
        };

        try {
          const status = await getOpenAIShapeStatus(endpoint, current.remoteJobId, reqOpts);
          const latest = this.store.findMediaGeneration(id);
          if (!latest || latest.state === "cancelled" || this.stopped) return latest ?? current;

          if (status.status === "error") {
            return this.failGeneration(latest, status.message || "3D shape generation failed.");
          }
          if (status.status === "completed") {
            return await this.finishShape(latest, status.shape);
          }
          consecutiveTransientErrors = 0;
          if (isStalled(status.status, status.stepsDone, status.steps)) return this.failGeneration(latest, STALLED_JOB);
          const progress =
            status.steps !== undefined && status.steps > 0 && status.stepsDone !== undefined
              ? Math.max(0, Math.min(100, Math.round((status.stepsDone / status.steps) * 100)))
              : latest.progress;
          const progressText =
            status.steps !== undefined && status.stepsDone !== undefined
              ? `${status.stepsDone}/${status.steps}`
              : latest.progressText;
          if (progress !== latest.progress || progressText !== latest.progressText) {
            this.persistAndBroadcast({
              ...latest,
              state: "generating",
              progress,
              progressText,
            });
          }
        } catch (error) {
          const latest = this.store.findMediaGeneration(id);
          if (!latest || latest.state === "cancelled" || controller.signal.aborted || this.stopped) {
            return latest ?? current;
          }
          if (!isTransientPollError(error)) {
            return this.failGeneration(latest, errorText(error));
          }
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors >= MAX_TRANSIENT_POLL_ERRORS) {
            return this.failGeneration(latest, errorText(error));
          }
          console.warn(`transient media shape poll error (${consecutiveTransientErrors}/${MAX_TRANSIENT_POLL_ERRORS}):`, errorText(error));
        }

        await this.sleepPoll(id, controller.signal);
      }
      return this.store.findMediaGeneration(id)!;
    } catch (error) {
      const latest = this.store.findMediaGeneration(id);
      if (!latest || latest.state === "cancelled" || controller.signal.aborted) {
        return latest ?? ({ id } as MediaGeneration);
      }
      return this.failGeneration(latest, errorText(error));
    } finally {
      const timer = this.pollTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        this.pollTimers.delete(id);
      }
      this.activeControllers.delete(id);
    }
  }

  private async finishShape(latest: MediaGeneration, shape: MediaBinaryAsset): Promise<MediaGeneration> {
    const current = this.store.findMediaGeneration(latest.id);
    if (!current || isTerminalState(current.state) || this.stopped) return current ?? latest;
    this.ensureMediaDir();
    const fileName = `${current.id}.${shape.ext}`;
    writeAtomic(join(this.mediaDir, fileName), shape.bytes);

    let completed = this.persistAndBroadcast({
      ...current,
      state: "ready",
      progress: 100,
      progressText: null,
      fileName,
      mimeType: shape.mimeType,
      byteSize: shape.bytes.byteLength,
      error: null,
      completedAt: Date.now(),
    });

    completed = await this.maybeAutoSaveToWorkspace(completed);
    const persisted = this.store.findMediaGeneration(completed.id);
    if (persisted) this.notifyFinished(persisted);
    return persisted ?? completed;
  }

  private async runAudioGeneration(
    initial: MediaGeneration,
    endpoint: MediaProviderEndpoint,
    voiceReferences: OpenAIAudioVoiceReference[] = [],
  ): Promise<MediaGeneration> {
    const controller = new AbortController();
    this.activeControllers.set(initial.id, controller);
    const requestedSeconds = typeof initial.seconds === "number" ? initial.seconds : null;
    let shownPercent: number | null = null;
    const showAudioMade = (seconds: number) => {
      if (requestedSeconds === null || this.stopped || !this.activeControllers.has(initial.id)) return;
      const percent = Math.min(99, Math.floor((seconds / requestedSeconds) * 100));
      if (percent === shownPercent) return;
      shownPercent = percent;
      const latest = this.store.findMediaGeneration(initial.id);
      if (latest && !isTerminalState(latest.state)) this.persistAndBroadcast({ ...latest, progress: percent });
    };
    try {
      const result = await generateOpenAIAudio(
        endpoint,
        {
          model: initial.model,
          ...(initial.prompt.trim() && { description: initial.prompt.trim() }),
          lyrics: initial.lyrics ?? "",
          ...(initial.voice && { voice: initial.voice }),
          ...(initial.language && { language: initial.language }),
          ...(initial.splitGranularity && { splitGranularity: initial.splitGranularity }),
          ...(voiceReferences.length > 0 && { references: voiceReferences }),
          seconds: requestedSeconds ?? undefined,
          steps: initial.steps ?? undefined,
          guidanceScale: initial.guidanceScale ?? undefined,
          seed: initial.seed ?? undefined,
        },
        {
          signal: controller.signal,
          forbiddenPorts: this.forbiddenPorts,
          allowCrossOriginLoopback: this.allowCrossOriginLoopback,
          onAudioMade: showAudioMade,
        },
      );

      const latest = this.store.findMediaGeneration(initial.id);
      if (!latest || latest.state === "cancelled" || this.stopped) return latest ?? initial;

      this.ensureMediaDir();
      const fileName = `${initial.id}.${result.ext}`;
      writeAtomic(join(this.mediaDir, fileName), result.bytes);
      const ready = this.persistAndBroadcast({
        ...latest,
        state: "ready",
        progress: 100,
        seed: result.seed ?? latest.seed,
        fileName,
        mimeType: result.mimeType,
        byteSize: result.bytes.byteLength,
        hasThumbnail: false,
        error: null,
        completedAt: Date.now(),
      });
      const completed = await this.maybeAutoSaveToWorkspace(ready);
      this.notifyFinished(completed);
      return completed;
    } catch (error) {
      const latest = this.store.findMediaGeneration(initial.id);
      if (!latest || latest.state === "cancelled" || (this.stopped && controller.signal.aborted)) return latest ?? initial;
      return this.failGeneration(latest, errorText(error));
    } finally {
      voiceReferences.length = 0;
      this.activeControllers.delete(initial.id);
    }
  }

  private async runImageGeneration(
    initial: MediaGeneration,
    endpoint: MediaProviderEndpoint,
    discoveredModel: DiscoveredMediaModel | undefined,
    input: MediaGenerateInput,
    referenceImages: MediaBinaryAsset[],
    mask: MediaBinaryAsset | undefined,
  ): Promise<MediaGeneration> {
    const controller = new AbortController();
    this.activeControllers.set(initial.id, controller);
    try {
      const reqOpts = {
        signal: controller.signal,
        forbiddenPorts: this.forbiddenPorts,
        allowCrossOriginLoopback: this.allowCrossOriginLoopback,
      };
      const imageFixedSteps = discoveredModel?.capabilities.imageFixedSteps;
      const effectiveSteps =
        imageFixedSteps !== undefined && imageFixedSteps > 0 && initial.steps === imageFixedSteps
          ? undefined
          : (initial.steps ?? undefined);
      const result =
        initial.mode === "upscale_image"
          ? await upscaleOpenAIImage(
              endpoint,
              {
                model: initial.model,
                image: referenceImages[0]!,
                scale: initial.scale,
                outscale: initial.outscale,
                size: initial.outscale === undefined ? (initial.size ?? undefined) : undefined,
                creativity: initial.creativity,
                outputFormat: input.outputFormat,
              },
              reqOpts,
            )
          : initial.mode === "mask"
            ? await maskOpenAIImage(
                endpoint,
                {
                  model: initial.model,
                  image: referenceImages[0]!,
                  background: initial.background === "auto" ? "auto" : "transparent",
                  outputFormat: input.outputFormat,
                },
                reqOpts,
              )
            : endpoint.provider === "gemini"
              ? await generateGeminiImage(
                  endpoint,
                  {
                    model: initial.model,
                    prompt: initial.prompt,
                    geminiMethod: discoveredModel?.geminiMethod,
                    referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
                    mask,
                    size: initial.size ?? undefined,
                    aspectRatio: initial.aspectRatio ?? undefined,
                    negativePrompt: initial.negativePrompt ?? undefined,
                    seed: initial.seed ?? undefined,
                  },
                  reqOpts,
                )
              : referenceImages.length > 0
                ? await editOpenAIImage(
                    endpoint,
                    {
                      model: initial.model,
                      prompt: initial.prompt,
                      images: referenceImages,
                      mask,
                      size: initial.size ?? undefined,
                      steps: effectiveSteps,
                      guidanceScale: initial.guidanceScale ?? undefined,
                      negativePrompt: initial.negativePrompt ?? undefined,
                      seed: initial.seed ?? undefined,
                      background: initial.background ?? undefined,
                      outputFormat: input.outputFormat,
                      rebalance: initial.rebalance,
                    },
                    {
                      ...reqOpts,
                      onPartial: (dataUrl, stepIndex) => {
                        if (!this.stopped && this.activeControllers.has(initial.id)) {
                          this.hub.broadcast({ type: "media.preview", id: initial.id, dataUrl, stepIndex });
                        }
                      },
                    },
                  )
                : await generateOpenAIImage(
                    endpoint,
                    {
                      model: initial.model,
                      prompt: initial.prompt,
                      size: initial.size ?? undefined,
                      steps: effectiveSteps,
                      guidanceScale: initial.guidanceScale ?? undefined,
                      negativePrompt: initial.negativePrompt ?? undefined,
                      seed: initial.seed ?? undefined,
                      background: initial.background ?? undefined,
                      outputFormat: input.outputFormat,
                      rebalance: initial.rebalance,
                    },
                    {
                      ...reqOpts,
                      onPartial: (dataUrl, stepIndex) => {
                        if (!this.stopped && this.activeControllers.has(initial.id)) {
                          this.hub.broadcast({ type: "media.preview", id: initial.id, dataUrl, stepIndex });
                        }
                      },
                    },
                  );

      const latest = this.store.findMediaGeneration(initial.id);
      if (!latest || latest.state === "cancelled" || this.stopped) {
        return latest ?? initial;
      }

      this.ensureMediaDir();
      const fileName = `${initial.id}.${result.ext}`;
      writeAtomic(join(this.mediaDir, fileName), result.bytes);

      let completed = this.persistAndBroadcast({
        ...latest,
        state: "ready",
        progress: 100,
        ...(result.size !== undefined && { resultSize: result.size }),
        seed: result.seed ?? latest.seed,
        fileName,
        mimeType: result.mimeType,
        byteSize: result.bytes.byteLength,
        hasThumbnail: false,
        error: null,
        completedAt: Date.now(),
      });

      completed = await this.maybeAutoSaveToWorkspace(completed);
      return completed;
    } catch (error) {
      const latest = this.store.findMediaGeneration(initial.id);
      if (!latest || latest.state === "cancelled" || (this.stopped && controller.signal.aborted)) {
        return latest ?? initial;
      }
      return this.persistAndBroadcast({
        ...latest,
        state: "failed",
        error: errorText(error),
        completedAt: Date.now(),
      });
    } finally {
      this.activeControllers.delete(initial.id);
    }
  }

  private async submitVideoJob(
    initial: MediaGeneration,
    endpoint: MediaProviderEndpoint,
    discoveredModel: DiscoveredMediaModel | undefined,
    buffers: VideoGenerationBuffers,
    controller: AbortController,
  ): Promise<MediaGeneration | null> {
    const reqOpts = {
      signal: controller.signal,
      forbiddenPorts: this.forbiddenPorts,
      allowCrossOriginLoopback: this.allowCrossOriginLoopback,
    };
    const videoFixedSteps = discoveredModel?.capabilities.videoFixedSteps;
    const effectiveSteps =
      videoFixedSteps !== undefined && videoFixedSteps > 0 && initial.steps === videoFixedSteps
        ? undefined
        : (initial.steps ?? undefined);
    const params = {
      model: initial.model,
      prompt: initial.prompt,
      seconds: initial.seconds ?? undefined,
      size: initial.size ?? undefined,
      aspectRatio: initial.aspectRatio ?? undefined,
      seed: initial.seed ?? undefined,
      steps: effectiveSteps,
      negativePrompt: initial.negativePrompt ?? undefined,
      guidanceScale: initial.guidanceScale ?? undefined,
      decoder: initial.decoder ?? undefined,
      latentUpscale: initial.latentUpscale ?? undefined,
      upscaleRefineSteps: initial.upscaleRefineSteps,
      sampler: initial.sampler,
      inputImage: buffers.inputImage,
      lastFrame: buffers.lastFrame,
      useKeyframeForSingleImage: mediaVideoUsesKeyframes(discoveredModel),
      ...(buffers.referenceImages && buffers.referenceImages.length > 0 && { referenceImages: buffers.referenceImages }),
      ...(buffers.referenceVideos.length > 0 && { referenceVideos: buffers.referenceVideos }),
      ...(buffers.referenceAudios.length > 0 && { referenceAudios: buffers.referenceAudios }),
      ...(buffers.guideAudio && { guideAudio: buffers.guideAudio }),
      ...(initial.guideFrame !== undefined && { guideFrame: initial.guideFrame }),
    };

    const job =
      initial.mode === "upscale_video"
        ? await upscaleOpenAIVideo(
            endpoint,
            {
              model: initial.model,
              video: buffers.upscaleVideo!,
              scale: initial.scale,
              size: initial.size ?? undefined,
              seed: initial.seed ?? undefined,
            },
            reqOpts,
          )
        : endpoint.provider === "gemini"
          ? await createGeminiVideo(endpoint, params, reqOpts)
          : await createOpenAIVideo(endpoint, params, reqOpts);

    const latest = this.store.findMediaGeneration(initial.id);
    if (controller.signal.aborted || !latest || latest.state === "cancelled") {
      if (endpoint.provider === "gemini") {
        void cancelGeminiVideoJob(endpoint, job.id, { forbiddenPorts: this.forbiddenPorts });
      } else {
        void cancelOpenAIVideoJob(endpoint, job.id, { forbiddenPorts: this.forbiddenPorts });
      }
      return null;
    }

    const reportedSize = "size" in job && typeof job.size === "string" && job.size.trim() ? job.size.trim() : undefined;
    return this.persistAndBroadcast({
      ...latest,
      state: "generating",
      remoteJobId: job.id,
      ...(reportedSize !== undefined && { resultSize: reportedSize }),
      progress: "progress" in job && typeof job.progress === "number" ? job.progress : 0,
    });
  }

  private async runVideoGeneration(
    initial: MediaGeneration,
    endpoint: MediaProviderEndpoint,
    discoveredModel: DiscoveredMediaModel | undefined,
    buffers: VideoGenerationBuffers,
  ): Promise<MediaGeneration> {
    const controller = new AbortController();
    this.activeControllers.set(initial.id, controller);
    let updated: MediaGeneration | null = null;
    try {
      updated = await this.submitVideoJob(initial, endpoint, discoveredModel, buffers, controller);
    } catch (error) {
      this.activeControllers.delete(initial.id);
      const latest = this.store.findMediaGeneration(initial.id);
      if (!latest || latest.state === "cancelled" || (this.stopped && controller.signal.aborted)) {
        return latest ?? initial;
      }
      return this.failGeneration(latest, errorText(error));
    } finally {
      // Release large binary reference buffers before polling begins.
      buffers.inputImage = undefined;
      buffers.lastFrame = undefined;
      buffers.upscaleVideo = undefined;
      buffers.referenceImages = undefined;
      buffers.referenceVideos = [];
      buffers.referenceAudios = [];
      buffers.guideAudio = undefined;
    }

    this.activeControllers.delete(initial.id);
    if (!updated) return this.store.findMediaGeneration(initial.id) ?? initial;
    if (this.stopped) return updated;
    return await this.pollVideoJob(updated.id);
  }

  private async pollVideoJob(id: string): Promise<MediaGeneration> {
    const controller = new AbortController();
    this.activeControllers.set(id, controller);
    let consecutiveTransientErrors = 0;
    const isStalled = stalledAfter(this.maxUnchangedPolls);
    try {
      while (!this.stopped) {
        const current = this.store.findMediaGeneration(id);
        if (!current || isTerminalState(current.state) || !current.remoteJobId) {
          return current ?? ({ id } as MediaGeneration);
        }

        const endpoint = this.endpointBySource(this.settings(), current.remoteEndpointSource);
        if (!endpoint || !isMediaProviderConfigured(endpoint)) {
          return this.failGeneration(current, "The video generation server is no longer configured.");
        }

        const reqOpts = {
          signal: controller.signal,
          forbiddenPorts: this.forbiddenPorts,
          allowCrossOriginLoopback: this.allowCrossOriginLoopback,
        };

        try {
          if (current.provider === "gemini") {
            const status = await getGeminiVideoJob(endpoint, current.remoteJobId, reqOpts);
            const latest = this.store.findMediaGeneration(id);
            if (!latest || latest.state === "cancelled" || this.stopped) return latest ?? current;

            if (status.status === "failed") {
              return this.failGeneration(latest, status.error ?? "Video generation failed.");
            }
            if (status.status === "completed") {
              const video = await downloadGeminiVideo(endpoint, status.downloadUri, status.inlineVideoBase64, reqOpts);
              return await this.finishVideo(latest, video, null);
            }
            consecutiveTransientErrors = 0;
            if (isStalled(status.status, status.progress)) return this.failGeneration(latest, STALLED_JOB);
            if (status.progress !== null && status.progress !== latest.progress) {
              this.persistAndBroadcast({ ...latest, state: "generating", progress: status.progress });
            }
          } else {
            const job = await getOpenAIVideoJob(endpoint, current.remoteJobId, reqOpts);
            const latest = this.store.findMediaGeneration(id);
            if (!latest || latest.state === "cancelled" || this.stopped) return latest ?? current;

            const normalized = job.status.toLowerCase();
            if (normalized === "failed" || normalized === "error") {
              return this.failGeneration(latest, job.error ?? "Video generation failed.");
            }
            if (normalized === "cancelled" || normalized === "canceled") {
              return this.persistAndBroadcast({
                ...latest,
                state: "cancelled",
                completedAt: Date.now(),
              });
            }
            const reportedSize = job.size?.trim() || undefined;
            if (normalized === "completed" || normalized === "succeeded") {
              if (reportedSize && reportedSize !== latest.resultSize) {
                this.persistAndBroadcast({ ...latest, resultSize: reportedSize });
              }
              const downloaded = await downloadOpenAIVideo(endpoint, current.remoteJobId, reqOpts);
              return await this.finishVideo(this.store.findMediaGeneration(id) ?? latest, downloaded.video, downloaded.thumbnail);
            }
            consecutiveTransientErrors = 0;
            if (isStalled(normalized, job.progress)) return this.failGeneration(latest, STALLED_JOB);
            const progressChanged = job.progress !== null && job.progress !== latest.progress;
            const sizeChanged = reportedSize !== undefined && reportedSize !== latest.resultSize;
            if (progressChanged || sizeChanged) {
              this.persistAndBroadcast({
                ...latest,
                state: "generating",
                ...(job.progress !== null && { progress: job.progress }),
                ...(reportedSize !== undefined && { resultSize: reportedSize }),
              });
            }
          }
        } catch (error) {
          const latest = this.store.findMediaGeneration(id);
          if (!latest || latest.state === "cancelled" || controller.signal.aborted || this.stopped) {
            return latest ?? current;
          }
          if (!isTransientPollError(error)) {
            return this.failGeneration(latest, errorText(error));
          }
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors >= MAX_TRANSIENT_POLL_ERRORS) {
            return this.failGeneration(latest, errorText(error));
          }
          console.warn(`transient media video poll error (${consecutiveTransientErrors}/${MAX_TRANSIENT_POLL_ERRORS}):`, errorText(error));
        }

        await this.sleepPoll(id, controller.signal);
      }
      return this.store.findMediaGeneration(id)!;
    } catch (error) {
      const latest = this.store.findMediaGeneration(id);
      if (!latest || latest.state === "cancelled" || controller.signal.aborted) {
        return latest ?? ({ id } as MediaGeneration);
      }
      return this.failGeneration(latest, errorText(error));
    } finally {
      const timer = this.pollTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        this.pollTimers.delete(id);
      }
      this.activeControllers.delete(id);
    }
  }

  private failGeneration(latest: MediaGeneration, error: string): MediaGeneration {
    const failed = this.persistAndBroadcast({
      ...latest,
      state: "failed",
      error,
      completedAt: Date.now(),
    });
    this.notifyFinished(failed);
    return failed;
  }

  private notifyFinished(gen: MediaGeneration): void {
    if (gen.resumeConversation && gen.conversationId && (gen.state === "ready" || gen.state === "failed")) {
      this.onGenerationFinished?.(gen);
    }
  }

  private async finishVideo(
    latest: MediaGeneration,
    video: MediaBinaryAsset,
    thumbnail: MediaBinaryAsset | null,
  ): Promise<MediaGeneration> {
    const current = this.store.findMediaGeneration(latest.id);
    if (!current || isTerminalState(current.state) || this.stopped) return current ?? latest;
    this.ensureMediaDir();
    const fileName = `${current.id}.${video.ext}`;
    writeAtomic(join(this.mediaDir, fileName), video.bytes);

    let hasThumbnail = false;
    if (thumbnail) {
      const thumbFile = `${current.id}.thumb.${thumbnail.ext}`;
      writeAtomic(join(this.mediaDir, thumbFile), thumbnail.bytes);
      hasThumbnail = true;
    }

    let completed = this.persistAndBroadcast({
      ...current,
      state: "ready",
      progress: 100,
      fileName,
      mimeType: video.mimeType,
      byteSize: video.bytes.byteLength,
      hasThumbnail,
      error: null,
      completedAt: Date.now(),
    });

    completed = await this.maybeAutoSaveToWorkspace(completed);
    const persisted = this.store.findMediaGeneration(completed.id);
    if (persisted) this.notifyFinished(persisted);
    return persisted ?? completed;
  }

  private async maybeAutoSaveToWorkspace(gen: MediaGeneration): Promise<MediaGeneration> {
    if (!gen.saveToOnComplete || !gen.workspaceId) return gen;
    const workspace = this.store.findWorkspace(gen.workspaceId);
    if (!workspace) return gen;
    const conversation = gen.conversationId ? this.store.findConversation(gen.conversationId) : undefined;
    try {
      await this.saveToWorkspace(gen.id, workspace, conversation, gen.saveToOnComplete, { replace: false });
      return this.store.findMediaGeneration(gen.id) ?? gen;
    } catch (error) {
      const current = this.store.findMediaGeneration(gen.id);
      if (!current || current.state === "cancelled") return current ?? gen;
      return this.persistAndBroadcast({
        ...current,
        error: `Media is ready, but saving to ${gen.saveToOnComplete} failed: ${errorText(error)}`,
      });
    }
  }

  private sleepPoll(id: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.stopped) return Promise.resolve();
    return new Promise((resolveSleep) => {
      const onAbort = () => {
        clearTimeout(timer);
        this.pollTimers.delete(id);
        resolveSleep();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        this.pollTimers.delete(id);
        resolveSleep();
      }, this.pollIntervalMs);
      this.pollTimers.set(id, timer);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private launchGenerationRecord(
    initial: MediaGeneration,
    title: string | undefined,
    runner: (gen: MediaGeneration) => Promise<MediaGeneration>,
  ): MediaGeneration {
    let gen = initial;
    this.store.upsertMediaGeneration(gen);
    if (gen.conversationId && this.store.findConversation(gen.conversationId)) {
      try {
        const item = this.canvas.upsertMedia(gen.conversationId, gen, title);
        gen = { ...gen, canvasItemId: item.id };
        this.store.upsertMediaGeneration(gen);
      } catch (error) {
        console.warn("media canvas upsert skipped:", error);
      }
    }
    this.hub.broadcast({ type: "media.update", generation: gen });

    const task = runner(gen).catch((error) => {
      console.error("media generation task failed:", error);
      return this.store.findMediaGeneration(gen.id) ?? gen;
    });

    this.completionPromises.set(gen.id, task);
    void task.finally(() => {
      this.completionPromises.delete(gen.id);
    });

    return gen;
  }

  private persistAndBroadcast(gen: MediaGeneration): MediaGeneration {
    this.store.upsertMediaGeneration(gen);
    if (gen.conversationId && this.store.findConversation(gen.conversationId)) {
      try {
        const item = this.canvas.upsertMedia(gen.conversationId, gen);
        if (item.id !== gen.canvasItemId) {
          gen = { ...gen, canvasItemId: item.id };
          this.store.upsertMediaGeneration(gen);
        }
      } catch (error) {
        console.warn("media canvas upsert skipped:", error);
      }
    }
    this.hub.broadcast({ type: "media.update", generation: gen });
    return gen;
  }

  private resolveEndpoint(settings: MediaGenSettings, kind: MediaKind, mode?: MediaGenerationMode): { endpoint: MediaProviderEndpoint; source: "shared" | "video" } {
    const source = mode === "upscale_video" ? activeVideoUpscaleEndpointSource(settings) : activeMediaEndpointSource(settings, kind);
    const endpoint = source ? this.endpointBySource(settings, source) : null;
    if (source && endpoint) return { endpoint, source };
    if (mode === "upscale_video") {
      throw new Error("Video upscaling requires an OpenAI-compatible media server such as Radiance.");
    }
    if (kind === "shape") {
      throw new Error("3D shape generation requires an OpenAI-compatible media server such as Radiance.");
    }
    throw new Error(`No ${kind === "audio" ? "sound" : kind} generation server is configured.`);
  }

  private endpointBySource(settings: MediaGenSettings, source: "shared" | "video"): MediaProviderEndpoint | null {
    if (source === "video") return settings.videoServer;
    return settings.server;
  }

  private resolveModel(
    settings: MediaGenSettings,
    kind: MediaKind,
    source: "shared" | "video",
    mode: MediaGenerationMode,
    requested?: string,
  ): string {
    const explicit = requested?.trim();
    if (explicit) return explicit;
    if (mode === "upscale_image") {
      const configuredDefault = settings.defaultImageUpscaleModel.trim();
      if (configuredDefault) return configuredDefault;
      const upscalers = modelsForImageUpscale(settings, this.modelsSnapshot);
      if (upscalers.length > 0) return upscalers[0]!.id;
      throw new Error("No image upscaling model is configured or discovered.");
    }
    if (mode === "mask") {
      const configuredDefault = settings.defaultMaskModel.trim();
      if (configuredDefault) return configuredDefault;
      const maskers = modelsForImageMask(settings, this.modelsSnapshot);
      if (maskers.length > 0) return maskers[0]!.id;
      throw new Error("No subject mask model is configured or discovered.");
    }
    if (mode === "upscale_video") {
      const configuredDefault = settings.defaultVideoUpscaleModel.trim();
      if (configuredDefault) return configuredDefault;
      const upscalers = modelsForVideoUpscale(settings, this.modelsSnapshot);
      if (upscalers.length > 0) return upscalers[0]!.id;
      throw new Error("No video upscaling model is configured or discovered.");
    }
    if (kind === "audio") {
      if (mode === "speech") {
        const speechDefault = settings.defaultSpeechModel.trim();
        if (speechDefault) return speechDefault;
        const speechModels = modelsForSpeech(settings, this.modelsSnapshot);
        if (speechModels.length > 0) return speechModels[0]!.id;
        throw new Error("No speech generation model is configured or discovered.");
      }
      if (mode === "music") {
        const audioDefault = settings.defaultAudioModel.trim();
        if (audioDefault) return audioDefault;
        const musicModels = modelsForMusic(settings, this.modelsSnapshot);
        if (musicModels.length > 0) return musicModels[0]!.id;
        throw new Error("No music generation model is configured or discovered.");
      }
      const audioDefault = settings.defaultAudioModel.trim();
      if (audioDefault) return audioDefault;
      const musicModels = modelsForMusic(settings, this.modelsSnapshot);
      if (musicModels.length > 0) return musicModels[0]!.id;
      const speechDefault = settings.defaultSpeechModel.trim();
      if (speechDefault) return speechDefault;
      const audioModels = (this.modelsSnapshot?.models ?? []).filter((model) => model.source === source && model.kinds.includes("audio"));
      if (audioModels.length > 0) return audioModels[0]!.id;
      throw new Error("No sound generation model is configured or discovered.");
    }
    if (kind === "shape") {
      const shapeDefault = settings.defaultShapeModel.trim();
      if (shapeDefault) return shapeDefault;
      const shapeModels = modelsForShape(settings, this.modelsSnapshot);
      if (shapeModels.length > 0) return shapeModels[0]!.id;
      throw new Error("No 3D shape generation model is configured or discovered.");
    }
    const configuredDefault = defaultMediaModel(settings, kind);
    const discovered =
      kind === "image"
        ? modelsForImageGenerate(settings, this.modelsSnapshot)
        : modelsForVideoGenerate(settings, this.modelsSnapshot);
    const capable =
      kind === "image"
        ? modelsForImageEdit(settings, this.modelsSnapshot)
        : modelsForVideoI2v(settings, this.modelsSnapshot);
    const needsReference = mode === "edit" || mode === "i2v";
    if (needsReference) {
      const defaultIsDiscovered = discovered.some((model) => model.id === configuredDefault);
      const defaultIsCapable = capable.some((model) => model.id === configuredDefault);
      if (configuredDefault && (!defaultIsDiscovered || defaultIsCapable)) return configuredDefault;
      if (capable.length > 0) return capable[0]!.id;
      if (configuredDefault) return configuredDefault;
    } else if (configuredDefault) {
      return configuredDefault;
    }
    const firstMatch = discovered[0];
    if (firstMatch) return firstMatch.id;
    throw new Error(`No ${kind} generation model is configured or discovered.`);
  }

  private findDiscoveredModel(modelId: string, provider: MediaProviderEndpoint["provider"], source: "shared" | "video"): DiscoveredMediaModel | undefined {
    const models = this.modelsSnapshot?.models ?? [];
    return models.find((model) => model.id === modelId && model.provider === provider && model.source === source);
  }

  private async loadMediaImage(mediaId: string): Promise<{ asset: MediaBinaryAsset; label: string }> {
    return this.loadMediaAsset(mediaId, "image");
  }

  private async loadMediaAsset(mediaId: string, expectedKind: MediaKind): Promise<{ asset: MediaBinaryAsset; label: string }> {
    if (!isMediaId(mediaId)) throw new Error("Invalid reference media id.");
    const gen = this.store.findMediaGeneration(mediaId);
    if (!gen || gen.kind !== expectedKind || gen.state !== "ready") {
      throw new Error(`Reference ${expectedKind} not found or not ready.`);
    }
    const file = this.mediaFile(mediaId, "main");
    if (!file) throw new Error(`Reference ${expectedKind} file is missing.`);
    const bytes = new Uint8Array(await readFile(file.path));
    const maxBytes = expectedKind === "image" ? MAX_MEDIA_LIBRARY_IMAGE_REF_BYTES : maxAssetBytesOf(expectedKind);
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Reference ${expectedKind} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
    }
    const detected = detectFormatOf(expectedKind, bytes);
    if (!detected) throw new Error(`Reference media is not a valid ${expectedKind} file.`);
    return {
      asset: { bytes, mimeType: detected.mimeType, ext: detected.ext },
      label: gen.prompt.slice(0, 60) || gen.sourceLabel || "",
    };
  }

  private async loadConversationImage(conversationId: string, imageId: string): Promise<MediaBinaryAsset> {
    const file = this.images.file(conversationId, imageId);
    if (!(await file.exists())) throw new Error("Conversation reference image is missing.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > MAX_MEDIA_IMAGE_BYTES) {
      throw new Error(`Reference image exceeds the ${Math.round(MAX_MEDIA_IMAGE_BYTES / (1024 * 1024))} MB limit.`);
    }
    const detected = detectImageFormat(bytes);
    if (!detected) throw new Error("Conversation attachment is not a supported image format.");
    return { bytes, mimeType: detected.mimeType, ext: detected.ext };
  }

  private async loadWorkspaceImage(workspace: Workspace, conversation: Conversation | undefined, relativePath: string): Promise<MediaBinaryAsset> {
    return this.loadWorkspaceAsset(workspace, conversation, relativePath, "image");
  }

  private async loadWorkspaceAsset(
    workspace: Workspace,
    conversation: Conversation | undefined,
    relativePath: string,
    expectedKind: MediaKind,
  ): Promise<MediaBinaryAsset> {
    const kindLabel =
      expectedKind === "image" ? "Image" : expectedKind === "video" ? "Video" : expectedKind === "audio" ? "Audio" : "3D shape";
    const name = relativePath.trim();
    if (!name || isAbsolute(name)) throw new Error(`Workspace ${expectedKind} path must be relative: ${relativePath}`);
    const targetWorkspace = conversation ? workingCopyOf(workspace, conversation) : workspace;
    const root = await realpath(targetWorkspace.path);
    const target = resolve(root, name);
    if (escapes(relative(root, target))) {
      throw new Error(`${kindLabel} path leads outside the workspace: ${name}`);
    }
    await assertNotLeadingOut(root, target, name);
    const realTarget = await realpath(target).catch(() => null);
    if (!realTarget || escapes(relative(root, realTarget))) {
      throw new Error(`${kindLabel} file not found in workspace: ${name}`);
    }
    const opened = await openRegularFile(realTarget);
    if (!opened) throw new Error(`${kindLabel} file is not a regular readable file: ${name}`);
    try {
      const maxBytes = maxAssetBytesOf(expectedKind);
      if (opened.size > maxBytes) {
        throw new Error(`Workspace ${expectedKind} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
      }
      const bytes = await opened.handle.readFile();
      const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const detected = detectFormatOf(expectedKind, view);
      if (!detected) throw new Error(`Workspace file is not a supported ${expectedKind} format: ${name}`);
      return { bytes: new Uint8Array(view), mimeType: detected.mimeType, ext: detected.ext };
    } finally {
      await opened.handle.close();
    }
  }

  private ensureMediaDir(): void {
    mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 });
  }

  private ensureRefsDir(): string {
    this.ensureMediaDir();
    const refsDir = join(this.mediaDir, ".refs");
    mkdirSync(refsDir, { recursive: true, mode: 0o700 });
    return refsDir;
  }

  private resolveInRefsDir(fileName: string): string | null {
    const refsDir = resolve(join(this.mediaDir, ".refs"));
    const resolved = resolve(join(refsDir, fileName));
    if (!resolved.startsWith(refsDir + sep)) return null;
    return resolved;
  }

  private cleanupExpiredRefs(refsDir: string): void {
    const cutoff = Date.now() - REF_TTL_MS;
    try {
      for (const entry of readdirSync(refsDir)) {
        const fullPath = this.resolveInRefsDir(entry);
        if (!fullPath) continue;
        try {
          if (statSync(fullPath).mtimeMs < cutoff) {
            unlinkSync(fullPath);
          }
        } catch {
          // Ignore individual cleanup failures.
        }
      }
    } catch {
      // Ignore directory listing failures.
    }
  }

  private resolveInMediaDir(fileName: string): string | null {
    const resolved = resolve(join(this.mediaDir, fileName));
    if (!resolved.startsWith(this.mediaDir + sep)) return null;
    return resolved;
  }

  private availabilityKey(availability: MediaAvailability): string {
    return `${availability.configured ? 1 : 0}:${availability.image ? 1 : 0}:${availability.imageUpscale ? 1 : 0}:${availability.imageMask ? 1 : 0}:${availability.video ? 1 : 0}:${availability.videoUpscale ? 1 : 0}:${availability.audio ? 1 : 0}:${availability.speech ? 1 : 0}:${availability.music ? 1 : 0}:${availability.shape ? 1 : 0}`;
  }

  private emitAvailabilityIfChanged(): void {
    const current = this.availability();
    const key = this.availabilityKey(current);
    if (key !== this.lastAvailabilityKey) {
      this.lastAvailabilityKey = key;
      this.onAvailabilityChanged?.(current);
    }
  }
}
