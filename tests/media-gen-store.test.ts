import { describe, expect, test } from "bun:test";
import type { ConversationService } from "../host/conversations.ts";
import { CanvasService } from "../host/canvas/service.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import type { SystemNotifications } from "../host/system-notifications.ts";
import { defaultMediaGenSettings, type MediaGeneration, type MediaGenSettings } from "../shared/media-gen.ts";
import type { ServerMessage } from "../shared/protocol.ts";
import { bringInAll, exportOf, importInto, textOf } from "./settings-move.ts";

function setupStore() {
  const store = new Store(":memory:");
  store.insertWorkspace({ id: "w1", name: "p", path: "/tmp/p", defaultLaunch: { harness: "claude", profileId: null }, createdAt: 1 });
  store.insertConversation({
    id: "c1",
    workspaceId: "w1",
    harness: "claude",
    profileId: null,
    title: "t",
    titleSetByUser: false,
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
  });
  return store;
}

const makeGeneration = (overrides: Partial<MediaGeneration> = {}): MediaGeneration => ({
  id: "media_00000001",
  kind: "image",
  mode: "generate",
  state: "queued",
  progress: null,
  progressText: null,
  prompt: "A quiet forest path",
  negativePrompt: null,
  model: "gpt-image-1",
  provider: "openai",
  size: "1024x1024",
  aspectRatio: null,
  seconds: null,
  steps: null,
  guidanceScale: null,
  seed: null,
  background: null,
  decoder: null,
  latentUpscale: null,
  sourceMediaId: null,
  sourceLabel: null,
  remoteJobId: null,
  remoteEndpointSource: "shared",
  fileName: null,
  mimeType: null,
  byteSize: null,
  hasThumbnail: false,
  savedPaths: [],
  workspaceId: "w1",
  conversationId: "c1",
  canvasItemId: null,
  caller: "studio",
  resumeConversation: false,
  saveToOnComplete: null,
  error: null,
  createdAt: 1000,
  completedAt: null,
  ...overrides,
});

describe("Store media generation settings and records", () => {
  test("mediaGenSettings round-trips and defaults cleanly", () => {
    const store = setupStore();
    expect(store.mediaGenSettings()).toEqual(defaultMediaGenSettings);

    const saved: MediaGenSettings = {
      server: { provider: "openai", url: "http://127.0.0.1:8080/v1", apiKey: "sk-img" },
      videoServer: { provider: "gemini", url: "", apiKey: "AIza-vid" },
      defaultImageModel: "flux-1",
      defaultImageUpscaleModel: "kandinsky-imagesr",
      defaultMaskModel: "u2netp",
      defaultVideoModel: "veo-2",
      defaultVideoUpscaleModel: "flashvsr-plus",
      defaultAudioModel: "minimax-music3",
      defaultSpeechModel: "ming-3.0-tts",
      defaultShapeModel: "hunyuan3d-2",
    };
    store.saveMediaGenSettings(saved);
    expect(store.mediaGenSettings()).toEqual(saved);
  });

  test("upsert, find, list filtering/ordering, pending and delete", () => {
    const store = setupStore();
    const g1 = makeGeneration({ id: "media_00000001", kind: "image", state: "ready", createdAt: 100, completedAt: 200 });
    const g2 = makeGeneration({ id: "media_00000002", kind: "video", state: "queued", createdAt: 200 });
    const g3 = makeGeneration({ id: "media_00000003", kind: "image", state: "generating", createdAt: 300 });
    const g4 = makeGeneration({ id: "media_00000004", kind: "video", state: "failed", createdAt: 400, error: "boom" });

    store.upsertMediaGeneration(g1);
    store.upsertMediaGeneration(g2);
    store.upsertMediaGeneration(g3);
    store.upsertMediaGeneration(g4);

    expect(store.findMediaGeneration("missing")).toBeNull();
    expect(store.findMediaGeneration(g2.id)).toEqual(g2);

    // Update existing row in place
    const g2Ready: MediaGeneration = { ...g2, state: "ready", completedAt: 250, fileName: "clip.mp4" };
    store.upsertMediaGeneration(g2Ready);
    expect(store.findMediaGeneration(g2.id)).toEqual(g2Ready);

    // Newest first
    expect(store.listMediaGenerations().map(({ id }) => id)).toEqual([g4.id, g3.id, g2.id, g1.id]);
    expect(store.listMediaGenerations({ limit: 2 }).map(({ id }) => id)).toEqual([g4.id, g3.id]);
    expect(store.listMediaGenerations({ kind: "image" }).map(({ id }) => id)).toEqual([g3.id, g1.id]);
    expect(store.listMediaGenerations({ kind: "video", limit: 1 }).map(({ id }) => id)).toEqual([g4.id]);

    // Pending only includes queued / generating
    expect(store.pendingMediaGenerations().map(({ id }) => id)).toEqual([g3.id]);

    // Delete
    expect(store.deleteMediaGeneration(g1.id)).toBe(true);
    expect(store.deleteMediaGeneration(g1.id)).toBe(false);
    expect(store.findMediaGeneration(g1.id)).toBeNull();
  });

  test("settings export/import strips secrets unless asked and preserves existing keys on import", async () => {
    const store = setupStore();
    store.saveMediaGenSettings({
      server: { provider: "openai", url: "https://user:pass@media.test/v1", apiKey: "sk-mine" },
      videoServer: { provider: "gemini", url: "", apiKey: "AIza-vid" },
      defaultImageModel: "img-model",
      defaultImageUpscaleModel: "upscale-model",
      defaultMaskModel: "mask-model",
      defaultVideoModel: "vid-model",
      defaultVideoUpscaleModel: "video-upscale-model",
      defaultAudioModel: "music-model",
      defaultSpeechModel: "speech-model",
      defaultShapeModel: "shape-model",
    });

    const exported = exportOf(store);
    expect(exported.preferences?.mediaGen).toEqual({
      server: { provider: "openai", url: "https://media.test/v1", apiKey: { needsValue: true } },
      videoServer: { provider: "gemini", url: "", apiKey: { needsValue: true } },
      defaultImageModel: "img-model",
      defaultImageUpscaleModel: "upscale-model",
      defaultMaskModel: "mask-model",
      defaultVideoModel: "vid-model",
      defaultVideoUpscaleModel: "video-upscale-model",
      defaultAudioModel: "music-model",
      defaultSpeechModel: "speech-model",
      defaultShapeModel: "shape-model",
    });

    const withSecrets = exportOf(store, { includeSecrets: true });
    expect(withSecrets.preferences?.mediaGen?.server?.apiKey).toBe("sk-mine");
    expect(withSecrets.preferences?.mediaGen?.videoServer?.apiKey).toBe("AIza-vid");

    // Re-importing with needsValue preserves key for matching provider+url, clears key when url differs
    const target = setupStore();
    target.saveMediaGenSettings({
      server: { provider: "openai", url: "https://media.test/v1", apiKey: "sk-existing" },
      videoServer: { provider: "gemini", url: "https://other.test/v1beta", apiKey: "AIza-other" },
      defaultImageModel: "",
      defaultImageUpscaleModel: "",
      defaultMaskModel: "",
      defaultVideoModel: "",
      defaultVideoUpscaleModel: "",
      defaultAudioModel: "",
      defaultSpeechModel: "",
      defaultShapeModel: "",
    });
    await bringInAll(
      importInto(target),
      textOf({
        preferences: {
          mediaGen: {
            server: { provider: "openai", url: "https://media.test/v1", apiKey: { needsValue: true } },
            videoServer: { provider: "gemini", url: "", apiKey: { needsValue: true } },
            defaultImageModel: "img-model",
            defaultImageUpscaleModel: "upscale-model",
            defaultMaskModel: "mask-model",
            defaultVideoModel: "vid-model",
            defaultVideoUpscaleModel: "video-upscale-model",
            defaultAudioModel: "music-model",
            defaultSpeechModel: "speech-model",
            defaultShapeModel: "shape-model",
          },
        },
      }),
    );
    expect(target.mediaGenSettings()).toEqual({
      server: { provider: "openai", url: "https://media.test/v1", apiKey: "sk-existing" },
      videoServer: { provider: "gemini", url: "", apiKey: "" },
      defaultImageModel: "img-model",
      defaultImageUpscaleModel: "upscale-model",
      defaultMaskModel: "mask-model",
      defaultVideoModel: "vid-model",
      defaultVideoUpscaleModel: "video-upscale-model",
      defaultAudioModel: "music-model",
      defaultSpeechModel: "speech-model",
      defaultShapeModel: "shape-model",
    });

    const older = setupStore();
    await bringInAll(
      importInto(older),
      textOf({
        preferences: {
          mediaGen: {
            server: { provider: "openai", url: "https://media.test/v1", apiKey: { needsValue: true } },
            videoServer: null,
            defaultImageModel: "img-model",
            defaultVideoModel: "vid-model",
          },
        },
      }),
    );
    expect(older.mediaGenSettings().defaultAudioModel).toBe("");
    expect(older.mediaGenSettings().defaultSpeechModel).toBe("");
    expect(older.mediaGenSettings().defaultImageUpscaleModel).toBe("");
    expect(older.mediaGenSettings().defaultMaskModel).toBe("");
    expect(older.mediaGenSettings().defaultVideoUpscaleModel).toBe("");
    expect(older.mediaGenSettings().defaultShapeModel).toBe("");
  });
});

describe("CanvasService.upsertMedia", () => {
  test("creates and updates media canvas item and survives withdrawWaitingAsks", () => {
    const store = setupStore();
    const hub = new Hub();
    const published: ServerMessage[] = [];
    const origPublish = hub.publishToConversation.bind(hub);
    hub.publishToConversation = (conversationId, message) => {
      published.push(message);
      origPublish(conversationId, message);
    };
    const conversations = {
      send: async () => {},
      questionsChanged: () => {},
    } as unknown as ConversationService;
    const notifications = { notify: () => {} } as unknown as SystemNotifications;
    const canvas = new CanvasService(store, hub, conversations, notifications, ["http://127.0.0.1:4601"]);

    const generating = makeGeneration({ state: "generating", progress: 40 });
    const created = canvas.upsertMedia("c1", generating, "Forest path");
    expect(created.kind).toBe("media");
    expect(created.status).toBe("shown");
    expect(created.title).toBe("Forest path");
    expect(created.generationId).toBe(generating.id);
    expect(created.generation.state).toBe("generating");
    expect(created.updatedAt).toBeDefined();

    // Open a waiting ask and withdraw all waiting asks
    const ask = canvas.openAsk("c1", { question: "Pick one", options: [{ label: "A" }] });
    canvas.withdrawWaitingAsks("c1");
    expect(store.findCanvasItem(ask.id)?.status).toBe("cancelled");
    expect(store.findCanvasItem(created.id)?.status).toBe("shown");

    // Update the same media item in place
    const ready = makeGeneration({ canvasItemId: created.id, state: "ready", progress: 100, completedAt: 2000 });
    const updated = canvas.upsertMedia("c1", ready);
    expect(updated.id).toBe(created.id);
    expect(updated.title).toBe("Forest path");
    expect(updated.status).toBe("shown");
    expect(updated.generation.state).toBe("ready");

    // Cancelled generation sets canvas item status to cancelled
    const cancelled = canvas.upsertMedia("c1", makeGeneration({ canvasItemId: created.id, state: "cancelled" }));
    expect(cancelled.status).toBe("cancelled");

    expect(published.some((msg) => msg.type === "canvas.upserted" && msg.item.id === created.id)).toBe(true);
  });
});
