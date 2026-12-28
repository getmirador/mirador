import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { isMediaId, type MediaGeneration } from "../../shared/media-gen.ts";
import type { HarnessId } from "../../shared/model.ts";
import { ANTIGRAVITY_ASK_WAIT_MS, DEEPSEEK_ASK_WAIT_MS } from "../config.ts";
import type { MediaGenService, MediaWorkspaceReferenceItem, MediaWorkspaceVoiceReference } from "../media-gen.ts";
import type { Store } from "../store.ts";
import { withProgressHeartbeat } from "./progress-heartbeat.ts";
import {
  EDIT_IMAGE_TOOL,
  GENERATE_3D_TOOL,
  GENERATE_AUDIO_TOOL,
  GENERATE_IMAGE_TOOL,
  GENERATE_VIDEO_TOOL,
  MASK_IMAGE_TOOL,
  UPSCALE_IMAGE_TOOL,
  UPSCALE_VIDEO_TOOL,
} from "./tool-names.ts";

const toolError = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const MEDIA_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const imageWaitMs = (harness: HarnessId | undefined): number => {
  if (harness === "deepseek") return Math.max(1_000, DEEPSEEK_ASK_WAIT_MS - 5_000);
  if (harness === "antigravity") return Math.max(1_000, ANTIGRAVITY_ASK_WAIT_MS - 10_000);
  return 220_000;
};

const isExistingMediaFile = (mediaGen: MediaGenService, ref: string): boolean =>
  isMediaId(ref) && mediaGen.mediaFile(ref, "main") !== null;

const REBALANCE_SCHEMA = z
  .enum(["off", "on", "legacy", "balanced", "detail", "subtle"])
  .optional()
  .describe("Optional rebalance mode for models that support it (such as Krea 2). Use \"off\" or \"on\" for boolean rebalance.");

const parseToolRebalance = (value: z.infer<typeof REBALANCE_SCHEMA>): boolean | string | undefined => {
  if (value === "off") return false;
  if (value === "on") return true;
  return value;
};

const formatImageReady = (gen: MediaGeneration): string => {
  const details = [`mediaId ${gen.id}`, `model ${gen.model}`];
  const displaySize = gen.resultSize ?? gen.size;
  if (displaySize) details.push(`size ${displaySize}`);
  if (gen.outscale !== undefined) details.push(`outscale ${gen.outscale}×`);
  else if (gen.scale !== undefined) details.push(`scale ${gen.scale}×`);
  if (gen.creativity !== undefined) details.push(`creativity ${gen.creativity}`);
  if (gen.mimeType) details.push(gen.mimeType);
  if (gen.seed !== null) details.push(`seed ${gen.seed}`);
  const action =
    gen.mode === "upscale_image"
      ? "Image upscaled"
      : gen.mode === "mask"
        ? gen.background === "auto"
          ? "Subject mask created"
          : "Subject cutout created"
        : "Image generated";
  const lines = [`${action} (${details.join(", ")}) and displayed on the canvas.`];
  if (gen.savedPaths.length > 0) lines.push(`Saved to: ${gen.savedPaths.join(", ")}`);
  if (gen.error) lines.push(gen.error);
  return lines.join(" ");
};

/**
 * Registers built-in image, video and sound generation tools only when the media server is configured and supports them.
 * Uses min(1)/min(0.1) instead of positive() so Zod v4 does not emit exclusiveMinimum, which Gemini/Antigravity rejects.
 */
export function registerMediaTools(
  server: McpServer,
  mediaGen: MediaGenService,
  store: Store | null,
  callingConversation: (ctx: ServerContext) => Promise<string>,
): void {
  const availability = mediaGen.availability();
  if (
    !availability.configured ||
    (!availability.image &&
      !availability.imageUpscale &&
      !availability.imageMask &&
      !availability.video &&
      !availability.videoUpscale &&
      !availability.audio &&
      !availability.shape)
  ) return;

  const resolveCaller = async (ctx: ServerContext) => {
    const conversationId = await callingConversation(ctx);
    const conversation = store?.findConversation(conversationId);
    const workspace = conversation?.workspaceId ? store?.findWorkspace(conversation.workspaceId) : undefined;
    return { conversationId, conversation, workspace };
  };

  const refuseReadOnlySave = (saveTo: string | undefined, conversation: ReturnType<Store["findConversation"]>) =>
    saveTo?.trim() && conversation?.sideChatOf && !conversation.sideChatMayChangeFiles
      ? toolError("Read-only side chats cannot save files into the workspace.")
      : null;

  const runImageTool = async (
    ctx: ServerContext,
    harness: HarnessId | undefined,
    work: () => Promise<MediaGeneration>,
    options: { heartbeat?: string; label?: string } = {},
  ) => {
    const heartbeat = options.heartbeat ?? "Generating image…";
    const label = options.label ?? "Image generation";
    try {
      const gen = await work();
      const { generation, timedOut } = await withProgressHeartbeat(ctx, heartbeat, () =>
        mediaGen.awaitGeneration(gen.id, imageWaitMs(harness)),
      );
      if (timedOut) {
        return {
          content: [
            {
              type: "text" as const,
              text: `${label} is still running on the canvas (mediaId ${generation.id}, model ${generation.model}).`,
            },
          ],
        };
      }
      if (generation.state === "ready") {
        return { content: [{ type: "text" as const, text: formatImageReady(generation) }] };
      }
      if (generation.state === "cancelled") {
        return toolError(`${label} was cancelled (mediaId ${generation.id}).`);
      }
      return toolError(`${label} failed (${generation.model}, mediaId ${generation.id}): ${generation.error ?? "unknown error"}`);
    } catch (error) {
      return toolError(errorText(error));
    }
  };

  if (availability.image) {
    server.registerTool(
      GENERATE_IMAGE_TOOL,
      {
        description: "Generate an image on the configured media server and preview it on the canvas.",
        inputSchema: z.object({
          prompt: z.string().min(1).describe("Description of the image to generate."),
          model: z.string().optional().describe("Optional model ID; defaults to the configured/discovered image model."),
          size: z.string().optional().describe("Optional pixel size such as 1024x1024."),
          aspect_ratio: z.string().optional().describe("Optional aspect ratio such as 16:9 or 1:1."),
          steps: z.number().int().min(1).optional().describe("Optional inference step count."),
          guidance_scale: z.number().min(0).optional().describe("Optional classifier-free guidance scale."),
          negative_prompt: z.string().optional().describe("Optional negative prompt describing what to avoid."),
          seed: z.number().int().optional().describe("Optional integer seed for reproducibility."),
          background: z.enum(["auto", "transparent", "opaque"]).optional().describe("Optional background mode."),
          output_format: z.enum(["png", "webp", "jpeg"]).optional().describe("Optional output image format."),
          rebalance: REBALANCE_SCHEMA,
          save_to: z.string().optional().describe("Relative workspace path to save the generated image; will not overwrite existing files."),
          title: z.string().optional().describe("Optional short title for the canvas preview."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;
        return runImageTool(ctx, conversation?.harness, () =>
          mediaGen.startGeneration(
            {
              kind: "image",
              mode: "generate",
              prompt: input.prompt,
              model: input.model,
              size: input.size,
              aspectRatio: input.aspect_ratio,
              steps: input.steps,
              guidanceScale: input.guidance_scale,
              negativePrompt: input.negative_prompt,
              seed: input.seed,
              background: input.background,
              outputFormat: input.output_format,
              rebalance: parseToolRebalance(input.rebalance),
              saveTo: input.save_to,
              title: input.title,
              caller: "agent",
              conversationId,
              workspaceId: workspace?.id,
              resume: false,
            },
            { workspace, conversation },
          ),
        );
      },
    );

    server.registerTool(
      EDIT_IMAGE_TOOL,
      {
        description: "Edit one or more images (referenced by mediaId or workspace-relative path) on the configured media server and preview the result on the canvas.",
        inputSchema: z.object({
          prompt: z.string().min(1).describe("Instructions describing how to edit the image."),
          image: z.string().min(1).describe("Primary image to edit: an existing mediaId or a workspace-relative image path."),
          additional_images: z.array(z.string().min(1)).max(15).optional().describe("Optional additional reference images (mediaIds or workspace-relative paths)."),
          mask: z.string().min(1).optional().describe("Optional mask image (mediaId or workspace-relative path)."),
          model: z.string().optional().describe("Optional model ID; defaults to the configured/discovered image model."),
          size: z.string().optional().describe("Optional output pixel size such as 1024x1024."),
          steps: z.number().int().min(1).optional().describe("Optional inference step count."),
          guidance_scale: z.number().min(0).optional().describe("Optional classifier-free guidance scale."),
          negative_prompt: z.string().optional().describe("Optional negative prompt describing what to avoid."),
          seed: z.number().int().optional().describe("Optional integer seed for reproducibility."),
          background: z.enum(["auto", "transparent", "opaque"]).optional().describe("Optional background mode."),
          output_format: z.enum(["png", "webp", "jpeg"]).optional().describe("Optional output image format."),
          rebalance: REBALANCE_SCHEMA,
          save_to: z.string().optional().describe("Relative workspace path to save the edited image; will not overwrite existing files."),
          title: z.string().optional().describe("Optional short title for the canvas preview."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;

        const allRefs = [input.image, ...(input.additional_images ?? [])];
        const orderedWorkspaceImageRefs: MediaWorkspaceReferenceItem[] = allRefs.map((ref) =>
          isExistingMediaFile(mediaGen, ref) ? { mediaId: ref } : { workspacePath: ref },
        );
        const primaryIsMedia = isExistingMediaFile(mediaGen, input.image);
        const referenceMediaId = primaryIsMedia ? input.image : undefined;
        const maskMediaId = input.mask && isExistingMediaFile(mediaGen, input.mask) ? input.mask : undefined;
        const maskWorkspacePath = input.mask && !maskMediaId ? input.mask : undefined;

        return runImageTool(ctx, conversation?.harness, () =>
          mediaGen.startGeneration(
            {
              kind: "image",
              mode: "edit",
              prompt: input.prompt,
              model: input.model,
              size: input.size,
              steps: input.steps,
              guidanceScale: input.guidance_scale,
              negativePrompt: input.negative_prompt,
              seed: input.seed,
              background: input.background,
              outputFormat: input.output_format,
              rebalance: parseToolRebalance(input.rebalance),
              referenceMediaId,
              maskMediaId,
              saveTo: input.save_to,
              title: input.title,
              caller: "agent",
              conversationId,
              workspaceId: workspace?.id,
              resume: false,
            },
            {
              workspace,
              conversation,
              orderedWorkspaceImageRefs,
              maskWorkspacePath,
            },
          ),
        );
      },
    );
  }

  if (availability.imageUpscale) {
    server.registerTool(
      UPSCALE_IMAGE_TOOL,
      {
        description: "Upscale an image (referenced by mediaId or workspace-relative path) on the configured media server and preview it on the canvas.",
        inputSchema: z.object({
          image: z.string().min(1).describe("Image to upscale: an existing mediaId or a workspace-relative image path."),
          model: z.string().optional().describe("Optional upscaler model ID; defaults to the configured/discovered upscaler."),
          scale: z.number().int().min(1).max(8).optional().describe("Optional integer upscale factor served by the model (1, 2, 4, or 8)."),
          outscale: z.number().min(0.1).max(16).optional().describe("Optional exact target scale factor in (0, 16]."),
          size: z.string().optional().describe("Optional target pixel size such as 2048x2048 (ignored when outscale is set)."),
          creativity: z.number().int().min(0).optional().describe("Optional creativity level (0..upscale_levels-1) for models that support creativity levels."),
          output_format: z.enum(["png", "webp", "jpeg"]).optional().describe("Optional output image format."),
          save_to: z.string().optional().describe("Relative workspace path to save the upscaled image; will not overwrite existing files."),
          title: z.string().optional().describe("Optional short title for the canvas preview."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;
        const isMedia = isExistingMediaFile(mediaGen, input.image);
        return runImageTool(
          ctx,
          conversation?.harness,
          () =>
            mediaGen.startGeneration(
              {
                kind: "image",
                mode: "upscale_image",
                prompt: "",
                model: input.model,
                scale: input.scale,
                outscale: input.outscale,
                size: input.size,
                creativity: input.creativity,
                outputFormat: input.output_format,
                referenceMediaId: isMedia ? input.image : undefined,
                saveTo: input.save_to,
                title: input.title,
                caller: "agent",
                conversationId,
                workspaceId: workspace?.id,
                resume: false,
              },
              {
                workspace,
                conversation,
                workspaceImagePaths: isMedia ? undefined : [input.image],
              },
            ),
          { heartbeat: "Upscaling image…", label: "Image upscale" },
        );
      },
    );
  }

  if (availability.imageMask) {
    server.registerTool(
      MASK_IMAGE_TOOL,
      {
        description: "Cut out the subject (transparent background) or create a greyscale subject mask from an image (referenced by mediaId or workspace-relative path) on the configured media server and preview it on the canvas.",
        inputSchema: z.object({
          image: z.string().min(1).describe("Image to mask: an existing mediaId or a workspace-relative image path."),
          background: z
            .enum(["transparent", "auto"])
            .optional()
            .describe('Output mode: "transparent" (default) returns the image with subject alpha cutout; "auto" returns a greyscale mask.'),
          model: z.string().optional().describe("Optional mask model ID; defaults to the configured/discovered mask model."),
          output_format: z.enum(["png", "webp", "jpeg"]).optional().describe("Optional output image format (JPEG is refused when background is transparent)."),
          save_to: z.string().optional().describe("Relative workspace path to save the result; will not overwrite existing files."),
          title: z.string().optional().describe("Optional short title for the canvas preview."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;
        const isMedia = isExistingMediaFile(mediaGen, input.image);
        return runImageTool(
          ctx,
          conversation?.harness,
          () =>
            mediaGen.startGeneration(
              {
                kind: "image",
                mode: "mask",
                prompt: "",
                background: input.background ?? "transparent",
                model: input.model,
                outputFormat: input.output_format,
                referenceMediaId: isMedia ? input.image : undefined,
                saveTo: input.save_to,
                title: input.title,
                caller: "agent",
                conversationId,
                workspaceId: workspace?.id,
                resume: false,
              },
              {
                workspace,
                conversation,
                workspaceImagePaths: isMedia ? undefined : [input.image],
              },
            ),
          { heartbeat: "Creating subject mask…", label: "Subject mask" },
        );
      },
    );
  }

  if (availability.video) {
    server.registerTool(
      GENERATE_VIDEO_TOOL,
      {
        description:
          "Start generating a video asynchronously on the configured media server and display live progress on the canvas. Returns immediately; by default Mirador wakes you when the video finishes or fails.",
        inputSchema: z.object({
          prompt: z.string().min(1).describe("Description of the video scene and motion."),
          model: z.string().optional().describe("Optional model ID; defaults to the configured/discovered video model."),
          input_image: z.string().min(1).optional().describe("Optional starting image (mediaId from generate_image/edit_image, or workspace-relative path) for image-to-video."),
          last_frame: z.string().min(1).optional().describe("Optional ending keyframe image (mediaId or workspace-relative path)."),
          reference_images: z.array(z.string().min(1)).max(9).optional().describe("Optional reference images for ref2va models (mediaIds or workspace-relative paths). Cannot be combined with input_image or last_frame."),
          reference_videos: z.array(z.string().min(1)).max(3).optional().describe("Optional reference videos for ref2va models (mediaIds or workspace-relative paths). Cannot be combined with input_image or last_frame."),
          reference_audios: z.array(z.string().min(1)).max(3).optional().describe("Optional reference audio clips for ref2va models (mediaIds or workspace-relative paths). Cannot be combined with input_image or last_frame."),
          guide_audio: z.string().min(1).optional().describe("Optional guide audio track (mediaId or workspace-relative path) for song-guided or lip-sync video models."),
          guide_frame: z.number().int().optional().describe("Optional starting frame index for guide_audio. Negative values count from the end of the clip."),
          seconds: z.number().min(0.1).optional().describe("Video duration in seconds. Omit for the model's default or automatic duration."),
          size: z.string().optional().describe("Optional pixel size such as 1280x720."),
          aspect_ratio: z.string().optional().describe("Optional aspect ratio such as 16:9."),
          steps: z.number().int().min(1).optional().describe("Optional inference step count."),
          guidance_scale: z.number().min(0).optional().describe("Optional classifier-free guidance scale."),
          negative_prompt: z.string().optional().describe("Optional negative prompt describing what to avoid."),
          seed: z.number().int().optional().describe("Optional integer seed for reproducibility."),
          decoder: z.string().optional().describe("Optional video decoder name."),
          sampler: z.string().optional().describe("Optional sampler name for models that support multiple samplers."),
          latent_upscale: z.number().min(0.1).optional().describe("Optional latent upscale factor."),
          upscale_refine_steps: z.number().int().min(1).optional().describe("Optional refinement step count when latent_upscale is greater than 1."),
          save_to: z.string().optional().describe("Relative workspace path to save the generated video; will not overwrite existing files."),
          resume: z.boolean().optional().describe("When true (default), Mirador messages you when generation finishes or fails. Set false to update only the canvas."),
          title: z.string().optional().describe("Optional short title for the canvas preview."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;

        const hasKeyframes = Boolean(input.input_image || input.last_frame);
        const hasRef2va = Boolean(
          (input.reference_images?.length ?? 0) > 0 ||
            (input.reference_videos?.length ?? 0) > 0 ||
            (input.reference_audios?.length ?? 0) > 0,
        );
        if (hasKeyframes && hasRef2va) {
          return toolError("Cannot mix keyframe images (input_image/last_frame) with reference media (ref2va).");
        }

        const inputImageMediaId = input.input_image && isExistingMediaFile(mediaGen, input.input_image) ? input.input_image : undefined;
        const inputImageWorkspacePath = input.input_image && !inputImageMediaId ? input.input_image : undefined;
        const lastFrameMediaId = input.last_frame && isExistingMediaFile(mediaGen, input.last_frame) ? input.last_frame : undefined;
        const lastFrameWorkspacePath = input.last_frame && !lastFrameMediaId ? input.last_frame : undefined;

        const toOrderedRefs = (refs: string[] | undefined): MediaWorkspaceReferenceItem[] | undefined =>
          refs && refs.length > 0
            ? refs.map((ref) => (isExistingMediaFile(mediaGen, ref) ? { mediaId: ref } : { workspacePath: ref }))
            : undefined;
        const orderedWorkspaceImageRefs = toOrderedRefs(input.reference_images);
        const orderedWorkspaceVideoRefs = toOrderedRefs(input.reference_videos);
        const orderedWorkspaceAudioRefs = toOrderedRefs(input.reference_audios);
        const guideAudioMediaId = input.guide_audio && isExistingMediaFile(mediaGen, input.guide_audio) ? input.guide_audio : undefined;
        const guideAudioWorkspacePath = input.guide_audio && !guideAudioMediaId ? input.guide_audio : undefined;
        const resume = input.resume ?? true;

        try {
          const gen = await mediaGen.startGeneration(
            {
              kind: "video",
              mode: hasKeyframes ? "i2v" : "t2v",
              prompt: input.prompt,
              model: input.model,
              size: input.size,
              aspectRatio: input.aspect_ratio,
              seconds: input.seconds,
              steps: input.steps,
              guidanceScale: input.guidance_scale,
              negativePrompt: input.negative_prompt,
              seed: input.seed,
              decoder: input.decoder,
              sampler: input.sampler,
              latentUpscale: input.latent_upscale,
              upscaleRefineSteps: input.upscale_refine_steps,
              referenceMediaId: inputImageMediaId,
              guideAudioMediaId,
              guideFrame: input.guide_frame,
              lastFrameMediaId,
              saveTo: input.save_to,
              title: input.title,
              caller: "agent",
              conversationId,
              workspaceId: workspace?.id,
              resume,
            },
            {
              workspace,
              conversation,
              workspaceImagePaths: inputImageWorkspacePath ? [inputImageWorkspacePath] : undefined,
              orderedWorkspaceImageRefs,
              orderedWorkspaceVideoRefs,
              orderedWorkspaceAudioRefs,
              guideAudioWorkspacePath,
              lastFrameWorkspacePath,
            },
          );
          const text = resume
            ? `Video generation started (mediaId ${gen.id}, model ${gen.model}) and is showing live progress on the canvas. Mirador is polling the server and will message you when it finishes. End your turn now unless you have independent work.`
            : `Video generation started (mediaId ${gen.id}, model ${gen.model}) and is showing live progress on the canvas. Mirador will update the canvas when it finishes without messaging you.`;
          return { content: [{ type: "text" as const, text }] };
        } catch (error) {
          return toolError(errorText(error));
        }
      },
    );
  }

  if (availability.videoUpscale) {
    server.registerTool(
      UPSCALE_VIDEO_TOOL,
      {
        description:
          "Start upscaling an MP4 or MOV video (referenced by mediaId or workspace-relative path) asynchronously on the configured media server and display live progress on the canvas. Returns immediately; by default Mirador wakes you when the video finishes or fails.",
        inputSchema: z.object({
          video: z.string().min(1).describe("Input MP4 or MOV video: an existing video mediaId or a workspace-relative path."),
          model: z.string().optional().describe("Optional video upscaler model ID; defaults to the configured/discovered video upscaler."),
          scale: z.number().int().min(1).max(4).optional().describe("Upscale factor: 1, 2, or 4 (defaults to 4)."),
          size: z.string().optional().describe("Optional target pixel size (WIDTHxHEIGHT), input size × 1, 2, or 4."),
          seed: z.number().int().optional().describe("Optional integer seed for reproducibility."),
          save_to: z.string().optional().describe("Relative workspace path to save the upscaled video; will not overwrite existing files."),
          resume: z.boolean().optional().describe("When true (default), Mirador messages you when upscaling finishes or fails. Set false to update only the canvas."),
          title: z.string().optional().describe("Optional short title for the canvas preview."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;
        const isMedia = isExistingMediaFile(mediaGen, input.video);
        const resume = input.resume ?? true;
        try {
          const gen = await mediaGen.startGeneration(
            {
              kind: "video",
              mode: "upscale_video",
              prompt: "",
              model: input.model,
              scale: input.scale,
              size: input.size,
              seed: input.seed,
              referenceVideoMediaId: isMedia ? input.video : undefined,
              saveTo: input.save_to,
              title: input.title,
              caller: "agent",
              conversationId,
              workspaceId: workspace?.id,
              resume,
            },
            {
              workspace,
              conversation,
              workspaceVideoPath: isMedia ? undefined : input.video,
            },
          );
          const text = resume
            ? `Video upscale started (mediaId ${gen.id}, model ${gen.model}) and is showing live progress on the canvas. Mirador is polling the server and will message you when it finishes. End your turn now unless you have independent work.`
            : `Video upscale started (mediaId ${gen.id}, model ${gen.model}) and is showing live progress on the canvas. Mirador will update the canvas when it finishes without messaging you.`;
          return { content: [{ type: "text" as const, text }] };
        } catch (error) {
          return toolError(errorText(error));
        }
      },
    );
  }

  if (availability.audio) {
    server.registerTool(
      GENERATE_AUDIO_TOOL,
      {
        description:
          "Start making speech or a song asynchronously on the configured media server; it plays on the canvas when done. Returns immediately; by default Mirador wakes you when the audio finishes or fails. A song takes about as long to make as it plays.",
        inputSchema: z.object({
          lyrics: z.string().min(1).describe("For speech, the text to speak; for a song, lyrics to sing with section tags such as [verse] and [chorus]."),
          prompt: z.string().optional().describe("Optional voice design/direction for speech (omit if the model refuses instructions); required song description (genre, tempo, key, mood, vocals, instruments) for music."),
          mode: z
            .enum(["speech", "music"])
            .optional()
            .describe(
              'Optional generation mode: "speech" or "music". When omitted, defaults to "speech" if prompt is omitted or voice, language, split_granularity, or reference_audio is set.',
            ),
          voice: z.string().optional().describe("Optional built-in or voice-library voice name for speech models."),
          language: z.string().optional().describe("Optional language code or name for speech models (such as en, zh, de)."),
          split_granularity: z.enum(["none", "sentence", "clause"]).optional().describe("Optional sentence/clause splitting mode for long speech."),
          reference_audio: z.string().min(1).optional().describe("Optional zero-shot voice cloning reference audio (audio mediaId or workspace-relative path). Must be paired with reference_text."),
          reference_text: z.string().min(1).optional().describe("Exact transcript spoken in reference_audio. Must be paired with reference_audio."),
          model: z.string().optional().describe("Optional model ID; defaults to the configured/discovered speech or sound model."),
          seconds: z.number().min(1).optional().describe("Length in seconds. Omit to let the model end it naturally."),
          steps: z.number().int().min(1).optional().describe("Optional inference step count."),
          guidance_scale: z.number().min(1).max(30).optional().describe("Optional guidance scale (1 to 30)."),
          seed: z.number().int().optional().describe("Optional integer seed for reproducibility."),
          save_to: z.string().optional().describe("Relative workspace path to save the sound, such as music/song.wav or audio/greeting.wav; will not overwrite existing files."),
          resume: z.boolean().optional().describe("When true (default), Mirador messages you when the sound finishes or fails. Set false to update only the canvas."),
          title: z.string().optional().describe("Optional short title for the canvas player."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;
        const hasRefAudio = Boolean(input.reference_audio?.trim());
        const hasRefText = Boolean(input.reference_text?.trim());
        if (hasRefAudio !== hasRefText) {
          return toolError("reference_audio and reference_text must be provided together.");
        }
        let voiceReferences: Array<{ mediaId: string; text: string }> | undefined;
        let workspaceVoiceReferences: MediaWorkspaceVoiceReference[] | undefined;
        if (hasRefAudio && hasRefText) {
          const refAudio = input.reference_audio!.trim();
          const refText = input.reference_text!.trim();
          if (isExistingMediaFile(mediaGen, refAudio)) {
            voiceReferences = [{ mediaId: refAudio, text: refText }];
          } else {
            workspaceVoiceReferences = [{ workspacePath: refAudio, text: refText }];
          }
        }
        const inferredMode =
          input.mode ??
          (!input.prompt?.trim() ||
          input.voice?.trim() ||
          input.language?.trim() ||
          input.split_granularity !== undefined ||
          hasRefAudio
            ? "speech"
            : undefined);
        const resume = input.resume ?? true;
        try {
          const gen = await mediaGen.startGeneration(
            {
              kind: "audio",
              mode: inferredMode,
              prompt: input.prompt,
              lyrics: input.lyrics,
              voice: input.voice,
              language: input.language,
              splitGranularity: input.split_granularity,
              voiceReferences,
              model: input.model,
              seconds: input.seconds,
              steps: input.steps,
              guidanceScale: input.guidance_scale,
              seed: input.seed,
              saveTo: input.save_to,
              title: input.title,
              caller: "agent",
              conversationId,
              workspaceId: workspace?.id,
              resume,
            },
            { workspace, conversation, workspaceVoiceReferences },
          );
          const noun = gen.mode === "speech" ? "Speech" : "Sound";
          const text = resume
            ? `${noun} generation started (mediaId ${gen.id}, model ${gen.model}) and is showing progress on the canvas. Mirador will message you when it finishes. End your turn now unless you have independent work.`
            : `${noun} generation started (mediaId ${gen.id}, model ${gen.model}) and is showing progress on the canvas. Mirador will update the canvas when it finishes without messaging you.`;
          return { content: [{ type: "text" as const, text }] };
        } catch (error) {
          return toolError(errorText(error));
        }
      },
    );
  }

  if (availability.shape) {
    server.registerTool(
      GENERATE_3D_TOOL,
      {
        description:
          "Start generating a 3D mesh shape from a single image (by mediaId or workspace-relative path) asynchronously on the configured media server and preview it on the canvas. Returns immediately; by default Mirador wakes you when generation finishes or fails.",
        inputSchema: z.object({
          image: z.string().min(1).describe("Input image: an existing image mediaId or a workspace-relative image path."),
          model: z.string().optional().describe("Optional 3D shape model ID; defaults to the configured/discovered shape model."),
          format: z.enum(["glb", "obj", "ply", "stl"]).optional().describe("Output mesh format (defaults to glb)."),
          remove_background: z.boolean().optional().describe("When true, cut out the subject first with the configured mask model before generating the 3D shape."),
          octree_resolution: z.number().int().min(2).optional().describe("Optional octree mesh resolution within the model's supported range."),
          steps: z.number().int().min(2).optional().describe("Optional inference step count (2..max_steps)."),
          guidance_scale: z.number().min(0).optional().describe("Optional guidance scale (>= 0)."),
          volume_decoding: z.enum(["hierarchical", "dense"]).optional().describe("Optional volume decoding strategy."),
          seed: z.number().int().optional().describe("Optional integer seed for reproducibility."),
          save_to: z.string().optional().describe("Relative workspace path to save the mesh (.glb, .obj, .ply, or .stl); will not overwrite existing files."),
          resume: z.boolean().optional().describe("When true (default), Mirador messages you when generation finishes or fails. Set false to update only the canvas."),
          title: z.string().optional().describe("Optional short title for the canvas preview."),
        }),
        annotations: MEDIA_TOOL_ANNOTATIONS,
      },
      async (input, ctx) => {
        const { conversationId, conversation, workspace } = await resolveCaller(ctx);
        const refused = refuseReadOnlySave(input.save_to, conversation);
        if (refused) return refused;
        const isMedia = isExistingMediaFile(mediaGen, input.image);
        const resume = input.resume ?? true;
        try {
          const gen = await mediaGen.startGeneration(
            {
              kind: "shape",
              mode: "shape",
              prompt: "",
              model: input.model,
              shapeFormat: input.format,
              removeBackground: input.remove_background,
              octreeResolution: input.octree_resolution,
              steps: input.steps,
              guidanceScale: input.guidance_scale,
              volumeDecoding: input.volume_decoding,
              seed: input.seed,
              referenceMediaId: isMedia ? input.image : undefined,
              saveTo: input.save_to,
              title: input.title,
              caller: "agent",
              conversationId,
              workspaceId: workspace?.id,
              resume,
            },
            {
              workspace,
              conversation,
              workspaceImagePaths: isMedia ? undefined : [input.image],
            },
          );
          const text = resume
            ? `3D shape generation started (mediaId ${gen.id}, model ${gen.model}) and is showing live progress on the canvas. Mirador is polling the server and will message you when it finishes. End your turn now unless you have independent work.`
            : `3D shape generation started (mediaId ${gen.id}, model ${gen.model}) and is showing live progress on the canvas. Mirador will update the canvas when it finishes without messaging you.`;
          return { content: [{ type: "text" as const, text }] };
        } catch (error) {
          return toolError(errorText(error));
        }
      },
    );
  }
}
