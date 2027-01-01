import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationService } from "../host/conversations.ts";
import { CanvasService } from "../host/canvas/service.ts";
import { Hub } from "../host/hub.ts";
import { ImageStore } from "../host/images.ts";
import { MediaGenService } from "../host/media-gen.ts";
import { DEVICE_ROUTES, OPEN_TO_PEOPLE } from "../host/routes.ts";
import {
  handleMediaReferenceUpload,
  mediaLibraryFileResponse,
} from "../host/server.ts";
import { MAX_MEDIA_LIBRARY_IMAGE_REF_BYTES } from "../host/media-gen-client.ts";
import { MAX_UPLOADED_IMAGE_REF_BYTES, MAX_UPLOADED_VIDEO_REF_BYTES } from "../host/media-gen.ts";
import { PROBLEM_HEADER, problemInHeader } from "../shared/host-problems.ts";
import { defaultMediaGenSettings, UPLOADED_IMAGE_LABEL } from "../shared/media-gen.ts";
import { Store } from "../host/store.ts";
import type { SystemNotifications } from "../host/system-notifications.ts";
import type { Conversation, Workspace } from "../shared/model.ts";
import type { ServerMessage } from "../shared/protocol.ts";
import { NO_SANDBOX } from "../shared/sandbox.ts";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
]);
const MOV_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00,
  0x71, 0x74, 0x20, 0x20,
]);
const WEBM_BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function silentWav(sampleRate: number, sampleCount: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + sampleCount * 2);
  const view = new DataView(bytes.buffer);
  const writeAscii = (at: number, text: string) => [...text].forEach((ch, i) => view.setUint8(at + i, ch.charCodeAt(0)));
  writeAscii(0, "RIFF");
  view.setUint32(4, 0xffffffff, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, 0xffffffff, true);
  return bytes;
}

const tempDirs: string[] = [];
const activeServers: ReturnType<typeof Bun.serve>[] = [];
const activeServices: MediaGenService[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function serve(handler: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  activeServers.push(server);
  return server;
}

function expectNoMediaFiles(service: MediaGenService, dataDir: string, id: string): void {
  expect(service.mediaFile(id, "main")).toBeNull();
  const mediaDir = join(dataDir, "media");
  if (existsSync(mediaDir)) {
    expect(readdirSync(mediaDir).filter((name) => name.startsWith(id))).toEqual([]);
  }
}

function setupEnv(options: {
  pollIntervalMs?: number;
  maxUnchangedPolls?: number;
  onAvailabilityChanged?: () => void;
  onGenerationFinished?: (id: string) => void;
} = {}) {
  const dataDir = makeTempDir("mirador-media-data-");
  const workspaceDir = makeTempDir("mirador-media-ws-");
  const outsideDir = makeTempDir("mirador-media-outside-");

  const store = new Store(":memory:");
  const workspace: Workspace = {
    id: "w1",
    name: "proj",
    path: workspaceDir,
    defaultLaunch: { harness: "claude", profileId: null },
    color: null,
    position: 0,
    groupId: null,
    newConversationsIn: "folder",
    worktreeSetup: "",
    sandbox: NO_SANDBOX,
    sandboxPlugins: [],
    sideChatAccess: null,
    createdAt: 1,
  };
  const conversation: Conversation = {
    id: "11111111-1111-4111-8111-111111111111",
    workspaceId: "w1",
    harness: "claude",
    profileId: null,
    title: "media chat",
    titleSetByUser: false,
    position: 0,
    acpSessionId: null,
    askMode: "wait",
    bypassPermissions: false,
    status: "idle",
    statusDetail: null,
    openInTerminal: null,
    contextUsage: null,
    queuedMessages: [],
    usageLimit: null,
    jobWaits: [],
    planUsageAlerts: [],
    asyncTasks: [],
    scheduledTasks: [],
    waitingFor: null,
    pendingRequest: null,
    lastWords: null,
    activity: null,
    configOptions: [],
    createdAt: 1,
    updatedAt: 1,
  };
  store.insertWorkspace(workspace);
  store.insertConversation(conversation);

  const hub = new Hub();
  const broadcasts: ServerMessage[] = [];
  const origBroadcast = hub.broadcast.bind(hub);
  hub.broadcast = (message) => {
    broadcasts.push(message);
    origBroadcast(message);
  };
  const canvas = new CanvasService(store, hub, {} as ConversationService, {} as SystemNotifications, ["http://127.0.0.1:4601"]);
  const images = new ImageStore(join(dataDir, "images"));

  const service = new MediaGenService({
    store,
    canvas,
    hub,
    images,
    dataDir,
    pollIntervalMs: options.pollIntervalMs ?? 15,
    maxUnchangedPolls: options.maxUnchangedPolls,
    onAvailabilityChanged: options.onAvailabilityChanged,
    onGenerationFinished: options.onGenerationFinished ? (gen) => options.onGenerationFinished!(gen.id) : undefined,
    allowCrossOriginLoopback: true,
  });
  activeServices.push(service);

  return { dataDir, workspaceDir, outsideDir, store, workspace, conversation, hub, broadcasts, canvas, images, service };
}

afterEach(() => {
  while (activeServices.length > 0) activeServices.pop()!.stop();
  while (activeServers.length > 0) activeServers.pop()!.stop(true);
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("MediaGenService availability", () => {
  test("reports unconfigured, image-only Radiance, then video once LTX 2.5 appears", async () => {
    let availabilityChanges = 0;
    let includeVideo = false;
    const server = serve(() =>
      Response.json({
        data: [
          { id: "qwen-image-2.1", capabilities: { image_generation: true, image_edit: true } },
          ...(includeVideo ? [{ id: "ltx-2.5", capabilities: { video_generation: true } }] : []),
        ],
      }),
    );

    const { service } = setupEnv({ onAvailabilityChanged: () => availabilityChanges++ });
    expect(service.availability()).toEqual({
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
    });

    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    expect(availabilityChanges).toBe(1);

    const first = await service.discoverModels();
    expect(first.models.map((m) => m.id)).toEqual(["qwen-image-2.1"]);
    expect(service.availability().image).toBe(true);
    expect(service.availability().video).toBe(false);

    const changesBeforeVideo = availabilityChanges;
    includeVideo = true;
    const second = await service.discoverModels();
    expect(second.models.map((m) => m.id)).toEqual(["qwen-image-2.1", "ltx-2.5"]);
    expect(service.availability().video).toBe(true);
    expect(availabilityChanges).toBeGreaterThan(changesBeforeVideo);
  });

  test("offers sound once a music model is discovered on an OpenAI-protocol server, and never on Gemini", async () => {
    let includeMusic = false;
    const server = serve(() =>
      Response.json({ data: [{ id: "qwen-image-2.1" }, ...(includeMusic ? [{ id: "minimax-music3" }] : [])] }),
    );
    let availabilityChanges = 0;
    const { service } = setupEnv({ onAvailabilityChanged: () => availabilityChanges++ });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();
    expect(service.availability().audio).toBe(false);

    const changesBeforeMusic = availabilityChanges;
    includeMusic = true;
    await service.discoverModels();
    expect(service.availability().audio).toBe(true);
    expect(service.availability().audioModels.map((m) => m.id)).toEqual(["minimax-music3"]);
    expect(availabilityChanges).toBeGreaterThan(changesBeforeMusic);

    service.saveSettings({
      server: { provider: "gemini", url: "", apiKey: "key" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "minimax-music3",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    expect(service.availability().audio).toBe(false);
    await expect(service.startGeneration({ kind: "audio", prompt: "pop", lyrics: "la la" })).rejects.toThrow(/No sound generation server/);
  });
});

describe("MediaGenService generation & lifecycle", () => {
  test("runs image generation with SSE previews, persists file, and updates MediaCanvasItem", async () => {
    const server = serve(() => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`event: image_generation.partial_image\ndata: ${JSON.stringify({ b64_json: b64(JPEG_BYTES), partial_image_index: 0 })}\n\n`));
          controller.enqueue(encoder.encode(`event: image_generation.completed\ndata: ${JSON.stringify({ b64_json: b64(PNG_BYTES) })}\n\n`));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    });

    const { service, store, broadcasts, conversation } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "qwen-image-2.1",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const started = await service.startGeneration({
      kind: "image",
      prompt: "cozy lighthouse",
      conversationId: conversation.id,
      workspaceId: "w1",
      title: "Lighthouse",
    });
    expect(started.state).toBe("generating");
    expect(started.canvasItemId).toBeTruthy();

    const { generation, timedOut } = await service.awaitGeneration(started.id, 5000);
    expect(timedOut).toBe(false);
    expect(generation.state).toBe("ready");
    expect(generation.mimeType).toBe("image/png");
    expect(generation.byteSize).toBe(PNG_BYTES.byteLength);

    expect(broadcasts.some((m) => m.type === "media.preview" && m.id === started.id)).toBe(true);
    const file = service.mediaFile(started.id, "main");
    expect(file?.mimeType).toBe("image/png");
    const canvasItem = store.findCanvasItem(generation.canvasItemId!);
    expect(canvasItem?.kind).toBe("media");
    if (canvasItem?.kind === "media") {
      expect(canvasItem.generation.state).toBe("ready");
    }
  });

  test("separate video endpoint contributes only video models and routes by source", async () => {
    let primaryImagePosts = 0;
    let primaryVideoPosts = 0;
    let videoServerVideoPosts = 0;
    const primary = serve((req) => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "qwen-image-2.1", capabilities: { image_generation: true, image_edit: true, video_generation: true, video_image_cond: true } },
            { id: "shared-ltx", capabilities: { video_generation: true } },
          ],
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/images/generations") {
        primaryImagePosts += 1;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        primaryVideoPosts += 1;
        return Response.json({ id: "vid_primary", status: "queued", progress: 0 });
      }
      return new Response("not found", { status: 404 });
    });
    const videoServer = serve((req) => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "video-image-only", capabilities: { image_generation: true } },
            { id: "video-ltx", capabilities: { video_generation: true } },
          ],
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        videoServerVideoPosts += 1;
        return Response.json({ id: "vid_video_source", status: "queued", progress: 0 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_video_source") {
        return Response.json({ id: "vid_video_source", status: "completed", progress: 100 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_video_source/content") {
        if (url.searchParams.get("variant") === "thumbnail") return new Response("not found", { status: 404 });
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv();
    const primaryEndpoint = { provider: "openai" as const, url: `http://127.0.0.1:${primary.port}`, apiKey: "" };
    const videoEndpoint = { provider: "openai" as const, url: `http://127.0.0.1:${videoServer.port}`, apiKey: "" };
    service.saveSettings({
      server: primaryEndpoint,
      videoServer: videoEndpoint,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const snapshot = await service.discoverModels();
    expect(snapshot.models.map((model) => [model.id, model.source, model.kinds])).toEqual([
      ["qwen-image-2.1", "shared", ["image", "video"]],
      ["shared-ltx", "shared", ["video"]],
      ["video-ltx", "video", ["video"]],
    ]);
    expect(service.availability().imageModels.map((model) => model.id)).toEqual(["qwen-image-2.1"]);
    expect(service.availability().videoModels.map((model) => model.id)).toEqual(["video-ltx"]);

    const image = await service.startGeneration({ kind: "image", prompt: "primary image" });
    const video = await service.startGeneration({ kind: "video", prompt: "video server video" });
    await service.awaitGeneration(image.id, 5000);
    await service.awaitGeneration(video.id, 5000);
    expect(primaryImagePosts).toBe(1);
    expect(primaryVideoPosts).toBe(0);
    expect(videoServerVideoPosts).toBe(1);

    service.saveSettings({ server: null, videoServer: videoEndpoint, defaultImageModel: "", defaultImageUpscaleModel: "", defaultMaskModel: "", defaultVideoUpscaleModel: "", defaultVideoModel: "", defaultAudioModel: "", defaultSpeechModel: "", defaultShapeModel: "" });
    await service.discoverModels();
    expect(service.availability().image).toBe(false);
    expect(service.availability().video).toBe(true);
    await expect(service.startGeneration({ kind: "image", prompt: "no primary image server" })).rejects.toThrow(
      "No image generation server is configured.",
    );
    const videoOnly = await service.startGeneration({ kind: "video", prompt: "video only" });
    await service.awaitGeneration(videoOnly.id, 5000);
    expect(videoServerVideoPosts).toBe(2);
  });

  test("polls async video to completion, stores MP4 + thumbnail, wakes conversation only when resume: true, and supports restart recovery", async () => {
    let pollCount = 0;
    const server = serve((req) => {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        return Response.json({ id: `vid_${pollCount}`, status: "queued", progress: 0 });
      }
      if (req.method === "GET" && url.pathname.startsWith("/v1/videos/") && !url.pathname.endsWith("/content")) {
        pollCount++;
        if (pollCount === 1) return Response.json({ id: "vid_0", status: "in_progress", progress: 50 });
        return Response.json({ id: "vid_0", status: "completed", progress: 100 });
      }
      if (url.pathname.endsWith("/content")) {
        if (url.searchParams.get("variant") === "thumbnail") {
          return new Response(WEBP_BYTES, { headers: { "Content-Type": "image/webp" } });
        }
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const woken: string[] = [];
    const { service, store, conversation } = setupEnv({ onGenerationFinished: (id) => woken.push(id) });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const v1 = await service.startGeneration({
      kind: "video",
      prompt: "ocean tide",
      conversationId: conversation.id,
      resume: true,
    });
    const res1 = await service.awaitGeneration(v1.id, 5000);
    expect(res1.generation.state).toBe("ready");
    expect(res1.generation.hasThumbnail).toBe(true);
    expect(service.mediaFile(v1.id, "main")?.mimeType).toBe("video/mp4");
    expect(service.mediaFile(v1.id, "thumbnail")?.mimeType).toBe("image/webp");
    expect(woken).toEqual([v1.id]);

    // resume: false must NOT wake conversation
    const v2 = await service.startGeneration({
      kind: "video",
      prompt: "rain",
      conversationId: conversation.id,
      resume: false,
    });
    await service.awaitGeneration(v2.id, 5000);
    expect(woken).toEqual([v1.id]);

    // Restart recovery: video with remoteJobId resumes, leftover image without remoteJobId fails cleanly.
    const orphanVideoId = "orphanvid0000001";
    const orphanImageId = "orphanimg0000001";
    store.upsertMediaGeneration({
      ...res1.generation,
      id: orphanVideoId,
      state: "generating",
      remoteJobId: "vid_0",
      fileName: null,
      mimeType: null,
      byteSize: null,
      hasThumbnail: false,
      completedAt: null,
      resumeConversation: false,
    });
    store.upsertMediaGeneration({
      ...res1.generation,
      id: orphanImageId,
      kind: "image",
      mode: "generate",
      state: "generating",
      remoteJobId: null,
      fileName: null,
      mimeType: null,
      byteSize: null,
      hasThumbnail: false,
      completedAt: null,
    });

    expect(service.atWorkForARestart(), "a restart loses the image, not the video the server goes on making").toEqual([conversation.id]);
    service.resumePendingJobs();
    expect(service.atWorkForARestart()).toEqual([]);
    expect(store.findMediaGeneration(orphanImageId)?.state).toBe("failed");
    const resumed = await service.awaitGeneration(orphanVideoId, 5000);
    expect(resumed.generation.state).toBe("ready");
  });

  test("makes a song with the default sound model, stores its lyrics, shows progress, saves the WAV and wakes the conversation", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "qwen-image-2.1" }, { id: "minimax-music3" }] });
      if (url.pathname !== "/v1/audio/speech") return new Response("not found", { status: 404 });
      bodies.push((await req.json()) as Record<string, unknown>);
      const wav = silentWav(8000, 16000);
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(wav.subarray(0, 44 + 8000));
          await Bun.sleep(30);
          controller.enqueue(wav.subarray(44 + 8000));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "audio/wav", "X-Seed": "31" } });
    });

    const woken: string[] = [];
    const { service, store, broadcasts, conversation, workspace, workspaceDir } = setupEnv({ onGenerationFinished: (id) => woken.push(id) });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "qwen-image-2.1",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "minimax-music3",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    await expect(service.startGeneration({ kind: "audio", prompt: "synth pop", lyrics: "   " })).rejects.toThrow(/Lyrics/);

    const started = await service.startGeneration({
      kind: "audio",
      prompt: "synth pop",
      lyrics: "  [verse]\nNeon rain  ",
      seconds: 2,
      conversationId: conversation.id,
      workspaceId: workspace.id,
      saveTo: "songs/neon.wav",
      resume: true,
    });
    expect(started.mode).toBe("t2a");
    expect(started.state).toBe("generating");
    expect(started.lyrics).toBe("[verse]\nNeon rain");

    const { generation, timedOut } = await service.awaitGeneration(started.id, 5000);
    expect(timedOut).toBe(false);
    expect(generation.state).toBe("ready");
    expect(generation.mimeType).toBe("audio/wav");
    expect(generation.seed).toBe(31);
    expect(generation.savedPaths).toEqual(["songs/neon.wav"]);
    expect(existsSync(join(workspaceDir, "songs/neon.wav"))).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ model: "minimax-music3", input: "[verse]\nNeon rain", instructions: "synth pop", duration: 2 });
    expect(woken).toEqual([started.id]);

    const progress = broadcasts.flatMap((m) => (m.type === "media.update" && m.generation.id === started.id ? [m.generation.progress] : []));
    expect(progress.some((percent) => percent !== null && percent > 0 && percent < 100)).toBe(true);
    expect(progress.at(-1)).toBe(100);

    const canvasItem = store.findCanvasItem(generation.canvasItemId!);
    expect(canvasItem?.kind === "media" && canvasItem.generation.lyrics).toBe("[verse]\nNeon rain");

    await expect(service.saveToWorkspace(started.id, workspace, conversation, "songs/neon.png")).rejects.toThrow(/extensions/i);
    expect((await service.saveToWorkspace(started.id, workspace, conversation, "songs/copy.wav")).savedPaths).toEqual(["songs/neon.wav", "songs/copy.wav"]);
  });

  test("a failed song is reported with the server's reason", async () => {
    const server = serve(() => Response.json({ error: { message: "model minimax-music3 is loading" } }, { status: 503 }));
    const woken: string[] = [];
    const { service, conversation } = setupEnv({ onGenerationFinished: (id) => woken.push(id) });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "minimax-music3",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const started = await service.startGeneration({ kind: "audio", prompt: "ballad", lyrics: "oh", conversationId: conversation.id, resume: true });
    const { generation } = await service.awaitGeneration(started.id, 5000);
    expect(generation.state).toBe("failed");
    expect(generation.error).toContain("model minimax-music3 is loading");
    expect(woken).toEqual([started.id]);
  });

  test("speech supports optional/forbidden/required instructions, voice library, cloning refs, and model separation", async () => {
    const bodies: Record<string, unknown>[] = [];
    const voiceQueries: string[] = [];
    const refWav = silentWav(8000, 16);
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "minimax-music3",
              capabilities: {
                audio_generation: true,
                audio_kind: "music",
                audio_instructions: true,
                audio_instructions_required: true,
                audio_max_seconds: 60,
              },
            },
            {
              id: "ming-3.0-tts",
              capabilities: {
                audio_generation: true,
                audio_kind: "speech",
                audio_instructions: true,
                audio_instructions_required: false,
                audio_voice: true,
                audio_voice_library: true,
                audio_max_references: 1,
                audio_max_seconds: 30,
              },
            },
            {
              id: "fish-drama-3",
              capabilities: {
                audio_generation: true,
                audio_kind: "speech",
                audio_instructions: false,
                audio_instructions_required: false,
                audio_max_references: 0,
              },
            },
            {
              id: "breeze-tts-2",
              capabilities: {
                audio_generation: true,
                audio_kind: "speech",
                audio_instructions: true,
                audio_instructions_required: true,
              },
            },
          ],
        });
      }
      if (url.pathname === "/v1/audio/voices") {
        voiceQueries.push(url.searchParams.get("model") ?? "");
        return Response.json({ voices: ["narrator", "host"] });
      }
      if (url.pathname === "/v1/audio/speech") {
        bodies.push((await req.json()) as Record<string, unknown>);
        return new Response(silentWav(8000, 16), { headers: { "Content-Type": "audio/wav" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, store, conversation, workspace, workspaceDir } = setupEnv();
    writeFileSync(join(workspaceDir, "clip.wav"), refWav);
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "minimax-music3",
      defaultSpeechModel: "ming-3.0-tts",
      defaultShapeModel: "",
    });
    await service.discoverModels();
    expect(service.availability().speech).toBe(true);
    expect(service.availability().music).toBe(true);

    expect(await service.listAudioVoices()).toEqual({ model: "ming-3.0-tts", voices: ["narrator", "host"] });
    expect(voiceQueries).toEqual(["ming-3.0-tts"]);

    await expect(
      service.startGeneration({ kind: "audio", mode: "speech", model: "fish-drama-3", prompt: "warm voice", lyrics: "hi" }),
    ).rejects.toThrow(/does not accept voice instructions/i);

    await expect(
      service.startGeneration({ kind: "audio", mode: "speech", model: "breeze-tts-2", prompt: "", lyrics: "hi" }),
    ).rejects.toThrow(/requires voice instructions/i);

    await expect(
      service.startGeneration({ kind: "audio", mode: "speech", model: "ming-3.0-tts", lyrics: "hi", seconds: 45 }),
    ).rejects.toThrow(/up to 30 seconds/i);

    await expect(
      service.startGeneration({ kind: "audio", mode: "speech", model: "ming-3.0-tts", lyrics: "hi", guidanceScale: 40 }),
    ).rejects.toThrow(/between 1 and 30/i);

    const uploaded = await service.storeUploadedReference(refWav, "audio");
    await expect(
      service.startGeneration({
        kind: "audio",
        mode: "speech",
        model: "fish-drama-3",
        lyrics: "hi",
        voiceReferences: [{ uploadId: uploaded.refId, text: "sample" }],
      }),
    ).rejects.toThrow(/does not support reference voices/i);

    await expect(
      service.startGeneration({
        kind: "audio",
        mode: "speech",
        model: "ming-3.0-tts",
        lyrics: "hi",
        voiceReferences: [
          { uploadId: uploaded.refId, text: "one" },
          { uploadId: uploaded.refId, text: "two" },
        ],
      }),
    ).rejects.toThrow(/at most 1 reference voice/i);

    const created = await service.startGeneration({
      kind: "audio",
      mode: "speech",
      lyrics: "Hello from Mirador",
      voice: "narrator",
      language: "en",
      splitGranularity: "sentence",
      voiceReferences: [{ uploadId: uploaded.refId, text: "Reference transcript" }],
      conversationId: conversation.id,
      workspaceId: workspace.id,
    });
    const { generation: ready } = await service.awaitGeneration(created.id, 5000);
    expect(ready.state).toBe("ready");
    expect(ready.model).toBe("ming-3.0-tts");
    expect(ready.voice).toBe("narrator");
    expect(ready.language).toBe("en");
    expect(ready.splitGranularity).toBe("sentence");
    const item = store.findCanvasItem(ready.canvasItemId!);
    expect(item?.title).toBe("Hello from Mirador");
    expect("instructions" in bodies[0]!).toBe(false);
    expect(bodies[0]).toMatchObject({
      model: "ming-3.0-tts",
      input: "Hello from Mirador",
      voice: "narrator",
      language: "en",
      split_granularity: "sentence",
      references: [{ audio: `data:audio/wav;base64,${b64(refWav)}`, text: "Reference transcript" }],
    });

    const workspaceSpeech = await service.startGeneration(
      {
        kind: "audio",
        mode: "speech",
        prompt: "Crisp radio announcer direction",
        lyrics: "From workspace",
        workspaceId: workspace.id,
      },
      { workspace, conversation, workspaceVoiceReferences: [{ workspacePath: "clip.wav", text: "Workspace transcript" }] },
    );
    const { generation: wsReady } = await service.awaitGeneration(workspaceSpeech.id, 5000);
    expect(wsReady.state).toBe("ready");
    expect(store.findCanvasItem(wsReady.canvasItemId!)?.title).toBe("From workspace");
    expect(bodies[1]?.references).toEqual([{ audio: `data:audio/wav;base64,${b64(refWav)}`, text: "Workspace transcript" }]);

    // Music mode rejects speech-only fields.
    for (const badMusic of [
      { kind: "audio" as const, mode: "music" as const, prompt: "pop", lyrics: "la", voice: "narrator" },
      { kind: "audio" as const, mode: "music" as const, prompt: "pop", lyrics: "la", language: "en" },
      { kind: "audio" as const, mode: "music" as const, prompt: "pop", lyrics: "la", splitGranularity: "sentence" as const },
      {
        kind: "audio" as const,
        mode: "music" as const,
        prompt: "pop",
        lyrics: "la",
        voiceReferences: [{ uploadId: uploaded.refId, text: "sample" }],
      },
    ]) {
      await expect(service.startGeneration(badMusic)).rejects.toThrow(/speech-only/i);
    }

    // Speech-only model in music mode rejects speech-only fields too.
    await expect(
      service.startGeneration({
        kind: "audio",
        mode: "music",
        model: "minimax-music3",
        prompt: "pop",
        lyrics: "la",
        voice: "narrator",
      }),
    ).rejects.toThrow(/speech-only/i);

    // Oversized base64 dataUrl (> 50 MB decoded) is rejected before decoding.
    const oversizedBase64 = "A".repeat(Math.ceil((50 * 1024 * 1024) / 0.75) + 4);
    await expect(
      service.startGeneration({
        kind: "audio",
        mode: "speech",
        model: "breeze-tts-2",
        prompt: "calm",
        lyrics: "hi",
        voiceReferences: [{ dataUrl: `data:audio/wav;base64,${oversizedBase64}`, text: "big" }],
      }),
    ).rejects.toThrow(/50 MB limit/i);

    // Undefined audioMaxReferences caps voiceReferences at 8.
    await expect(
      service.startGeneration({
        kind: "audio",
        mode: "speech",
        model: "breeze-tts-2",
        prompt: "calm",
        lyrics: "hi",
        voiceReferences: Array.from({ length: 9 }, (_, i) => ({ uploadId: uploaded.refId, text: `ref ${i}` })),
      }),
    ).rejects.toThrow(/at most 8 reference voices/i);
  });

  test("mode music never falls back to speech-only models and listAudioVoices prefers speech models", async () => {
    const voiceQueries: string[] = [];
    const server = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "fish-drama-3",
              capabilities: { audio_generation: true, audio_kind: "speech", audio_voice_library: false },
            },
            {
              id: "ming-3.0-tts",
              capabilities: { audio_generation: true, audio_kind: "speech", audio_voice_library: true },
            },
          ],
        });
      }
      if (url.pathname === "/v1/audio/voices") {
        voiceQueries.push(url.searchParams.get("model") ?? "");
        return Response.json({ voices: ["narrator"] });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    await expect(
      service.startGeneration({ kind: "audio", mode: "music", prompt: "ambient pad", lyrics: "[inst]" }),
    ).rejects.toThrow(/No music generation model/i);

    expect(await service.listAudioVoices()).toEqual({ model: "ming-3.0-tts", voices: ["narrator"] });
    expect(voiceQueries).toEqual(["ming-3.0-tts"]);
  });

  test("saveToWorkspace enforces side-chat permissions, traversal/symlink guards, extensions, and replace: false", async () => {
    const server = serve(() => Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] }));
    const { service, workspace, workspaceDir, outsideDir, conversation, store } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "qwen-image-2.1",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const started = await service.startGeneration({ kind: "image", prompt: "icon" });
    await service.awaitGeneration(started.id, 5000);

    // Read-only side chat refused
    const sideChat: Conversation = {
      ...conversation,
      id: "22222222-2222-4222-8222-222222222222",
      sideChatOf: conversation.id,
    };
    await expect(service.saveToWorkspace(started.id, workspace, sideChat, "assets/icon.png")).rejects.toThrow(/side chat/i);

    // Traversal refused
    await expect(service.saveToWorkspace(started.id, workspace, conversation, "../escape.png")).rejects.toThrow();

    // Symlink escape refused
    const linkDir = join(workspaceDir, "link-out");
    symlinkSync(outsideDir, linkDir);
    await expect(service.saveToWorkspace(started.id, workspace, conversation, "link-out/evil.png")).rejects.toThrow();

    // Bad extension refused
    await expect(service.saveToWorkspace(started.id, workspace, conversation, "assets/icon.svg")).rejects.toThrow(/extensions/i);

    // Valid save works and records savedPaths
    const first = await service.saveToWorkspace(started.id, workspace, conversation, "assets/icon.png");
    expect(first.path).toBe("assets/icon.png");
    expect(first.savedPaths).toEqual(["assets/icon.png"]);
    expect(store.findMediaGeneration(started.id)?.savedPaths).toEqual(["assets/icon.png"]);

    // replace: false refuses overwrite
    await expect(service.saveToWorkspace(started.id, workspace, conversation, "assets/icon.png", { replace: false })).rejects.toThrow();

    // replace: true succeeds
    const second = await service.saveToWorkspace(started.id, workspace, conversation, "assets/icon.png", { replace: true });
    expect(second.savedPaths).toEqual(["assets/icon.png"]);

    // Workspace reference image outside workspace refused
    writeFileSync(join(outsideDir, "secret.png"), PNG_BYTES);
    await expect(
      service.startGeneration({ kind: "image", prompt: "edit" }, { workspace, conversation, workspaceImagePaths: ["../secret.png"] }),
    ).rejects.toThrow(/outside/i);
  });

  test("a successful manual save clears a stale auto-save error", async () => {
    const server = serve(() => Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] }));
    const { service, workspace, workspaceDir, store } = setupEnv();
    writeFileSync(join(workspaceDir, "existing.png"), PNG_BYTES);
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "qwen-image-2.1",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const started = await service.startGeneration({
      kind: "image",
      prompt: "auto save",
      workspaceId: workspace.id,
      saveTo: "existing.png",
    });
    const { generation } = await service.awaitGeneration(started.id, 5000);
    expect(generation.state).toBe("ready");
    expect(generation.error).toContain("saving to existing.png failed");

    const saved = await service.saveToWorkspace(started.id, workspace, undefined, "saved.png");
    expect(saved.savedPaths).toEqual(["saved.png"]);
    expect(store.findMediaGeneration(started.id)?.error).toBeNull();
    expect(store.findMediaGeneration(started.id)?.savedPaths).toEqual(["saved.png"]);
  });

  test("media library routes are owner-only and serve HTTP Range 206 with strict headers", async () => {
    expect(DEVICE_ROUTES["/media-library/reference"]).toEqual(["POST"]);
    expect(DEVICE_ROUTES["/media-library/:mediaId"]).toEqual(["GET"]);
    expect(DEVICE_ROUTES["/media-library/:mediaId/thumbnail"]).toEqual(["GET"]);
    expect(OPEN_TO_PEOPLE.has("/media-library/reference")).toBe(false);
    expect(OPEN_TO_PEOPLE.has("/media-library/:mediaId")).toBe(false);
    expect(OPEN_TO_PEOPLE.has("/media-library/:mediaId/thumbnail")).toBe(false);

    const server = serve(() => Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] }));
    const { service } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "qwen-image-2.1",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const started = await service.startGeneration({ kind: "image", prompt: "range test" });
    await service.awaitGeneration(started.id, 5000);
    const file = service.mediaFile(started.id, "main")!;

    const mediaServer = serve(() => mediaLibraryFileResponse(file));
    const response = await fetch(`http://127.0.0.1:${mediaServer.port}/media-library/${started.id}`, {
      headers: { Range: "bytes=0-7" },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-type")).toBe("image/png");
    const slice = new Uint8Array(await response.arrayBuffer());
    expect(slice).toEqual(PNG_BYTES.subarray(0, 8));
  });

  test("storeUploadedReference validates format and loadUploadedReference rejects traversal ids", async () => {
    const { service } = setupEnv();
    const stored = await service.storeUploadedReference(PNG_BYTES);
    expect(stored.mimeType).toBe("image/png");

    const loaded = await service.loadUploadedReference(stored.refId);
    expect(loaded.mimeType).toBe("image/png");
    expect(loaded.ext).toBe("png");
    expect(loaded.bytes).toEqual(PNG_BYTES);

    await expect(service.storeUploadedReference(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).rejects.toThrow(/supported image format/i);
    await expect(service.storeUploadedReference(new TextEncoder().encode("<!doctype html><html></html>"))).rejects.toThrow(/supported image format/i);
    await expect(service.loadUploadedReference("../escape")).rejects.toThrow(/invalid/i);
    await expect(service.loadUploadedReference("../../etc/passwd")).rejects.toThrow(/invalid/i);
  });

  test("deleting a conversation mid-generation settles cleanly for both image and video", async () => {
    let releaseImage!: () => void;
    let releaseVideoPoll!: () => void;
    const imageGate = new Promise<void>((resolve) => {
      releaseImage = resolve;
    });
    const videoPollGate = new Promise<void>((resolve) => {
      releaseVideoPoll = resolve;
    });

    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/images/generations") {
        await imageGate;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        return Response.json({ id: "vid_del", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid_del" && req.method === "GET") {
        await videoPollGate;
        return Response.json({ id: "vid_del", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/vid_del/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, store, conversation } = setupEnv({ pollIntervalMs: 10 });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "qwen-image-2.1",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const img = await service.startGeneration({ kind: "image", prompt: "vanishing image", conversationId: conversation.id });
    const vid = await service.startGeneration({ kind: "video", prompt: "vanishing video", conversationId: conversation.id });

    // Delete the conversation while both jobs are actively in flight.
    store.deleteConversation(conversation.id);
    releaseImage();
    releaseVideoPoll();

    const imgDone = await service.awaitGeneration(img.id, 5000);
    const vidDone = await service.awaitGeneration(vid.id, 5000);
    expect(imgDone.generation.state).toBe("ready");
    expect(vidDone.generation.state).toBe("ready");

    // Starting a generation referencing a deleted conversation must not throw or keep a dangling conversationId.
    const orphan = await service.startGeneration({ kind: "image", prompt: "missing conv", conversationId: conversation.id });
    expect(orphan.conversationId).toBeNull();
    const orphanDone = await service.awaitGeneration(orphan.id, 5000);
    expect(orphanDone.generation.state).toBe("ready");
  });

  test("pollVideoJob recovers from transient HTTP 502 error and completes", async () => {
    let pollCount = 0;
    const server = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        return Response.json({ id: "vid_flaky", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid_flaky" && req.method === "GET") {
        pollCount += 1;
        if (pollCount === 1) return Response.json({ error: "bad gateway" }, { status: 502 });
        return Response.json({ id: "vid_flaky", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/vid_flaky/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv({ pollIntervalMs: 10 });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const started = await service.startGeneration({ kind: "video", prompt: "resilient poll" });
    const done = await service.awaitGeneration(started.id, 5000);
    expect(pollCount).toBe(2);
    expect(done.generation.state).toBe("ready");
  });

  test("pollVideoJob fails a completed video whose download keeps failing instead of polling forever", async () => {
    let downloadAttempts = 0;
    const server = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        return Response.json({ id: "vid_lost", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid_lost" && req.method === "GET") {
        return Response.json({ id: "vid_lost", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/vid_lost/content") {
        downloadAttempts += 1;
        return Response.json({ error: "storage unavailable" }, { status: 503 });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv({ pollIntervalMs: 10 });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const started = await service.startGeneration({ kind: "video", prompt: "never downloads" });
    const done = await service.awaitGeneration(started.id, 5000);
    expect(done.generation.state).toBe("failed");
    expect(downloadAttempts).toBe(5);
  });

  const mediaSettings = (url: string, provider: "openai" | "gemini" = "openai") => ({
    server: { provider, url, apiKey: provider === "gemini" ? "k" : "" },
    videoServer: null,
    defaultImageModel: "",
    defaultVideoModel: "",
    defaultVideoUpscaleModel: "",
    defaultImageUpscaleModel: "",
    defaultMaskModel: "",
    defaultAudioModel: "",
    defaultSpeechModel: "",
    defaultShapeModel: "",
  });

  test("a video job that stops making progress fails, and one that still moves doesn't", async () => {
    let polls = 0;
    let moving = true;
    const server = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/videos" && req.method === "POST") return Response.json({ id: "vid_stuck", status: "queued", progress: 0 });
      if (url.pathname === "/v1/videos/vid_stuck") {
        polls += 1;
        if (polls > 12) moving = false;
        return Response.json({ id: "vid_stuck", status: "processing", progress: moving ? polls : 12 });
      }
      return new Response("not found", { status: 404 });
    });
    const { service } = setupEnv({ pollIntervalMs: 2, maxUnchangedPolls: 5 });
    service.saveSettings(mediaSettings(`http://127.0.0.1:${server.port}`));

    const started = await service.startGeneration({ kind: "video", prompt: "gets stuck", model: "ltx-2.5" });
    const done = (await service.awaitGeneration(started.id, 5000)).generation;
    expect(done.state).toBe("failed");
    expect(done.error).toContain("no progress");
    expect(polls).toBe(17);
  });

  test("Gemini video refuses reference images instead of ignoring them", async () => {
    const { service } = setupEnv();
    service.saveSettings(mediaSettings("https://generativelanguage.googleapis.com/v1beta", "gemini"));
    const reference = await service.storeUploadedReference(PNG_BYTES, "image");
    await expect(
      service.startGeneration({ kind: "video", prompt: "like this", model: "veo-3.1-generate-preview", referenceUploadIds: [reference.refId] }),
    ).rejects.toThrow(/do not support reference images/);
  });

  test("a voice is refused up front by a speech model without voices", async () => {
    const server = serve(() =>
      Response.json({
        data: [{ id: "voiceless-tts", capabilities: { audio_generation: true, audio_kind: "speech", audio_voice: false, audio_voice_library: false } }],
      }),
    );
    const { service } = setupEnv();
    service.saveSettings(mediaSettings(`http://127.0.0.1:${server.port}`));
    await service.discoverModels();
    await expect(
      service.startGeneration({ kind: "audio", mode: "speech", model: "voiceless-tts", prompt: "", lyrics: "hi", voice: "narrator" }),
    ).rejects.toThrow("Model voiceless-tts has no voices to choose from.");
  });

  test("reference voices are capped each and together", async () => {
    const { service, workspaceDir, conversation } = setupEnv();
    service.saveSettings(mediaSettings("http://127.0.0.1:9"));
    const wavOf = (name: string, megabytes: number) => {
      const bytes = new Uint8Array(megabytes * 1024 * 1024);
      bytes.set(silentWav(8000, 16));
      writeFileSync(join(workspaceDir, name), bytes);
      return { workspacePath: name, text: "words" };
    };
    const speakWith = (voices: { workspacePath: string; text: string }[]) =>
      service.startGeneration(
        { kind: "audio", mode: "speech", model: "tts", prompt: "", lyrics: "hi", conversationId: conversation.id, workspaceId: "w1" },
        { workspaceVoiceReferences: voices },
      );
    await expect(speakWith([wavOf("huge.wav", 51)])).rejects.toThrow("at most 50 MB");
    await expect(speakWith([wavOf("a.wav", 40), wavOf("b.wav", 40), wavOf("c.wav", 40)])).rejects.toThrow("at most 100 MB together");
  });

  test("an upload without a length stops being read once it is over the limit", async () => {
    const { service } = setupEnv();
    let sentMegabytes = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sentMegabytes += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const refused = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=image", { method: "POST", body: endless }),
      service,
    );
    expect(refused.status).toBe(413);
    expect(sentMegabytes).toBeLessThan(25);
  });

  test("an upscale and a cutout bigger than an uploaded image may be are kept", async () => {
    const megabytes = 60;
    const large = new Uint8Array(megabytes * 1024 * 1024);
    large.set(PNG_BYTES);
    const reply = JSON.stringify({ data: [{ b64_json: b64(large) }] });
    const server = serve((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v1/images/edits" || pathname === "/v1/images/mask") {
        return new Response(reply, { headers: { "Content-Type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    });
    const { service, dataDir } = setupEnv();
    service.saveSettings(mediaSettings(`http://127.0.0.1:${server.port}`));
    const reference = await service.storeUploadedReference(PNG_BYTES, "image");
    for (const [mode, model] of [["upscale_image", "real-esrgan"], ["mask", "u2netp"]] as const) {
      const started = await service.startGeneration({ kind: "image", mode, model, prompt: "", referenceUploadId: reference.refId });
      const done = (await service.awaitGeneration(started.id, 15_000)).generation;
      expect(done.error).toBeNull();
      expect(done.state).toBe("ready");
      expect(statSync(join(dataDir, "media", `${started.id}.png`)).size).toBe(large.byteLength);
    }
  }, 40_000);

  test("an endless JSON or event-stream image reply fails instead of filling memory", async () => {
    for (const contentType of ["application/json", "text/event-stream"]) {
      const server = serve(() =>
        new Response(
          new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024).fill(97)) }),
          { headers: { "Content-Type": contentType } },
        ),
      );
      const { service } = setupEnv();
      service.saveSettings(mediaSettings(`http://127.0.0.1:${server.port}`));
      const started = await service.startGeneration({ kind: "image", prompt: "endless", model: "any" });
      const done = (await service.awaitGeneration(started.id, 5000)).generation;
      expect(done.state).toBe("failed");
      expect(done.error).toMatch(/exceeds maximum allowed size|larger than an image/);
    }
  }, 20_000);

  test("/video with an image attached in chat animates it as the start frame", async () => {
    const seenVideoFields: string[][] = [];
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        seenVideoFields.push([...(await req.formData()).keys()]);
        return Response.json({ id: "vid_chat_img", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid_chat_img" && req.method === "GET") {
        return Response.json({ id: "vid_chat_img", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/vid_chat_img/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, images, conversation } = setupEnv({ pollIntervalMs: 10 });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const chatImageId = await images.save(conversation.id, "image/png", PNG_BYTES.slice().buffer);

    const started = await service.startGeneration({
      kind: "video",
      mode: "i2v",
      prompt: "animate this",
      referenceImageIds: [chatImageId],
      conversationId: conversation.id,
    });
    expect((await service.awaitGeneration(started.id, 5000)).generation.state).toBe("ready");
    expect(seenVideoFields[0]).toContain("input_reference");

    const secondChatImageId = await images.save(conversation.id, "image/png", PNG_BYTES.slice().buffer);
    await expect(
      service.startGeneration({
        kind: "video",
        mode: "i2v",
        prompt: "animate both",
        referenceImageIds: [chatImageId, secondChatImageId],
        conversationId: conversation.id,
      }),
    ).rejects.toThrow("Image-to-video takes one starting image.");
    expect(seenVideoFields).toHaveLength(1);
  });

  test("cancel race right after video create cancels remote job instead of polling", async () => {
    let pollHits = 0;
    let deleteHits = 0;
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let createStarted!: () => void;
    const createStartedPromise = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const { promise: deleteArrived, resolve: noteDelete } = Promise.withResolvers<void>();

    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        createStarted();
        await createGate;
        return Response.json({ id: "vid_race", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid_race" && req.method === "GET") {
        pollHits += 1;
        return Response.json({ id: "vid_race", status: "in_progress", progress: 10 });
      }
      if (url.pathname === "/v1/videos/vid_race" && req.method === "DELETE") {
        deleteHits += 1;
        noteDelete();
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, store } = setupEnv({ pollIntervalMs: 10 });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const started = await service.startGeneration({ kind: "video", prompt: "cancel in flight" });
    await createStartedPromise;
    // Simulate cancel landing just after create response became unabortable on the wire.
    store.upsertMediaGeneration({ ...store.findMediaGeneration(started.id)!, state: "cancelled", completedAt: Date.now() });
    releaseCreate();

    const done = await service.awaitGeneration(started.id, 5000);
    expect(done.generation.state).toBe("cancelled");
    await deleteArrived;
    await Bun.sleep(40);
    expect(pollHits).toBe(0);
    expect(deleteHits).toBe(1);
  });

  test("deleting a generation updates its linked MediaCanvasItem to cancelled", async () => {
    const server = serve(() => Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] }));
    const { service, store, conversation } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "qwen-image-2.1",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });

    const started = await service.startGeneration({ kind: "image", prompt: "to delete", conversationId: conversation.id });
    const done = await service.awaitGeneration(started.id, 5000);
    expect(done.generation.canvasItemId).toBeTruthy();

    expect(await service.delete(started.id)).toBe(true);
    const canvasItem = store.findCanvasItem(done.generation.canvasItemId!);
    expect(canvasItem?.kind).toBe("media");
    if (canvasItem?.kind === "media") {
      expect(canvasItem.generation.state).toBe("cancelled");
      expect(canvasItem.generation.fileName).toBeNull();
      expect(canvasItem.generation.hasThumbnail).toBe(false);
      expect(canvasItem.generation.error).toBe("Deleted from media library");
    }
  });

  test("cancel during OpenAI video thumbnail download stays cancelled without files", async () => {
    let releaseThumbnail!: () => void;
    let markThumbnailStarted!: () => void;
    const thumbnailGate = new Promise<void>((resolve) => {
      releaseThumbnail = resolve;
    });
    const thumbnailStarted = new Promise<void>((resolve) => {
      markThumbnailStarted = resolve;
    });
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        return Response.json({ id: "vid_cancel_thumbnail", status: "queued", progress: 0 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_cancel_thumbnail") {
        return Response.json({ id: "vid_cancel_thumbnail", status: "completed", progress: 100 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_cancel_thumbnail/content") {
        if (url.searchParams.get("variant") === "thumbnail") {
          markThumbnailStarted();
          await thumbnailGate;
          return new Response(WEBP_BYTES, { headers: { "Content-Type": "image/webp" } });
        }
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const woken: string[] = [];
    const { service, store, dataDir, conversation } = setupEnv({ onGenerationFinished: (id) => woken.push(id) });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const started = await service.startGeneration({
      kind: "video",
      prompt: "cancel thumbnail",
      conversationId: conversation.id,
      resume: true,
    });
    const completion = service.awaitGeneration(started.id, 5000);
    await thumbnailStarted;
    await service.cancel(started.id);
    releaseThumbnail();
    const done = await completion;

    expect(done.generation.state).toBe("cancelled");
    expect(store.findMediaGeneration(started.id)?.state).toBe("cancelled");
    expectNoMediaFiles(service, dataDir, started.id);
    expect(woken).toEqual([]);
  });

  test("delete during OpenAI video thumbnail download does not resurrect the generation", async () => {
    let releaseThumbnail!: () => void;
    let markThumbnailStarted!: () => void;
    const thumbnailGate = new Promise<void>((resolve) => {
      releaseThumbnail = resolve;
    });
    const thumbnailStarted = new Promise<void>((resolve) => {
      markThumbnailStarted = resolve;
    });
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        return Response.json({ id: "vid_delete_thumbnail", status: "queued", progress: 0 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_delete_thumbnail") {
        return Response.json({ id: "vid_delete_thumbnail", status: "completed", progress: 100 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_delete_thumbnail/content") {
        if (url.searchParams.get("variant") === "thumbnail") {
          markThumbnailStarted();
          await thumbnailGate;
          return new Response(WEBP_BYTES, { headers: { "Content-Type": "image/webp" } });
        }
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, store, dataDir, conversation } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const started = await service.startGeneration({
      kind: "video",
      prompt: "delete thumbnail",
      conversationId: conversation.id,
      resume: true,
    });
    const completion = service.awaitGeneration(started.id, 5000);
    await thumbnailStarted;
    expect(await service.delete(started.id)).toBe(true);
    releaseThumbnail();
    await completion;

    expect(store.findMediaGeneration(started.id)).toBeNull();
    expectNoMediaFiles(service, dataDir, started.id);
  });

  test("a video deleted during auto-save is not announced as finished", async () => {
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        return Response.json({ id: "vid_auto_save_delete", status: "queued", progress: 0 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_auto_save_delete") {
        return Response.json({ id: "vid_auto_save_delete", status: "completed", progress: 100 });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vid_auto_save_delete/content") {
        if (url.searchParams.get("variant") === "thumbnail") {
          return new Response(WEBP_BYTES, { headers: { "Content-Type": "image/webp" } });
        }
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const woken: string[] = [];
    const { service, store, dataDir, workspace, conversation, hub } = setupEnv({ onGenerationFinished: (id) => woken.push(id) });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "ltx-2.5",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    let deleted = false;
    const broadcast = hub.broadcast.bind(hub);
    hub.broadcast = (message) => {
      broadcast(message);
      if (!deleted && message.type === "media.update" && message.generation.state === "ready") {
        deleted = true;
        void service.delete(message.generation.id);
      }
    };
    const started = await service.startGeneration({
      kind: "video",
      prompt: "delete during auto save",
      conversationId: conversation.id,
      workspaceId: workspace.id,
      saveTo: "saved.mp4",
      resume: true,
    });
    await service.awaitGeneration(started.id, 5000);

    expect(store.findMediaGeneration(started.id)).toBeNull();
    expect(woken).toEqual([]);
    expectNoMediaFiles(service, dataDir, started.id);
  });

  test("cancel during Gemini video download stays cancelled without files", async () => {
    let releaseDownload!: () => void;
    let markDownloadStarted!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const downloadStarted = new Promise<void>((resolve) => {
      markDownloadStarted = resolve;
    });
    const server = serve(async (req) => {
      const url = new URL(req.url);
      const origin = `http://127.0.0.1:${server.port}`;
      if (req.method === "POST" && url.pathname === "/v1beta/models/veo-cancel:predictLongRunning") {
        return Response.json({ name: "models/veo-cancel/operations/op-cancel" });
      }
      if (req.method === "GET" && url.pathname === "/v1beta/models/veo-cancel/operations/op-cancel") {
        return Response.json({
          done: true,
          response: { generateVideoResponse: { generatedSamples: [{ video: { uri: `${origin}/v1beta/files/veo-cancel.mp4` } }] } },
        });
      }
      if (req.method === "GET" && url.pathname === "/v1beta/files/veo-cancel.mp4") {
        markDownloadStarted();
        await downloadGate;
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      if (req.method === "POST" && url.pathname === "/v1beta/models/veo-cancel/operations/op-cancel:cancel") {
        return Response.json({});
      }
      return new Response("not found", { status: 404 });
    });

    const woken: string[] = [];
    const { service, store, dataDir, conversation } = setupEnv({ onGenerationFinished: (id) => woken.push(id) });
    service.saveSettings({
      server: { provider: "gemini", url: `http://127.0.0.1:${server.port}/v1beta`, apiKey: "gem-key" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "veo-cancel",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const started = await service.startGeneration({
      kind: "video",
      prompt: "cancel Gemini download",
      conversationId: conversation.id,
      resume: true,
    });
    const completion = service.awaitGeneration(started.id, 5000);
    await downloadStarted;
    await service.cancel(started.id);
    releaseDownload();
    const done = await completion;

    expect(done.generation.state).toBe("cancelled");
    expect(store.findMediaGeneration(started.id)?.state).toBe("cancelled");
    expectNoMediaFiles(service, dataDir, started.id);
    expect(woken).toEqual([]);
  });

  test("Gemini edit selects a capable model and rejects masks and Imagen references clearly", async () => {
    const requests: string[] = [];
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/v1beta/models") {
        return Response.json({
          models: [
            { name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] },
            { name: "models/imagen-3.0-generate-002", supportedGenerationMethods: ["predict"] },
          ],
        });
      }
      if (req.method === "POST" && url.pathname.endsWith(":generateContent")) {
        requests.push(url.pathname);
        return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64(PNG_BYTES) } }] } }] });
      }
      if (req.method === "POST" && url.pathname.endsWith(":predict")) {
        requests.push(url.pathname);
        return Response.json({ predictions: [{ bytesBase64Encoded: b64(JPEG_BYTES) }] });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv();
    service.saveSettings({
      server: { provider: "gemini", url: `http://127.0.0.1:${server.port}/v1beta`, apiKey: "gem-key" },
      videoServer: null,
      defaultImageModel: "imagen-3.0-generate-002",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();
    const source = await service.startGeneration({ kind: "image", prompt: "source", model: "gemini-2.5-flash-image" });
    const sourceDone = await service.awaitGeneration(source.id, 5000);
    expect(sourceDone.generation.state).toBe("ready");

    const edit = await service.startGeneration({ kind: "image", prompt: "edit", referenceMediaId: source.id });
    expect(edit.model).toBe("gemini-2.5-flash-image");
    const editDone = await service.awaitGeneration(edit.id, 5000);
    expect(editDone.generation.state).toBe("ready");
    expect(requests.some((path) => path.includes("gemini-2.5-flash-image:generateContent"))).toBe(true);

    const explicit = await service.startGeneration({
      kind: "image",
      prompt: "bad edit",
      model: "imagen-3.0-generate-002",
      referenceMediaId: source.id,
    });
    const explicitDone = await service.awaitGeneration(explicit.id, 5000);
    expect(explicitDone.generation.state).toBe("failed");
    expect(explicitDone.generation.error).toContain("Gemini Imagen models do not support reference images.");

    const masked = await service.startGeneration({
      kind: "image",
      prompt: "masked edit",
      model: "gemini-2.5-flash-image",
      referenceMediaId: source.id,
      maskDataUrl: `data:image/png;base64,${b64(PNG_BYTES)}`,
    });
    const maskedDone = await service.awaitGeneration(masked.id, 5000);
    expect(maskedDone.generation.state).toBe("failed");
    expect(maskedDone.generation.error).toContain("Gemini image models do not support masks.");
  });

  test("stale discoverModels response does not overwrite newer settings models", async () => {
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const oldServer = serve(async () => {
      await oldGate;
      return Response.json({ data: [{ id: "old-model", capabilities: { image_generation: true } }] });
    });
    const newServer = serve(() =>
      Response.json({ data: [{ id: "new-model", capabilities: { image_generation: true } }] }),
    );

    const { service } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${oldServer.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const oldPromise = service.discoverModels();

    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${newServer.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();
    releaseOld();
    await oldPromise;

    expect(service.cachedModels()?.models.map((m) => m.id)).toEqual(["new-model"]);
  });

  test("storeUploadedReference and loadUploadedReference support video and audio with kind validation", async () => {
    const { service } = setupEnv();
    const wav = silentWav(8000, 16);

    const videoRef = await service.storeUploadedReference(MP4_BYTES, "video");
    expect(videoRef.mimeType).toBe("video/mp4");
    const loadedVideo = await service.loadUploadedReference(videoRef.refId, "video");
    expect(loadedVideo.ext).toBe("mp4");
    await expect(service.loadUploadedReference(videoRef.refId, "image")).rejects.toThrow(/not found/i);

    const movRef = await service.storeUploadedReference(MOV_BYTES, "video");
    expect(movRef.mimeType).toBe("video/quicktime");
    expect((await service.loadUploadedReference(movRef.refId, "video")).ext).toBe("mov");

    const audioRef = await service.storeUploadedReference(wav, "audio");
    expect(audioRef.mimeType).toBe("audio/wav");
    expect((await service.loadUploadedReference(audioRef.refId, "audio")).ext).toBe("wav");
    await expect(service.loadUploadedReference(audioRef.refId, "video")).rejects.toThrow(/not found/i);

    await expect(service.storeUploadedReference(PNG_BYTES, "video")).rejects.toThrow(/supported video format/i);
    await expect(service.storeUploadedReference(PNG_BYTES, "audio")).rejects.toThrow(/supported audio format/i);
  });

  test("multi-ref edit via referenceUploadIds and MiniMax-H3 first_frame, ref2va, and guide_audio end-to-end", async () => {
    const seenEdits: string[][] = [];
    const seenEditRebalance: (string | null)[] = [];
    const seenVideoForms: Record<string, string>[] = [];
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "krea-2", capabilities: { image_generation: true, image_edit: true, image_max_ref_images: 16, image_rebalance: ["legacy", "balanced"] } },
            {
              id: "minimax-h3",
              capabilities: {
                video_generation: true,
                video_image_cond: false,
                video_keyframes: true,
                video_max_ref_images: 9,
                video_max_ref_videos: 3,
                video_max_ref_audios: 3,
                video_guide_audio: true,
                video_samplers: ["euler", "res_multistep"],
                video_latent_upscale_max: 2,
              },
            },
          ],
        });
      }
      if (url.pathname === "/v1/images/edits") {
        const form = await req.formData();
        seenEdits.push([...form.keys()]);
        seenEditRebalance.push(form.get("rebalance") as string | null);
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        const form = await req.formData();
        const entry: Record<string, string> = {};
        for (const [k, v] of form.entries()) entry[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        seenVideoForms.push(entry);
        return Response.json({ id: `vid_${seenVideoForms.length}`, status: "queued", progress: 0 });
      }
      if (url.pathname.startsWith("/v1/videos/vid_") && !url.pathname.endsWith("/content")) {
        return Response.json({ id: url.pathname.split("/").pop(), status: "completed", progress: 100 });
      }
      if (url.pathname.endsWith("/content")) {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, workspace, workspaceDir } = setupEnv({ pollIntervalMs: 10 });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    const ref1 = await service.storeUploadedReference(PNG_BYTES, "image");
    const ref2 = await service.storeUploadedReference(JPEG_BYTES, "image");
    const vidRef = await service.storeUploadedReference(MP4_BYTES, "video");
    const audRef = await service.storeUploadedReference(silentWav(8000, 16), "audio");
    writeFileSync(join(workspaceDir, "guide.wav"), silentWav(8000, 16));

    // Multi-ref edit with referenceUploadIds + rebalance.
    const edit = await service.startGeneration({
      kind: "image",
      mode: "edit",
      prompt: "combine refs",
      referenceUploadId: ref1.refId,
      referenceUploadIds: [ref2.refId],
      rebalance: "balanced",
    });
    expect(edit.rebalance).toBe("balanced");
    expect((await service.awaitGeneration(edit.id, 5000)).generation.state).toBe("ready");
    expect(seenEdits[0]).toContain("image[]");
    expect(seenEditRebalance[0]).toBe("balanced");

    // MiniMax-H3 I2V picks minimax-h3 (videoKeyframes: true) and sends first_frame.
    const i2v = await service.startGeneration({
      kind: "video",
      mode: "i2v",
      prompt: "animate start",
      referenceUploadId: ref1.refId,
      aspectRatio: "16:9",
      sampler: "res_multistep",
      latentUpscale: 2,
      upscaleRefineSteps: 5,
    });
    expect(i2v.model).toBe("minimax-h3");
    expect(i2v.sampler).toBe("res_multistep");
    expect(i2v.upscaleRefineSteps).toBe(5);
    expect((await service.awaitGeneration(i2v.id, 5000)).generation.state).toBe("ready");
    expect(seenVideoForms[0]).toMatchObject({
      first_frame: "[file:input.png]",
      target: JSON.stringify({ aspect_ratio: "16:9" }),
      sampler: "res_multistep",
      upscale_refine_steps: "5",
    });
    expect(seenVideoForms[0]).not.toHaveProperty("input_reference");

    // ref2va + guide_audio from workspace + guideFrame.
    const ref2va = await service.startGeneration(
      {
        kind: "video",
        prompt: "singing clip",
        referenceUploadIds: [ref1.refId, ref2.refId],
        referenceVideoUploadIds: [vidRef.refId],
        referenceAudioUploadIds: [audRef.refId],
        guideFrame: 8,
      },
      { workspace, guideAudioWorkspacePath: "guide.wav" },
    );
    expect(ref2va.guideFrame).toBe(8);
    expect((await service.awaitGeneration(ref2va.id, 5000)).generation.state).toBe("ready");
    expect(seenVideoForms[1]).toMatchObject({
      task: "ref2va",
      ref_image_1: "[file:ref-image-1.png]",
      ref_image_2: "[file:ref-image-2.jpg]",
      ref_video_1: "[file:ref-video-1.mp4]",
      ref_audio_1: "[file:ref-audio-1.wav]",
      guide_audio: "[file:guide-audio.wav]",
      guide_frame: "8",
    });
    expect(ref2va.sourceMediaId).toBeNull();
  });

  test("POST /media-library/reference validates kind, size caps, HostProblem header, and video ftyp brands", async () => {
    const { service } = setupEnv();
    const ftyp = (brand: string) =>
      new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, ...brand.split("").map((c) => c.charCodeAt(0)), 0x00, 0x00, 0x00, 0x00]);

    const invalidKind = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=pdf", { method: "POST", body: PNG_BYTES }),
      service,
    );
    expect(invalidKind.status).toBe(400);

    const imgOk = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=image", { method: "POST", body: PNG_BYTES }),
      service,
    );
    expect(imgOk.status).toBe(200);
    expect(((await imgOk.json()) as { mimeType: string }).mimeType).toBe("image/png");

    const vidOk = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=video", { method: "POST", body: MP4_BYTES }),
      service,
    );
    expect(vidOk.status).toBe(200);
    expect(((await vidOk.json()) as { mimeType: string }).mimeType).toBe("video/mp4");

    const audOk = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=audio", { method: "POST", body: silentWav(8000, 16) }),
      service,
    );
    expect(audOk.status).toBe(200);
    expect(((await audOk.json()) as { mimeType: string }).mimeType).toBe("audio/wav");

    const oversizedVideo = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=video", {
        method: "POST",
        headers: { "Content-Length": String(MAX_UPLOADED_VIDEO_REF_BYTES + 1) },
        body: new Uint8Array([1]),
      }),
      service,
    );
    expect(oversizedVideo.status).toBe(413);
    expect(problemInHeader(oversizedVideo.headers.get(PROBLEM_HEADER))).toEqual({
      code: "media-reference-at-most",
      kind: "video",
      megabytes: 100,
    });

    const oversizedImage = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=image", {
        method: "POST",
        headers: { "Content-Length": String(20 * 1024 * 1024 + 1) },
        body: new Uint8Array([1]),
      }),
      service,
    );
    expect(oversizedImage.status).toBe(413);
    expect(problemInHeader(oversizedImage.headers.get(PROBLEM_HEADER))).toEqual({
      code: "media-reference-at-most",
      kind: "image",
      megabytes: 20,
    });

    const oversizedAudio = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=audio", {
        method: "POST",
        headers: { "Content-Length": String(50 * 1024 * 1024 + 1) },
        body: new Uint8Array([1]),
      }),
      service,
    );
    expect(oversizedAudio.status).toBe(413);
    expect(problemInHeader(oversizedAudio.headers.get(PROBLEM_HEADER))).toEqual({
      code: "media-reference-at-most",
      kind: "audio",
      megabytes: 50,
    });

    const heicAsVideo = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=video", { method: "POST", body: ftyp("heic") }),
      service,
    );
    expect(heicAsVideo.status).toBe(400);

    const m4aAsVideo = await handleMediaReferenceUpload(
      new Request("http://127.0.0.1/media-library/reference?kind=video", { method: "POST", body: ftyp("M4A ") }),
      service,
    );
    expect(m4aAsVideo.status).toBe(400);
  });

  test("mixed-source reference order is preserved for Edit and ref2va, and negative guideFrame is sent", async () => {
    const seenEditTypes: string[][] = [];
    const seenRefImageTypes: string[][] = [];
    const seenGuide = { frame: null as string | null };
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "krea-2", capabilities: { image_generation: true, image_edit: true, image_max_ref_images: 4 } },
            { id: "minimax-h3", capabilities: { video_generation: true, video_keyframes: true, video_image_cond: false, video_max_ref_images: 4, video_guide_audio: true } },
          ],
        });
      }
      if (url.pathname === "/v1/images/generations") {
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/images/edits") {
        const form = await req.formData();
        const files = form.getAll("image[]") as File[];
        seenEditTypes.push(files.map((f) => f.type));
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        const form = await req.formData();
        seenRefImageTypes.push(
          [1, 2, 3].map((i) => (form.get(`ref_image_${i}`) as File | null)?.type ?? ""),
        );
        seenGuide.frame = form.get("guide_frame") as string | null;
        return Response.json({ id: "vid_ord", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid_ord") {
        return Response.json({ id: "vid_ord", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/vid_ord/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, workspace, workspaceDir } = setupEnv({ pollIntervalMs: 10 });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    const gallery = await service.startGeneration({ kind: "image", prompt: "gallery png" });
    await service.awaitGeneration(gallery.id, 5000);
    const uploadJpg = await service.storeUploadedReference(JPEG_BYTES, "image");
    writeFileSync(join(workspaceDir, "ws.webp"), WEBP_BYTES);
    const guideRef = await service.storeUploadedReference(silentWav(8000, 16), "audio");

    // Legacy path: uploaded primary MUST come before gallery secondary.
    const legacyEdit = await service.startGeneration({
      kind: "image",
      mode: "edit",
      prompt: "legacy order",
      referenceUploadId: uploadJpg.refId,
      referenceMediaIds: [gallery.id],
    });
    await service.awaitGeneration(legacyEdit.id, 5000);
    expect(seenEditTypes[0]).toEqual(["image/jpeg", "image/png"]);

    // Ordered path: [upload(jpg), gallery(png), workspace(webp)].
    const orderedEdit = await service.startGeneration(
      { kind: "image", mode: "edit", prompt: "ordered edit" },
      {
        workspace,
        orderedWorkspaceImageRefs: [
          { uploadId: uploadJpg.refId },
          { mediaId: gallery.id },
          { workspacePath: "ws.webp" },
        ],
      },
    );
    await service.awaitGeneration(orderedEdit.id, 5000);
    expect(seenEditTypes[1]).toEqual(["image/jpeg", "image/png", "image/webp"]);

    // ref2va preserves mixed order [gallery(png), workspace(webp), upload(jpg)], leaves sourceMediaId null, and sends negative guide_frame.
    const ref2va = await service.startGeneration(
      {
        kind: "video",
        prompt: "ordered ref2va",
        guideAudioUploadId: guideRef.refId,
        guideFrame: -8,
      },
      {
        workspace,
        orderedWorkspaceImageRefs: [
          { mediaId: gallery.id },
          { workspacePath: "ws.webp" },
          { uploadId: uploadJpg.refId },
        ],
      },
    );
    expect(ref2va.sourceMediaId).toBeNull();
    expect(ref2va.guideFrame).toBe(-8);
    await service.awaitGeneration(ref2va.id, 5000);
    expect(seenRefImageTypes[0]).toEqual(["image/png", "image/webp", "image/jpeg"]);
    expect(seenGuide.frame).toBe("-8");
  });

  test("server-side early rejections enforce fixedSteps, maxRefImages, ref2va/keyframe conflict, and Gemini limits", async () => {
    const seenGenSteps: (number | undefined)[] = [];
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "fixed-img", capabilities: { image_generation: true, image_edit: true, image_fixed_steps: 4, image_max_ref_images: 2 } },
            { id: "minimax-h3", capabilities: { video_generation: true, video_keyframes: true, video_image_cond: false, video_fixed_steps: 8 } },
          ],
        });
      }
      if (url.pathname === "/v1/images/generations") {
        const body = (await req.json()) as { num_inference_steps?: number };
        seenGenSteps.push(body.num_inference_steps);
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, store } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    const ref1 = await service.storeUploadedReference(PNG_BYTES, "image");
    const ref2 = await service.storeUploadedReference(JPEG_BYTES, "image");
    const ref3 = await service.storeUploadedReference(WEBP_BYTES, "image");
    const vidRef = await service.storeUploadedReference(MP4_BYTES, "video");
    const audRef = await service.storeUploadedReference(silentWav(8000, 16), "audio");

    const beforeCount = store.listMediaGenerations().length;

    await expect(service.startGeneration({ kind: "image", prompt: "wrong steps", steps: 10 })).rejects.toThrow(/fixed step count of 4/i);
    await expect(service.startGeneration({ kind: "video", prompt: "wrong video steps", steps: 12 })).rejects.toThrow(/fixed step count of 8/i);
    await expect(
      service.startGeneration({
        kind: "image",
        mode: "edit",
        prompt: "too many refs",
        orderedReferenceImages: [{ uploadId: ref1.refId }, { uploadId: ref2.refId }, { uploadId: ref3.refId }],
      }),
    ).rejects.toThrow(/at most 2 reference images/i);
    await expect(
      service.startGeneration({
        kind: "video",
        mode: "i2v",
        prompt: "conflict",
        referenceUploadId: ref1.refId,
        referenceVideoUploadIds: [vidRef.refId],
      }),
    ).rejects.toThrow(/cannot mix keyframe/i);

    expect(store.listMediaGenerations().length).toBe(beforeCount);

    // Exact fixed step count is accepted and omitted cleanly from outbound payload.
    const exact = await service.startGeneration({ kind: "image", prompt: "exact fixed steps", steps: 4 });
    await service.awaitGeneration(exact.id, 5000);
    expect(seenGenSteps[0]).toBeUndefined();

    // Gemini rejects ref videos / ref audio / guide audio early.
    service.saveSettings({
      server: { provider: "gemini", url: "https://generativelanguage.googleapis.com/v1beta", apiKey: "k" },
      videoServer: null,
      defaultImageModel: "",
      defaultVideoModel: "veo-3.1-generate-preview",
      defaultVideoUpscaleModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    const afterExact = store.listMediaGenerations().length;
    await expect(
      service.startGeneration({ kind: "video", prompt: "gem vid", referenceVideoUploadIds: [vidRef.refId] }),
    ).rejects.toThrow(/gemini video models do not support/i);
    await expect(
      service.startGeneration({ kind: "video", prompt: "gem guide", guideAudioUploadId: audRef.refId }),
    ).rejects.toThrow(/gemini video models do not support/i);
    expect(store.listMediaGenerations().length).toBe(afterExact);
  });

  test("upscale_image and mask run without prompt, keep resolveModel separate, and validate inputs strictly", async () => {
    const seenRequests: Array<{ path: string; form: Record<string, string> }> = [];
    let serveImageGen = false;
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "kandinsky-imagesr",
              capabilities: { image_generation: false, image_upscale: true, upscale_scales: [1, 2, 4], upscale_levels: 3 },
            },
            {
              id: "esrgan-x4",
              capabilities: { image_generation: false, image_upscale: true, upscale_scales: [4], upscale_levels: 0 },
            },
            {
              id: "u2netp",
              capabilities: { image_generation: false, image_mask: true },
            },
            ...(serveImageGen
              ? [{ id: "qwen-image-2.1", capabilities: { image_generation: true, image_edit: true } }]
              : []),
          ],
        });
      }
      if (url.pathname === "/v1/images/edits" || url.pathname === "/v1/images/mask") {
        const form = await req.formData();
        const record: Record<string, string> = {};
        for (const [k, v] of form.entries()) record[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        seenRequests.push({ path: url.pathname, form: record });
        if (url.pathname === "/v1/images/edits") {
          return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }], size: "1024x1024", scale: 2, creativity: 1 });
        }
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }], size: "512x512", background: record.background });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    const avail = service.availability();
    expect(avail.image).toBe(false);
    expect(avail.imageUpscale).toBe(true);
    expect(avail.imageMask).toBe(true);
    expect(avail.imageModels).toEqual([]);
    expect(avail.imageUpscaleModels.map((m) => m.id)).toEqual(["kandinsky-imagesr", "esrgan-x4"]);
    expect(avail.imageMaskModels.map((m) => m.id)).toEqual(["u2netp"]);

    // resolveModel must never pick an upscaler or mask model for generate/edit.
    await expect(service.startGeneration({ kind: "image", mode: "generate", prompt: "cat" })).rejects.toThrow(
      /No image generation model/i,
    );

    const ref = await service.storeUploadedReference(PNG_BYTES, "image");
    const ref2 = await service.storeUploadedReference(JPEG_BYTES, "image");

    // Validations for upscale_image and mask.
    await expect(service.startGeneration({ kind: "image", mode: "upscale_image", prompt: "" })).rejects.toThrow(/exactly one image/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "upscale_image", prompt: "", referenceUploadIds: [ref.refId, ref2.refId] }),
    ).rejects.toThrow(/exactly one image/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "upscale_image", prompt: "", referenceUploadId: ref.refId, scale: 8 }),
    ).rejects.toThrow(/supports upscale scales 1, 2, 4/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "upscale_image", prompt: "", referenceUploadId: ref.refId, outscale: 20 }),
    ).rejects.toThrow(/at most 16/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "upscale_image", prompt: "", model: "esrgan-x4", referenceUploadId: ref.refId, creativity: 1 }),
    ).rejects.toThrow(/does not support creativity levels/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "upscale_image", prompt: "", referenceUploadId: ref.refId, creativity: 3 }),
    ).rejects.toThrow(/between 0 and 2/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "mask", prompt: "", referenceUploadId: ref.refId, background: "transparent", outputFormat: "jpeg" }),
    ).rejects.toThrow(/JPEG does not support a transparent background/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "mask", prompt: "", referenceUploadId: ref.refId, background: "opaque" }),
    ).rejects.toThrow(/"transparent" or "auto"/i);

    // End-to-end upscale_image without prompt.
    const up = await service.startGeneration({
      kind: "image",
      mode: "upscale_image",
      prompt: "",
      referenceUploadId: ref.refId,
      scale: 2,
      creativity: 1,
    });
    const upDone = await service.awaitGeneration(up.id, 5000);
    expect(upDone.generation.state).toBe("ready");
    expect(upDone.generation.size).toBeNull();
    expect(upDone.generation.resultSize).toBe("1024x1024");
    expect(upDone.generation.scale).toBe(2);
    expect(upDone.generation.creativity).toBe(1);
    expect(seenRequests[0]).toEqual({
      path: "/v1/images/edits",
      form: { model: "kandinsky-imagesr", image: "[file:image.png]", scale: "2", creativity: "1" },
    });

    // End-to-end mask (default transparent cutout, then auto greyscale mask).
    const cutout = await service.startGeneration({ kind: "image", mode: "mask", prompt: "", referenceUploadId: ref.refId });
    const cutoutDone = await service.awaitGeneration(cutout.id, 5000);
    expect(cutoutDone.generation.state).toBe("ready");
    expect(cutoutDone.generation.background).toBe("transparent");
    expect(cutoutDone.generation.size).toBeNull();
    expect(cutoutDone.generation.resultSize).toBe("512x512");
    expect(seenRequests[1]).toEqual({
      path: "/v1/images/mask",
      form: { model: "u2netp", image: "[file:image.png]", background: "transparent", response_format: "b64_json" },
    });

    const greyMask = await service.startGeneration({
      kind: "image",
      mode: "mask",
      prompt: "",
      referenceUploadId: ref.refId,
      background: "auto",
      outputFormat: "png",
    });
    const maskDone = await service.awaitGeneration(greyMask.id, 5000);
    expect(maskDone.generation.state).toBe("ready");
    expect(maskDone.generation.background).toBe("auto");

    // When an image gen model is also present, availability().image becomes true and filter models stay separate.
    serveImageGen = true;
    await service.discoverModels();
    expect(service.availability().image).toBe(true);
    expect(service.availability().imageModels.map((m) => m.id)).toEqual(["qwen-image-2.1"]);

    // Gemini rejects upscale_image and mask cleanly.
    service.saveSettings({
      server: { provider: "gemini", url: "", apiKey: "gem-key" },
      videoServer: null,
      defaultImageModel: "",
      defaultImageUpscaleModel: "kandinsky-imagesr",
      defaultMaskModel: "u2netp",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await expect(
      service.startGeneration({ kind: "image", mode: "upscale_image", prompt: "", referenceUploadId: ref.refId }),
    ).rejects.toThrow(/OpenAI-compatible/i);
    await expect(
      service.startGeneration({ kind: "image", mode: "mask", prompt: "", referenceUploadId: ref.refId }),
    ).rejects.toThrow(/OpenAI-compatible/i);
  });

  test("preserves requested outscale/scale/size/creativity separately from server resultSize", async () => {
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "kandinsky-imagesr",
              capabilities: { image_generation: false, image_upscale: true, upscale_scales: [1, 2, 4], upscale_levels: 3 },
            },
          ],
        });
      }
      if (url.pathname === "/v1/images/edits") {
        await req.formData();
        return Response.json({
          data: [{ b64_json: b64(PNG_BYTES) }],
          size: "2560x2560",
          scale: 4,
          creativity: 2,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultImageUpscaleModel: "kandinsky-imagesr",
      defaultMaskModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    const ref = await service.storeUploadedReference(PNG_BYTES, "image");
    const up = await service.startGeneration({
      kind: "image",
      mode: "upscale_image",
      prompt: "",
      referenceUploadId: ref.refId,
      outscale: 2.5,
    });
    const done = await service.awaitGeneration(up.id, 5000);
    expect(done.generation.state).toBe("ready");
    expect(done.generation.outscale).toBe(2.5);
    expect(done.generation.scale).toBeUndefined();
    expect(done.generation.creativity).toBeUndefined();
    expect(done.generation.size).toBeNull();
    expect(done.generation.resultSize).toBe("2560x2560");
  });

  test("loadMediaAsset allows chaining >25 MB media-library images while keeping upload cap at 20 MB", async () => {
    expect(MAX_UPLOADED_IMAGE_REF_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_MEDIA_LIBRARY_IMAGE_REF_BYTES).toBe(100 * 1024 * 1024);

    let receivedBytes = 0;
    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [{ id: "u2netp", capabilities: { image_generation: false, image_mask: true } }],
        });
      }
      if (url.pathname === "/v1/images/mask") {
        const body = await req.arrayBuffer();
        receivedBytes = body.byteLength;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }], size: "4096x4096", background: "transparent" });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, store, dataDir } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "u2netp",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    // Seed a 26 MB valid PNG inside the local media library (larger than the 25 MB MAX_MEDIA_IMAGE_BYTES cap).
    const largeId = "largeupscale0001";
    const fileName = `${largeId}.png`;
    const largePng = new Uint8Array(26 * 1024 * 1024);
    largePng.set(PNG_BYTES, 0);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dataDir, "media"), { recursive: true });
    writeFileSync(join(dataDir, "media", fileName), largePng);
    store.upsertMediaGeneration({
      id: largeId,
      kind: "image",
      mode: "upscale_image",
      state: "ready",
      progress: 100,
      progressText: null,
      prompt: "",
      negativePrompt: null,
      model: "kandinsky-imagesr",
      provider: "openai",
      size: null,
      resultSize: "4096x4096",
      aspectRatio: null,
      seconds: null,
      steps: null,
      guidanceScale: null,
      seed: null,
      background: null,
      decoder: null,
      latentUpscale: null,
      scale: 4,
      sourceMediaId: null,
      sourceLabel: null,
      remoteJobId: null,
      remoteEndpointSource: "shared",
      fileName,
      mimeType: "image/png",
      byteSize: largePng.byteLength,
      hasThumbnail: false,
      savedPaths: [],
      workspaceId: null,
      conversationId: null,
      canvasItemId: null,
      caller: "studio",
      resumeConversation: false,
      saveToOnComplete: null,
      error: null,
      createdAt: 1,
      completedAt: 2,
    });

    const chained = await service.startGeneration({
      kind: "image",
      mode: "mask",
      prompt: "",
      referenceMediaId: largeId,
    });
    const done = await service.awaitGeneration(chained.id, 10_000);
    expect(done.generation.state).toBe("ready");
    expect(receivedBytes).toBeGreaterThan(26 * 1024 * 1024);
  });

  test("video upscale lifecycle: availability, async create/poll/download, resultSize, restart recovery, and rejections", async () => {
    let serveVideoGen = false;
    let pollCount = 0;
    let seenUpscaleForm: Record<string, string> | null = null;
    const finished: string[] = [];

    const server = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        const data: Record<string, unknown>[] = [
          {
            id: "flashvsr-plus",
            capabilities: {
              image_upscale: true,
              video_upscale: true,
              video_generation: false,
              upscale_max_frames: 64,
              upscale_max_clip_side: 1024,
              upscale_clip_size_multiple: 128,
            },
          },
        ];
        if (serveVideoGen) {
          data.push({ id: "ltx-2.5", capabilities: { video_generation: true, video_image_cond: true } });
        }
        return Response.json({ data });
      }
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        const form = await req.formData();
        seenUpscaleForm = {};
        for (const [k, v] of form.entries()) seenUpscaleForm[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        return Response.json({ id: "vup-1", status: "queued", progress: 0, size: "2560x1408" });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vup-1") {
        pollCount += 1;
        if (pollCount === 1) return Response.json({ id: "vup-1", status: "in_progress", progress: 50, size: "2560x1408" });
        return Response.json({ id: "vup-1", status: "completed", progress: 100, size: "2560x1408" });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/vup-1/content") {
        if (url.searchParams.get("variant") === "thumbnail") {
          return new Response(WEBP_BYTES, { headers: { "Content-Type": "image/webp" } });
        }
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/resume-vup") {
        return Response.json({ id: "resume-vup", status: "completed", progress: 100, size: "1920x1080" });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/resume-vup/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, store, conversation, workspace } = setupEnv({
      onGenerationFinished: (gen) => finished.push(gen),
    });
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}`, apiKey: "" },
      videoServer: null,
      defaultImageModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    // Video-upscaler-only server: video is false, videoUpscale is true!
    const availOnly = service.availability();
    expect(availOnly.video).toBe(false);
    expect(availOnly.videoUpscale).toBe(true);
    expect(availOnly.videoModels).toEqual([]);
    expect(availOnly.videoUpscaleModels.map((m) => m.id)).toEqual(["flashvsr-plus"]);

    // Rejects WebM, invalid scale, outscale, missing video.
    const webmRef = await service.storeUploadedReference(WEBM_BYTES, "video");
    const mp4Ref = await service.storeUploadedReference(MP4_BYTES, "video");
    await expect(
      service.startGeneration({ kind: "video", mode: "upscale_video", prompt: "", referenceVideoUploadId: webmRef.refId }),
    ).rejects.toThrow(/MP4 or MOV/i);
    await expect(
      service.startGeneration({ kind: "video", mode: "upscale_video", prompt: "", referenceVideoUploadId: mp4Ref.refId, scale: 8 }),
    ).rejects.toThrow(/1, 2, or 4/);
    await expect(
      service.startGeneration({ kind: "video", mode: "upscale_video", prompt: "", referenceVideoUploadId: mp4Ref.refId, outscale: 2.5 }),
    ).rejects.toThrow(/outscale/i);
    await expect(
      service.startGeneration({ kind: "video", mode: "upscale_video", prompt: "" }),
    ).rejects.toThrow(/exactly one video/i);

    // Full async lifecycle with promptless upscale_video, requested size kept separate from resultSize.
    const started = await service.startGeneration({
      kind: "video",
      mode: "upscale_video",
      prompt: "",
      referenceVideoUploadId: mp4Ref.refId,
      scale: 2,
      size: "1280x704",
      seed: 9,
      conversationId: conversation.id,
      workspaceId: workspace.id,
      resume: true,
    });
    expect(started.model).toBe("flashvsr-plus");
    expect(started.mode).toBe("upscale_video");
    expect(started.scale).toBe(2);
    expect(started.size).toBe("1280x704");
    const done = await service.awaitGeneration(started.id, 10_000);
    expect(done.generation.state).toBe("ready");
    expect(done.generation.size).toBe("1280x704");
    expect(done.generation.resultSize).toBe("2560x1408");
    expect(done.generation.hasThumbnail).toBe(true);
    expect(seenUpscaleForm).toMatchObject({ model: "flashvsr-plus", scale: "2", size: "1280x704", seed: "9" });
    expect(seenUpscaleForm!.prompt).toBeUndefined();
    expect(finished).toHaveLength(1);
    expect(finished[0]).toBe(started.id);

    // Adding a video generator turns availability().video true and keeps videoUpscaleModels separate.
    serveVideoGen = true;
    await service.discoverModels();
    expect(service.availability().video).toBe(true);
    expect(service.availability().videoModels.map((m) => m.id)).toEqual(["ltx-2.5"]);
    expect(service.availability().videoUpscaleModels.map((m) => m.id)).toEqual(["flashvsr-plus"]);

    // Restart recovery resumes pending upscale_video job.
    const resumedId = "resumevup0000001";
    store.upsertMediaGeneration({
      ...done.generation,
      id: resumedId,
      state: "generating",
      remoteJobId: "resume-vup",
      fileName: null,
      mimeType: null,
      byteSize: null,
      hasThumbnail: false,
      resultSize: undefined,
      completedAt: null,
    });
    service.resumePendingJobs();
    const resumedDone = await service.awaitGeneration(resumedId, 10_000);
    expect(resumedDone.generation.state).toBe("ready");
    expect(resumedDone.generation.resultSize).toBe("1920x1080");

    // Gemini rejects upscale_video cleanly when no OpenAI primary server is configured.
    service.saveSettings({
      server: null,
      videoServer: { provider: "gemini", url: "", apiKey: "gem-key" },
      defaultImageModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "flashvsr-plus",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await expect(
      service.startGeneration({ kind: "video", mode: "upscale_video", prompt: "", referenceVideoUploadId: mp4Ref.refId }),
    ).rejects.toThrow(/OpenAI-compatible/i);
  });

  test("upscale_video validates scale against upscaleScales and routes to OpenAI primary when videoServer is Gemini", async () => {
    let radianceUpscaleCalls = 0;
    let geminiT2vCalls = 0;

    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "seedvr2-3b",
              capabilities: {
                image_upscale: true,
                video_upscale: true,
                video_generation: false,
                upscale_scales: [2],
                upscale_scale: 2,
              },
            },
          ],
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        radianceUpscaleCalls += 1;
        await req.formData();
        return Response.json({ id: "rad-up-1", status: "queued", progress: 0, size: "1280x720" });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/rad-up-1") {
        return Response.json({ id: "rad-up-1", status: "completed", progress: 100, size: "1280x720" });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/rad-up-1/content") {
        if (url.searchParams.get("variant") === "thumbnail") return new Response(null, { status: 404 });
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const gemini = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) {
        return Response.json({
          models: [{ name: "models/veo-2.0-generate-001", supportedGenerationMethods: ["predictLongRunning"] }],
        });
      }
      if (req.method === "POST" && url.pathname.endsWith(":predictLongRunning")) {
        geminiT2vCalls += 1;
        return Response.json({ name: "models/veo-2.0-generate-001/operations/op-1" });
      }
      if (req.method === "GET" && url.pathname.endsWith("/operations/op-1")) {
        return Response.json({
          done: true,
          response: {
            generateVideoResponse: {
              generatedSamples: [{ video: { uri: `http://127.0.0.1:${gemini.port}/v1beta/files/v1:download` } }],
            },
          },
        });
      }
      if (req.method === "GET" && url.pathname === "/v1beta/files/v1:download") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service } = setupEnv();
    service.saveSettings({
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
      videoServer: { provider: "gemini", url: `http://127.0.0.1:${gemini.port}/v1beta`, apiKey: "gem-key" },
      defaultImageModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await service.discoverModels();

    const avail = service.availability();
    expect(avail.video).toBe(true);
    expect(avail.videoModels.map((m) => m.id)).toEqual(["veo-2.0-generate-001"]);
    expect(avail.videoUpscale).toBe(true);
    expect(avail.videoUpscaleModels.map((m) => m.id)).toEqual(["seedvr2-3b"]);

    const mp4Ref = await service.storeUploadedReference(MP4_BYTES, "video");
    await expect(
      service.startGeneration({ kind: "video", mode: "upscale_video", prompt: "", referenceVideoUploadId: mp4Ref.refId, scale: 4 }),
    ).rejects.toThrow(/supports upscale scales 2/);

    const upscaled = await service.startGeneration({
      kind: "video",
      mode: "upscale_video",
      prompt: "",
      referenceVideoUploadId: mp4Ref.refId,
      scale: 2,
    });
    expect(upscaled.remoteEndpointSource).toBe("shared");
    expect(upscaled.provider).toBe("openai");
    expect(upscaled.model).toBe("seedvr2-3b");
    const upscaledDone = await service.awaitGeneration(upscaled.id, 10_000);
    expect(upscaledDone.generation.state).toBe("ready");
    expect(radianceUpscaleCalls).toBe(1);

    const t2v = await service.startGeneration({
      kind: "video",
      mode: "t2v",
      prompt: "alpine sunrise",
    });
    expect(t2v.remoteEndpointSource).toBe("video");
    expect(t2v.provider).toBe("gemini");
    expect(t2v.model).toBe("veo-2.0-generate-001");
    const t2vDone = await service.awaitGeneration(t2v.id, 10_000);
    expect(t2vDone.generation.state).toBe("ready");
    expect(geminiT2vCalls).toBe(1);
  });

  test("3D shape generation: async /send + /status polling, cutout chaining, sync /generate fallback, validation, and restart resume", async () => {
    const glbBytes = (() => {
      const json = Buffer.from('{"asset":{"version":"2.0"}}');
      const pad = (4 - (json.byteLength % 4)) % 4;
      const chunkLen = json.byteLength + pad;
      const total = 12 + 8 + chunkLen;
      const out = new Uint8Array(total);
      const view = new DataView(out.buffer);
      out.set(Buffer.from("glTF"), 0);
      view.setUint32(4, 2, true);
      view.setUint32(8, total, true);
      view.setUint32(12, chunkLen, true);
      view.setUint32(16, 0x4e4f534a, true);
      out.set(json, 20);
      for (let i = 0; i < pad; i++) out[20 + json.byteLength + i] = 0x20;
      return out;
    })();

    const CUTOUT_PNG_BYTES = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x02,
    ]);
    const calls: string[] = [];
    const seenSendBodies: Record<string, unknown>[] = [];
    let pollCount = 0;
    let sendStatus = 200;
    let statusMode: "normal" | "fatal" | "hold" = "normal";
    let holdMask = false;
    let releaseMask!: () => void;
    let markMaskStarted!: () => void;
    let maskGate = Promise.resolve();
    let maskStarted = Promise.resolve();
    let releasePoll!: () => void;
    let markPollStarted!: () => void;
    let pollGate = Promise.resolve();
    let pollStarted = Promise.resolve();
    let statusHits = 0;

    const server = serve(async (req) => {
      const url = new URL(req.url);
      calls.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "u2netp", capabilities: { image_mask: true } },
            {
              id: "hunyuan3d-2",
              capabilities: {
                shape_generation: true,
                shape_max_steps: 50,
                shape_resolutions: [128, 512],
                shape_formats: ["glb", "obj", "ply", "stl"],
              },
            },
          ],
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/images/mask") {
        if (holdMask) {
          markMaskStarted();
          await maskGate;
        }
        return Response.json({ data: [{ b64_json: b64(CUTOUT_PNG_BYTES) }], size: "512x512" });
      }
      if (req.method === "POST" && url.pathname === "/send") {
        if (sendStatus !== 200) return new Response("not implemented", { status: sendStatus });
        seenSendBodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({ uid: "shape_job_1" });
      }
      if (req.method === "GET" && url.pathname === "/status/shape_job_1") {
        statusHits += 1;
        if (statusMode === "fatal") {
          return Response.json({ status: "completed", type: "glb", model_base64: b64(Buffer.from("<html>bad</html>")) });
        }
        if (statusMode === "hold") {
          markPollStarted();
          await pollGate;
        }
        pollCount += 1;
        if (pollCount === 1) return Response.json({ status: "processing", steps_done: 10, steps: 20 });
        return Response.json({ status: "completed", type: "glb", model_base64: b64(glbBytes) });
      }
      if (req.method === "POST" && url.pathname === "/generate") {
        return new Response(glbBytes, { headers: { "Content-Type": "model/gltf-binary" } });
      }
      return new Response("not found", { status: 404 });
    });

    const { service, workspace, broadcasts } = setupEnv();
    service.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}/v1`, apiKey: "" },
    });
    await service.discoverModels();
    expect(service.availability().shape).toBe(true);
    expect(service.availability().shapeModels.map((m) => m.id)).toEqual(["hunyuan3d-2"]);

    const ref = await service.storeUploadedReference(PNG_BYTES, "image");
    // Validation errors
    await expect(
      service.startGeneration({ kind: "shape", mode: "shape", referenceUploadId: ref.refId, octreeResolution: 64 }),
    ).rejects.toThrow(/between 128 and 512/);
    await expect(
      service.startGeneration({ kind: "shape", mode: "shape", referenceUploadId: ref.refId, steps: 1 }),
    ).rejects.toThrow(/at least 2/);

    // Cutout -> 3D async flow + workspace save; verify /send receives cutout PNG bytes and sentinel progressText
    const started = await service.startGeneration({
      kind: "shape",
      mode: "shape",
      referenceUploadId: ref.refId,
      removeBackground: true,
      shapeFormat: "glb",
      octreeResolution: 256,
      steps: 20,
      volumeDecoding: "dense",
      saveTo: "models/chair.glb",
      workspaceId: workspace.id,
    });
    expect(started.hasThumbnail).toBe(true);
    const done = await service.awaitGeneration(started.id, 10_000);
    expect(done.generation.state).toBe("ready");
    expect(done.generation.mimeType).toBe("model/gltf-binary");
    expect(done.generation.savedPaths).toEqual(["models/chair.glb"]);
    expect(calls).toContain("POST /v1/images/mask");
    expect(calls).toContain("POST /send");
    expect(calls).toContain("GET /status/shape_job_1");
    expect(calls.some((c) => c.includes("?model="))).toBe(false);
    expect(seenSendBodies[0]?.volume_decoding).toBe("dense");
    expect(seenSendBodies[0]?.octree_resolution).toBe(256);
    expect(seenSendBodies[0]?.image).toBe(`data:image/png;base64,${b64(CUTOUT_PNG_BYTES)}`);
    expect(seenSendBodies[0]?.image).not.toBe(`data:image/png;base64,${b64(PNG_BYTES)}`);

    const upload = await service.storeUploadedReference(PNG_BYTES, "image");
    const cutout = await service.awaitGeneration((await service.startGeneration({ kind: "image", mode: "mask", referenceUploadId: upload.refId })).id, 10_000);
    const shapeOfCutout = await service.startGeneration({ kind: "shape", mode: "shape", referenceMediaId: cutout.generation.id });
    expect(shapeOfCutout.sourceLabel, "the picture it began with, not the cutout's ID").toBe(UPLOADED_IMAGE_LABEL);
    await service.awaitGeneration(shapeOfCutout.id, 10_000);

    const cutoutProgressTexts = broadcasts.flatMap((m) =>
      m.type === "media.update" && m.generation.id === started.id ? [m.generation.progressText] : [],
    );
    expect(cutoutProgressTexts).toContain("cutout");
    expect(done.generation.progressText).toBeNull();

    // Sync /generate fallback when /send returns 501 and 404
    for (const fallbackCode of [501, 404] as const) {
      calls.length = 0;
      sendStatus = fallbackCode;
      const syncStart = await service.startGeneration({
        kind: "shape",
        mode: "shape",
        referenceUploadId: ref.refId,
        shapeFormat: "glb",
      });
      const syncDone = await service.awaitGeneration(syncStart.id, 10_000);
      expect(syncDone.generation.state).toBe("ready");
      expect(calls).toContain("POST /generate");
    }
    sendStatus = 200;

    // MediaFatalError during polling fails immediately on first poll without retrying 5 times
    statusHits = 0;
    statusMode = "fatal";
    const fatalStart = await service.startGeneration({
      kind: "shape",
      mode: "shape",
      referenceUploadId: ref.refId,
      shapeFormat: "glb",
    });
    const fatalDone = await service.awaitGeneration(fatalStart.id, 10_000);
    expect(fatalDone.generation.state).toBe("failed");
    expect(statusHits).toBe(1);
    statusMode = "normal";

    // Cancelling during the cutout step prevents /send from ever being called
    const sendCountBeforeCancelCutout = seenSendBodies.length;
    holdMask = true;
    maskGate = new Promise<void>((resolve) => {
      releaseMask = resolve;
    });
    maskStarted = new Promise<void>((resolve) => {
      markMaskStarted = resolve;
    });
    const cancelCutoutStart = await service.startGeneration({
      kind: "shape",
      mode: "shape",
      referenceUploadId: ref.refId,
      removeBackground: true,
      shapeFormat: "glb",
    });
    await maskStarted;
    await service.cancel(cancelCutoutStart.id);
    releaseMask();
    const cancelCutoutDone = await service.awaitGeneration(cancelCutoutStart.id, 10_000);
    expect(cancelCutoutDone.generation.state).toBe("cancelled");
    expect(seenSendBodies.length).toBe(sendCountBeforeCancelCutout);
    holdMask = false;

    // Cancelling during /status/:uid polling ends cleanly as cancelled
    statusMode = "hold";
    pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    pollStarted = new Promise<void>((resolve) => {
      markPollStarted = resolve;
    });
    const cancelPollStart = await service.startGeneration({
      kind: "shape",
      mode: "shape",
      referenceUploadId: ref.refId,
      shapeFormat: "glb",
    });
    await pollStarted;
    await service.cancel(cancelPollStart.id);
    releasePoll();
    const cancelPollDone = await service.awaitGeneration(cancelPollStart.id, 10_000);
    expect(cancelPollDone.generation.state).toBe("cancelled");
    statusMode = "normal";

    // Restart recovery: resumePendingJobs resumes pending shape job via /status/:uid
    pollCount = 0;
    const { service: resumedService, store: resumedStore, dataDir: resumedDir } = setupEnv();
    void resumedDir;
    resumedService.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${server.port}/v1`, apiKey: "" },
    });
    resumedStore.upsertMediaGeneration({
      ...started,
      id: "shape_resume_01",
      state: "generating",
      remoteJobId: "shape_job_1",
      savedPaths: [],
      saveToOnComplete: null,
      completedAt: null,
      fileName: null,
      mimeType: null,
      byteSize: null,
    });
    resumedService.resumePendingJobs();
    const resumedDone = await resumedService.awaitGeneration("shape_resume_01", 10_000);
    expect(resumedDone.generation.state).toBe("ready");
    expect(resumedDone.generation.mimeType).toBe("model/gltf-binary");

    // Gemini rejected
    service.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "gemini", url: "", apiKey: "gem-key" },
    });
    await expect(
      service.startGeneration({ kind: "shape", mode: "shape", referenceUploadId: ref.refId }),
    ).rejects.toThrow(/OpenAI-compatible/);
  });
});
