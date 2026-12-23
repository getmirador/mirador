import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type Dispatch, type DragEvent, type FormEvent, type KeyboardEvent, type SetStateAction } from "react";
import {
  activeMediaEndpointSource,
  activeVideoUpscaleEndpointSource,
  defaultMediaModel,
  isMediaGenConfigured,
  mediaImageEditAvailable,
  mediaImageGenerateAvailable,
  mediaImageMaskAvailable,
  mediaImageToVideoAvailable,
  mediaImageUpscaleAvailable,
  mediaKindOfMode,
  mediaMusicAvailable,
  mediaShapeAvailable,
  mediaSpeechAvailable,
  mediaVideoGenerateAvailable,
  mediaVideoUpscaleAvailable,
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
  type MediaReferenceItem,
  type MediaShapeFormat,
  type MediaSplitGranularity,
  type MediaVoiceReferenceInput,
  type MediaVolumeDecoding,
} from "../shared/media-gen.ts";
import { randomId } from "../shared/random-id.ts";
import { besideThePage, connection } from "./connection.ts";
import { hostErrorText, refusalText } from "./host-error.ts";
import { t } from "./i18n/index.ts";
import { extractVideoFrame, isVideoUpscalable, mediaDisplayLabel, mediaDownloadName, mediaExtension } from "./MediaCanvasView.tsx";
import { Media3DViewer } from "./Media3DViewer.tsx";
import { problemText } from "./problem-text.ts";
import { isMac } from "./shortcuts.ts";
import { attachImagesToComposer } from "./tab-handoffs.ts";

const words = t.media.studio;
const settingWords = t.media.settings;

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ALLOWED_VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const ALLOWED_UPSCALE_VIDEO_TYPES = new Set(["video/mp4", "video/quicktime"]);
const ALLOWED_AUDIO_TYPES = new Set(["audio/wav", "audio/x-wav", "audio/wave", "audio/mpeg", "audio/mp3", "audio/ogg", "audio/flac", "audio/x-flac"]);
const VIDEO_EXT_PATTERN = /\.(mp4|webm|mov)$/i;
const UPSCALE_VIDEO_EXT_PATTERN = /\.(mp4|mov)$/i;
const AUDIO_EXT_PATTERN = /\.(wav|mp3|ogg|flac)$/i;

const fitsShapeResolution = (typed: string, bounds: [number, number] | undefined) => {
  if (typed.trim() === "") return true;
  const n = Number(typed);
  return Number.isInteger(n) && n >= 2 && (bounds === undefined || (n >= bounds[0] && n <= bounds[1]));
};
const fitsShapeSteps = (typed: string, maxSteps: number | undefined) => {
  if (typed.trim() === "") return true;
  const n = Number(typed);
  return Number.isInteger(n) && n >= 2 && (maxSteps === undefined || n <= maxSteps);
};
const exceedsSeconds = (typed: string, maxSeconds: number) => typed.trim() !== "" && Number.isFinite(Number(typed)) && Number(typed) > maxSeconds;

const IMAGE_SIZE_PRESETS = ["1024x1024", "1344x768", "768x1344", "1536x1024", "1024x1536"] as const;
const ASPECT_RATIO_PRESETS = ["1:1", "16:9", "9:16", "4:3", "3:4"] as const;
const VIDEO_SIZE_PRESETS = ["16:9", "9:16", "1:1", "1280x704", "1344x768"] as const;
const GEMINI_VIDEO_SIZE_PRESETS = ["16:9", "9:16"] as const;
const VIDEO_DURATION_PRESETS = [4, 5, 6, 8] as const;
const GEMINI_VIDEO_DURATION_PRESETS = [4, 6, 8] as const;
const SOUND_DURATION_PRESETS = [10, 30, 60, 120, 180] as const;

export interface MediaStudioIntent {
  nonce: number;
  mode?: MediaGenerationMode;
  referenceMediaId?: string;
  selectedGenerationId?: string;
}

const metStudioIntents = new WeakSet<MediaStudioIntent>();

export interface MediaStudioProps {
  settings: MediaGenSettings;
  models: MediaModelsSnapshot | null;
  generations: MediaGeneration[];
  previews: Record<string, string>;
  workspaceId?: string;
  conversationId?: string;
  intent?: MediaStudioIntent | null;
  onOpenSettings: () => void;
  onPopOut?: () => void;
}

const mediaUrlOf = (id: string) => besideThePage(`media-library/${id}`).toString();
const thumbUrlOf = (id: string) => besideThePage(`media-library/${id}/thumbnail`).toString();

async function uploadReferenceFile(file: File, kind: MediaKind = "image"): Promise<string> {
  const path = kind === "image" ? "media-library/reference" : `media-library/reference?kind=${kind}`;
  const response = await fetch(besideThePage(path), {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!response.ok) {
    const fallback = kind === "image" ? words.uploadFailed(response.status) : words.uploadRefFailed(kind, response.status);
    throw new Error(await refusalText(response, fallback));
  }
  const payload = (await response.json()) as { refId: string };
  return payload.refId;
}

function useRevokedObjectUrl(url: string | null): void {
  useEffect(() => {
    if (!url || !url.startsWith("blob:")) return;
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [url]);
}

function validateImageFile(file: File): string | null {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) return words.unsupportedImage;
  if (file.size > MAX_IMAGE_BYTES) return words.fileTooLarge;
  return null;
}

function validateRefFile(file: File, kind: MediaKind): string | null {
  if (kind === "image") return validateImageFile(file);
  if (kind === "video") {
    if (file.type ? !ALLOWED_VIDEO_TYPES.has(file.type) : !VIDEO_EXT_PATTERN.test(file.name)) return words.unsupportedVideo;
    if (file.size > MAX_VIDEO_BYTES) return words.videoTooLarge;
    return null;
  }
  if (file.type ? !ALLOWED_AUDIO_TYPES.has(file.type) : !AUDIO_EXT_PATTERN.test(file.name)) return words.unsupportedAudio;
  if (file.size > MAX_AUDIO_BYTES) return words.audioTooLarge;
  return null;
}

function validateUpscaleVideoFile(file: File): string | null {
  if (file.type ? !ALLOWED_UPSCALE_VIDEO_TYPES.has(file.type) : !UPSCALE_VIDEO_EXT_PATTERN.test(file.name)) {
    return words.unsupportedUpscaleVideo;
  }
  if (file.size > MAX_VIDEO_BYTES) return words.videoTooLarge;
  return null;
}

const formatRebalanceLabel = (value: boolean | string): string => {
  if (value === false) return words.rebalanceOff;
  if (value === true) return words.rebalanceOn;
  return value.charAt(0).toUpperCase() + value.slice(1);
};

const rebalanceSelectValue = (value: boolean | string | undefined): string => {
  if (value === undefined) return "";
  if (value === false) return "false";
  if (value === true) return "true";
  return value;
};

const parseRebalanceSelectValue = (value: string): boolean | string | undefined => {
  if (value === "") return undefined;
  if (value === "false") return false;
  if (value === "true") return true;
  return value;
};

const isValidRebalanceSelection = (value: string, options: (boolean | string)[] | undefined): boolean =>
  value !== "" &&
  Boolean(options && options.length > 0 && (value === "false" || options.some((opt) => (opt === true ? "true" : opt) === value)));

const isValidSamplerSelection = (value: string, options: string[] | undefined): boolean =>
  value !== "" && Boolean(options && options.length > 1 && options.includes(value));

const isValidUpscaleScaleSelection = (value: string, scales: number[] | undefined): boolean => {
  if (value.trim() === "") return false;
  const num = Number(value);
  return Number.isInteger(num) && (scales ?? [1, 2, 4, 8]).includes(num);
};

const videoUpscaleScalesOf = (scales: number[] | undefined): number[] => {
  if (!scales || scales.length === 0) return [1, 2, 4];
  return [1, 2, 4].filter((s) => scales.includes(s));
};

const isValidCreativitySelection = (value: string, levels: number | undefined): boolean => {
  if (value.trim() === "") return false;
  const num = Number(value);
  return Boolean(levels !== undefined && levels > 0 && Number.isInteger(num) && num >= 0 && num < levels);
};

const modelPoolOfMode = (m: MediaGenerationMode): string => {
  if (m === "upscale_image") return "upscale";
  if (m === "upscale_video") return "upscale_video";
  if (m === "mask") return "mask";
  if (m === "speech") return "speech";
  if (m === "music" || m === "t2a") return "music";
  if (m === "shape") return "shape";
  return mediaKindOfMode(m);
};

const toReferenceItem = (item: ImageInputValue): MediaReferenceItem | null => {
  if (item.mediaId) return { mediaId: item.mediaId };
  if (item.uploadId) return { uploadId: item.uploadId };
  return null;
};

function modelCapabilityPills(model: DiscoveredMediaModel, mode?: MediaGenerationMode): string[] {
  const caps = model.capabilities;
  const pills: string[] = [];
  if (mode === "upscale_video") {
    if (caps.upscaleMaxFrames !== undefined) pills.push(words.maxFramesPill(caps.upscaleMaxFrames));
    if (caps.upscaleMaxClipSide !== undefined) pills.push(words.maxClipSidePill(caps.upscaleMaxClipSide));
    if (caps.upscaleClipSizeMultiple !== undefined) pills.push(words.sizeMultiplePill(caps.upscaleClipSizeMultiple));
    return pills;
  }
  if (caps.imageEdit) pills.push(settingWords.capabilities.edit);
  if (caps.imageMask || caps.imageEditMask) pills.push(settingWords.capabilities.mask);
  if (caps.imageTransparent) pills.push(settingWords.capabilities.transparent);
  if (caps.imageRebalance && caps.imageRebalance.length > 0) pills.push(settingWords.capabilities.rebalance);
  if (caps.videoImageCond) pills.push(settingWords.capabilities.i2v);
  if (caps.videoKeyframes) pills.push(settingWords.capabilities.keyframes);
  if (caps.videoGuideAudio) pills.push(settingWords.capabilities.audio);
  if (caps.imageUpscale || caps.videoUpscale) pills.push(settingWords.capabilities.upscale);
  if (
    (caps.imageMaxRefImages ?? 0) > 1 ||
    (caps.videoMaxRefImages ?? 0) > 0 ||
    (caps.videoMaxRefVideos ?? 0) > 0 ||
    (caps.videoMaxRefAudios ?? 0) > 0
  ) {
    pills.push(settingWords.capabilities.refs);
  }
  if (caps.audioKind === "speech") pills.push(settingWords.capabilities.speech);
  if (caps.audioKind === "music") pills.push(settingWords.capabilities.music);
  if (caps.audioVoiceLibrary) pills.push(settingWords.capabilities.voiceLibrary);
  if ((caps.audioMaxReferences ?? 0) > 0) pills.push(settingWords.capabilities.voiceCloning);
  if (caps.shapeGeneration) pills.push(settingWords.capabilities.shape);
  const defaultSize = model.kinds.includes("video") ? caps.videoDefaultSize ?? caps.imageDefaultSize : caps.imageDefaultSize;
  if (defaultSize) pills.push(defaultSize);
  const stepsRange = model.kinds.includes("video") ? caps.videoRecommendedSteps ?? caps.imageRecommendedSteps : caps.imageRecommendedSteps;
  if (stepsRange) pills.push(words.recommendedSteps(stepsRange[0], stepsRange[1]));
  return pills;
}

interface ImageInputValue {
  mediaId: string | null;
  uploadId: string | null;
  previewUrl: string | null;
  label?: string;
}

interface MultiRefItem extends ImageInputValue {
  id: string;
  uploading?: boolean;
}

interface VoiceRefItem {
  id: string;
  mediaId: string | null;
  uploadId: string | null;
  label: string | null;
  text: string;
  uploading?: boolean;
}

const EMPTY_IMAGE_INPUT: ImageInputValue = { mediaId: null, uploadId: null, previewUrl: null };

function MultiRefList({
  label,
  kind,
  items,
  maxItems,
  addLabel,
  galleryItems,
  accept,
  onAddUpload,
  onAddGallery,
  onRemove,
  onError,
}: {
  label: string;
  kind: MediaKind;
  items: MultiRefItem[];
  maxItems: number;
  addLabel: string;
  galleryItems: MediaGeneration[];
  accept: string;
  onAddUpload: (file: File) => void;
  onAddGallery: (gen: MediaGeneration) => void;
  onRemove: (id: string) => void;
  onError: (message: string | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const canAdd = items.length < maxItems;
  const selectedMediaIds = new Set(items.map((item) => item.mediaId).filter((id): id is string => Boolean(id)));
  const emptyGalleryText =
    kind === "image" ? words.noGalleryImages : kind === "video" ? words.noGalleryVideos : words.noGalleryAudio;

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (!canAdd) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    const problem = validateRefFile(file, kind);
    if (problem) {
      onError(problem);
      return;
    }
    onError(null);
    onAddUpload(file);
  };

  return (
    <div
      className={`media-studio-multi-refs${dragging ? " dragging" : ""}`}
      data-ref-kind={kind}
      onDragOver={(event) => {
        if (!canAdd) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <div className="media-studio-multi-refs-head">
        <span className="media-studio-label">
          {label} ({words.refCount(items.length, maxItems)})
        </span>
        {canAdd && (
          <div className="media-studio-multi-refs-actions">
            <input
              ref={inputRef}
              type="file"
              accept={accept}
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                const problem = validateRefFile(file, kind);
                if (problem) {
                  onError(problem);
                  return;
                }
                onError(null);
                onAddUpload(file);
              }}
            />
            <button type="button" className="media-canvas-btn" onClick={() => inputRef.current?.click()}>
              {addLabel}
            </button>
            <button type="button" className="media-canvas-btn" onClick={() => setPickerOpen((open) => !open)}>
              {words.pickFromGallery}
            </button>
          </div>
        )}
      </div>
      {items.length > 0 && (
        <div className="media-studio-ref-strip">
          {items.map((item) => {
            const thumbSrc =
              kind === "image" ? item.previewUrl ?? (item.mediaId ? mediaUrlOf(item.mediaId) : null) : null;
            return (
              <div key={item.id} className={`media-studio-ref-chip${item.uploading ? " uploading" : ""}`}>
                {thumbSrc ? (
                  <img src={thumbSrc} alt={item.label ?? label} />
                ) : (
                  <span className="media-studio-ref-chip-label">{item.label ?? label}</span>
                )}
                <button
                  type="button"
                  className="media-studio-ref-chip-remove"
                  aria-label={`${words.removeItem} ${item.label ?? label}`}
                  onClick={() => onRemove(item.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
      {pickerOpen && canAdd && (
        <div className="media-studio-picker" role="listbox" aria-label={words.pickFromGallery}>
          {galleryItems.length === 0 ? (
            <p className="hint">{emptyGalleryText}</p>
          ) : (
            <div className="media-studio-picker-grid">
              {galleryItems.map((entry) => {
                const alreadySelected = selectedMediaIds.has(entry.id);
                return (
                  <button
                    key={entry.id}
                    type="button"
                    disabled={alreadySelected}
                    className={`media-studio-picker-tile${kind !== "image" ? " text-tile" : ""}${alreadySelected ? " selected" : ""}`}
                    title={entry.prompt}
                    onClick={() => {
                      if (alreadySelected) return;
                      onError(null);
                      onAddGallery(entry);
                      setPickerOpen(false);
                    }}
                  >
                    {kind === "image" ? (
                      <img src={mediaUrlOf(entry.id)} alt={entry.prompt} loading="lazy" />
                    ) : (
                      <span>{entry.prompt || entry.model}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AudioDropzone({
  label,
  value,
  galleryAudio,
  onChange,
  onError,
  onUploadingChange,
}: {
  label: string;
  value: ImageInputValue;
  galleryAudio: MediaGeneration[];
  onChange: (next: ImageInputValue) => void;
  onError: (message: string | null) => void;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const uploadSeqRef = useRef(0);
  const uploadingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const hasValue = Boolean(value.mediaId || value.uploadId || value.label);

  const setBusy = (busy: boolean) => {
    uploadingRef.current = busy;
    setUploading(busy);
    onUploadingChange?.(busy);
  };

  useEffect(() => {
    return () => {
      uploadSeqRef.current += 1;
      if (uploadingRef.current) {
        uploadingRef.current = false;
        onChange(EMPTY_IMAGE_INPUT);
      }
      onUploadingChange?.(false);
    };
  }, []);

  const acceptFile = async (file: File | undefined) => {
    if (!file) return;
    const problem = validateRefFile(file, "audio");
    if (problem) {
      onError(problem);
      return;
    }
    const seq = ++uploadSeqRef.current;
    onError(null);
    onChange({ mediaId: null, uploadId: null, previewUrl: null, label: file.name });
    setPickerOpen(false);
    setBusy(true);
    try {
      const uploadId = await uploadReferenceFile(file, "audio");
      if (uploadSeqRef.current !== seq) return;
      onChange({ mediaId: null, uploadId, previewUrl: null, label: file.name });
    } catch (error) {
      if (uploadSeqRef.current !== seq) return;
      onChange(EMPTY_IMAGE_INPUT);
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (uploadSeqRef.current === seq) setBusy(false);
    }
  };

  return (
    <div className="media-studio-ref">
      <div className="media-studio-ref-head">
        <span className="media-studio-label">{label}</span>
        {hasValue && (
          <button
            type="button"
            className="link media-studio-ref-clear"
            onClick={() => {
              uploadSeqRef.current += 1;
              setBusy(false);
              onChange(EMPTY_IMAGE_INPUT);
            }}
          >
            {words.clear}
          </button>
        )}
      </div>
      <div
        className={`media-studio-dropzone${dragging ? " dragging" : ""}${hasValue ? " has-image" : ""}${uploading ? " uploading" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void acceptFile(event.dataTransfer.files?.[0]);
        }}
      >
        <span className="media-studio-drop-text">{value.label ?? words.dropAudioHint}</span>
        <div className="media-studio-drop-actions">
          <input
            ref={inputRef}
            type="file"
            accept="audio/wav,audio/mpeg,audio/ogg,audio/flac,.wav,.mp3,.ogg,.flac"
            hidden
            onChange={(event) => {
              void acceptFile(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <button type="button" className="media-canvas-btn" disabled={uploading} onClick={() => inputRef.current?.click()}>
            {words.uploadFile}
          </button>
          <button type="button" className="media-canvas-btn" onClick={() => setPickerOpen((open) => !open)}>
            {words.pickFromGallery}
          </button>
        </div>
      </div>
      {pickerOpen && (
        <div className="media-studio-picker" role="listbox" aria-label={words.pickFromGallery}>
          {galleryAudio.length === 0 ? (
            <p className="hint">{words.noGalleryAudio}</p>
          ) : (
            <div className="media-studio-picker-grid">
              {galleryAudio.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className={`media-studio-picker-tile text-tile${value.mediaId === entry.id ? " selected" : ""}`}
                  title={entry.prompt}
                  onClick={() => {
                    uploadSeqRef.current += 1;
                    setBusy(false);
                    onError(null);
                    onChange({ mediaId: entry.id, uploadId: null, previewUrl: null, label: entry.prompt || entry.model });
                    setPickerOpen(false);
                  }}
                >
                  <span>{entry.prompt || entry.model}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function VideoDropzone({
  label,
  value,
  galleryVideos,
  onChange,
  onError,
  onUploadingChange,
}: {
  label: string;
  value: ImageInputValue;
  galleryVideos: MediaGeneration[];
  onChange: (next: ImageInputValue) => void;
  onError: (message: string | null) => void;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const uploadSeqRef = useRef(0);
  const uploadingRef = useRef(false);
  const mediaIdRef = useRef(value.mediaId);
  mediaIdRef.current = value.mediaId;
  const prevMediaIdRef = useRef(value.mediaId);
  const [dragging, setDragging] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const hasValue = Boolean(value.mediaId || value.uploadId || value.label);
  const selectedGen = value.mediaId ? galleryVideos.find((entry) => entry.id === value.mediaId) : undefined;
  const displayName = value.label ?? (selectedGen ? mediaDisplayLabel(selectedGen) : value.mediaId ?? words.dropVideoHint);

  const setBusy = (busy: boolean) => {
    uploadingRef.current = busy;
    setUploading(busy);
    onUploadingChange?.(busy);
  };

  useEffect(() => {
    if (value.mediaId !== prevMediaIdRef.current) {
      prevMediaIdRef.current = value.mediaId;
      if (value.mediaId !== null) {
        uploadSeqRef.current += 1;
        setBusy(false);
      }
    }
  }, [value.mediaId]);

  useEffect(() => {
    return () => {
      uploadSeqRef.current += 1;
      if (uploadingRef.current && !mediaIdRef.current) {
        onChange(EMPTY_IMAGE_INPUT);
      }
      uploadingRef.current = false;
      onUploadingChange?.(false);
    };
  }, []);

  const acceptFile = async (file: File | undefined) => {
    if (!file) return;
    const problem = validateUpscaleVideoFile(file);
    if (problem) {
      onError(problem);
      return;
    }
    const seq = ++uploadSeqRef.current;
    onError(null);
    onChange({ mediaId: null, uploadId: null, previewUrl: null, label: file.name });
    setPickerOpen(false);
    setBusy(true);
    try {
      const uploadId = await uploadReferenceFile(file, "video");
      if (uploadSeqRef.current !== seq) return;
      onChange({ mediaId: null, uploadId, previewUrl: null, label: file.name });
    } catch (error) {
      if (uploadSeqRef.current !== seq) return;
      onChange(EMPTY_IMAGE_INPUT);
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (uploadSeqRef.current === seq) setBusy(false);
    }
  };

  return (
    <div className="media-studio-ref">
      <div className="media-studio-ref-head">
        <span className="media-studio-label">{label}</span>
        {hasValue && (
          <button
            type="button"
            className="link media-studio-ref-clear"
            onClick={() => {
              uploadSeqRef.current += 1;
              setBusy(false);
              onChange(EMPTY_IMAGE_INPUT);
            }}
          >
            {words.clear}
          </button>
        )}
      </div>
      <div
        className={`media-studio-dropzone${dragging ? " dragging" : ""}${hasValue ? " has-image" : ""}${uploading ? " uploading" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void acceptFile(event.dataTransfer.files?.[0]);
        }}
      >
        {selectedGen?.hasThumbnail && (
          <img className="media-studio-ref-thumb" src={thumbUrlOf(selectedGen.id)} alt={displayName} />
        )}
        <span className="media-studio-drop-text">{hasValue ? displayName : words.dropVideoHint}</span>
        <div className="media-studio-drop-actions">
          <input
            ref={inputRef}
            type="file"
            accept="video/mp4,video/quicktime,.mp4,.mov"
            hidden
            onChange={(event) => {
              void acceptFile(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <button type="button" className="media-canvas-btn" disabled={uploading} onClick={() => inputRef.current?.click()}>
            {words.uploadFile}
          </button>
          <button type="button" className="media-canvas-btn" onClick={() => setPickerOpen((open) => !open)}>
            {words.pickFromGallery}
          </button>
        </div>
      </div>
      {pickerOpen && (
        <div className="media-studio-picker" role="listbox" aria-label={words.pickFromGallery}>
          {galleryVideos.length === 0 ? (
            <p className="hint">{words.noGalleryUpscaleVideos}</p>
          ) : (
            <div className="media-studio-picker-grid">
              {galleryVideos.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className={`media-studio-picker-tile${entry.hasThumbnail ? "" : " text-tile"}${value.mediaId === entry.id ? " selected" : ""}`}
                  title={mediaDisplayLabel(entry)}
                  onClick={() => {
                    uploadSeqRef.current += 1;
                    setBusy(false);
                    onError(null);
                    onChange({ mediaId: entry.id, uploadId: null, previewUrl: null, label: mediaDisplayLabel(entry) });
                    setPickerOpen(false);
                  }}
                >
                  {entry.hasThumbnail ? (
                    <img src={thumbUrlOf(entry.id)} alt={mediaDisplayLabel(entry)} loading="lazy" />
                  ) : (
                    <span>{mediaDisplayLabel(entry)}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ImageDropzone({
  label,
  value,
  galleryImages,
  onChange,
  onError,
  onUploadingChange,
}: {
  label: string;
  value: ImageInputValue;
  galleryImages: MediaGeneration[];
  onChange: Dispatch<SetStateAction<ImageInputValue>>;
  onError: (message: string | null) => void;
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const uploadSeqRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const hasValue = Boolean(value.mediaId || value.uploadId || value.previewUrl);
  const previewSrc = value.previewUrl ?? (value.mediaId ? mediaUrlOf(value.mediaId) : null);

  const setBusy = (busy: boolean) => {
    setUploading(busy);
    onUploadingChange?.(busy);
  };

  const pendingPreviewRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      uploadSeqRef.current += 1;
      const abandoned = pendingPreviewRef.current;
      if (abandoned) onChange((current) => (current.previewUrl === abandoned ? EMPTY_IMAGE_INPUT : current));
      onUploadingChange?.(false);
    };
  }, []);

  const acceptFile = async (file: File | undefined) => {
    if (!file) return;
    const problem = validateImageFile(file);
    if (problem) {
      onError(problem);
      return;
    }
    const seq = ++uploadSeqRef.current;
    const previewUrl = URL.createObjectURL(file);
    onError(null);
    onChange({ mediaId: null, uploadId: null, previewUrl });
    pendingPreviewRef.current = previewUrl;
    setPickerOpen(false);
    setBusy(true);
    try {
      const uploadId = await uploadReferenceFile(file);
      if (uploadSeqRef.current !== seq) return;
      onChange({ mediaId: null, uploadId, previewUrl });
    } catch (error) {
      if (uploadSeqRef.current !== seq) return;
      onChange(EMPTY_IMAGE_INPUT);
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (uploadSeqRef.current === seq) {
        pendingPreviewRef.current = null;
        setBusy(false);
      }
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    void acceptFile(event.dataTransfer.files?.[0]);
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const file = [...event.clipboardData.items].find((item) => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile();
    if (!file) return;
    event.preventDefault();
    void acceptFile(file);
  };

  return (
    <div className="media-studio-ref">
      <div className="media-studio-ref-head">
        <span className="media-studio-label">{label}</span>
        {hasValue && (
          <button
            type="button"
            className="link media-studio-ref-clear"
            onClick={() => {
              uploadSeqRef.current += 1;
              setBusy(false);
              onChange(EMPTY_IMAGE_INPUT);
            }}
          >
            {words.clear}
          </button>
        )}
      </div>
      <div
        className={`media-studio-dropzone${dragging ? " dragging" : ""}${hasValue ? " has-image" : ""}${uploading ? " uploading" : ""}`}
        tabIndex={0}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        onPaste={handlePaste}
      >
        {previewSrc ? (
          <img className="media-studio-ref-thumb" src={previewSrc} alt={label} />
        ) : (
          <span className="media-studio-drop-text">{words.dropHint}</span>
        )}
        <div className="media-studio-drop-actions">
          <input
            ref={inputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(event) => {
              void acceptFile(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <button type="button" className="media-canvas-btn" disabled={uploading} onClick={() => inputRef.current?.click()}>
            {words.uploadFile}
          </button>
          <button type="button" className="media-canvas-btn" onClick={() => setPickerOpen((open) => !open)}>
            {words.pickFromGallery}
          </button>
        </div>
      </div>
      {pickerOpen && (
        <div className="media-studio-picker" role="listbox" aria-label={words.pickFromGallery}>
          {galleryImages.length === 0 ? (
            <p className="hint">{words.noGalleryImages}</p>
          ) : (
            <div className="media-studio-picker-grid">
              {galleryImages.map((img) => (
                <button
                  key={img.id}
                  type="button"
                  className={`media-studio-picker-tile${value.mediaId === img.id ? " selected" : ""}`}
                  title={img.prompt}
                  onClick={() => {
                    uploadSeqRef.current += 1;
                    setBusy(false);
                    onError(null);
                    onChange({ mediaId: img.id, uploadId: null, previewUrl: null });
                    setPickerOpen(false);
                  }}
                >
                  <img src={mediaUrlOf(img.id)} alt={img.prompt} loading="lazy" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StageViewer({
  generation,
  livePreview,
  conversationId,
  workspaceId,
  onAnimate,
  onEdit,
  onUpscale,
  onUpscaleVideo,
  onMask,
  onMake3D,
  onReuse,
  onDeleted,
  canEditImage,
  canAnimateImage,
  canUpscaleImage,
  canUpscaleVideo,
  canMaskImage,
  canGenerateShape,
}: {
  generation: MediaGeneration;
  livePreview?: string;
  conversationId?: string;
  workspaceId?: string;
  onAnimate: (gen: MediaGeneration) => void;
  onEdit: (gen: MediaGeneration) => void;
  onUpscale: (gen: MediaGeneration) => void;
  onUpscaleVideo: (gen: MediaGeneration) => void;
  onMask: (gen: MediaGeneration) => void;
  onMake3D: (gen: MediaGeneration) => void;
  onReuse: (gen: MediaGeneration) => void;
  onDeleted: (id: string) => void;
  canEditImage: boolean;
  canAnimateImage: boolean;
  canUpscaleImage: boolean;
  canUpscaleVideo: boolean;
  canMaskImage: boolean;
  canGenerateShape: boolean;
}) {
  const mediaWords = t.canvas.media;
  const videoRef = useRef<HTMLVideoElement>(null);
  const downloadName = mediaDownloadName(generation);
  const mediaUrl = mediaUrlOf(generation.id);
  const thumbUrl = thumbUrlOf(generation.id);

  const [attachState, setAttachState] = useState<"idle" | "busy" | "done">("idle");
  const [actionError, setActionError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [savePath, setSavePath] = useState(() => `generated/${downloadName}`);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [alreadyThere, setAlreadyThere] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);

  useEffect(() => {
    setSavePath(`generated/${downloadName}`);
    setAlreadyThere(false);
    setSaveNotice(null);
    setActionError(null);
    setAttachState("idle");
    setCancelling(false);
    setDeleteArmed(false);
  }, [generation.id, downloadName]);

  useEffect(() => {
    if (attachState !== "done") return;
    const timer = setTimeout(() => setAttachState("idle"), 2500);
    return () => clearTimeout(timer);
  }, [attachState]);

  useEffect(() => {
    if (!deleteArmed) return;
    const timer = setTimeout(() => setDeleteArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [deleteArmed]);

  const isActive = generation.state === "queued" || generation.state === "generating";
  const progressPercent = generation.progress === null ? null : Math.max(0, Math.min(100, Math.round(generation.progress)));
  const rawProgressText = generation.progressText?.trim();
  const statusLabel =
    rawProgressText === "cutout"
      ? words.cuttingOutSubject
      : rawProgressText ||
        (generation.state === "queued"
          ? mediaWords.queued
          : progressPercent !== null
            ? `${mediaWords.generating} ${progressPercent}%`
            : mediaWords.generating);

  const handleCancel = () => {
    if (cancelling) return;
    setCancelling(true);
    connection.send({ type: "media.cancel", requestId: randomId(), id: generation.id });
  };

  const handleAttach = async () => {
    if (!conversationId || attachState === "busy") return;
    setAttachState("busy");
    setActionError(null);
    try {
      let file: File;
      if (generation.kind === "video") {
        if (!videoRef.current) throw new Error(mediaWords.videoNotReady);
        file = await extractVideoFrame(videoRef.current, generation.hasThumbnail ? thumbUrl : undefined);
      } else {
        const response = await fetch(mediaUrl);
        if (!response.ok) throw new Error(mediaWords.loadImageFailed(response.status));
        const blob = await response.blob();
        file = new File([blob], downloadName, { type: blob.type || generation.mimeType || "image/png" });
      }
      await attachImagesToComposer(conversationId, [file]);
      setAttachState("done");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
      setAttachState("idle");
    }
  };

  const performSave = (replace: boolean) => {
    if (!workspaceId || saving) return;
    const trimmed = savePath.trim();
    if (!trimmed) return;
    setSaving(true);
    setActionError(null);
    setSaveNotice(null);
    const requestId = randomId();

    const finish = (unsubscribe: () => void) => {
      unsubscribe();
      clearTimeout(timer);
      setSaving(false);
    };

    const unsubscribe = connection.onMessage((message) => {
      if (message.type === "media.saved" && message.requestId === requestId) {
        finish(unsubscribe);
        setAlreadyThere(false);
        setSaveNotice(mediaWords.saved(message.path));
        setSaveOpen(false);
        return;
      }
      if (message.type === "error" && message.requestId === requestId) {
        finish(unsubscribe);
        if (message.problem?.code === "save-already-there") {
          setAlreadyThere(true);
          setActionError(mediaWords.fileExistsReplace);
        } else {
          setAlreadyThere(false);
          setActionError(hostErrorText(message));
        }
      }
    });

    const timer = setTimeout(() => {
      finish(unsubscribe);
      setActionError(mediaWords.saveTimeout);
    }, 15_000);

    connection.send({
      type: "media.saveToWorkspace",
      requestId,
      id: generation.id,
      workspaceId,
      conversationId,
      relativePath: trimmed,
      replace,
    });
  };

  const handleSaveSubmit = (event: FormEvent) => {
    event.preventDefault();
    performSave(alreadyThere);
  };

  const handleDelete = () => {
    if (!deleteArmed) {
      setDeleteArmed(true);
      return;
    }
    connection.send({ type: "media.delete", requestId: randomId(), id: generation.id });
    onDeleted(generation.id);
  };

  const displayLabel = mediaDisplayLabel(generation);
  const chips: string[] = [generation.model];
  if (generation.outscale !== undefined) chips.push(`${generation.outscale}×`);
  else if (generation.scale !== undefined) chips.push(`${generation.scale}×`);
  if (generation.creativity !== undefined) chips.push(words.creativityChip(generation.creativity));
  const displaySize = generation.resultSize ?? generation.size;
  if (displaySize) chips.push(displaySize);
  else if (generation.aspectRatio) chips.push(generation.aspectRatio);
  if (generation.kind === "shape") {
    if (generation.shapeFormat) chips.push(generation.shapeFormat.toUpperCase());
    if (generation.octreeResolution !== undefined) chips.push(words.resolutionChip(generation.octreeResolution));
    if (generation.volumeDecoding) chips.push(words.volumeDecodings[generation.volumeDecoding]);
    if (generation.removeBackground) chips.push(words.cutoutChip);
  }
  if (generation.kind !== "image" && generation.kind !== "shape" && generation.seconds !== null) {
    chips.push(generation.seconds === "auto" ? words.auto : words.seconds(generation.seconds));
  }
  if (generation.voice) chips.push(`${words.voice}: ${generation.voice}`);
  if (generation.language) chips.push(`${words.language}: ${generation.language}`);
  if (generation.splitGranularity) chips.push(words.splitChip(generation.splitGranularity));
  if (generation.steps !== null) chips.push(`${words.steps} ${generation.steps}`);
  if (generation.seed !== null) chips.push(`${words.seed} ${generation.seed}`);

  return (
    <div className="media-studio-stage-card" data-media-generation-id={generation.id} data-media-kind={generation.kind} data-media-state={generation.state}>
      <div className="media-canvas-stage">
        {isActive && (
          <div className="media-canvas-pending">
            {livePreview && <img className="media-canvas-live-preview" src={livePreview} alt={mediaWords.livePreviewAlt} />}
            <div className="media-canvas-progress-card">
              <div className="media-canvas-progress-track" role="progressbar" aria-valuenow={progressPercent ?? undefined} aria-valuemin={0} aria-valuemax={100}>
                <div
                  className={progressPercent !== null ? "media-canvas-progress-fill" : "media-canvas-progress-fill indeterminate"}
                  style={progressPercent !== null ? { width: `${progressPercent}%` } : undefined}
                />
              </div>
              <div className="media-canvas-progress-row">
                <span className="media-canvas-status-text">{statusLabel}</span>
                <button type="button" className="media-canvas-btn" onClick={handleCancel} disabled={cancelling}>
                  {mediaWords.cancel}
                </button>
              </div>
            </div>
          </div>
        )}

        {generation.state === "ready" && generation.kind === "image" && (
          <img className="media-canvas-image" src={mediaUrl} alt={displayLabel} />
        )}

        {generation.state === "ready" && generation.kind === "video" && (
          <video
            key={generation.id}
            ref={videoRef}
            className="media-canvas-video"
            controls
            preload="metadata"
            poster={generation.hasThumbnail ? thumbUrl : undefined}
            src={mediaUrl}
          />
        )}

        {generation.state === "ready" && generation.kind === "audio" && (
          <audio key={generation.id} className="media-canvas-audio" controls preload="metadata" src={mediaUrl} />
        )}

        {generation.state === "ready" && generation.kind === "shape" && (
          <Media3DViewer
            url={mediaUrl}
            format={generation.shapeFormat ?? (mediaExtension(generation) as MediaShapeFormat)}
            label={displayLabel}
            byteSize={generation.byteSize}
          />
        )}

        {(generation.state === "failed" || generation.state === "cancelled") && (
          <div className={`media-canvas-banner ${generation.state}`} role="alert">
            <strong>{generation.state === "failed" ? mediaWords.failed : mediaWords.cancelled}</strong>
            {generation.error && <p>{generation.error}</p>}
          </div>
        )}
      </div>

      <div className="media-canvas-details">
        <p className="media-canvas-prompt">{displayLabel}</p>
        {generation.lyrics && <p className="media-canvas-lyrics">{generation.lyrics}</p>}
        <div className="media-canvas-chips">
          {chips.map((chip) => (
            <span key={chip} className="media-canvas-chip">
              {chip}
            </span>
          ))}
          {generation.savedPaths.map((savedPath) => (
            <span key={savedPath} className="media-canvas-chip saved" title={savedPath}>
              {mediaWords.savedLabel}: {savedPath}
            </span>
          ))}
        </div>

        {generation.state === "ready" && generation.error && (
          <div className="media-canvas-notice error" role="alert">
            {generation.error}
          </div>
        )}
        {saveNotice && (
          <div className="media-canvas-notice ok" role="status">
            {saveNotice}
          </div>
        )}
        {actionError && (
          <div className="media-canvas-notice error" role="alert">
            <span>{actionError}</span>
            {alreadyThere && (
              <button type="button" className="media-canvas-btn primary" onClick={() => performSave(true)} disabled={saving}>
                {mediaWords.replace}
              </button>
            )}
          </div>
        )}

        <div className="media-canvas-actions">
          {generation.state === "ready" && conversationId && generation.kind !== "audio" && generation.kind !== "shape" && (
            <button type="button" className="media-canvas-btn primary" onClick={() => void handleAttach()} disabled={attachState === "busy"}>
              {attachState === "busy" ? mediaWords.attaching : attachState === "done" ? mediaWords.attached : mediaWords.attachToChat}
            </button>
          )}
          {generation.state === "ready" && generation.kind === "image" && (
            <>
              {canAnimateImage && (
                <button type="button" className="media-canvas-btn" onClick={() => onAnimate(generation)}>
                  {mediaWords.animateToVideo}
                </button>
              )}
              {canEditImage && (
                <button type="button" className="media-canvas-btn" onClick={() => onEdit(generation)}>
                  {mediaWords.editImage}
                </button>
              )}
              {canUpscaleImage && (
                <button type="button" className="media-canvas-btn" onClick={() => onUpscale(generation)}>
                  {mediaWords.upscaleImage}
                </button>
              )}
              {canMaskImage && (
                <button type="button" className="media-canvas-btn" onClick={() => onMask(generation)}>
                  {mediaWords.cutOutSubject}
                </button>
              )}
              {canGenerateShape && (
                <button type="button" className="media-canvas-btn" onClick={() => onMake3D(generation)}>
                  {mediaWords.make3d}
                </button>
              )}
            </>
          )}
          {generation.state === "ready" && canUpscaleVideo && isVideoUpscalable(generation) && (
            <button type="button" className="media-canvas-btn" onClick={() => onUpscaleVideo(generation)}>
              {mediaWords.upscaleVideo}
            </button>
          )}
          {generation.state === "ready" && workspaceId && (
            <button
              type="button"
              className="media-canvas-btn"
              onClick={() => {
                setSaveOpen((open) => !open);
                setAlreadyThere(false);
                setActionError(null);
              }}
            >
              {mediaWords.saveToWorkspace}
            </button>
          )}
          <button type="button" className="media-canvas-btn" onClick={() => onReuse(generation)}>
            {words.reuseSettings}
          </button>
          {generation.state === "ready" && (
            <a className="media-canvas-btn" href={mediaUrl} download={downloadName}>
              {mediaWords.download}
            </a>
          )}
          <button
            type="button"
            className={`media-canvas-btn${deleteArmed ? " danger" : ""}`}
            onClick={handleDelete}
          >
            {deleteArmed ? words.deleteArmed : words.delete}
          </button>
        </div>

        {saveOpen && generation.state === "ready" && workspaceId && (
          <form className="media-canvas-save-form" onSubmit={handleSaveSubmit}>
            <input
              type="text"
              className="media-canvas-save-input"
              value={savePath}
              placeholder={mediaWords.pathPlaceholder}
              spellCheck={false}
              onChange={(event) => {
                setSavePath(event.target.value);
                setAlreadyThere(false);
                setActionError(null);
              }}
            />
            <button type="submit" className="media-canvas-btn primary" disabled={saving || !savePath.trim()}>
              {saving ? mediaWords.saving : alreadyThere ? mediaWords.replace : mediaWords.save}
            </button>
            <button type="button" className="media-canvas-btn" onClick={() => setSaveOpen(false)}>
              {mediaWords.cancel}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

/**
 * Direct Media Studio UI for generating, editing, animating, and browsing images, video and sound.
 * Mounted inside the canvas `"media"` tab, the main pane (when no conversation is open), or `#/media`.
 */
export function MediaStudio({
  settings,
  models,
  generations,
  previews,
  workspaceId,
  conversationId,
  intent,
  onOpenSettings,
  onPopOut,
}: MediaStudioProps) {
  const configured = isMediaGenConfigured(settings);
  const openAIPrimary = settings.server?.provider === "openai" && activeMediaEndpointSource(settings, "image") !== null;
  const openAIVideoUpscale = activeVideoUpscaleEndpointSource(settings) !== null;
  const imageGenerateAvailable = mediaImageGenerateAvailable(settings, models);
  const imageUpscaleAvailable = mediaImageUpscaleAvailable(settings, models);
  const imageMaskAvailable = mediaImageMaskAvailable(settings, models);
  const showImageGenSubmodes = imageGenerateAvailable || openAIPrimary;
  const showImageUpscaleSubmode = openAIPrimary || imageUpscaleAvailable;
  const showImageMaskSubmode = openAIPrimary || imageMaskAvailable;
  const imageTabAvailable = showImageGenSubmodes || showImageUpscaleSubmode || showImageMaskSubmode;
  const videoGenerateAvailable = mediaVideoGenerateAvailable(settings, models);
  const videoUpscaleAvailable = mediaVideoUpscaleAvailable(settings, models);
  const showVideoGenSubmodes = videoGenerateAvailable || !videoUpscaleAvailable || openAIVideoUpscale;
  const showVideoUpscaleSubmode = openAIVideoUpscale || videoUpscaleAvailable;
  const audioAvailable = activeMediaEndpointSource(settings, "audio") !== null;
  const speechAvailable = mediaSpeechAvailable(settings, models);
  const musicAvailable = mediaMusicAvailable(settings, models);
  const shapeAvailable = mediaShapeAvailable(settings, models);
  const showShapeTab = activeMediaEndpointSource(settings, "shape") !== null;
  const showSpeechSubmode = audioAvailable;
  const showMusicSubmode = audioAvailable;
  const defaultAudioMode: MediaGenerationMode = speechAvailable && !musicAvailable ? "speech" : "music";
  const firstAvailableMode: MediaGenerationMode | null = imageGenerateAvailable
    ? "generate"
    : imageUpscaleAvailable
      ? "upscale_image"
      : imageMaskAvailable
        ? "mask"
        : videoGenerateAvailable
          ? "t2v"
          : videoUpscaleAvailable
            ? "upscale_video"
            : speechAvailable && !musicAvailable
              ? "speech"
              : musicAvailable
                ? "music"
                : shapeAvailable
                  ? "shape"
                  : null;
  const [mode, setMode] = useState<MediaGenerationMode>(
    () =>
      firstAvailableMode ??
      (showImageGenSubmodes
        ? "generate"
        : showImageUpscaleSubmode
          ? "upscale_image"
          : showImageMaskSubmode
            ? "mask"
            : showVideoGenSubmodes
              ? "t2v"
              : "upscale_video"),
  );
  const kind = mediaKindOfMode(mode);
  const lastSubModeRef = useRef<Record<MediaKind, MediaGenerationMode>>({
    image: imageGenerateAvailable ? "generate" : imageUpscaleAvailable ? "upscale_image" : imageMaskAvailable ? "mask" : "generate",
    video: videoGenerateAvailable ? "t2v" : videoUpscaleAvailable ? "upscale_video" : "t2v",
    audio: defaultAudioMode,
    shape: "shape",
  });
  const prevImageGenAvailRef = useRef(imageGenerateAvailable);
  const prevVideoGenAvailRef = useRef(videoGenerateAvailable);

  const [modelValue, setModelValue] = useState("");
  const [customModelMode, setCustomModelMode] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [lyrics, setLyrics] = useState("");
  const [voice, setVoice] = useState("");
  const [customVoiceMode, setCustomVoiceMode] = useState(false);
  const [language, setLanguage] = useState("");
  const [splitGranularity, setSplitGranularity] = useState<"" | MediaSplitGranularity>("");
  const [voiceRefs, setVoiceRefs] = useState<VoiceRefItem[]>([]);
  const [voicesByModel, setVoicesByModel] = useState<Record<string, string[]>>({});
  const [voicesLoadingModel, setVoicesLoadingModel] = useState<string | null>(null);
  const [voicesError, setVoicesError] = useState<string | null>(null);
  const [voicesRetryTick, setVoicesRetryTick] = useState(0);
  const voiceListSeqRef = useRef(0);
  const [negativePrompt, setNegativePrompt] = useState("");
  const [reference, setReference] = useState<ImageInputValue>(EMPTY_IMAGE_INPUT);
  const [additionalRefs, setAdditionalRefs] = useState<MultiRefItem[]>([]);
  const [showRefInTextMode, setShowRefInTextMode] = useState(false);
  const [lastFrame, setLastFrame] = useState<ImageInputValue>(EMPTY_IMAGE_INPUT);
  const [mask, setMask] = useState<ImageInputValue>(EMPTY_IMAGE_INPUT);
  const [guideAudio, setGuideAudio] = useState<ImageInputValue>(EMPTY_IMAGE_INPUT);
  const [guideFrame, setGuideFrame] = useState("");
  const [ref2vaOpen, setRef2vaOpen] = useState(false);
  const [ref2vaImages, setRef2vaImages] = useState<MultiRefItem[]>([]);
  const [ref2vaVideos, setRef2vaVideos] = useState<MultiRefItem[]>([]);
  const [ref2vaAudios, setRef2vaAudios] = useState<MultiRefItem[]>([]);
  const [uploadingRef, setUploadingRef] = useState(false);
  const [uploadingLastFrame, setUploadingLastFrame] = useState(false);
  const [uploadingMask, setUploadingMask] = useState(false);
  const [uploadingGuideAudio, setUploadingGuideAudio] = useState(false);
  const blobUrlsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const url of blobUrlsRef.current) URL.revokeObjectURL(url);
      blobUrlsRef.current.clear();
    };
  }, []);

  useRevokedObjectUrl(reference.previewUrl);
  useRevokedObjectUrl(lastFrame.previewUrl);
  useRevokedObjectUrl(mask.previewUrl);

  const [paramsOpen, setParamsOpen] = useState(false);
  const [size, setSize] = useState("");
  const [customSizeMode, setCustomSizeMode] = useState(false);
  const [aspectRatio, setAspectRatio] = useState("");
  const [duration, setDuration] = useState("");
  const [customDurationMode, setCustomDurationMode] = useState(false);
  const [steps, setSteps] = useState("");
  const [guidance, setGuidance] = useState("");
  const [seed, setSeed] = useState("");
  const [background, setBackground] = useState<"auto" | "transparent" | "opaque">("auto");
  const [maskBackground, setMaskBackground] = useState<"transparent" | "auto">("transparent");
  const [outputFormat, setOutputFormat] = useState<"png" | "webp" | "jpeg">("png");
  const [upscaleScale, setUpscaleScale] = useState("");
  const [outscale, setOutscale] = useState("");
  const [creativity, setCreativity] = useState("");
  const [shapeFormat, setShapeFormat] = useState<MediaShapeFormat>("glb");
  const [octreeResolution, setOctreeResolution] = useState("");
  const [volumeDecoding, setVolumeDecoding] = useState<MediaVolumeDecoding>("hierarchical");
  const [removeBackground, setRemoveBackground] = useState(false);
  const [rebalance, setRebalance] = useState("");
  const [decoder, setDecoder] = useState<"default" | "vae" | "diffusion">("default");
  const [sampler, setSampler] = useState("");
  const [latentUpscale, setLatentUpscale] = useState("");
  const [upscaleRefineSteps, setUpscaleRefineSteps] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | MediaKind>("all");
  const [search, setSearch] = useState("");

  const promptRef = useRef<HTMLTextAreaElement>(null);
  const voiceInstructionsRef = useRef<HTMLTextAreaElement>(null);

  // Fetch initial gallery list when mounted and on reconnect.
  useEffect(() => {
    const requestList = () => {
      if (connection.status === "open") {
        connection.send({ type: "media.list", requestId: randomId(), limit: 100 });
      }
    };
    requestList();
    return connection.onStatus((status) => {
      if (status === "open") {
        requestList();
        setVoicesRetryTick((n) => n + 1);
      }
    });
  }, []);

  // Apply one-shot handoff intents (from Canvas items, slash commands, palette).
  useEffect(() => {
    if (!intent || metStudioIntents.has(intent)) return;
    metStudioIntents.add(intent);
    if (intent.mode) {
      const targetMode: MediaGenerationMode = intent.mode === "t2a" ? (musicAvailable ? "music" : "speech") : intent.mode;
      switchMode(targetMode);
      setComposerError(null);
    }
    if (intent.referenceMediaId) {
      const nextMode = intent.mode ?? mode;
      setReference({ mediaId: intent.referenceMediaId, uploadId: null, previewUrl: null });
      setLastFrame(EMPTY_IMAGE_INPUT);
      setMask(EMPTY_IMAGE_INPUT);
      if (nextMode === "shape") {
        const refGen = generations.find((g) => g.id === intent.referenceMediaId);
        if (refGen?.mode === "mask" && refGen.background === "transparent") setRemoveBackground(false);
      }
      setShowRefInTextMode(nextMode === "generate" || nextMode === "t2v");
      setTimeout(() => promptRef.current?.focus(), 0);
    }
    if (intent.selectedGenerationId) {
      setSelectedId(intent.selectedGenerationId);
    }
  }, [intent, mode, musicAvailable]);

  const isUpscaleMode = mode === "upscale_image";
  const isVideoUpscaleMode = mode === "upscale_video";
  const isMaskMode = mode === "mask";
  const isShapeMode = mode === "shape";
  const isSpeechMode = mode === "speech";
  const isMusicMode = mode === "music" || mode === "t2a";
  const isFilterMode = isUpscaleMode || isVideoUpscaleMode || isMaskMode || isShapeMode;

  const activeEndpointSource = isVideoUpscaleMode ? activeVideoUpscaleEndpointSource(settings) : activeMediaEndpointSource(settings, kind);
  const sourceModelsForKind = useMemo(() => {
    if (isVideoUpscaleMode) {
      if (!activeEndpointSource || !models) return [];
      return models.models.filter((model) => model.source === activeEndpointSource && model.kinds.includes("video"));
    }
    return modelsForMediaKind(settings, models, kind);
  }, [isVideoUpscaleMode, activeEndpointSource, settings, models, kind]);
  const modelsForKind = useMemo(() => {
    if (mode === "generate") return modelsForImageGenerate(settings, models);
    if (mode === "edit") return modelsForImageEdit(settings, models);
    if (mode === "upscale_image") return modelsForImageUpscale(settings, models);
    if (mode === "mask") return modelsForImageMask(settings, models);
    if (mode === "t2v") return modelsForVideoGenerate(settings, models);
    if (mode === "i2v") return modelsForVideoI2v(settings, models);
    if (mode === "upscale_video") return modelsForVideoUpscale(settings, models);
    if (mode === "speech") return modelsForSpeech(settings, models);
    if (mode === "music" || mode === "t2a") return modelsForMusic(settings, models);
    if (mode === "shape") return modelsForShape(settings, models);
    return sourceModelsForKind;
  }, [mode, settings, models, sourceModelsForKind]);
  const editTabDisabled = !((mode === "generate" || mode === "edit") && customModelMode) && !mediaImageEditAvailable(settings, models);
  const i2vTabDisabled = !(kind === "video" && customModelMode) && !mediaImageToVideoAvailable(settings, models);

  useEffect(() => {
    if (!customModelMode && modelValue.trim() !== "" && !modelsForKind.some((model) => model.id === modelValue)) {
      setModelValue("");
    }
  }, [customModelMode, modelValue, modelsForKind]);

  useEffect(() => {
    const lostImageGen = prevImageGenAvailRef.current && !imageGenerateAvailable;
    const lostVideoGen = prevVideoGenAvailRef.current && !videoGenerateAvailable;
    const fallbackVideoMode: MediaGenerationMode = showVideoGenSubmodes ? "t2v" : "upscale_video";
    const fallbackImageOrVideo: MediaGenerationMode = showImageGenSubmodes
      ? "generate"
      : showImageUpscaleSubmode
        ? "upscale_image"
        : showImageMaskSubmode
          ? "mask"
          : fallbackVideoMode;
    if (!imageTabAvailable && kind === "image") {
      switchMode(firstAvailableMode ?? fallbackVideoMode);
    } else if (!audioAvailable && kind === "audio") {
      switchMode(firstAvailableMode ?? fallbackImageOrVideo);
    } else if (!showShapeTab && kind === "shape") {
      switchMode(firstAvailableMode ?? fallbackImageOrVideo);
    } else if (
      (mode === "generate" || mode === "edit") &&
      (!showImageGenSubmodes || (lostImageGen && !customModelMode && firstAvailableMode !== null))
    ) {
      switchMode(
        firstAvailableMode ??
          (showImageUpscaleSubmode ? "upscale_image" : showImageMaskSubmode ? "mask" : fallbackVideoMode),
      );
    } else if (mode === "edit" && editTabDisabled) {
      switchMode(
        showImageGenSubmodes
          ? "generate"
          : (firstAvailableMode ??
              (showImageUpscaleSubmode ? "upscale_image" : showImageMaskSubmode ? "mask" : fallbackVideoMode)),
      );
    } else if (mode === "upscale_image" && !showImageUpscaleSubmode) {
      switchMode(
        imageGenerateAvailable
          ? "generate"
          : imageMaskAvailable
            ? "mask"
            : (firstAvailableMode ??
                (showImageGenSubmodes ? "generate" : showImageMaskSubmode ? "mask" : fallbackVideoMode)),
      );
    } else if (mode === "mask" && !showImageMaskSubmode) {
      switchMode(
        imageGenerateAvailable
          ? "generate"
          : imageUpscaleAvailable
            ? "upscale_image"
            : (firstAvailableMode ??
                (showImageGenSubmodes ? "generate" : showImageUpscaleSubmode ? "upscale_image" : fallbackVideoMode)),
      );
    } else if (
      (mode === "t2v" || mode === "i2v") &&
      (!showVideoGenSubmodes || (lostVideoGen && !customModelMode && videoUpscaleAvailable))
    ) {
      switchMode("upscale_video");
    } else if (mode === "i2v" && i2vTabDisabled) {
      switchMode(showVideoGenSubmodes ? "t2v" : "upscale_video");
    } else if (mode === "upscale_video" && !showVideoUpscaleSubmode) {
      switchMode(videoGenerateAvailable ? "t2v" : (firstAvailableMode ?? (showVideoGenSubmodes ? "t2v" : fallbackImageOrVideo)));
    } else if (mode === "speech" && !showSpeechSubmode) {
      switchMode("music");
    } else if ((mode === "music" || mode === "t2a") && !showMusicSubmode) {
      switchMode("speech");
    }
    prevImageGenAvailRef.current = imageGenerateAvailable;
    prevVideoGenAvailRef.current = videoGenerateAvailable;
  }, [
    firstAvailableMode,
    imageTabAvailable,
    imageGenerateAvailable,
    imageUpscaleAvailable,
    imageMaskAvailable,
    showImageGenSubmodes,
    showImageUpscaleSubmode,
    showImageMaskSubmode,
    videoGenerateAvailable,
    videoUpscaleAvailable,
    showVideoGenSubmodes,
    showVideoUpscaleSubmode,
    audioAvailable,
    showSpeechSubmode,
    showMusicSubmode,
    showShapeTab,
    kind,
    mode,
    editTabDisabled,
    i2vTabDisabled,
    customModelMode,
  ]);

  const configuredDefaultModel =
    mode === "upscale_image"
      ? settings.defaultImageUpscaleModel.trim()
      : mode === "upscale_video"
        ? settings.defaultVideoUpscaleModel.trim()
        : mode === "mask"
          ? settings.defaultMaskModel.trim()
          : mode === "speech"
            ? settings.defaultSpeechModel.trim()
            : defaultMediaModel(settings, kind);
  const needsReference = mode === "edit" || mode === "i2v" || isFilterMode;
  const activeModelObj = useMemo(() => {
    const requested = modelValue.trim();
    if (requested) return sourceModelsForKind.find((model) => model.id === requested) ?? null;
    const defaultModel = configuredDefaultModel ? sourceModelsForKind.find((model) => model.id === configuredDefaultModel) : undefined;
    if (isFilterMode) {
      if (configuredDefaultModel) return modelsForKind.find((model) => model.id === configuredDefaultModel) ?? defaultModel ?? null;
      return modelsForKind[0] ?? null;
    }
    if (needsReference) {
      if (configuredDefaultModel) {
        if (!defaultModel) return null;
        if (modelsForKind.some((model) => model.id === configuredDefaultModel)) return defaultModel;
      }
      return modelsForKind[0] ?? defaultModel ?? null;
    }
    if (configuredDefaultModel) return modelsForKind.find((model) => model.id === configuredDefaultModel) ?? null;
    return modelsForKind[0] ?? null;
  }, [modelsForKind, sourceModelsForKind, modelValue, configuredDefaultModel, needsReference, isFilterMode]);

  const effectiveProvider =
    activeModelObj?.provider ??
    (activeEndpointSource === "video"
      ? settings.videoServer?.provider ?? "openai"
      : settings.server?.provider ?? "openai");
  const showSteps = effectiveProvider === "openai" && (!isSpeechMode || customModelMode || !activeModelObj);
  const showGuidance = effectiveProvider === "openai";
  const showOutputFormat = kind === "image" && effectiveProvider === "openai";
  const showSeed = effectiveProvider === "openai" || (kind === "image" && activeModelObj?.geminiMethod !== "interactions");
  const showNegativePrompt =
    kind === "video" ||
    (kind === "image" &&
      (effectiveProvider === "openai" ? activeModelObj?.capabilities.imageNegativePrompt !== false : Boolean(activeModelObj?.capabilities.imageNegativePrompt)));
  const canAddReferenceInTextMode =
    mode === "generate"
      ? activeModelObj?.capabilities.imageEdit !== false
      : mode === "t2v"
        ? activeModelObj?.capabilities.videoImageCond !== false || activeModelObj?.capabilities.videoKeyframes === true
        : false;

  const galleryImages = useMemo(
    () => generations.filter((gen) => gen.kind === "image" && gen.state === "ready"),
    [generations],
  );
  const galleryVideos = useMemo(
    () => generations.filter((gen) => gen.kind === "video" && gen.state === "ready"),
    [generations],
  );
  const galleryUpscalableVideos = useMemo(() => galleryVideos.filter(isVideoUpscalable), [galleryVideos]);
  const galleryAudio = useMemo(
    () => generations.filter((gen) => gen.kind === "audio" && gen.state === "ready"),
    [generations],
  );

  const filteredGenerations = useMemo(() => {
    const q = search.trim().toLowerCase();
    return generations.filter((gen) => {
      if (filter !== "all" && gen.kind !== filter) return false;
      if (q && !gen.prompt.toLowerCase().includes(q) && !mediaDisplayLabel(gen).toLowerCase().includes(q) && !gen.model.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [generations, filter, search]);

  const selectedGeneration = useMemo(
    () => (selectedId ? generations.find((gen) => gen.id === selectedId) : undefined) ?? generations[0] ?? null,
    [generations, selectedId],
  );

  const showReferenceZone = mode === "edit" || mode === "i2v" || isFilterMode || (showRefInTextMode && canAddReferenceInTextMode);
  const upscaleScales = activeModelObj?.capabilities.upscaleScales ?? [1, 2, 4, 8];
  const videoUpscaleScales = useMemo(
    () => videoUpscaleScalesOf(activeModelObj?.capabilities.upscaleScales),
    [activeModelObj?.capabilities.upscaleScales],
  );
  const defaultVideoUpscaleScale = activeModelObj?.capabilities.upscaleScale;
  const videoUpscaleAutoLabel =
    defaultVideoUpscaleScale !== undefined && videoUpscaleScales.includes(defaultVideoUpscaleScale)
      ? words.autoScale(defaultVideoUpscaleScale)
      : words.auto;
  const upscaleLevels = activeModelObj?.capabilities.upscaleLevels ?? 0;
  const showLastFrame = mode === "i2v" && Boolean(activeModelObj?.capabilities.videoKeyframes);
  const showMask = mode === "edit" && Boolean(activeModelObj?.capabilities.imageEditMask || activeModelObj?.capabilities.imageMask);
  const showBackground = kind === "image" && (Boolean(activeModelObj?.capabilities.imageTransparent) || effectiveProvider === "openai");
  const showDecoder = kind === "video" && effectiveProvider === "openai";
  const maxLatentUpscale = activeModelObj?.capabilities.videoLatentUpscaleMax;
  const fixedStepsRaw =
    kind === "image"
      ? activeModelObj?.capabilities.imageFixedSteps
      : kind === "video"
        ? activeModelObj?.capabilities.videoFixedSteps
        : undefined;
  const fixedSteps = fixedStepsRaw !== undefined && fixedStepsRaw > 0 ? fixedStepsRaw : null;
  const rebalanceOptions = kind === "image" ? activeModelObj?.capabilities.imageRebalance : undefined;
  const showRebalance = Boolean(rebalanceOptions && rebalanceOptions.length > 0);
  const videoSamplers = kind === "video" ? activeModelObj?.capabilities.videoSamplers : undefined;
  const showSampler = Boolean(videoSamplers && videoSamplers.length > 1);
  const showUpscaleRefineSteps =
    kind === "video" && maxLatentUpscale !== undefined && Number.isFinite(Number(latentUpscale)) && Number(latentUpscale) > 1;
  const showGuideAudio = kind === "video" && Boolean(activeModelObj?.capabilities.videoGuideAudio);
  const maxImageRefs =
    activeModelObj?.capabilities.imageMaxRefImages ?? (customModelMode && effectiveProvider === "openai" ? 16 : 1);
  const showAdditionalImageRefs = mode === "edit" && maxImageRefs > 1;
  const maxRef2vaImages = kind === "video" ? (activeModelObj?.capabilities.videoMaxRefImages ?? 0) : 0;
  const maxRef2vaVideos = kind === "video" ? (activeModelObj?.capabilities.videoMaxRefVideos ?? 0) : 0;
  const maxRef2vaAudios = kind === "video" ? (activeModelObj?.capabilities.videoMaxRefAudios ?? 0) : 0;
  const showRef2vaSection = mode === "t2v" && (maxRef2vaImages > 0 || maxRef2vaVideos > 0 || maxRef2vaAudios > 0);
  const effectiveAudioModelId = modelValue.trim() || activeModelObj?.id || "";
  const activeVideoSizePresets: readonly string[] = effectiveProvider === "gemini" ? GEMINI_VIDEO_SIZE_PRESETS : VIDEO_SIZE_PRESETS;
  const activeDurationPresets: readonly number[] =
    kind === "audio" ? SOUND_DURATION_PRESETS : effectiveProvider === "gemini" ? GEMINI_VIDEO_DURATION_PRESETS : VIDEO_DURATION_PRESETS;
  const audioMaxSeconds = kind === "audio" ? activeModelObj?.capabilities.audioMaxSeconds : undefined;
  const showSpeechInstructions = isSpeechMode && activeModelObj?.capabilities.audioInstructions !== false;
  const speechInstructionsRequired = isSpeechMode && activeModelObj?.capabilities.audioInstructionsRequired === true;
  const musicInstructionsOptional = isMusicMode && activeModelObj?.capabilities.audioInstructionsRequired === false;
  const audioHasVoiceLibrary = isSpeechMode && Boolean(activeModelObj?.capabilities.audioVoiceLibrary);
  const audioHasVoice = isSpeechMode && (Boolean(activeModelObj?.capabilities.audioVoice) || customModelMode || !activeModelObj);
  const showVoiceField = isSpeechMode && (audioHasVoiceLibrary || audioHasVoice);
  const maxAudioRefs = isSpeechMode ? (activeModelObj?.capabilities.audioMaxReferences ?? (customModelMode || !activeModelObj ? 1 : 0)) : 0;
  const showVoiceReferences = isSpeechMode && maxAudioRefs > 0;
  const cachedLibraryVoices = effectiveAudioModelId ? voicesByModel[effectiveAudioModelId] : undefined;

  const voiceServerUrl = settings.server?.url;
  useEffect(() => setVoicesByModel((known) => (Object.keys(known).length === 0 ? known : {})), [voiceServerUrl]);

  useEffect(() => {
    if (!audioHasVoiceLibrary || !effectiveAudioModelId) {
      setVoicesLoadingModel(null);
      setVoicesError(null);
      return;
    }
    if (voicesByModel[effectiveAudioModelId] !== undefined) {
      setVoicesLoadingModel(null);
      setVoicesError(null);
      return;
    }
    if (connection.status !== "open") return;
    const seq = ++voiceListSeqRef.current;
    const requestId = randomId();
    const targetModel = effectiveAudioModelId;
    setVoicesLoadingModel(targetModel);
    setVoicesError(null);
    const unsubscribe = connection.onMessage((message) => {
      if (message.type !== "media.audio.voices" || message.requestId !== requestId) return;
      unsubscribe();
      if (voiceListSeqRef.current !== seq) return;
      setVoicesLoadingModel((current) => (current === targetModel ? null : current));
      if (message.error) {
        setVoicesError(message.error);
      } else {
        setVoicesError(null);
        setVoicesByModel((prev) => ({ ...prev, [targetModel]: message.voices }));
      }
    });
    connection.send({ type: "media.audio.voices", requestId, model: targetModel });
    return () => {
      unsubscribe();
      if (voiceListSeqRef.current === seq) {
        voiceListSeqRef.current += 1;
        setVoicesLoadingModel((current) => (current === targetModel ? null : current));
      }
    };
  }, [audioHasVoiceLibrary, effectiveAudioModelId, voicesByModel, voicesRetryTick, voiceServerUrl]);

  useEffect(() => {
    if (kind !== "audio" || audioMaxSeconds === undefined) return;
    if (exceedsSeconds(duration, audioMaxSeconds)) {
      setDuration("");
      setCustomDurationMode(false);
    }
  }, [kind, audioMaxSeconds]);

  useEffect(() => {
    if (!isSpeechMode) return;
    if (!audioHasVoiceLibrary && !audioHasVoice) {
      if (voice !== "") setVoice("");
      if (customVoiceMode) setCustomVoiceMode(false);
      return;
    }
    if (audioHasVoiceLibrary && cachedLibraryVoices !== undefined && voice !== "" && !cachedLibraryVoices.includes(voice)) {
      if (!audioHasVoice) {
        setVoice("");
        setCustomVoiceMode(false);
      } else if (!customVoiceMode) {
        setCustomVoiceMode(true);
      }
    } else if (audioHasVoiceLibrary && !audioHasVoice && customVoiceMode) {
      setCustomVoiceMode(false);
    }
  }, [isSpeechMode, audioHasVoiceLibrary, audioHasVoice, cachedLibraryVoices, voice, customVoiceMode]);

  useEffect(() => {
    if (!isSpeechMode) return;
    if (maxAudioRefs <= 0) {
      setVoiceRefs((prev) => (prev.length === 0 ? prev : []));
    } else {
      setVoiceRefs((prev) => (prev.length <= maxAudioRefs ? prev : prev.slice(0, maxAudioRefs)));
    }
  }, [isSpeechMode, maxAudioRefs]);

  const visibleRefUploading =
    (showReferenceZone && uploadingRef) ||
    (showLastFrame && uploadingLastFrame) ||
    (showMask && uploadingMask) ||
    (showGuideAudio && uploadingGuideAudio) ||
    (showAdditionalImageRefs && additionalRefs.some((item) => item.uploading)) ||
    (showVoiceReferences && voiceRefs.some((item) => item.uploading)) ||
    (showRef2vaSection &&
      ref2vaOpen &&
      (ref2vaImages.some((item) => item.uploading) ||
        ref2vaVideos.some((item) => item.uploading) ||
        ref2vaAudios.some((item) => item.uploading)));

  useEffect(() => {
    if (rebalance !== "" && !isValidRebalanceSelection(rebalance, rebalanceOptions)) {
      setRebalance("");
    }
  }, [rebalance, rebalanceOptions]);

  useEffect(() => {
    if (sampler !== "" && !isValidSamplerSelection(sampler, videoSamplers)) {
      setSampler("");
    }
  }, [sampler, videoSamplers]);

  useEffect(() => {
    if (isUpscaleMode && upscaleScale !== "" && !isValidUpscaleScaleSelection(upscaleScale, activeModelObj?.capabilities.upscaleScales)) {
      setUpscaleScale("");
    }
    if (isVideoUpscaleMode && upscaleScale !== "" && !videoUpscaleScales.includes(Number(upscaleScale))) {
      setUpscaleScale("");
    }
  }, [isUpscaleMode, isVideoUpscaleMode, upscaleScale, activeModelObj, videoUpscaleScales]);

  const shapeFormats = useMemo(
    () =>
      activeModelObj?.capabilities.shapeFormats?.filter((fmt): fmt is MediaShapeFormat =>
        fmt === "glb" || fmt === "obj" || fmt === "ply" || fmt === "stl",
      ),
    [activeModelObj?.capabilities.shapeFormats],
  );
  const shapeResolutionBounds = activeModelObj?.capabilities.shapeResolutions;
  const shapeMaxSteps = activeModelObj?.capabilities.shapeMaxSteps;

  useEffect(() => {
    if (!isShapeMode) return;
    setShapeFormat((chosen) => (shapeFormats && shapeFormats.length > 0 && !shapeFormats.includes(chosen) ? shapeFormats[0]! : chosen));
    setOctreeResolution((typed) => (fitsShapeResolution(typed, shapeResolutionBounds) ? typed : ""));
    setSteps((typed) => (fitsShapeSteps(typed, shapeMaxSteps) ? typed : ""));
  }, [isShapeMode, shapeFormats, shapeResolutionBounds, shapeMaxSteps]);

  useEffect(() => {
    if (isUpscaleMode && creativity !== "" && !isValidCreativitySelection(creativity, activeModelObj?.capabilities.upscaleLevels)) {
      setCreativity("");
    }
  }, [isUpscaleMode, creativity, activeModelObj]);

  const trackBlobUrl = (url: string | null) => {
    if (url && url.startsWith("blob:")) blobUrlsRef.current.add(url);
  };
  const releaseBlobUrl = (url: string | null) => {
    if (url && url.startsWith("blob:") && blobUrlsRef.current.delete(url)) {
      URL.revokeObjectURL(url);
    }
  };

  const clearMultiRefList = (setter: (updater: (prev: MultiRefItem[]) => MultiRefItem[]) => void) => {
    setter((prev) => {
      for (const item of prev) releaseBlobUrl(item.previewUrl);
      return [];
    });
  };

  const keepFirstRefs = (setter: (updater: (prev: MultiRefItem[]) => MultiRefItem[]) => void, most: number) => {
    setter((prev) => {
      if (prev.length <= most) return prev;
      for (const item of prev.slice(most)) releaseBlobUrl(item.previewUrl);
      return prev.slice(0, most);
    });
  };

  useEffect(() => {
    if (!activeModelObj || customModelMode) return;
    if (kind === "image") keepFirstRefs(setAdditionalRefs, Math.max(0, maxImageRefs - 1));
    if (kind === "video") {
      keepFirstRefs(setRef2vaImages, maxRef2vaImages);
      keepFirstRefs(setRef2vaVideos, maxRef2vaVideos);
      keepFirstRefs(setRef2vaAudios, maxRef2vaAudios);
    }
  }, [activeModelObj, customModelMode, kind, maxImageRefs, maxRef2vaImages, maxRef2vaVideos, maxRef2vaAudios]);

  const showsVideoMenus = mode === "t2v" || mode === "i2v";
  useEffect(() => {
    if (!showsVideoMenus) return;
    if (!customSizeMode && size !== "" && !activeVideoSizePresets.includes(size)) setSize("");
    if (!customDurationMode && duration !== "" && duration !== "auto" && !activeDurationPresets.includes(Number(duration))) setDuration("");
  }, [showsVideoMenus, effectiveProvider, size, customSizeMode, duration, customDurationMode]);

  const addMultiRefUpload = (
    file: File,
    refKind: MediaKind,
    setter: (updater: (prev: MultiRefItem[]) => MultiRefItem[]) => void,
  ) => {
    const id = randomId();
    const previewUrl = refKind === "image" ? URL.createObjectURL(file) : null;
    trackBlobUrl(previewUrl);
    setter((prev) => [...prev, { id, mediaId: null, uploadId: null, previewUrl, label: file.name, uploading: true }]);
    void uploadReferenceFile(file, refKind)
      .then((uploadId) => {
        if (!mountedRef.current) {
          releaseBlobUrl(previewUrl);
          return;
        }
        setter((prev) => {
          if (!prev.some((item) => item.id === id)) {
            releaseBlobUrl(previewUrl);
            return prev;
          }
          return prev.map((item) => (item.id === id ? { ...item, uploadId, uploading: false } : item));
        });
      })
      .catch((error) => {
        if (!mountedRef.current) {
          releaseBlobUrl(previewUrl);
          return;
        }
        releaseBlobUrl(previewUrl);
        setter((prev) => prev.filter((item) => item.id !== id));
        setComposerError(error instanceof Error ? error.message : String(error));
      });
  };

  const removeMultiRef = (
    id: string,
    setter: (updater: (prev: MultiRefItem[]) => MultiRefItem[]) => void,
  ) => {
    setter((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) releaseBlobUrl(target.previewUrl);
      return prev.filter((item) => item.id !== id);
    });
  };

  const refreshModels = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setComposerError(null);
    try {
      const snapshot = await connection.sendAndAwait<MediaModelsSnapshot>(
        (requestId) => ({ type: "media.models.discover", requestId }),
        (message, requestId) => {
          if (message.type === "media.models" && message.requestId === requestId) return message.models;
          if (message.type === "error" && message.requestId === requestId && message.problem) {
            throw new Error(problemText(message.problem, t.problems));
          }
          return undefined;
        },
      );
      if (snapshot.error) setComposerError(snapshot.error);
      setVoicesByModel({});
    } catch (error) {
      setComposerError(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshing(false);
    }
  };

  const switchMode = (next: MediaGenerationMode) => {
    if (next === mode) return;
    if (next === "generate" || next === "t2v") setShowRefInTextMode(false);
    const prevKind = mediaKindOfMode(mode);
    const nextKind = mediaKindOfMode(next);
    lastSubModeRef.current[nextKind] = next;
    setMode(next);
    setComposerError(null);
    if (next !== "edit") {
      clearMultiRefList(setAdditionalRefs);
    }
    if (next !== "t2v") {
      clearMultiRefList(setRef2vaImages);
      clearMultiRefList(setRef2vaVideos);
      clearMultiRefList(setRef2vaAudios);
      setRef2vaOpen(false);
    }
    if (nextKind !== "video") {
      setGuideAudio(EMPTY_IMAGE_INPUT);
      setUploadingGuideAudio(false);
      setGuideFrame("");
    }
    if (prevKind === "audio" && nextKind === "audio") {
      setPrompt("");
      setLyrics("");
      setDuration("");
      setCustomDurationMode(false);
      setSteps("");
      setGuidance("");
      setVoice("");
      setCustomVoiceMode(false);
      setLanguage("");
      setSplitGranularity("");
      setVoiceRefs([]);
    }
    if (modelPoolOfMode(mode) !== modelPoolOfMode(next)) {
      setModelValue("");
      setCustomModelMode(false);
      setVoice("");
      setCustomVoiceMode(false);
      setLanguage("");
      setSplitGranularity("");
      setVoiceRefs([]);
      setVoicesError(null);
    }
    if (next !== "speech") {
      setVoiceRefs([]);
    }
    if ((mode === "upscale_video") !== (next === "upscale_video")) {
      setReference(EMPTY_IMAGE_INPUT);
      setUploadingRef(false);
    }
    const crossFilter = isFilterMode || next === "upscale_image" || next === "upscale_video" || next === "mask" || next === "shape";
    const crossShape = mode === "shape" || next === "shape";
    if (prevKind !== nextKind || crossFilter) {
      setSize("");
      setCustomSizeMode(false);
    }
    if (crossFilter) {
      setUpscaleScale("");
      setOutscale("");
      setCreativity("");
      setSeed("");
      setOctreeResolution("");
    }
    if (prevKind !== nextKind || crossShape) {
      setSteps("");
      setGuidance("");
    }
    if (prevKind !== nextKind) {
      setAspectRatio("");
      setBackground("auto");
      setRebalance("");
      setDuration("");
      setCustomDurationMode(false);
      setSampler("");
      setUpscaleRefineSteps("");
      setRemoveBackground(false);
    }
    if (next === "mask" && maskBackground === "transparent" && outputFormat === "jpeg") {
      setOutputFormat("png");
    }
  };

  const switchModality = (nextKind: MediaKind) => {
    if (nextKind === kind) return;
    let target = lastSubModeRef.current[nextKind];
    if (nextKind === "image") {
      if (imageGenerateAvailable || imageUpscaleAvailable || imageMaskAvailable) {
        if (
          (target === "generate" && !imageGenerateAvailable) ||
          (target === "edit" && (!imageGenerateAvailable || editTabDisabled)) ||
          (target === "upscale_image" && !imageUpscaleAvailable) ||
          (target === "mask" && !imageMaskAvailable)
        ) {
          target = imageGenerateAvailable ? "generate" : imageUpscaleAvailable ? "upscale_image" : "mask";
        }
      } else if (target === "generate" && !showImageGenSubmodes) {
        target = showImageUpscaleSubmode ? "upscale_image" : showImageMaskSubmode ? "mask" : "generate";
      } else if (target === "edit" && (!showImageGenSubmodes || editTabDisabled)) {
        target = showImageGenSubmodes ? "generate" : showImageUpscaleSubmode ? "upscale_image" : "mask";
      } else if (target === "upscale_image" && !showImageUpscaleSubmode) {
        target = showImageGenSubmodes ? "generate" : "mask";
      } else if (target === "mask" && !showImageMaskSubmode) {
        target = showImageGenSubmodes ? "generate" : "upscale_image";
      }
    }
    if (nextKind === "video") {
      if (videoGenerateAvailable || videoUpscaleAvailable) {
        if (
          (target === "t2v" && !videoGenerateAvailable) ||
          (target === "i2v" && (!videoGenerateAvailable || i2vTabDisabled)) ||
          (target === "upscale_video" && !videoUpscaleAvailable)
        ) {
          target = videoGenerateAvailable ? "t2v" : "upscale_video";
        }
      } else if (target === "upscale_video" && !showVideoUpscaleSubmode) {
        target = "t2v";
      } else if (target === "t2v" && !showVideoGenSubmodes) {
        target = "upscale_video";
      } else if (target === "i2v" && (!showVideoGenSubmodes || i2vTabDisabled)) {
        target = showVideoGenSubmodes ? "t2v" : "upscale_video";
      }
    }
    if (nextKind === "audio") {
      if (target === "speech" && !speechAvailable && musicAvailable) {
        target = "music";
      } else if ((target === "music" || target === "t2a") && !musicAvailable && speechAvailable) {
        target = "speech";
      } else if (target !== "speech" && target !== "music") {
        target = speechAvailable && !musicAvailable ? "speech" : "music";
      }
    }
    switchMode(target);
  };

  const generate = () => {
    if (submitting || visibleRefUploading) return;
    if (isFilterMode) {
      if (isVideoUpscaleMode) {
        if (!reference.mediaId && !reference.uploadId) {
          setComposerError(words.needsVideo);
          return;
        }
        const input: MediaGenerateInput = {
          kind: "video",
          mode: "upscale_video",
          prompt: "",
          caller: "studio",
          resume: false,
          ...(workspaceId ? { workspaceId } : {}),
          ...(conversationId ? { conversationId } : {}),
        };
        if (modelValue.trim()) input.model = modelValue.trim();
        if (reference.mediaId) input.referenceVideoMediaId = reference.mediaId;
        else if (reference.uploadId) input.referenceVideoUploadId = reference.uploadId;
        if (upscaleScale !== "" && videoUpscaleScales.includes(Number(upscaleScale))) {
          input.scale = Number(upscaleScale);
        }
        if (size.trim()) input.size = size.trim();
        if (seed.trim() !== "") {
          const n = Number(seed);
          if (Number.isInteger(n)) input.seed = n;
        }
        setSubmitting(true);
        setComposerError(null);
        const requestId = randomId();
        const finish = (unsubscribe: () => void) => {
          unsubscribe();
          clearTimeout(timer);
          setSubmitting(false);
        };
        const unsubscribe = connection.onMessage((message) => {
          if (message.type === "media.update" && message.requestId === requestId) {
            finish(unsubscribe);
            setSelectedId(message.generation.id);
            return;
          }
          if (message.type === "error" && message.requestId === requestId) {
            finish(unsubscribe);
            setComposerError(hostErrorText(message));
          }
        });
        const timer = setTimeout(() => {
          finish(unsubscribe);
          setComposerError(words.startTimeout);
        }, 30_000);
        connection.send({ type: "media.generate", requestId, input });
        return;
      }
      if (!reference.mediaId && !reference.uploadId) {
        setComposerError(words.needsReference);
        return;
      }
      if (isShapeMode) {
        const effectiveShapeFormat: MediaShapeFormat =
          shapeFormats && shapeFormats.length > 0 && !shapeFormats.includes(shapeFormat)
            ? shapeFormats[0]!
            : shapeFormat;
        const input: MediaGenerateInput = {
          kind: "shape",
          mode: "shape",
          prompt: "",
          shapeFormat: effectiveShapeFormat,
          volumeDecoding,
          ...(imageMaskAvailable && removeBackground && { removeBackground: true }),
          caller: "studio",
          resume: false,
          ...(workspaceId ? { workspaceId } : {}),
          ...(conversationId ? { conversationId } : {}),
        };
        if (modelValue.trim()) input.model = modelValue.trim();
        if (reference.mediaId) input.referenceMediaId = reference.mediaId;
        else if (reference.uploadId) input.referenceUploadId = reference.uploadId;
        if (octreeResolution.trim() !== "") {
          const n = Number(octreeResolution);
          const inBounds =
            Number.isInteger(n) &&
            n >= 2 &&
            (shapeResolutionBounds === undefined || (n >= shapeResolutionBounds[0] && n <= shapeResolutionBounds[1]));
          if (inBounds) input.octreeResolution = n;
        }
        if (steps.trim() !== "") {
          const n = Number(steps);
          const inBounds = Number.isInteger(n) && n >= 2 && (shapeMaxSteps === undefined || n <= shapeMaxSteps);
          if (inBounds) input.steps = n;
        }
        if (guidance.trim() !== "") {
          const n = Number(guidance);
          if (Number.isFinite(n) && n >= 0) input.guidanceScale = n;
        }
        if (seed.trim() !== "") {
          const n = Number(seed);
          if (Number.isInteger(n)) input.seed = n;
        }

        setSubmitting(true);
        setComposerError(null);
        const requestId = randomId();
        const finish = (unsubscribe: () => void) => {
          unsubscribe();
          clearTimeout(timer);
          setSubmitting(false);
        };
        const unsubscribe = connection.onMessage((message) => {
          if (message.type === "media.update" && message.requestId === requestId) {
            finish(unsubscribe);
            setSelectedId(message.generation.id);
            return;
          }
          if (message.type === "error" && message.requestId === requestId) {
            finish(unsubscribe);
            setComposerError(hostErrorText(message));
          }
        });
        const timer = setTimeout(() => {
          finish(unsubscribe);
          setComposerError(words.startTimeout);
        }, 30_000);
        connection.send({ type: "media.generate", requestId, input });
        return;
      }
      const input: MediaGenerateInput = {
        kind: "image",
        mode,
        prompt: "",
        caller: "studio",
        resume: false,
        ...(workspaceId ? { workspaceId } : {}),
        ...(conversationId ? { conversationId } : {}),
      };
      if (modelValue.trim()) input.model = modelValue.trim();
      if (reference.mediaId) input.referenceMediaId = reference.mediaId;
      else if (reference.uploadId) input.referenceUploadId = reference.uploadId;
      if (isUpscaleMode) {
        if (isValidUpscaleScaleSelection(upscaleScale, activeModelObj?.capabilities.upscaleScales)) {
          input.scale = Number(upscaleScale);
        }
        if (outscale.trim() !== "") {
          const parsedOutscale = Number(outscale);
          if (Number.isFinite(parsedOutscale) && parsedOutscale > 0) input.outscale = parsedOutscale;
        } else if (size.trim()) {
          input.size = size.trim();
        }
        if (isValidCreativitySelection(creativity, activeModelObj?.capabilities.upscaleLevels)) {
          input.creativity = Number(creativity);
        }
        if (outputFormat !== "png") input.outputFormat = outputFormat;
      } else {
        input.background = maskBackground;
        const effectiveFormat = maskBackground === "transparent" && outputFormat === "jpeg" ? "png" : outputFormat;
        if (effectiveFormat !== "png") input.outputFormat = effectiveFormat;
      }

      setSubmitting(true);
      setComposerError(null);
      const requestId = randomId();
      const finish = (unsubscribe: () => void) => {
        unsubscribe();
        clearTimeout(timer);
        setSubmitting(false);
      };
      const unsubscribe = connection.onMessage((message) => {
        if (message.type === "media.update" && message.requestId === requestId) {
          finish(unsubscribe);
          setSelectedId(message.generation.id);
          return;
        }
        if (message.type === "error" && message.requestId === requestId) {
          finish(unsubscribe);
          setComposerError(hostErrorText(message));
        }
      });
      const timer = setTimeout(() => {
        finish(unsubscribe);
        setComposerError(words.startTimeout);
      }, 30_000);
      connection.send({ type: "media.generate", requestId, input });
      return;
    }

    const trimmedPrompt = showSpeechInstructions || !isSpeechMode ? prompt.trim() : "";
    if (!isSpeechMode && !musicInstructionsOptional && !trimmedPrompt) {
      setComposerError(words.needsPrompt);
      promptRef.current?.focus();
      return;
    }
    if (isSpeechMode && speechInstructionsRequired && !trimmedPrompt) {
      setComposerError(words.needsVoiceInstructions);
      voiceInstructionsRef.current?.focus();
      return;
    }
    if ((mode === "edit" || mode === "i2v") && !reference.mediaId && !reference.uploadId) {
      setComposerError(words.needsReference);
      return;
    }
    if (isSpeechMode && !lyrics.trim()) {
      setComposerError(words.needsSpeechText);
      return;
    }
    if (isMusicMode && !lyrics.trim()) {
      setComposerError(words.needsLyrics);
      return;
    }
    let validatedVoiceRefs: MediaVoiceReferenceInput[] | undefined;
    if (showVoiceReferences && voiceRefs.length > 0) {
      const prepared: MediaVoiceReferenceInput[] = [];
      for (const ref of voiceRefs) {
        if (!ref.mediaId && !ref.uploadId) {
          setComposerError(words.needsVoiceReferenceAudio);
          return;
        }
        const transcript = ref.text.trim();
        if (!transcript) {
          setComposerError(words.needsVoiceReferenceTranscript);
          return;
        }
        prepared.push({
          ...(ref.mediaId ? { mediaId: ref.mediaId } : { uploadId: ref.uploadId! }),
          text: transcript,
        });
      }
      validatedVoiceRefs = prepared;
    }

    const activeRef2vaImages = showRef2vaSection && ref2vaOpen ? ref2vaImages : [];
    const activeRef2vaVideos = showRef2vaSection && ref2vaOpen ? ref2vaVideos : [];
    const activeRef2vaAudios = showRef2vaSection && ref2vaOpen ? ref2vaAudios : [];
    const hasRef2vaItems =
      activeRef2vaImages.length > 0 || activeRef2vaVideos.length > 0 || activeRef2vaAudios.length > 0;
    const hasVideoKeyframe =
      kind === "video" &&
      ((showReferenceZone && Boolean(reference.mediaId || reference.uploadId)) ||
        (showLastFrame && Boolean(lastFrame.mediaId || lastFrame.uploadId)));
    if (hasRef2vaItems && hasVideoKeyframe) {
      setComposerError(words.ref2vaConflict);
      return;
    }

    const input: MediaGenerateInput = {
      kind,
      mode,
      prompt: trimmedPrompt,
      caller: "studio",
      resume: false,
      ...(workspaceId ? { workspaceId } : {}),
      ...(conversationId ? { conversationId } : {}),
    };

    if (modelValue.trim()) input.model = modelValue.trim();
    if (kind === "image") {
      if (effectiveProvider === "gemini") {
        if (aspectRatio) input.aspectRatio = aspectRatio;
        if (size.trim()) input.size = size.trim();
      } else {
        if (size.trim()) input.size = size.trim();
      }
      if (showBackground && background !== "auto") input.background = background;
      if (showOutputFormat && outputFormat !== "png") input.outputFormat = outputFormat;
      if (showRebalance && isValidRebalanceSelection(rebalance, rebalanceOptions)) {
        const parsedRebalance = parseRebalanceSelectValue(rebalance);
        if (parsedRebalance !== undefined) input.rebalance = parsedRebalance;
      }
    } else if (kind === "audio") {
      input.lyrics = lyrics.trim();
      if (isSpeechMode) {
        if (showVoiceField && voice.trim()) input.voice = voice.trim();
        if (language.trim()) input.language = language.trim();
        if (splitGranularity) input.splitGranularity = splitGranularity;
        if (validatedVoiceRefs && validatedVoiceRefs.length > 0) input.voiceReferences = validatedVoiceRefs;
      }
      const secs = Number(duration);
      if (duration.trim() !== "" && Number.isFinite(secs) && secs > 0) input.seconds = secs;
    } else {
      if (size.trim()) {
        if (/^\d+:\d+$/.test(size.trim())) input.aspectRatio = size.trim();
        else input.size = size.trim();
      }
      if (duration === "auto") input.seconds = "auto";
      else if (duration.trim() !== "") {
        const secs = Number(duration);
        if (Number.isFinite(secs) && secs > 0) input.seconds = secs;
      }
      if (showDecoder && decoder !== "default") input.decoder = decoder;
      if (showSampler && isValidSamplerSelection(sampler, videoSamplers)) input.sampler = sampler.trim();
      if (maxLatentUpscale && latentUpscale.trim() !== "") {
        const factor = Number(latentUpscale);
        if (Number.isFinite(factor) && factor > 0) {
          input.latentUpscale = factor;
          if (factor > 1 && upscaleRefineSteps.trim() !== "") {
            const refine = Number(upscaleRefineSteps);
            if (Number.isInteger(refine) && refine >= 1) input.upscaleRefineSteps = refine;
          }
        }
      }
      if (showGuideAudio && (guideAudio.mediaId || guideAudio.uploadId)) {
        if (guideAudio.mediaId) input.guideAudioMediaId = guideAudio.mediaId;
        else if (guideAudio.uploadId) input.guideAudioUploadId = guideAudio.uploadId;
        if (guideFrame.trim() !== "") {
          const frame = Number(guideFrame);
          if (Number.isInteger(frame)) input.guideFrame = frame;
        }
      }
    }

    if (showSteps && fixedSteps === null && steps.trim() !== "") {
      const n = Number(steps);
      if (Number.isInteger(n) && n > 0) input.steps = n;
    }
    if (showGuidance && guidance.trim() !== "") {
      const n = Number(guidance);
      const valid = kind === "audio" ? Number.isFinite(n) && n >= 1 && n <= 30 : Number.isFinite(n) && n >= 0;
      if (valid) input.guidanceScale = n;
    }
    if (showSeed && seed.trim() !== "") {
      const n = Number(seed);
      if (Number.isInteger(n)) input.seed = n;
    }
    if (showNegativePrompt && negativePrompt.trim()) input.negativePrompt = negativePrompt.trim();

    if (showAdditionalImageRefs && additionalRefs.length > 0) {
      const orderedImages: MediaReferenceItem[] = [];
      const primaryRef = showReferenceZone ? toReferenceItem(reference) : null;
      if (primaryRef) orderedImages.push(primaryRef);
      for (const item of additionalRefs) {
        const ref = toReferenceItem(item);
        if (ref) orderedImages.push(ref);
      }
      if (orderedImages.length > 0) input.orderedReferenceImages = orderedImages;
    } else if (showReferenceZone) {
      if (reference.mediaId) input.referenceMediaId = reference.mediaId;
      else if (reference.uploadId) input.referenceUploadId = reference.uploadId;
    }
    if (hasRef2vaItems) {
      const toOrdered = (list: MultiRefItem[]) => list.map(toReferenceItem).filter((item): item is MediaReferenceItem => item !== null);
      const orderedImages = toOrdered(activeRef2vaImages);
      const orderedVideos = toOrdered(activeRef2vaVideos);
      const orderedAudios = toOrdered(activeRef2vaAudios);
      if (orderedImages.length > 0) input.orderedReferenceImages = orderedImages;
      if (orderedVideos.length > 0) input.orderedReferenceVideos = orderedVideos;
      if (orderedAudios.length > 0) input.orderedReferenceAudios = orderedAudios;
    }

    if (showLastFrame) {
      if (lastFrame.mediaId) input.lastFrameMediaId = lastFrame.mediaId;
      else if (lastFrame.uploadId) input.lastFrameUploadId = lastFrame.uploadId;
    }
    if (showMask) {
      if (mask.mediaId) input.maskMediaId = mask.mediaId;
      else if (mask.uploadId) input.maskUploadId = mask.uploadId;
    }

    setSubmitting(true);
    setComposerError(null);
    const requestId = randomId();

    const finish = (unsubscribe: () => void) => {
      unsubscribe();
      clearTimeout(timer);
      setSubmitting(false);
    };

    const unsubscribe = connection.onMessage((message) => {
      if (message.type === "media.update" && message.requestId === requestId) {
        finish(unsubscribe);
        setSelectedId(message.generation.id);
        return;
      }
      if (message.type === "error" && message.requestId === requestId) {
        finish(unsubscribe);
        setComposerError(hostErrorText(message));
      }
    });

    const timer = setTimeout(() => {
      finish(unsubscribe);
      setComposerError(words.startTimeout);
    }, 30_000);

    connection.send({ type: "media.generate", requestId, input });
  };

  const handlePromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    generate();
  };

  const handleReuse = (gen: MediaGeneration) => {
    const legacyAudioModel =
      gen.mode === "t2a"
        ? modelsForMediaKind(settings, models, "audio").find((model) => model.id === gen.model)
        : undefined;
    const fallbackReuseVideoMode: MediaGenerationMode = showVideoGenSubmodes ? "t2v" : "upscale_video";
    const nextMode: MediaGenerationMode =
      (gen.mode === "generate" || gen.mode === "edit") && !imageGenerateAvailable
        ? videoGenerateAvailable
          ? "t2v"
          : (firstAvailableMode ?? "t2v")
        : gen.mode === "upscale_image" && !showImageUpscaleSubmode
          ? (firstAvailableMode ?? fallbackReuseVideoMode)
          : gen.mode === "mask" && !showImageMaskSubmode
            ? (firstAvailableMode ?? fallbackReuseVideoMode)
            : gen.mode === "upscale_video" && !showVideoUpscaleSubmode
              ? videoGenerateAvailable
                ? "t2v"
                : (firstAvailableMode ?? fallbackReuseVideoMode)
              : gen.mode === "shape" && !showShapeTab
                ? (firstAvailableMode ?? fallbackReuseVideoMode)
                : gen.mode === "t2a"
                  ? legacyAudioModel?.capabilities.audioKind === "speech"
                    ? "speech"
                    : legacyAudioModel?.capabilities.audioKind === "music"
                      ? "music"
                      : speechAvailable && !musicAvailable
                        ? "speech"
                        : "music"
                  : gen.mode;
    const sameKind = mediaKindOfMode(nextMode) === gen.kind;
    setMode(nextMode);
    lastSubModeRef.current[mediaKindOfMode(nextMode)] = nextMode;
    setPrompt(gen.prompt);
    setLyrics(gen.lyrics ?? "");
    setLanguage(nextMode === "speech" ? (gen.language ?? "") : "");
    setSplitGranularity(nextMode === "speech" ? (gen.splitGranularity ?? "") : "");
    setVoiceRefs([]);
    setNegativePrompt(gen.negativePrompt ?? "");
    setLastFrame(EMPTY_IMAGE_INPUT);
    setMask(EMPTY_IMAGE_INPUT);
    clearMultiRefList(setAdditionalRefs);
    clearMultiRefList(setRef2vaImages);
    clearMultiRefList(setRef2vaVideos);
    clearMultiRefList(setRef2vaAudios);
    setRef2vaOpen(false);
    setGuideAudio(EMPTY_IMAGE_INPUT);
    setUploadingGuideAudio(false);
    setGuideFrame("");
    let targetModelObj: DiscoveredMediaModel | null = null;
    let isCustomTargetModel = false;
    if (sameKind) {
      const reuseSource = nextMode === "upscale_video" ? activeVideoUpscaleEndpointSource(settings) : activeMediaEndpointSource(settings, gen.kind);
      const discovered =
        nextMode === "upscale_video"
          ? reuseSource && models
            ? models.models.find((model) => model.source === reuseSource && model.kinds.includes("video") && model.id === gen.model)
            : undefined
          : modelsForMediaKind(settings, models, gen.kind).find((model) => model.id === gen.model);
      const capable =
        discovered !== undefined &&
        (nextMode === "edit"
          ? discovered.capabilities.imageEdit !== false
          : nextMode === "upscale_image"
            ? discovered.capabilities.imageUpscale === true
            : nextMode === "upscale_video"
              ? discovered.capabilities.videoUpscale === true
              : nextMode === "mask"
                ? discovered.capabilities.imageMask === true
                : nextMode === "i2v"
                  ? discovered.capabilities.videoImageCond !== false || discovered.capabilities.videoKeyframes === true
                  : nextMode === "speech"
                    ? discovered.capabilities.audioKind !== "music"
                    : nextMode === "music"
                      ? discovered.capabilities.audioKind !== "speech"
                      : true);
      const activeProvider = reuseSource === "video" ? settings.videoServer?.provider : reuseSource === "shared" ? settings.server?.provider : null;
      if (discovered !== undefined) {
        setModelValue(capable ? gen.model : "");
        setCustomModelMode(false);
        targetModelObj = capable ? discovered : null;
      } else if (gen.model !== "" && activeProvider === gen.provider) {
        setModelValue(gen.model);
        setCustomModelMode(true);
        isCustomTargetModel = true;
      } else {
        setModelValue("");
        setCustomModelMode(false);
      }
    } else {
      setModelValue("");
      setCustomModelMode(false);
      setAspectRatio("");
      setSize("");
      setCustomSizeMode(false);
      setBackground("auto");
      setRebalance("");
      setSampler("");
    }
    const targetVoiceLibrary = Boolean(targetModelObj?.capabilities.audioVoiceLibrary);
    const targetAllowsCustomVoice = Boolean(targetModelObj?.capabilities.audioVoice) || isCustomTargetModel;
    const knownLibraryVoices = targetVoiceLibrary && targetModelObj ? voicesByModel[targetModelObj.id] : undefined;
    const voiceInLibrary = Boolean(gen.voice && knownLibraryVoices?.includes(gen.voice));
    setVoice(nextMode === "speech" ? (gen.voice ?? "") : "");
    setCustomVoiceMode(
      Boolean(
        nextMode === "speech" &&
          gen.voice &&
          targetAllowsCustomVoice &&
          targetVoiceLibrary &&
          knownLibraryVoices !== undefined &&
          !voiceInLibrary,
      ),
    );
    let reusedSteps = gen.steps !== null ? String(gen.steps) : "";
    if (sameKind && nextMode === "upscale_image") {
      const nextScale = gen.scale !== undefined ? String(gen.scale) : "";
      const nextCreativity = gen.creativity !== undefined ? String(gen.creativity) : "";
      setUpscaleScale(isValidUpscaleScaleSelection(nextScale, targetModelObj?.capabilities.upscaleScales) ? nextScale : "");
      setOutscale(gen.outscale !== undefined ? String(gen.outscale) : "");
      setCreativity(isValidCreativitySelection(nextCreativity, targetModelObj?.capabilities.upscaleLevels) ? nextCreativity : "");
      setSize(gen.outscale === undefined ? (gen.size ?? "") : "");
      setCustomSizeMode(false);
    } else if (sameKind && nextMode === "upscale_video") {
      const allowedScales = videoUpscaleScalesOf(targetModelObj?.capabilities.upscaleScales);
      const nextScale = gen.scale !== undefined && allowedScales.includes(gen.scale) ? String(gen.scale) : "";
      setUpscaleScale(nextScale);
      setOutscale("");
      setCreativity("");
      setSize(gen.size ?? "");
      setCustomSizeMode(false);
    } else if (sameKind && nextMode === "mask") {
      const nextMaskBg = gen.background === "auto" ? "auto" : "transparent";
      setMaskBackground(nextMaskBg);
      if (nextMaskBg === "transparent" && outputFormat === "jpeg") setOutputFormat("png");
    } else if (sameKind && nextMode === "shape") {
      const allowedFormats = targetModelObj?.capabilities.shapeFormats?.filter((fmt): fmt is MediaShapeFormat =>
        fmt === "glb" || fmt === "obj" || fmt === "ply" || fmt === "stl",
      );
      const requestedFormat = gen.shapeFormat ?? "glb";
      setShapeFormat(
        allowedFormats && allowedFormats.length > 0 && !allowedFormats.includes(requestedFormat)
          ? allowedFormats[0]!
          : requestedFormat,
      );
      const targetResBounds = targetModelObj?.capabilities.shapeResolutions;
      const validRes =
        gen.octreeResolution !== undefined &&
        Number.isInteger(gen.octreeResolution) &&
        gen.octreeResolution >= 2 &&
        (targetResBounds === undefined ||
          (gen.octreeResolution >= targetResBounds[0] && gen.octreeResolution <= targetResBounds[1]));
      setOctreeResolution(validRes ? String(gen.octreeResolution) : "");
      const targetMaxSteps = targetModelObj?.capabilities.shapeMaxSteps;
      const validSteps =
        gen.steps !== null &&
        Number.isInteger(gen.steps) &&
        gen.steps >= 2 &&
        (targetMaxSteps === undefined || gen.steps <= targetMaxSteps);
      reusedSteps = validSteps ? String(gen.steps) : "";
      setVolumeDecoding(gen.volumeDecoding ?? "hierarchical");
      setRemoveBackground(Boolean(gen.removeBackground));
    } else if (sameKind && gen.kind === "image") {
      if (gen.aspectRatio) setAspectRatio(gen.aspectRatio);
      if (gen.size) {
        setSize(gen.size);
        setCustomSizeMode(!(IMAGE_SIZE_PRESETS as readonly string[]).includes(gen.size));
      } else {
        setSize("");
        setCustomSizeMode(false);
      }
      setBackground(gen.background ?? "auto");
      const nextRebalance = rebalanceSelectValue(gen.rebalance);
      setRebalance(isValidRebalanceSelection(nextRebalance, targetModelObj?.capabilities.imageRebalance) ? nextRebalance : "");
    } else if (sameKind && gen.kind === "audio") {
      const maxSeconds = targetModelObj?.capabilities.audioMaxSeconds ?? audioMaxSeconds;
      const reusedSeconds = typeof gen.seconds === "number" && (maxSeconds === undefined || gen.seconds <= maxSeconds) ? gen.seconds : null;
      setDuration(reusedSeconds !== null ? String(reusedSeconds) : "");
      setCustomDurationMode(reusedSeconds !== null && !(SOUND_DURATION_PRESETS as readonly number[]).includes(reusedSeconds));
    } else if (sameKind) {
      const targetSize = gen.size ?? gen.aspectRatio ?? "";
      setSize(targetSize);
      setCustomSizeMode(Boolean(targetSize) && !(VIDEO_SIZE_PRESETS as readonly string[]).includes(targetSize));
      if (gen.seconds === "auto") {
        setDuration("auto");
        setCustomDurationMode(false);
      } else if (gen.seconds !== null) {
        setDuration(String(gen.seconds));
        setCustomDurationMode(!(VIDEO_DURATION_PRESETS as readonly number[]).includes(gen.seconds));
      } else {
        setDuration("");
        setCustomDurationMode(false);
      }
      setDecoder(gen.decoder === "vae" || gen.decoder === "diffusion" ? gen.decoder : "default");
      const nextSampler = gen.sampler ?? "";
      setSampler(isValidSamplerSelection(nextSampler, targetModelObj?.capabilities.videoSamplers) ? nextSampler : "");
      setLatentUpscale(gen.latentUpscale !== null ? String(gen.latentUpscale) : "");
      setUpscaleRefineSteps(gen.upscaleRefineSteps !== undefined ? String(gen.upscaleRefineSteps) : "");
    }
    setSteps(reusedSteps);
    setGuidance(gen.guidanceScale !== null ? String(gen.guidanceScale) : "");
    setSeed(gen.seed !== null ? String(gen.seed) : "");
    if (gen.sourceMediaId) {
      setReference({ mediaId: gen.sourceMediaId, uploadId: null, previewUrl: null });
      setShowRefInTextMode(nextMode === "generate" || nextMode === "t2v");
    } else {
      setReference(EMPTY_IMAGE_INPUT);
      setShowRefInTextMode(false);
    }
    promptRef.current?.focus();
  };

  if (!configured) {
    return (
      <div className="media-studio media-studio-unconfigured">
        <div className="media-studio-empty-card">
          <div className="media-studio-empty-icon" aria-hidden="true">✦</div>
          <h3>{words.unconfiguredTitle}</h3>
          <p>{words.unconfiguredBody}</p>
          <p className="hint">{words.unconfiguredZeroContext}</p>
          <button type="button" className="media-canvas-btn primary" onClick={onOpenSettings}>
            {words.openSettings}
          </button>
        </div>
      </div>
    );
  }

  const galleryFilters: ("all" | MediaKind)[] = [
    "all",
    "image",
    "video",
    ...(audioAvailable || generations.some((gen) => gen.kind === "audio") ? (["audio"] as const) : []),
    ...(showShapeTab || generations.some((gen) => gen.kind === "shape") ? (["shape"] as const) : []),
  ];
  const selectModelValue = customModelMode ? "__custom__" : modelValue;
  const selectSizeValue = customSizeMode ? "__custom__" : size;
  const selectDurationValue = customDurationMode ? "__custom__" : duration;
  const modelPills = activeModelObj ? modelCapabilityPills(activeModelObj, mode) : [];
  const undiscoveredModelHint =
    modelsForKind.length === 0 && configuredDefaultModel === "" && !customModelMode
      ? (mode === "generate" || mode === "edit") && models !== null && models.error === null
        ? words.noImageModelHint
        : mode === "upscale_image"
          ? words.noImageUpscaleModelHint
          : mode === "mask"
            ? words.noMaskModelHint
            : mode === "upscale_video"
              ? words.noVideoUpscaleModelHint
              : mode === "t2v" || mode === "i2v"
                ? words.noVideoModelHint
                : mode === "speech"
                  ? words.noSpeechModelHint
                  : mode === "music" || mode === "t2a"
                    ? words.noSoundModelHint
                    : mode === "shape"
                      ? words.noShapeModelHint
                      : null
      : null;

  return (
    <div className="media-studio">
      <div className="media-studio-header">
        <div className="media-studio-header-top">
          <div className="media-studio-modalities" role="tablist" aria-label={words.modalityGroup}>
            {imageTabAvailable && (
              <button
                type="button"
                role="tab"
                aria-selected={kind === "image"}
                className={kind === "image" ? "active" : undefined}
                onClick={() => switchModality("image")}
              >
                {words.modalities.image}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={kind === "video"}
              className={kind === "video" ? "active" : undefined}
              onClick={() => switchModality("video")}
            >
              {words.modalities.video}
            </button>
            {audioAvailable && (
              <button
                type="button"
                role="tab"
                aria-selected={kind === "audio"}
                className={kind === "audio" ? "active" : undefined}
                onClick={() => switchModality("audio")}
              >
                {words.modalities.audio}
              </button>
            )}
            {showShapeTab && (
              <button
                type="button"
                role="tab"
                aria-selected={kind === "shape"}
                className={kind === "shape" ? "active" : undefined}
                onClick={() => switchModality("shape")}
              >
                {words.modalities.shape}
              </button>
            )}
          </div>
          <div className="media-studio-header-actions">
            <button type="button" className="media-canvas-btn" disabled={refreshing} onClick={() => void refreshModels()}>
              {refreshing ? words.refreshing : words.refresh}
            </button>
            <button type="button" className="media-canvas-btn" title={words.settingsHint} aria-label={words.settingsHint} onClick={onOpenSettings}>
              ⚙
            </button>
            {onPopOut && (
              <button type="button" className="media-canvas-btn" title={words.popOut} aria-label={words.popOut} onClick={onPopOut}>
                ↗
              </button>
            )}
          </div>
        </div>
        <div className="media-studio-submodes" role="tablist" aria-label={words.modeGroup}>
          {kind === "image" && (
            <>
              {showImageGenSubmodes &&
                (["generate", "edit"] as const).map((each) => (
                  <button
                    key={each}
                    type="button"
                    role="tab"
                    aria-selected={mode === each}
                    className={mode === each ? "active" : undefined}
                    disabled={each === "edit" && editTabDisabled}
                    onClick={() => switchMode(each)}
                  >
                    {words.modes[each]}
                  </button>
                ))}
              {showImageUpscaleSubmode && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "upscale_image"}
                  className={mode === "upscale_image" ? "active" : undefined}
                  onClick={() => switchMode("upscale_image")}
                >
                  {words.modes.upscale_image}
                </button>
              )}
              {showImageMaskSubmode && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "mask"}
                  className={mode === "mask" ? "active" : undefined}
                  onClick={() => switchMode("mask")}
                >
                  {words.modes.mask}
                </button>
              )}
            </>
          )}
          {kind === "video" && (
            <>
              {showVideoGenSubmodes &&
                (["t2v", "i2v"] as const).map((each) => (
                  <button
                    key={each}
                    type="button"
                    role="tab"
                    aria-selected={mode === each}
                    className={mode === each ? "active" : undefined}
                    disabled={each === "i2v" && i2vTabDisabled}
                    onClick={() => switchMode(each)}
                  >
                    {words.modes[each]}
                  </button>
                ))}
              {showVideoUpscaleSubmode && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "upscale_video"}
                  className={mode === "upscale_video" ? "active" : undefined}
                  onClick={() => switchMode("upscale_video")}
                >
                  {words.modes.upscale_video}
                </button>
              )}
            </>
          )}
          {kind === "audio" && (
            <>
              {showSpeechSubmode && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "speech"}
                  className={mode === "speech" ? "active" : undefined}
                  onClick={() => switchMode("speech")}
                >
                  {words.modes.speech}
                </button>
              )}
              {showMusicSubmode && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "music" || mode === "t2a"}
                  className={mode === "music" || mode === "t2a" ? "active" : undefined}
                  onClick={() => switchMode("music")}
                >
                  {words.modes.music}
                </button>
              )}
            </>
          )}
          {kind === "shape" && (
            <button type="button" role="tab" aria-selected className="active">
              {words.modes.shape}
            </button>
          )}
        </div>
      </div>

      <div className="media-studio-composer">
        <div className="media-studio-model-row">
          <label className="media-studio-inline-field">
            <span className="media-studio-label">{words.model}</span>
            <select
              value={selectModelValue}
              onChange={(event) => {
                const next = event.target.value;
                if (isSpeechMode) {
                  setVoice("");
                  setCustomVoiceMode(false);
                  setVoicesError(null);
                }
                if (next === "__custom__") {
                  setCustomModelMode(true);
                  setModelValue("");
                } else {
                  setCustomModelMode(false);
                  setModelValue(next);
                }
              }}
            >
              <option value="">{words.autoModel}</option>
              {modelsForKind.map((model) => (
                <option key={`${model.source}:${model.id}`} value={model.id}>
                  {model.label && model.label !== model.id ? `${model.label} (${model.id})` : model.id}
                </option>
              ))}
              <option value="__custom__">{words.customModel}</option>
            </select>
          </label>
          {customModelMode && (
            <input
              type="text"
              className="media-studio-custom-input"
              value={modelValue}
              placeholder={words.customModelPlaceholder}
              spellCheck={false}
              onChange={(event) => setModelValue(event.target.value)}
            />
          )}
          {modelPills.length > 0 && (
            <div className="media-settings-pills">
              {modelPills.map((pill) => (
                <span key={pill} className="media-pill">
                  {pill}
                </span>
              ))}
            </div>
          )}
        </div>

        {undiscoveredModelHint && (
          <div className="media-settings-hint-box media-studio-video-hint">
            <span>{undiscoveredModelHint}</span>{" "}
            <button type="button" className="link" onClick={onOpenSettings}>
              {words.openSettings}
            </button>
          </div>
        )}

        {isFilterMode ? (
          <>
            <div className="media-studio-refs">
              {isVideoUpscaleMode ? (
                <VideoDropzone
                  label={words.referenceVideo}
                  value={reference}
                  galleryVideos={galleryUpscalableVideos}
                  onChange={setReference}
                  onError={setComposerError}
                  onUploadingChange={setUploadingRef}
                />
              ) : (
                <ImageDropzone
                  label={words.referenceImage}
                  value={reference}
                  galleryImages={galleryImages}
                  onChange={setReference}
                  onError={setComposerError}
                  onUploadingChange={setUploadingRef}
                />
              )}
            </div>

            {isVideoUpscaleMode && (
              <div className="media-studio-params">
                <label className="media-studio-param">
                  <span>{words.scale}</span>
                  <select value={upscaleScale} onChange={(event) => setUpscaleScale(event.target.value)}>
                    <option value="">{videoUpscaleAutoLabel}</option>
                    {videoUpscaleScales.map((s) => (
                      <option key={s} value={String(s)}>
                        {s}×
                      </option>
                    ))}
                  </select>
                </label>

                <label className="media-studio-param">
                  <span>{words.targetSize}</span>
                  <input
                    type="text"
                    value={size}
                    placeholder={words.customSizePlaceholder}
                    spellCheck={false}
                    onChange={(event) => setSize(event.target.value)}
                  />
                </label>

                <label className="media-studio-param">
                  <span>{words.seed}</span>
                  <input type="number" step="1" value={seed} placeholder={words.seedPlaceholder} onChange={(event) => setSeed(event.target.value)} />
                </label>
              </div>
            )}

            {isUpscaleMode && (
              <div className="media-studio-params">
                <label className="media-studio-param">
                  <span>{words.scale}</span>
                  <select value={upscaleScale} onChange={(event) => setUpscaleScale(event.target.value)}>
                    <option value="">{words.auto}</option>
                    {upscaleScales.map((s) => (
                      <option key={s} value={String(s)}>
                        {s}×
                      </option>
                    ))}
                  </select>
                </label>

                <label className="media-studio-param">
                  <span>{words.outscale}</span>
                  <input
                    type="number"
                    min="0.1"
                    max="16"
                    step="0.1"
                    value={outscale}
                    placeholder={words.outscalePlaceholder}
                    onChange={(event) => {
                      const next = event.target.value;
                      setOutscale(next);
                      if (next.trim() !== "") setSize("");
                    }}
                  />
                </label>

                <label className="media-studio-param">
                  <span>{words.targetSize}</span>
                  <input
                    type="text"
                    value={size}
                    disabled={outscale.trim() !== ""}
                    placeholder={words.customSizePlaceholder}
                    spellCheck={false}
                    onChange={(event) => setSize(event.target.value)}
                  />
                </label>

                {upscaleLevels > 0 && (
                  <label className="media-studio-param">
                    <span>{words.creativity}</span>
                    <select value={creativity} onChange={(event) => setCreativity(event.target.value)}>
                      <option value="">{words.auto}</option>
                      {Array.from({ length: upscaleLevels }, (_, level) => (
                        <option key={level} value={String(level)}>
                          {words.creativityLevel(level)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="media-studio-param">
                  <span>{words.outputFormat}</span>
                  <select value={outputFormat} onChange={(event) => setOutputFormat(event.target.value as "png" | "webp" | "jpeg")}>
                    <option value="png">PNG</option>
                    <option value="webp">WebP</option>
                    <option value="jpeg">JPEG</option>
                  </select>
                </label>
              </div>
            )}

            {isMaskMode && (
              <div className="media-studio-params">
                <div className="media-studio-param">
                  <span>{words.maskResult}</span>
                  <div className="media-segmented compact" role="radiogroup" aria-label={words.maskResult}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={maskBackground === "transparent"}
                      className={maskBackground === "transparent" ? "active" : undefined}
                      onClick={() => {
                        setMaskBackground("transparent");
                        if (outputFormat === "jpeg") setOutputFormat("png");
                      }}
                    >
                      {words.maskCutout}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={maskBackground === "auto"}
                      className={maskBackground === "auto" ? "active" : undefined}
                      onClick={() => setMaskBackground("auto")}
                    >
                      {words.maskGreyscale}
                    </button>
                  </div>
                </div>

                <label className="media-studio-param">
                  <span>{words.outputFormat}</span>
                  <select value={outputFormat} onChange={(event) => setOutputFormat(event.target.value as "png" | "webp" | "jpeg")}>
                    <option value="png">PNG</option>
                    <option value="webp">WebP</option>
                    {maskBackground === "auto" && <option value="jpeg">JPEG</option>}
                  </select>
                </label>
              </div>
            )}

            {isShapeMode && (
              <div className="media-studio-params">
                {imageMaskAvailable && (
                  <label className="media-studio-checkbox media-studio-param-wide">
                    <input
                      type="checkbox"
                      checked={removeBackground}
                      onChange={(event) => setRemoveBackground(event.target.checked)}
                    />
                    <span>{words.cutOutFirst}</span>
                  </label>
                )}

                <label className="media-studio-param">
                  <span>{words.shapeFormat}</span>
                  <select value={shapeFormat} onChange={(event) => setShapeFormat(event.target.value as MediaShapeFormat)}>
                    {(shapeFormats && shapeFormats.length > 0 ? shapeFormats : (["glb", "obj", "ply", "stl"] as const)).map((fmt) => (
                      <option key={fmt} value={fmt}>
                        {fmt.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="media-studio-param">
                  <span>{words.octreeResolution}</span>
                  <input
                    type="number"
                    min={shapeResolutionBounds?.[0] ?? 2}
                    max={shapeResolutionBounds?.[1]}
                    step="1"
                    value={octreeResolution}
                    placeholder={words.auto}
                    onChange={(event) => setOctreeResolution(event.target.value)}
                  />
                </label>

                <label className="media-studio-param">
                  <span>{words.volumeDecoding}</span>
                  <select value={volumeDecoding} onChange={(event) => setVolumeDecoding(event.target.value as MediaVolumeDecoding)}>
                    <option value="hierarchical">{words.volumeDecodings.hierarchical}</option>
                    <option value="dense">{words.volumeDecodings.dense}</option>
                  </select>
                </label>

                <label className="media-studio-param">
                  <span>{words.steps}</span>
                  <input
                    type="number"
                    min="2"
                    max={activeModelObj?.capabilities.shapeMaxSteps}
                    step="1"
                    value={steps}
                    placeholder={words.auto}
                    onChange={(event) => setSteps(event.target.value)}
                  />
                </label>

                <label className="media-studio-param">
                  <span>{words.guidance}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    value={guidance}
                    placeholder={words.auto}
                    onChange={(event) => setGuidance(event.target.value)}
                  />
                </label>

                <label className="media-studio-param">
                  <span>{words.seed}</span>
                  <input
                    type="number"
                    step="1"
                    value={seed}
                    placeholder={words.seedPlaceholder}
                    onChange={(event) => setSeed(event.target.value)}
                  />
                </label>
              </div>
            )}

            <div className="media-studio-prompt-footer">
              <div />
              <div className="media-studio-submit-row">
                <button
                  type="button"
                  className="media-canvas-btn primary"
                  disabled={submitting || visibleRefUploading || (!reference.mediaId && !reference.uploadId)}
                  onClick={generate}
                >
                  {isShapeMode
                    ? submitting
                      ? words.generatingShape
                      : words.generateShape
                    : isUpscaleMode || isVideoUpscaleMode
                      ? submitting
                        ? words.upscaling
                        : words.upscaleAction
                      : submitting
                        ? words.masking
                        : maskBackground === "auto"
                          ? words.maskCreateAction
                          : words.maskCutoutAction}
                </button>
              </div>
            </div>
          </>
        ) : (
        <>
        <div className="media-studio-prompt-box">
          {isSpeechMode ? (
            <>
              <textarea
                ref={promptRef}
                className="media-studio-prompt media-studio-lyrics"
                rows={4}
                value={lyrics}
                aria-label={words.speechText}
                placeholder={words.speechTextPlaceholder}
                onChange={(event) => {
                  setLyrics(event.target.value);
                  if (composerError) setComposerError(null);
                }}
                onKeyDown={handlePromptKeyDown}
              />
              {showSpeechInstructions && (
                <textarea
                  ref={voiceInstructionsRef}
                  className="media-studio-prompt"
                  rows={2}
                  value={prompt}
                  aria-label={speechInstructionsRequired ? words.voiceInstructionsRequired : words.voiceInstructions}
                  placeholder={words.promptPlaceholder.speech}
                  onChange={(event) => {
                    setPrompt(event.target.value);
                    if (composerError) setComposerError(null);
                  }}
                  onKeyDown={handlePromptKeyDown}
                />
              )}
            </>
          ) : (
            <>
              <textarea
                ref={promptRef}
                className="media-studio-prompt"
                rows={3}
                value={prompt}
                placeholder={mode in words.promptPlaceholder ? words.promptPlaceholder[mode as keyof typeof words.promptPlaceholder] : ""}
                onChange={(event) => {
                  setPrompt(event.target.value);
                  if (composerError) setComposerError(null);
                }}
                onKeyDown={handlePromptKeyDown}
              />
              {kind === "audio" && (
                <textarea
                  className="media-studio-prompt media-studio-lyrics"
                  rows={6}
                  value={lyrics}
                  aria-label={words.lyrics}
                  placeholder={words.lyricsPlaceholder}
                  onChange={(event) => {
                    setLyrics(event.target.value);
                    if (composerError) setComposerError(null);
                  }}
                  onKeyDown={handlePromptKeyDown}
                />
              )}
            </>
          )}
          <div className="media-studio-prompt-footer">
            <div className="media-studio-prompt-toggles">
              {(mode === "generate" || mode === "t2v") && canAddReferenceInTextMode && (
                <button type="button" className="link" onClick={() => setShowRefInTextMode((open) => !open)}>
                  {showRefInTextMode ? words.hideReference : words.addReference}
                </button>
              )}
              <button type="button" className="link" onClick={() => setParamsOpen((open) => !open)} aria-expanded={paramsOpen}>
                {paramsOpen ? "▾" : "▸"} {words.parameters}
              </button>
              {showRef2vaSection && (
                <button type="button" className="link" onClick={() => setRef2vaOpen((open) => !open)} aria-expanded={ref2vaOpen}>
                  {ref2vaOpen ? "▾" : "▸"} {words.ref2vaToggle}
                </button>
              )}
            </div>
            <div className="media-studio-submit-row">
              <span className="hint">{words.promptHint(isMac ? "⌘" : "Ctrl+")}</span>
              <button type="button" className="media-canvas-btn primary" disabled={submitting || visibleRefUploading} onClick={generate}>
                {submitting ? words.generating : isSpeechMode ? words.speakAction : words.generate}
              </button>
            </div>
          </div>
        </div>

        {showVoiceField && (
          <div className="media-studio-extra-section">
            <div className="media-studio-voice-row">
              <label className="media-studio-inline-field">
                <span className="media-studio-label">{words.voice}</span>
                {audioHasVoiceLibrary ? (
                  <select
                    aria-label={words.voice}
                    value={customVoiceMode ? "__custom__" : voice}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (next === "__custom__") {
                        setCustomVoiceMode(true);
                        if (cachedLibraryVoices?.includes(voice)) setVoice("");
                      } else {
                        setCustomVoiceMode(false);
                        setVoice(next);
                      }
                    }}
                  >
                    <option value="">{words.voiceDefault}</option>
                    {(cachedLibraryVoices ?? []).map((entry) => (
                      <option key={entry} value={entry}>
                        {entry}
                      </option>
                    ))}
                    {audioHasVoice && <option value="__custom__">{words.voiceCustom}</option>}
                  </select>
                ) : (
                  <input
                    type="text"
                    aria-label={words.voice}
                    value={voice}
                    placeholder={words.voicePlaceholder}
                    spellCheck={false}
                    onChange={(event) => setVoice(event.target.value)}
                  />
                )}
              </label>
              {audioHasVoiceLibrary && audioHasVoice && customVoiceMode && (
                <input
                  type="text"
                  className="media-studio-custom-input"
                  aria-label={words.voicePlaceholder}
                  value={voice}
                  placeholder={words.voicePlaceholder}
                  spellCheck={false}
                  onChange={(event) => setVoice(event.target.value)}
                />
              )}
              {audioHasVoiceLibrary && voicesLoadingModel === effectiveAudioModelId && (
                <span className="hint">{words.voicesLoading}</span>
              )}
              {audioHasVoiceLibrary && voicesLoadingModel !== effectiveAudioModelId && cachedLibraryVoices?.length === 0 && !voicesError && (
                <span className="hint">{words.voicesEmpty}</span>
              )}
              {voicesError && <span className="hint">{voicesError}</span>}
            </div>
          </div>
        )}

        {showVoiceReferences && (
          <div className="media-studio-extra-section media-studio-voice-refs">
            <div className="media-studio-multi-refs-head">
              <span className="media-studio-label">
                {words.voiceReferences} ({words.refCount(voiceRefs.length, maxAudioRefs)})
              </span>
              {voiceRefs.length < maxAudioRefs && (
                <button
                  type="button"
                  className="media-canvas-btn"
                  onClick={() =>
                    setVoiceRefs((prev) =>
                      prev.length >= maxAudioRefs
                        ? prev
                        : [...prev, { id: randomId(), mediaId: null, uploadId: null, label: null, text: "" }],
                    )
                  }
                >
                  {words.addVoiceReference}
                </button>
              )}
            </div>
            {voiceRefs.map((ref) => (
              <div key={ref.id} className="media-studio-voice-ref-card" data-voice-ref-id={ref.id}>
                <AudioDropzone
                  label={words.voiceReferences}
                  value={{ mediaId: ref.mediaId, uploadId: ref.uploadId, previewUrl: null, label: ref.label ?? undefined }}
                  galleryAudio={galleryAudio}
                  onChange={(next) => {
                    setVoiceRefs((prev) =>
                      prev.map((item) =>
                        item.id === ref.id
                          ? { ...item, mediaId: next.mediaId, uploadId: next.uploadId, label: next.label ?? null }
                          : item,
                      ),
                    );
                  }}
                  onError={setComposerError}
                  onUploadingChange={(busy) => {
                    setVoiceRefs((prev) =>
                      prev.map((item) => (item.id === ref.id ? { ...item, uploading: busy } : item)),
                    );
                  }}
                />
                <label className="media-studio-voice-ref-transcript">
                  <span>{words.referenceTranscript}</span>
                  <input
                    type="text"
                    value={ref.text}
                    placeholder={words.referenceTranscriptPlaceholder}
                    onChange={(event) => {
                      const nextText = event.target.value;
                      setVoiceRefs((prev) =>
                        prev.map((item) => (item.id === ref.id ? { ...item, text: nextText } : item)),
                      );
                      if (composerError) setComposerError(null);
                    }}
                  />
                </label>
                <div className="media-studio-voice-ref-actions">
                  <button
                    type="button"
                    className="media-canvas-btn"
                    onClick={() => {
                      setVoiceRefs((prev) => prev.filter((item) => item.id !== ref.id));
                    }}
                  >
                    {words.removeItem}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {showReferenceZone && (
          <div className="media-studio-refs">
            <ImageDropzone
              label={mode === "i2v" ? words.startingFrame : words.referenceImage}
              value={reference}
              galleryImages={galleryImages}
              onChange={setReference}
              onError={setComposerError}
              onUploadingChange={setUploadingRef}
            />
            {showLastFrame && (
              <ImageDropzone
                label={words.lastFrame}
                value={lastFrame}
                galleryImages={galleryImages}
                onChange={setLastFrame}
                onError={setComposerError}
                onUploadingChange={setUploadingLastFrame}
              />
            )}
            {showMask && (
              <ImageDropzone
                label={words.maskImage}
                value={mask}
                galleryImages={galleryImages}
                onChange={setMask}
                onError={setComposerError}
                onUploadingChange={setUploadingMask}
              />
            )}
          </div>
        )}

        {showAdditionalImageRefs && (
          <MultiRefList
            label={words.additionalRefs}
            kind="image"
            items={additionalRefs}
            maxItems={Math.max(0, maxImageRefs - 1)}
            addLabel={words.addImage}
            galleryItems={galleryImages}
            accept="image/png,image/jpeg,image/webp,image/gif"
            onAddUpload={(file) => addMultiRefUpload(file, "image", setAdditionalRefs)}
            onAddGallery={(entry) =>
              setAdditionalRefs((prev) =>
                prev.some((item) => item.mediaId === entry.id)
                  ? prev
                  : [...prev, { id: randomId(), mediaId: entry.id, uploadId: null, previewUrl: null, label: entry.prompt || entry.model }],
              )
            }
            onRemove={(id) => removeMultiRef(id, setAdditionalRefs)}
            onError={setComposerError}
          />
        )}

        {showGuideAudio && (
          <div className="media-studio-extra-section">
            <div className="media-studio-guide-row">
              <AudioDropzone
                label={words.guideAudio}
                value={guideAudio}
                galleryAudio={galleryAudio}
                onChange={setGuideAudio}
                onError={setComposerError}
                onUploadingChange={setUploadingGuideAudio}
              />
              <label className="media-studio-param media-studio-guide-frame">
                <span>{words.guideFrame}</span>
                <input
                  type="number"
                  step="1"
                  value={guideFrame}
                  placeholder={words.guideFramePlaceholder}
                  onChange={(event) => setGuideFrame(event.target.value)}
                />
              </label>
            </div>
          </div>
        )}

        {showRef2vaSection && ref2vaOpen && (
          <div className="media-studio-extra-section">
            {maxRef2vaImages > 0 && (
              <MultiRefList
                label={words.ref2vaImages}
                kind="image"
                items={ref2vaImages}
                maxItems={maxRef2vaImages}
                addLabel={words.addImage}
                galleryItems={galleryImages}
                accept="image/png,image/jpeg,image/webp,image/gif"
                onAddUpload={(file) => addMultiRefUpload(file, "image", setRef2vaImages)}
                onAddGallery={(entry) =>
                  setRef2vaImages((prev) =>
                    prev.some((item) => item.mediaId === entry.id)
                      ? prev
                      : [...prev, { id: randomId(), mediaId: entry.id, uploadId: null, previewUrl: null, label: entry.prompt || entry.model }],
                  )
                }
                onRemove={(id) => removeMultiRef(id, setRef2vaImages)}
                onError={setComposerError}
              />
            )}
            {maxRef2vaVideos > 0 && (
              <MultiRefList
                label={words.ref2vaVideos}
                kind="video"
                items={ref2vaVideos}
                maxItems={maxRef2vaVideos}
                addLabel={words.addVideo}
                galleryItems={galleryVideos}
                accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov"
                onAddUpload={(file) => addMultiRefUpload(file, "video", setRef2vaVideos)}
                onAddGallery={(entry) =>
                  setRef2vaVideos((prev) =>
                    prev.some((item) => item.mediaId === entry.id)
                      ? prev
                      : [...prev, { id: randomId(), mediaId: entry.id, uploadId: null, previewUrl: null, label: entry.prompt || entry.model }],
                  )
                }
                onRemove={(id) => removeMultiRef(id, setRef2vaVideos)}
                onError={setComposerError}
              />
            )}
            {maxRef2vaAudios > 0 && (
              <MultiRefList
                label={words.ref2vaAudios}
                kind="audio"
                items={ref2vaAudios}
                maxItems={maxRef2vaAudios}
                addLabel={words.addAudio}
                galleryItems={galleryAudio}
                accept="audio/wav,audio/mpeg,audio/ogg,audio/flac,.wav,.mp3,.ogg,.flac"
                onAddUpload={(file) => addMultiRefUpload(file, "audio", setRef2vaAudios)}
                onAddGallery={(entry) =>
                  setRef2vaAudios((prev) =>
                    prev.some((item) => item.mediaId === entry.id)
                      ? prev
                      : [...prev, { id: randomId(), mediaId: entry.id, uploadId: null, previewUrl: null, label: entry.prompt || entry.model }],
                  )
                }
                onRemove={(id) => removeMultiRef(id, setRef2vaAudios)}
                onError={setComposerError}
              />
            )}
          </div>
        )}

        {paramsOpen && (
          <div className="media-studio-params">
            {kind === "image" && effectiveProvider === "gemini" && (
              <label className="media-studio-param">
                <span>{words.aspectRatio}</span>
                <select value={aspectRatio} onChange={(event) => setAspectRatio(event.target.value)}>
                  <option value="">{words.auto}</option>
                  {ASPECT_RATIO_PRESETS.map((preset) => (
                    <option key={preset} value={preset}>
                      {preset}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {kind !== "audio" && (
              <label className="media-studio-param">
                <span>{words.size}</span>
                <select
                  value={selectSizeValue}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (next === "__custom__") {
                      setCustomSizeMode(true);
                      setSize("");
                    } else {
                      setCustomSizeMode(false);
                      setSize(next);
                    }
                  }}
                >
                  <option value="">{words.auto}</option>
                  {(kind === "video" ? activeVideoSizePresets : IMAGE_SIZE_PRESETS).map((preset) => (
                    <option key={preset} value={preset}>
                      {preset}
                    </option>
                  ))}
                  <option value="__custom__">{words.custom}</option>
                </select>
                {customSizeMode && (
                  <input
                    type="text"
                    value={size}
                    placeholder={words.customSizePlaceholder}
                    spellCheck={false}
                    onChange={(event) => setSize(event.target.value)}
                  />
                )}
              </label>
            )}

            {isSpeechMode && (
              <>
                <label className="media-studio-param">
                  <span>{words.language}</span>
                  <input
                    type="text"
                    value={language}
                    placeholder={words.languagePlaceholder}
                    spellCheck={false}
                    onChange={(event) => setLanguage(event.target.value)}
                  />
                </label>
                <label className="media-studio-param">
                  <span>{words.splitGranularity}</span>
                  <select
                    value={splitGranularity}
                    onChange={(event) => setSplitGranularity(event.target.value as "" | MediaSplitGranularity)}
                  >
                    <option value="">{words.splitOptions.auto}</option>
                    <option value="none">{words.splitOptions.none}</option>
                    <option value="sentence">{words.splitOptions.sentence}</option>
                    <option value="clause">{words.splitOptions.clause}</option>
                  </select>
                </label>
              </>
            )}

            {kind !== "image" && (
              <label className="media-studio-param">
                <span>
                  {words.duration}
                  {audioMaxSeconds !== undefined ? ` (${words.maxSecondsHint(audioMaxSeconds)})` : ""}
                </span>
                <select
                  value={selectDurationValue}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (next === "__custom__") {
                      setCustomDurationMode(true);
                      setDuration("");
                    } else {
                      setCustomDurationMode(false);
                      setDuration(next);
                    }
                  }}
                >
                  <option value="">{words.auto}</option>
                  {activeDurationPresets
                    .filter((secs) => audioMaxSeconds === undefined || secs <= audioMaxSeconds)
                    .map((secs) => (
                      <option key={secs} value={String(secs)}>
                        {words.seconds(secs)}
                      </option>
                    ))}
                  <option value="__custom__">{words.custom}</option>
                </select>
                {customDurationMode && (
                  <input
                    type="number"
                    min="1"
                    max={audioMaxSeconds}
                    step="0.5"
                    value={duration}
                    placeholder={words.customDurationPlaceholder}
                    onChange={(event) => setDuration(event.target.value)}
                  />
                )}
              </label>
            )}

            {showSteps &&
              (fixedSteps !== null ? (
                <div className="media-studio-param">
                  <span>{words.steps}</span>
                  <span className="media-studio-fixed-pill">{words.fixedSteps(fixedSteps)}</span>
                </div>
              ) : (
                <label className="media-studio-param">
                  <span>{words.steps}</span>
                  <input type="number" min="1" step="1" value={steps} placeholder={words.auto} onChange={(event) => setSteps(event.target.value)} />
                </label>
              ))}
            {showRebalance && rebalanceOptions && (
              <label className="media-studio-param">
                <span>{words.rebalance}</span>
                <select value={rebalance} onChange={(event) => setRebalance(event.target.value)}>
                  <option value="">{words.auto}</option>
                  <option value="false">{words.rebalanceOff}</option>
                  {rebalanceOptions
                    .filter((opt) => opt !== false)
                    .map((opt) => {
                      const val = opt === true ? "true" : opt;
                      return (
                        <option key={val} value={val}>
                          {formatRebalanceLabel(opt)}
                        </option>
                      );
                    })}
                </select>
              </label>
            )}
            {showGuidance && (
              <label className="media-studio-param">
                <span>{words.guidance}</span>
                <input
                  type="number"
                  min={kind === "audio" ? "1" : "0"}
                  max={kind === "audio" ? "30" : undefined}
                  step="0.5"
                  value={guidance}
                  placeholder={words.auto}
                  onChange={(event) => setGuidance(event.target.value)}
                />
              </label>
            )}
            {showSeed && (
              <label className="media-studio-param">
                <span>{words.seed}</span>
                <input type="number" step="1" value={seed} placeholder={words.seedPlaceholder} onChange={(event) => setSeed(event.target.value)} />
              </label>
            )}

            {showBackground && (
              <label className="media-studio-param">
                <span>{words.background}</span>
                <select value={background} onChange={(event) => setBackground(event.target.value as "auto" | "transparent" | "opaque")}>
                  <option value="auto">{words.backgrounds.auto}</option>
                  <option value="transparent">{words.backgrounds.transparent}</option>
                  <option value="opaque">{words.backgrounds.opaque}</option>
                </select>
              </label>
            )}

            {showOutputFormat && (
              <label className="media-studio-param">
                <span>{words.outputFormat}</span>
                <select value={outputFormat} onChange={(event) => setOutputFormat(event.target.value as "png" | "webp" | "jpeg")}>
                  <option value="png">PNG</option>
                  <option value="webp">WebP</option>
                  <option value="jpeg">JPEG</option>
                </select>
              </label>
            )}

            {showDecoder && (
              <label className="media-studio-param">
                <span>{words.decoder}</span>
                <select value={decoder} onChange={(event) => setDecoder(event.target.value as "default" | "vae" | "diffusion")}>
                  <option value="default">{words.decoders.default}</option>
                  <option value="vae">{words.decoders.vae}</option>
                  <option value="diffusion">{words.decoders.diffusion}</option>
                </select>
              </label>
            )}

            {showSampler && videoSamplers && (
              <label className="media-studio-param">
                <span>{words.sampler}</span>
                <select value={sampler} onChange={(event) => setSampler(event.target.value)}>
                  <option value="">{words.auto}</option>
                  {videoSamplers.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {maxLatentUpscale !== undefined && (
              <label className="media-studio-param">
                <span>{words.latentUpscale}</span>
                <input
                  type="number"
                  min="1"
                  max={maxLatentUpscale}
                  step="0.25"
                  value={latentUpscale}
                  placeholder={`1–${maxLatentUpscale}`}
                  onChange={(event) => setLatentUpscale(event.target.value)}
                />
              </label>
            )}

            {showUpscaleRefineSteps && (
              <label className="media-studio-param">
                <span>{words.upscaleRefineSteps}</span>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={upscaleRefineSteps}
                  placeholder={
                    activeModelObj?.capabilities.videoUpscaleRefineSteps !== undefined
                      ? String(activeModelObj.capabilities.videoUpscaleRefineSteps)
                      : words.auto
                  }
                  onChange={(event) => setUpscaleRefineSteps(event.target.value)}
                />
              </label>
            )}

            {showNegativePrompt && (
              <label className="media-studio-param media-studio-param-wide">
                <span>{words.negativePrompt}</span>
                <input
                  type="text"
                  value={negativePrompt}
                  placeholder={words.negativePromptPlaceholder}
                  onChange={(event) => setNegativePrompt(event.target.value)}
                />
              </label>
            )}
          </div>
        )}
        </>
        )}

        {composerError && (
          <div className="media-canvas-notice error" role="alert">
            {composerError}
          </div>
        )}
      </div>

      <div className="media-studio-stage">
        {selectedGeneration ? (
          <StageViewer
            generation={selectedGeneration}
            livePreview={previews[selectedGeneration.id]}
            conversationId={conversationId}
            workspaceId={workspaceId}
            onAnimate={(gen) => {
              switchMode("i2v");
              setReference({ mediaId: gen.id, uploadId: null, previewUrl: null });
              setLastFrame(EMPTY_IMAGE_INPUT);
              setMask(EMPTY_IMAGE_INPUT);
              setShowRefInTextMode(false);
              promptRef.current?.focus();
            }}
            onEdit={(gen) => {
              switchMode("edit");
              setReference({ mediaId: gen.id, uploadId: null, previewUrl: null });
              setLastFrame(EMPTY_IMAGE_INPUT);
              setMask(EMPTY_IMAGE_INPUT);
              setShowRefInTextMode(false);
              promptRef.current?.focus();
            }}
            onUpscale={(gen) => {
              switchMode("upscale_image");
              setReference({ mediaId: gen.id, uploadId: null, previewUrl: null });
              setLastFrame(EMPTY_IMAGE_INPUT);
              setMask(EMPTY_IMAGE_INPUT);
              setShowRefInTextMode(false);
            }}
            onUpscaleVideo={(gen) => {
              switchMode("upscale_video");
              setReference({ mediaId: gen.id, uploadId: null, previewUrl: null, label: mediaDisplayLabel(gen) });
              setLastFrame(EMPTY_IMAGE_INPUT);
              setMask(EMPTY_IMAGE_INPUT);
              setShowRefInTextMode(false);
            }}
            onMask={(gen) => {
              switchMode("mask");
              setReference({ mediaId: gen.id, uploadId: null, previewUrl: null });
              setLastFrame(EMPTY_IMAGE_INPUT);
              setMask(EMPTY_IMAGE_INPUT);
              setShowRefInTextMode(false);
            }}
            onMake3D={(gen) => {
              switchMode("shape");
              setReference({ mediaId: gen.id, uploadId: null, previewUrl: null });
              setLastFrame(EMPTY_IMAGE_INPUT);
              setMask(EMPTY_IMAGE_INPUT);
              setShowRefInTextMode(false);
              if (gen.mode === "mask" && gen.background === "transparent") setRemoveBackground(false);
            }}
            onReuse={handleReuse}
            canEditImage={imageGenerateAvailable && !editTabDisabled}
            canAnimateImage={!i2vTabDisabled}
            canUpscaleImage={imageUpscaleAvailable}
            canUpscaleVideo={videoUpscaleAvailable}
            canMaskImage={imageMaskAvailable}
            canGenerateShape={shapeAvailable}
            onDeleted={(id) => {
              if (selectedId === id) setSelectedId(null);
            }}
          />
        ) : (
          <div className="media-studio-empty-stage">
            <strong>{words.noStageTitle}</strong>
            <p className="hint">{words.noStageBody}</p>
          </div>
        )}
      </div>

      <section className="media-studio-gallery" aria-label={words.galleryTitle}>
        <div className="media-studio-gallery-bar">
          <div className="media-studio-filters" role="group" aria-label={words.galleryTitle}>
            {galleryFilters.map((each) => (
              <button
                key={each}
                type="button"
                className={filter === each ? "active" : undefined}
                aria-pressed={filter === each}
                onClick={() => setFilter(each)}
              >
                {words.filters[each]}
              </button>
            ))}
          </div>
          <input
            type="search"
            className="media-studio-search"
            value={search}
            placeholder={words.searchPlaceholder}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>

        {filteredGenerations.length === 0 ? (
          <p className="hint media-studio-gallery-empty">{words.emptyGallery}</p>
        ) : (
          <div className="media-studio-grid">
            {filteredGenerations.map((gen) => {
              const active = gen.state === "queued" || gen.state === "generating";
              const isSelected = selectedGeneration?.id === gen.id;
              const tileLabel = mediaDisplayLabel(gen);
              const previewSrc = previews[gen.id] ?? (gen.hasThumbnail ? thumbUrlOf(gen.id) : gen.state === "ready" && gen.kind === "image" ? mediaUrlOf(gen.id) : null);
              return (
                <button
                  key={gen.id}
                  type="button"
                  className={`media-studio-tile${isSelected ? " selected" : ""} state-${gen.state}`}
                  title={tileLabel}
                  onClick={() => setSelectedId(gen.id)}
                >
                  {previewSrc ? (
                    <img src={previewSrc} alt={tileLabel} loading="lazy" />
                  ) : (
                    <div className="media-studio-tile-placeholder" aria-hidden="true">
                      {{ image: "✦", video: "▶", audio: "♪", shape: "◇" }[gen.kind]}
                    </div>
                  )}
                  {gen.kind === "video" && !active && (
                    <span className="media-studio-tile-badge" aria-label={words.videoGroup}>
                      ▶
                    </span>
                  )}
                  {gen.kind === "audio" && !active && (
                    <span className="media-studio-tile-badge" aria-label={words.soundGroup}>
                      ♪
                    </span>
                  )}
                  {gen.kind === "shape" && !active && (
                    <span className="media-studio-tile-badge" aria-label={words.shapeGroup}>
                      {words.modalities.shape}
                    </span>
                  )}
                  {active && (
                    <span className="media-studio-tile-badge active">
                      {gen.progress !== null ? `${Math.round(gen.progress)}%` : "…"}
                    </span>
                  )}
                  {gen.state === "failed" && <span className="media-studio-tile-badge failed">!</span>}
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
