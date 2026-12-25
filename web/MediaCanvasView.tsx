import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { mediaFilenameSlug, UPLOADED_IMAGE_LABEL, type MediaGeneration, type MediaGenerationMode } from "../shared/media-gen.ts";
import type { MediaCanvasItem } from "../shared/model.ts";
import { randomId } from "../shared/random-id.ts";
import { besideThePage, connection } from "./connection.ts";
import { hostErrorText } from "./host-error.ts";
import { t } from "./i18n/index.ts";
import { MIN_MEDIA_DETAILS_HEIGHT, MIN_MEDIA_STAGE_HEIGHT, mediaStageShareIn } from "./layout.ts";
import { Media3DViewer } from "./Media3DViewer.tsx";
import { setMediaStageShare, useMediaStageShare } from "./paneLayouts.ts";
import { Splitter } from "./Splitter.tsx";
import { attachImagesToComposer } from "./tab-handoffs.ts";

const DEFAULT_MEDIA_STAGE_SHARE = 0.65;

export const mediaExtension = (gen: MediaGeneration): string => {
  if (gen.fileName) {
    const dot = gen.fileName.lastIndexOf(".");
    if (dot >= 0 && dot < gen.fileName.length - 1) return gen.fileName.slice(dot + 1);
  }
  switch (gen.mimeType) {
    case "image/webp":
      return "webp";
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "video/webm":
      return "webm";
    case "video/quicktime":
      return "mov";
    case "video/mp4":
      return "mp4";
    case "audio/mpeg":
      return "mp3";
    case "audio/ogg":
      return "ogg";
    case "audio/flac":
      return "flac";
    case "audio/wav":
      return "wav";
    case "model/gltf-binary":
      return "glb";
    case "model/obj":
      return "obj";
    case "model/ply":
      return "ply";
    case "model/stl":
      return "stl";
    default:
      return { image: "png", video: "mp4", audio: "wav", shape: "glb" }[gen.kind];
  }
};

export const isVideoUpscalable = (gen: MediaGeneration): boolean => {
  if (gen.kind !== "video" || gen.state !== "ready") return false;
  if (gen.mimeType === "video/mp4" || gen.mimeType === "video/quicktime") return true;
  if (gen.mimeType === "video/webm") return false;
  const ext = mediaExtension(gen).toLowerCase();
  return ext === "mp4" || ext === "mov";
};

export const mediaDisplayLabel = (gen: MediaGeneration): string => {
  if (gen.mode === "speech") {
    const snippet = gen.lyrics?.trim().slice(0, 60) ?? "";
    if (snippet) return snippet;
    if (gen.prompt.trim()) return gen.prompt;
    return t.media.studio.emptySpeechLabel;
  }
  if (gen.prompt.trim()) return gen.prompt;
  if (gen.mode === "upscale_image") return t.media.studio.emptyUpscaleLabel;
  if (gen.mode === "upscale_video") return t.media.studio.emptyVideoUpscaleLabel;
  if (gen.mode === "mask") {
    return gen.background === "auto" ? t.media.studio.emptyMaskLabel : t.media.studio.emptyMaskCutoutLabel;
  }
  if (gen.kind === "audio") {
    const snippet = gen.lyrics?.trim().slice(0, 60) ?? "";
    if (snippet) return snippet;
    return t.media.studio.emptyAudioLabel;
  }
  if (gen.kind === "shape") {
    if (gen.sourceLabel === UPLOADED_IMAGE_LABEL) return t.media.studio.uploadedImage;
    return gen.sourceLabel?.trim() || t.media.studio.emptyShapeLabel;
  }
  return gen.model;
};

/** What it was asked to be. A sound's words stand whole under how it should sound, rather than start twice. */
export function MediaCopy({ gen }: { gen: MediaGeneration }) {
  const heading = gen.lyrics ? gen.prompt.trim() : mediaDisplayLabel(gen);
  return (
    <>
      {heading && <p className="media-canvas-prompt">{heading}</p>}
      {gen.lyrics && <p className="media-canvas-lyrics">{gen.lyrics}</p>}
    </>
  );
}

export const mediaDownloadName = (gen: MediaGeneration): string => {
  const fallback =
    gen.mode === "upscale_image"
      ? "upscale"
      : gen.mode === "upscale_video"
        ? "upscaled-video"
        : gen.mode === "mask"
          ? gen.background === "auto"
            ? "mask"
            : "cutout"
          : gen.mode === "speech"
            ? "speech"
            : { image: "image", video: "video", audio: "sound", shape: "shape" }[gen.kind];
  const seedText =
    gen.mode === "speech"
      ? gen.lyrics?.trim() || gen.prompt.trim()
      : gen.prompt.trim() || (gen.kind === "audio" ? (gen.lyrics?.trim() ?? "") : "");
  return `${mediaFilenameSlug(seedText, fallback)}.${mediaExtension(gen)}`;
};

/** Captures the current video frame onto a DOM canvas as a PNG File, falling back to the server thumbnail if unloaded. */
export async function extractVideoFrame(video: HTMLVideoElement, fallbackThumbUrl?: string): Promise<File> {
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0) {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (blob) return new File([blob], "frame.png", { type: "image/png" });
    }
  }
  if (fallbackThumbUrl) {
    const response = await fetch(fallbackThumbUrl);
    if (!response.ok) throw new Error(t.canvas.media.loadThumbnailFailed(response.status));
    const blob = await response.blob();
    const ext = blob.type === "image/png" ? "png" : blob.type === "image/jpeg" ? "jpg" : "webp";
    return new File([blob], `frame.${ext}`, { type: blob.type || "image/webp" });
  }
  throw new Error(t.canvas.media.captureFrameFailed);
}

export function MediaCanvasView({
  item,
  livePreview,
  conversationId,
  workspaceId,
  readOnly = false,
  canEditImage = true,
  canAnimateImage = true,
  canUpscaleImage = false,
  canUpscaleVideo = false,
  canMaskImage = false,
  canGenerateShape = false,
  onOpenInStudio,
}: {
  item: MediaCanvasItem;
  livePreview?: string;
  conversationId?: string;
  workspaceId?: string;
  readOnly?: boolean;
  canEditImage?: boolean;
  canAnimateImage?: boolean;
  canUpscaleImage?: boolean;
  canUpscaleVideo?: boolean;
  canMaskImage?: boolean;
  canGenerateShape?: boolean;
  onOpenInStudio?: (generation: MediaGeneration, mode?: MediaGenerationMode) => void;
}) {
  const words = t.canvas.media;
  const gen = item.generation;
  const downloadName = mediaDownloadName(gen);
  const mediaUrl = besideThePage(`media-library/${gen.id}`).toString();
  const thumbUrl = besideThePage(`media-library/${gen.id}/thumbnail`).toString();

  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const storedShare = useMediaStageShare();
  const [dragShare, setDragShare] = useState<number | null>(null);
  const [measured, setMeasured] = useState<{ share: number; available: number } | null>(null);
  const resizable = gen.kind !== "audio";
  const [attachState, setAttachState] = useState<"idle" | "busy" | "done">("idle");
  const [actionError, setActionError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [savePath, setSavePath] = useState(() => `generated/${downloadName}`);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [alreadyThere, setAlreadyThere] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    setSavePath(`generated/${downloadName}`);
    setAlreadyThere(false);
    setSaveNotice(null);
    setActionError(null);
    setAttachState("idle");
    setCancelling(false);
    setDragShare(null);
  }, [gen.id, downloadName]);

  useLayoutEffect(() => {
    if (!resizable) return;
    const stage = stageRef.current;
    const details = detailsRef.current;
    if (!stage || !details) return;
    const measure = () => {
      const stageHeight = stage.getBoundingClientRect().height;
      const detailsHeight = details.getBoundingClientRect().height;
      const available = stageHeight + detailsHeight;
      if (available <= 0) return;
      const share = stageHeight / available;
      setMeasured((prev) =>
        prev && Math.abs(prev.share - share) < 0.001 && Math.abs(prev.available - available) < 0.5
          ? prev
          : { share, available },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    observer.observe(details);
    return () => observer.disconnect();
  }, [resizable, gen.id, gen.state]);

  useEffect(() => {
    if (attachState !== "done") return;
    const timer = setTimeout(() => setAttachState("idle"), 2500);
    return () => clearTimeout(timer);
  }, [attachState]);

  const isActive = gen.state === "queued" || gen.state === "generating";
  const progressPercent = gen.progress === null ? null : Math.max(0, Math.min(100, Math.round(gen.progress)));
  const rawProgressText = gen.progressText?.trim();
  const statusLabel =
    rawProgressText === "cutout"
      ? t.media.studio.cuttingOutSubject
      : rawProgressText ||
        (gen.state === "queued"
          ? words.queued
          : progressPercent !== null
            ? `${words.generating} ${progressPercent}%`
            : words.generating);

  const handleCancel = () => {
    if (cancelling) return;
    setCancelling(true);
    connection.send({ type: "media.cancel", requestId: randomId(), id: gen.id });
  };

  const handleAttach = async () => {
    if (!conversationId || attachState === "busy") return;
    setAttachState("busy");
    setActionError(null);
    try {
      let file: File;
      if (gen.kind === "video") {
        if (!videoRef.current) throw new Error(words.videoNotReady);
        file = await extractVideoFrame(videoRef.current, gen.hasThumbnail ? thumbUrl : undefined);
      } else {
        const response = await fetch(mediaUrl);
        if (!response.ok) throw new Error(words.loadImageFailed(response.status));
        const blob = await response.blob();
        file = new File([blob], downloadName, { type: blob.type || gen.mimeType || "image/png" });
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
        setSaveNotice(words.saved(message.path));
        setSaveOpen(false);
        return;
      }
      if (message.type === "error" && message.requestId === requestId) {
        finish(unsubscribe);
        if (message.problem?.code === "save-already-there") {
          setAlreadyThere(true);
          setActionError(words.fileExistsReplace);
        } else {
          setAlreadyThere(false);
          setActionError(hostErrorText(message));
        }
      }
    });

    const timer = setTimeout(() => {
      finish(unsubscribe);
      setActionError(words.saveTimeout);
    }, 15_000);

    connection.send({
      type: "media.saveToWorkspace",
      requestId,
      id: gen.id,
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

  const displayLabel = mediaDisplayLabel(gen);
  const chips: string[] = [gen.model];
  if (gen.outscale !== undefined) chips.push(`${gen.outscale}×`);
  else if (gen.scale !== undefined) chips.push(`${gen.scale}×`);
  if (gen.creativity !== undefined) chips.push(t.media.studio.creativityChip(gen.creativity));
  const displaySize = gen.resultSize ?? gen.size;
  if (displaySize) chips.push(displaySize);
  else if (gen.aspectRatio) chips.push(gen.aspectRatio);
  if (gen.kind === "shape") {
    if (gen.shapeFormat) chips.push(gen.shapeFormat.toUpperCase());
    if (gen.octreeResolution !== undefined) chips.push(t.media.studio.resolutionChip(gen.octreeResolution));
    if (gen.volumeDecoding) chips.push(t.media.studio.volumeDecodings[gen.volumeDecoding]);
    if (gen.removeBackground) chips.push(t.media.studio.cutoutChip);
  }
  if (gen.kind !== "image" && gen.kind !== "shape" && gen.seconds !== null) {
    chips.push(gen.seconds === "auto" ? words.autoLength : t.media.studio.seconds(gen.seconds));
  }
  if (gen.voice) chips.push(`${t.media.studio.voice}: ${gen.voice}`);
  if (gen.language) chips.push(`${t.media.studio.language}: ${gen.language}`);
  if (gen.splitGranularity) chips.push(t.media.studio.splitChip(gen.splitGranularity));
  if (gen.steps !== null) chips.push(words.stepsCount(gen.steps));
  if (gen.seed !== null) chips.push(words.seedLabel(gen.seed));

  const activeShare = resizable ? (dragShare ?? storedShare) : null;
  const clampedShare = activeShare === null ? null : mediaStageShareIn(measured?.available ?? 0, activeShare);
  const shownShare = clampedShare ?? measured?.share ?? DEFAULT_MEDIA_STAGE_SHARE;
  const viewClassName = `media-canvas-view${resizable ? " resizable" : ""}${clampedShare !== null ? " custom-split" : ""}`;
  const viewStyle = clampedShare !== null ? ({ "--media-stage-share": String(clampedShare) } as CSSProperties) : undefined;

  return (
    <div
      className={viewClassName}
      style={viewStyle}
      data-media-generation-id={gen.id}
      data-media-kind={gen.kind}
      data-media-state={gen.state}
    >
      <div className="media-canvas-stage" ref={stageRef}>
        {isActive && (
          <div className="media-canvas-pending">
            {livePreview && <img className="media-canvas-live-preview" src={livePreview} alt={words.livePreviewAlt} />}
            <div className="media-canvas-progress-card">
              <div className="media-canvas-progress-track" role="progressbar" aria-valuenow={progressPercent ?? undefined} aria-valuemin={0} aria-valuemax={100}>
                <div
                  className={progressPercent !== null ? "media-canvas-progress-fill" : "media-canvas-progress-fill indeterminate"}
                  style={progressPercent !== null ? { width: `${progressPercent}%` } : undefined}
                />
              </div>
              <div className="media-canvas-progress-row">
                <span className="media-canvas-status-text">{statusLabel}</span>
                {!readOnly && (
                  <button type="button" className="media-canvas-btn" onClick={handleCancel} disabled={cancelling}>
                    {words.cancel}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {gen.state === "ready" && gen.kind === "image" && <img className="media-canvas-image" src={mediaUrl} alt={displayLabel} />}

        {gen.state === "ready" && gen.kind === "video" && (
          <video
            key={gen.id}
            ref={videoRef}
            className="media-canvas-video"
            controls
            preload="metadata"
            poster={gen.hasThumbnail ? thumbUrl : undefined}
            src={mediaUrl}
          />
        )}

        {gen.state === "ready" && gen.kind === "audio" && (
          <audio key={gen.id} className="media-canvas-audio" controls preload="metadata" src={mediaUrl} />
        )}

        {gen.state === "ready" && gen.kind === "shape" && (
          <Media3DViewer
            url={mediaUrl}
            format={gen.shapeFormat ?? (mediaExtension(gen) as "glb" | "obj" | "ply" | "stl")}
            label={displayLabel}
            byteSize={gen.byteSize}
          />
        )}

        {(gen.state === "failed" || gen.state === "cancelled") && (
          <div className={`media-canvas-banner ${gen.state}`} role="alert">
            <strong>{gen.state === "failed" ? words.failed : words.cancelled}</strong>
            {gen.error && <p>{gen.error}</p>}
          </div>
        )}
      </div>

      {resizable && (
        <Splitter
          axis="rows"
          label={words.resizeStage}
          share={shownShare}
          resetShare={DEFAULT_MEDIA_STAGE_SHARE}
          minimumSize={MIN_MEDIA_STAGE_HEIGHT}
          secondMinimumSize={MIN_MEDIA_DETAILS_HEIGHT}
          onDrag={(next) => setDragShare(next)}
          onChange={(next) => {
            setDragShare(null);
            setMediaStageShare(next);
          }}
          onReset={() => {
            setDragShare(null);
            setMediaStageShare(null);
          }}
        />
      )}

      <div className="media-canvas-details" ref={detailsRef}>
        <div className="media-canvas-copy">
          <MediaCopy gen={gen} />
        </div>

        <div className="media-canvas-chips">
          {chips.map((chip) => (
            <span key={chip} className="media-canvas-chip">
              {chip}
            </span>
          ))}
          {gen.savedPaths.map((savedPath) => (
            <span key={savedPath} className="media-canvas-chip saved" title={savedPath}>
              {words.savedLabel}: {savedPath}
            </span>
          ))}
        </div>

        {gen.state === "ready" && gen.error && (
          <div className="media-canvas-notice error" role="alert">
            {gen.error}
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
                {words.replace}
              </button>
            )}
          </div>
        )}

        {gen.state === "ready" && (
          <div className="media-canvas-actions">
            {conversationId && !readOnly && gen.kind !== "audio" && gen.kind !== "shape" && (
              <button type="button" className="media-canvas-btn primary" onClick={() => void handleAttach()} disabled={attachState === "busy"}>
                {attachState === "busy" ? words.attaching : attachState === "done" ? words.attached : words.attachToChat}
              </button>
            )}
            {gen.kind === "image" && onOpenInStudio && (
              <>
                {canAnimateImage && (
                  <button type="button" className="media-canvas-btn" onClick={() => onOpenInStudio(gen, "i2v")}>
                    {words.animateToVideo}
                  </button>
                )}
                {canEditImage && (
                  <button type="button" className="media-canvas-btn" onClick={() => onOpenInStudio(gen, "edit")}>
                    {words.editImage}
                  </button>
                )}
                {canUpscaleImage && (
                  <button type="button" className="media-canvas-btn" onClick={() => onOpenInStudio(gen, "upscale_image")}>
                    {words.upscaleImage}
                  </button>
                )}
                {canMaskImage && (
                  <button type="button" className="media-canvas-btn" onClick={() => onOpenInStudio(gen, "mask")}>
                    {words.cutOutSubject}
                  </button>
                )}
                {canGenerateShape && (
                  <button type="button" className="media-canvas-btn" onClick={() => onOpenInStudio(gen, "shape")}>
                    {words.make3d}
                  </button>
                )}
              </>
            )}
            {onOpenInStudio && canUpscaleVideo && isVideoUpscalable(gen) && (
              <button type="button" className="media-canvas-btn" onClick={() => onOpenInStudio(gen, "upscale_video")}>
                {words.upscaleVideo}
              </button>
            )}
            {workspaceId && !readOnly && (
              <button
                type="button"
                className="media-canvas-btn"
                onClick={() => {
                  setSaveOpen((open) => !open);
                  setAlreadyThere(false);
                  setActionError(null);
                }}
              >
                {words.saveToWorkspace}
              </button>
            )}
            <a className="media-canvas-btn" href={mediaUrl} download={downloadName}>
              {words.download}
            </a>
            {onOpenInStudio && (
              <button type="button" className="media-canvas-btn" onClick={() => onOpenInStudio(gen)}>
                {words.openInStudio}
              </button>
            )}
          </div>
        )}

        {saveOpen && gen.state === "ready" && workspaceId && !readOnly && (
          <form className="media-canvas-save-form" onSubmit={handleSaveSubmit}>
            <input
              type="text"
              className="media-canvas-save-input"
              value={savePath}
              placeholder={words.pathPlaceholder}
              spellCheck={false}
              onChange={(event) => {
                setSavePath(event.target.value);
                setAlreadyThere(false);
                setActionError(null);
              }}
            />
            <button type="submit" className="media-canvas-btn primary" disabled={saving || !savePath.trim()}>
              {saving ? words.saving : alreadyThere ? words.replace : words.save}
            </button>
            <button type="button" className="media-canvas-btn" onClick={() => setSaveOpen(false)}>
              {words.cancel}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
