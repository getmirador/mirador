import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canvasInstructions } from "../host/canvas/guidance.ts";
import { CanvasMcpEndpoints, canvasServerInstructions, type CanvasRequestFrom } from "../host/canvas/mcp.ts";
import type { RoomTools } from "../host/canvas/room-tools.ts";
import { CanvasService } from "../host/canvas/service.ts";
import {
  BUILT_IN_CANVAS_TOOLS,
  EDIT_IMAGE_TOOL,
  GENERATE_3D_TOOL,
  GENERATE_AUDIO_TOOL,
  GENERATE_IMAGE_TOOL,
  GENERATE_VIDEO_TOOL,
  MASK_IMAGE_TOOL,
  MEDIA_CANVAS_TOOLS,
  PRE_ALLOWED_CANVAS_TOOLS,
  ROOM_CANVAS_TOOLS,
  ROOMS_WORKSPACE_CANVAS_TOOLS,
  UPSCALE_IMAGE_TOOL,
  UPSCALE_VIDEO_TOOL,
} from "../host/canvas/tool-names.ts";
import type { ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { ImageStore } from "../host/images.ts";
import { MediaGenService } from "../host/media-gen.ts";
import { Store } from "../host/store.ts";
import type { SystemNotifications } from "../host/system-notifications.ts";
import { defaultMediaGenSettings, type MediaGeneration } from "../shared/media-gen.ts";
import type { Conversation, MediaCanvasItem, Workspace } from "../shared/model.ts";
import { ALL_OF_CLAUDE_SETUP } from "../shared/room-agent-setup.ts";
import { DEFAULT_PERMISSION_PRESET } from "../shared/room-permissions.ts";
import { NO_SANDBOX } from "../shared/sandbox.ts";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const MEDIA_TOOLS = [
  GENERATE_IMAGE_TOOL,
  EDIT_IMAGE_TOOL,
  UPSCALE_IMAGE_TOOL,
  MASK_IMAGE_TOOL,
  GENERATE_VIDEO_TOOL,
  UPSCALE_VIDEO_TOOL,
  GENERATE_AUDIO_TOOL,
] as const;

function silentWav(sampleCount: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + sampleCount * 2);
  const view = new DataView(bytes.buffer);
  const writeAscii = (at: number, text: string) => [...text].forEach((ch, i) => view.setUint8(at + i, ch.charCodeAt(0)));
  writeAscii(0, "RIFF");
  view.setUint32(4, bytes.byteLength - 8, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, sampleCount * 2, true);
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

function setupMcpEnv(options: { pollIntervalMs?: number } = {}) {
  const dataDir = makeTempDir("mirador-media-mcp-data-");
  const workspaceDir = makeTempDir("mirador-media-mcp-ws-");
  const outsideDir = makeTempDir("mirador-media-mcp-outside-");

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
  const baseConv: Conversation = {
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
  store.insertConversation(baseConv);
  store.insertConversation({
    ...baseConv,
    id: "22222222-2222-4222-8222-222222222222",
    title: "read-only side chat",
    sideChatOf: baseConv.id,
  });
  store.insertRoom({
    id: "r1",
    name: "Room",
    workspaceId: "w1",
    agents: [],
    people: [],
    permissions: DEFAULT_PERMISSION_PRESET,
    peoplesTasksWait: true,
    claudeSetup: ALL_OF_CLAUDE_SETUP,
    agentsReadGuests: true,
    membersBringAgents: true,
    broughtAgentsFollowPermissions: false,
    sandbox: NO_SANDBOX,
    plugins: [],
    createdAt: 1,
  });
  store.insertConversation({
    ...baseConv,
    id: "33333333-3333-4333-8333-333333333333",
    title: "room chat",
    roomId: "r1",
  });

  const hub = new Hub();
  const images = new ImageStore(join(dataDir, "images"));
  const notifications = { notify: () => {} } as unknown as SystemNotifications;
  const conversations = {
    conversationOfSession: async () => undefined,
    get: (id: string) => store.findConversation(id)!,
  } as unknown as ConversationService;
  const canvas = new CanvasService(store, hub, conversations, notifications, ["http://127.0.0.1:4601"]);

  let availabilityChanges = 0;
  const finishedGenerations: MediaGeneration[] = [];

  const endpoints = new CanvasMcpEndpoints({
    canvas,
    conversations,
    assetsOrigin: "http://127.0.0.1:4601",
    store,
    rooms: {} as RoomTools,
  });

  const mediaGen = new MediaGenService({
    store,
    canvas,
    hub,
    images,
    dataDir,
    pollIntervalMs: options.pollIntervalMs ?? 20,
    onAvailabilityChanged: () => {
      availabilityChanges += 1;
      endpoints.toolsChangedForAllWorkspaces();
    },
    onGenerationFinished: (gen) => {
      finishedGenerations.push(gen);
    },
  });
  endpoints.setMediaGen(mediaGen);
  activeServices.push(mediaGen);

  const mcpRequest = async (from: CanvasRequestFrom, conversationId: string, method: string, params: Record<string, unknown>) => {
    const request = new Request(`http://127.0.0.1/mcp/${conversationId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const response = await (from === "sandbox" ? endpoints.handleFromSandbox(conversationId, request) : endpoints.handle(conversationId, request));
    const body = await response.text();
    const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(dataLine ? dataLine.slice("data: ".length) : body);
  };

  const listTools = async (from: CanvasRequestFrom, conversationId: string) =>
    (await mcpRequest(from, conversationId, "tools/list", {})).result.tools as { name: string; inputSchema: unknown; _meta?: Record<string, unknown> }[];

  const initialize = async (from: CanvasRequestFrom, conversationId: string) =>
    (await mcpRequest(from, conversationId, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    })).result as { instructions?: string };

  const callTool = async (conversationId: string, name: string, args: Record<string, unknown>) =>
    (await mcpRequest("this-computer", conversationId, "tools/call", { name, arguments: args })).result as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };

  return {
    store,
    canvas,
    mediaGen,
    workspaceDir,
    outsideDir,
    ownerConvId: baseConv.id,
    sideConvId: "22222222-2222-4222-8222-222222222222",
    roomConvId: "33333333-3333-4333-8333-333333333333",
    listTools,
    initialize,
    callTool,
    getAvailabilityChanges: () => availabilityChanges,
    finishedGenerations,
  };
}

function parseMediaId(text: string): string {
  const match = /mediaId ([a-z0-9_-]+)/i.exec(text);
  if (!match) throw new Error(`No mediaId found in tool output: ${text}`);
  return match[1]!;
}

afterEach(() => {
  while (activeServices.length > 0) activeServices.pop()!.stop();
  while (activeServers.length > 0) activeServers.pop()!.stop(true);
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("media generation MCP tools", () => {
  test("tool name registries keep media tools out of pre-allowed and room sets while reserving them as built-in", () => {
    for (const tool of MEDIA_TOOLS) {
      expect(PRE_ALLOWED_CANVAS_TOOLS).not.toContain(tool);
      expect(BUILT_IN_CANVAS_TOOLS).toContain(tool);
      expect(ROOM_CANVAS_TOOLS).not.toContain(tool);
      expect(ROOMS_WORKSPACE_CANVAS_TOOLS).not.toContain(tool);
    }
  });

  test("zero context when unconfigured: no media tools and zero added instruction characters", async () => {
    const env = setupMcpEnv();

    const baseInstructions = canvasInstructions("http://127.0.0.1:4601");
    expect(canvasInstructions("http://127.0.0.1:4601", undefined, { image: false, video: false, audio: false })).toBe(baseInstructions);
    expect(canvasServerInstructions("claude", "often", "http://127.0.0.1:4601", { toolNames: [], instructions: [], often: [] })).toBe(
      canvasServerInstructions("claude", "often", "http://127.0.0.1:4601", { toolNames: [], instructions: [], often: [] }, { image: false, video: false, audio: false }),
    );

    const tools = await env.listTools("this-computer", env.ownerConvId);
    const names = tools.map((t) => t.name);
    for (const tool of MEDIA_TOOLS) expect(names).not.toContain(tool);

    const init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions ?? "").not.toMatch(/generate_image|edit_image|generate_video|generate_audio|media server/i);
  });

  test("Claude Code loads each media tool only when it needs it", async () => {
    const radiance = serve(() =>
      Response.json({
        object: "list",
        data: [
          { id: "qwen-image-2.1", capabilities: { image_generation: true, image_edit: true } },
          { id: "ltx-2.5", capabilities: { video_generation: true, video_image_cond: true } },
          { id: "kandinsky-imagesr", capabilities: { image_generation: false, image_upscale: true, upscale_scales: [1, 2, 4] } },
          { id: "seedvr", capabilities: { video_upscale: true, video_generation: false } },
          { id: "u2netp", capabilities: { image_generation: false, image_mask: true } },
          { id: "hunyuan3d", capabilities: { shape_generation: true } },
          { id: "moss-tts", capabilities: { speech: true, audio_generation: true } },
        ],
      }),
    );
    const env = setupMcpEnv();
    env.mediaGen.saveSettings({ ...defaultMediaGenSettings, server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" } });
    await env.mediaGen.discoverModels();

    const mediaTools = (await env.listTools("this-computer", env.ownerConvId)).filter(({ name }) => MEDIA_CANVAS_TOOLS.includes(name));
    expect(mediaTools.map(({ name }) => name).sort()).toEqual([...MEDIA_CANVAS_TOOLS].sort());
    expect(mediaTools.filter(({ _meta }) => _meta?.["anthropic/alwaysLoad"])).toEqual([]);
  });

  test("dynamic availability: Qwen Image 2.1 -> LTX 2.5 -> cleared, with Gemini-safe schemas", async () => {
    let serveVideoModel = false;
    const radiance = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        const data: Record<string, unknown>[] = [
          { id: "qwen-image-2.1", owned_by: "radiance", capabilities: { image_generation: true, image_edit: true } },
        ];
        if (serveVideoModel) {
          data.push({ id: "ltx-2.5", owned_by: "radiance", capabilities: { video_generation: true, video_image_cond: true } });
        }
        return Response.json({ object: "list", data });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv();
    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });

    // Only Qwen Image 2.1 discovered -> image tools only, no generate_video.
    await env.mediaGen.discoverModels();
    let tools = await env.listTools("this-computer", env.ownerConvId);
    let names = tools.map((t) => t.name);
    expect(names).toContain(GENERATE_IMAGE_TOOL);
    expect(names).toContain(EDIT_IMAGE_TOOL);
    expect(names).not.toContain(GENERATE_VIDEO_TOOL);

    let init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions).toContain("generate_image / edit_image");
    expect(init.instructions).toContain("When the user asks for a picture, call generate_image rather than draw one yourself.");
    expect(init.instructions).not.toContain("generate_video");

    // LTX 2.5 appears on /v1/models -> generate_video joins tools/list and instructions.
    const changesBefore = env.getAvailabilityChanges();
    serveVideoModel = true;
    await env.mediaGen.discoverModels();
    expect(env.getAvailabilityChanges()).toBeGreaterThan(changesBefore);

    tools = await env.listTools("this-computer", env.ownerConvId);
    names = tools.map((t) => t.name);
    expect(names).toContain(GENERATE_IMAGE_TOOL);
    expect(names).toContain(EDIT_IMAGE_TOOL);
    expect(names).toContain(GENERATE_VIDEO_TOOL);

    // Ensure schemas emit no Draft 2020-12 exclusiveMinimum/exclusiveMaximum, anyOf, oneOf, or const (Gemini/Antigravity compatibility),
    // and carry honest MCP annotations.
    const mediaToolDefs = tools.filter((t) => (MEDIA_TOOLS as readonly string[]).includes(t.name)) as Array<{
      name: string;
      inputSchema: unknown;
      annotations?: Record<string, unknown>;
    }>;
    const serialized = JSON.stringify(mediaToolDefs.map((t) => t.inputSchema));
    expect(serialized).not.toContain('"exclusiveMinimum"');
    expect(serialized).not.toContain('"exclusiveMaximum"');
    expect(serialized).not.toContain('"anyOf"');
    expect(serialized).not.toContain('"oneOf"');
    expect(serialized).not.toContain('"const"');
    for (const tool of mediaToolDefs) {
      expect(tool.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
    }

    init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions).toContain("generate_video");

    // Room and sandbox servers MUST still exclude all media tools and guidance.
    const roomNames = (await env.listTools("this-computer", env.roomConvId)).map((t) => t.name);
    const sandboxNames = (await env.listTools("sandbox", env.ownerConvId)).map((t) => t.name);
    for (const tool of MEDIA_TOOLS) {
      expect(roomNames).not.toContain(tool);
      expect(sandboxNames).not.toContain(tool);
    }
    const roomInit = await env.initialize("this-computer", env.roomConvId);
    const sandboxInit = await env.initialize("sandbox", env.ownerConvId);
    expect(roomInit.instructions ?? "").not.toMatch(/generate_image|edit_image|generate_video/);
    expect(sandboxInit.instructions ?? "").not.toMatch(/generate_image|edit_image|generate_video/);

    // Clearing media settings removes all 3 tools and restores zero-context instructions.
    env.mediaGen.saveSettings(defaultMediaGenSettings);
    names = (await env.listTools("this-computer", env.ownerConvId)).map((t) => t.name);
    for (const tool of MEDIA_TOOLS) expect(names).not.toContain(tool);
    init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions ?? "").not.toMatch(/generate_image|edit_image|generate_video|media server/i);
  });

  test("generate_image publishes canvas item, saves to workspace, refuses read-only side chat and overwrites", async () => {
    const radiance = serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [{ id: "qwen-image-2.1", owned_by: "radiance", capabilities: { image_generation: true, image_edit: true } }],
        });
      }
      if (url.pathname === "/v1/images/generations" && req.method === "POST") {
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES), seed: 42 }] });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv();
    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    const result = await env.callTool(env.ownerConvId, GENERATE_IMAGE_TOOL, {
      prompt: "A sunny alpine cabin",
      size: "1024x1024",
      save_to: "assets/cabin.png",
      title: "Cabin preview",
    });
    expect(result.isError).toBeUndefined();
    const text = result.content[0]!.text;
    const mediaId = parseMediaId(text);
    expect(text).toContain("assets/cabin.png");
    expect(text).toContain("seed 42");

    const savedFile = join(env.workspaceDir, "assets", "cabin.png");
    expect(existsSync(savedFile)).toBe(true);
    expect(new Uint8Array(readFileSync(savedFile))).toEqual(PNG_BYTES);

    const canvasItems = env.store.listCanvasItems(env.ownerConvId);
    const mediaItem = canvasItems.find((item): item is MediaCanvasItem => item.kind === "media" && item.generationId === mediaId);
    expect(mediaItem).toBeDefined();
    expect(mediaItem!.title).toBe("Cabin preview");
    expect(mediaItem!.generation.state).toBe("ready");

    // Read-only side chat must refuse save_to immediately.
    const sideResult = await env.callTool(env.sideConvId, GENERATE_IMAGE_TOOL, {
      prompt: "Should refuse save",
      save_to: "assets/refused.png",
    });
    expect(sideResult.isError).toBe(true);
    expect(sideResult.content[0]!.text).toContain("Read-only side chats");
    expect(existsSync(join(env.workspaceDir, "assets", "refused.png"))).toBe(false);

    // Refuses overwriting existing file (replace: false).
    const existingPath = join(env.workspaceDir, "assets", "existing.png");
    writeFileSync(existingPath, new Uint8Array([1, 2, 3, 4]));
    const overwriteResult = await env.callTool(env.ownerConvId, GENERATE_IMAGE_TOOL, {
      prompt: "Try overwrite",
      save_to: "assets/existing.png",
    });
    expect(overwriteResult.isError).toBeUndefined();
    expect(overwriteResult.content[0]!.text).toMatch(/already exists|failed/i);
    expect(new Uint8Array(readFileSync(existingPath))).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  test("edit_image supports mediaId and workspace-relative paths and rejects paths outside workspace", async () => {
    let editCalls = 0;
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [{ id: "qwen-image-2.1", owned_by: "radiance", capabilities: { image_generation: true, image_edit: true } }],
        });
      }
      if (url.pathname === "/v1/images/generations" && req.method === "POST") {
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/images/edits" && req.method === "POST") {
        editCalls += 1;
        await req.formData();
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv();
    writeFileSync(join(env.workspaceDir, "source.png"), PNG_BYTES);
    writeFileSync(join(env.outsideDir, "outside.png"), PNG_BYTES);

    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    const genRes = await env.callTool(env.ownerConvId, GENERATE_IMAGE_TOOL, { prompt: "Original image" });
    const firstMediaId = parseMediaId(genRes.content[0]!.text);

    // Edit by mediaId.
    const editById = await env.callTool(env.ownerConvId, EDIT_IMAGE_TOOL, {
      prompt: "Make it sunset",
      image: firstMediaId,
    });
    expect(editById.isError).toBeUndefined();
    expect(editCalls).toBe(1);

    // Edit by workspace-relative path.
    const editByPath = await env.callTool(env.ownerConvId, EDIT_IMAGE_TOOL, {
      prompt: "Add snow",
      image: "source.png",
    });
    expect(editByPath.isError).toBeUndefined();
    expect(editCalls).toBe(2);

    // Reject path traversal outside workspace.
    const escapeTraversal = await env.callTool(env.ownerConvId, EDIT_IMAGE_TOOL, {
      prompt: "Steal file",
      image: "../outside.png",
    });
    expect(escapeTraversal.isError).toBe(true);
    expect(escapeTraversal.content[0]!.text).toMatch(/outside the workspace|not found/i);

    // Reject absolute path outside workspace.
    const escapeAbsolute = await env.callTool(env.ownerConvId, EDIT_IMAGE_TOOL, {
      prompt: "Steal absolute file",
      image: join(env.outsideDir, "outside.png"),
    });
    expect(escapeAbsolute.isError).toBe(true);
    expect(escapeAbsolute.content[0]!.text).toMatch(/must be relative|outside/i);
    expect(editCalls).toBe(2);
  });

  test("generate_video returns immediately, chains mediaId from generate_image, polls, and calls onGenerationFinished on ready and failed", async () => {
    let pollCount = 0;
    let shouldFail = false;
    let receivedInputImage = false;

    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [
            { id: "qwen-image-2.1", owned_by: "radiance", capabilities: { image_generation: true, image_edit: true } },
            { id: "ltx-2.5", owned_by: "radiance", capabilities: { video_generation: true, video_image_cond: true } },
          ],
        });
      }
      if (url.pathname === "/v1/images/generations" && req.method === "POST") {
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        const contentType = req.headers.get("content-type") ?? "";
        if (contentType.includes("multipart/form-data")) {
          const form = await req.formData();
          if (form.get("input_reference")) receivedInputImage = true;
        }
        return Response.json({ id: shouldFail ? "job-fail" : "job-ok", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/job-ok" && req.method === "GET") {
        pollCount += 1;
        if (pollCount < 2) return Response.json({ id: "job-ok", status: "in_progress", progress: 50 });
        return Response.json({ id: "job-ok", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/job-ok/content" && req.method === "GET") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      if (url.pathname === "/v1/videos/job-fail" && req.method === "GET") {
        return Response.json({ id: "job-fail", status: "failed", error: { message: "GPU OOM" } });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv({ pollIntervalMs: 15 });
    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    // Generate image with Qwen Image 2.1 first.
    const imgRes = await env.callTool(env.ownerConvId, GENERATE_IMAGE_TOOL, { prompt: "Robot standing in rain" });
    const imgMediaId = parseMediaId(imgRes.content[0]!.text);

    // Animate with LTX 2.5 via mediaId handoff — must return immediately.
    const start = Date.now();
    const vidRes = await env.callTool(env.ownerConvId, GENERATE_VIDEO_TOOL, {
      prompt: "Camera slowly pushes in",
      input_image: imgMediaId,
      seconds: 4,
      save_to: "videos/robot.mp4",
    });
    expect(vidRes.isError).toBeUndefined();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1_000);
    expect(vidRes.content[0]!.text).toContain("will message you when it finishes");
    const vidMediaId = parseMediaId(vidRes.content[0]!.text);

    // Wait for background polling to finish.
    const { generation: finished } = await env.mediaGen.awaitGeneration(vidMediaId, 3_000);
    expect(finished.state).toBe("ready");
    expect(receivedInputImage).toBe(true);
    expect(finished.savedPaths).toEqual(["videos/robot.mp4"]);
    expect(env.finishedGenerations.some((g) => g.id === vidMediaId && g.state === "ready" && g.savedPaths.includes("videos/robot.mp4"))).toBe(true);

    const videoItem = env.store.listCanvasItems(env.ownerConvId).find((item): item is MediaCanvasItem => item.kind === "media" && item.generationId === vidMediaId);
    expect(videoItem?.generation.state).toBe("ready");

    // Failed video job must also wake the agent via onGenerationFinished.
    shouldFail = true;
    const failRes = await env.callTool(env.ownerConvId, GENERATE_VIDEO_TOOL, { prompt: "Too big video" });
    const failMediaId = parseMediaId(failRes.content[0]!.text);
    const { generation: failed } = await env.mediaGen.awaitGeneration(failMediaId, 3_000);
    expect(failed.state).toBe("failed");
    expect(env.finishedGenerations.some((g) => g.id === failMediaId && g.state === "failed" && g.error?.includes("GPU OOM"))).toBe(true);
  });

  test("generate_audio appears with a music model, returns at once, saves the song and wakes the agent", async () => {
    let serveMusicModel = false;
    const songRequests: Record<string, unknown>[] = [];
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: [{ id: "qwen-image-2.1" }, ...(serveMusicModel ? [{ id: "minimax-music3" }] : [])] });
      }
      if (url.pathname === "/v1/audio/speech" && req.method === "POST") {
        songRequests.push((await req.json()) as Record<string, unknown>);
        return new Response(silentWav(800), { headers: { "Content-Type": "audio/wav" } });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv();
    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();
    expect((await env.listTools("this-computer", env.ownerConvId)).map((t) => t.name)).not.toContain(GENERATE_AUDIO_TOOL);
    expect((await env.initialize("this-computer", env.ownerConvId)).instructions).not.toContain("generate_audio");

    serveMusicModel = true;
    await env.mediaGen.discoverModels();
    const tools = await env.listTools("this-computer", env.ownerConvId);
    const audioTool = tools.find((t) => t.name === GENERATE_AUDIO_TOOL) as { inputSchema: { required?: string[] } } | undefined;
    expect(audioTool?.inputSchema.required).toEqual(["lyrics"]);
    expect(JSON.stringify(audioTool?.inputSchema)).not.toMatch(/"exclusiveMinimum"|"anyOf"|"oneOf"|"const"/);
    expect((await env.initialize("this-computer", env.ownerConvId)).instructions).toContain("generate_audio");
    expect((await env.listTools("this-computer", env.roomConvId)).map((t) => t.name)).not.toContain(GENERATE_AUDIO_TOOL);

    const start = Date.now();
    const res = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, {
      prompt: "upbeat synth pop",
      lyrics: "[verse]\nNeon rain",
      seconds: 30,
      save_to: "music/neon.wav",
    });
    expect(res.isError).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(res.content[0]!.text).toContain("will message you when it finishes");
    const mediaId = parseMediaId(res.content[0]!.text);

    const { generation } = await env.mediaGen.awaitGeneration(mediaId, 3_000);
    expect(generation.state).toBe("ready");
    expect(generation.kind).toBe("audio");
    expect(generation.model).toBe("minimax-music3");
    expect(generation.savedPaths).toEqual(["music/neon.wav"]);
    expect(existsSync(join(env.workspaceDir, "music/neon.wav"))).toBe(true);
    expect(songRequests[0]).toMatchObject({ model: "minimax-music3", input: "[verse]\nNeon rain", instructions: "upbeat synth pop", duration: 30 });
    expect(env.finishedGenerations.some((g) => g.id === mediaId && g.state === "ready")).toBe(true);

    const missingLyrics = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, { prompt: "instrumental" });
    expect(missingLyrics.isError).toBe(true);
  });

  test("generate_audio supports speech mode without prompt and voice cloning references paired with transcripts", async () => {
    const requests: Record<string, unknown>[] = [];
    const refWav = silentWav(400);
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "ming-3.0-tts",
              capabilities: {
                audio_generation: true,
                audio_kind: "speech",
                audio_instructions: true,
                audio_instructions_required: false,
                audio_voice: true,
                audio_voice_library: true,
                audio_max_references: 2,
              },
            },
          ],
        });
      }
      if (url.pathname === "/v1/audio/speech" && req.method === "POST") {
        requests.push((await req.json()) as Record<string, unknown>);
        return new Response(silentWav(800), { headers: { "Content-Type": "audio/wav" } });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv();
    writeFileSync(join(env.workspaceDir, "voice-ref.wav"), refWav);
    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    const init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions).toContain("voice cloning");

    const unpairedAudio = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, {
      mode: "speech",
      lyrics: "Hello",
      reference_audio: "voice-ref.wav",
    });
    expect(unpairedAudio.isError).toBe(true);

    const unpairedText = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, {
      mode: "speech",
      lyrics: "Hello",
      reference_text: "Transcript without clip",
    });
    expect(unpairedText.isError).toBe(true);

    const res = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, {
      mode: "speech",
      lyrics: "Hello from Mirador",
      voice: "narrator",
      language: "en",
      split_granularity: "sentence",
      reference_audio: "voice-ref.wav",
      reference_text: "Sample voice line",
    });
    expect(res.isError).toBeUndefined();
    const mediaId = parseMediaId(res.content[0]!.text);
    const { generation } = await env.mediaGen.awaitGeneration(mediaId, 3_000);
    expect(generation.state).toBe("ready");
    expect(generation.mode).toBe("speech");
    expect(generation.voice).toBe("narrator");
    expect(generation.language).toBe("en");
    expect(generation.splitGranularity).toBe("sentence");
    expect(requests[0]).toMatchObject({
      model: "ming-3.0-tts",
      input: "Hello from Mirador",
      voice: "narrator",
      language: "en",
      split_granularity: "sentence",
      references: [{ audio: `data:audio/wav;base64,${b64(refWav)}`, text: "Sample voice line" }],
    });
    expect("instructions" in requests[0]!).toBe(false);

    // Without mode: omitting prompt infers speech.
    const inferredNoPrompt = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, {
      lyrics: "Inferred speech without prompt",
    });
    expect(inferredNoPrompt.isError).toBeUndefined();
    const { generation: inferred1 } = await env.mediaGen.awaitGeneration(parseMediaId(inferredNoPrompt.content[0]!.text), 3_000);
    expect(inferred1.state).toBe("ready");
    expect(inferred1.mode).toBe("speech");

    // Without mode: passing voice or reference_audio infers speech even with prompt.
    const inferredWithVoice = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, {
      prompt: "Warm tone",
      lyrics: "Inferred speech with voice",
      voice: "narrator",
    });
    expect(inferredWithVoice.isError).toBeUndefined();
    const { generation: inferred2 } = await env.mediaGen.awaitGeneration(parseMediaId(inferredWithVoice.content[0]!.text), 3_000);
    expect(inferred2.state).toBe("ready");
    expect(inferred2.mode).toBe("speech");

    const inferredWithRef = await env.callTool(env.ownerConvId, GENERATE_AUDIO_TOOL, {
      prompt: "Warm tone",
      lyrics: "Inferred speech with ref",
      reference_audio: "voice-ref.wav",
      reference_text: "Sample voice line",
    });
    expect(inferredWithRef.isError).toBeUndefined();
    const { generation: inferred3 } = await env.mediaGen.awaitGeneration(parseMediaId(inferredWithRef.content[0]!.text), 3_000);
    expect(inferred3.state).toBe("ready");
    expect(inferred3.mode).toBe("speech");
  });

  test("generate_image, edit_image, and generate_video accept extended Radiance parameters", async () => {
    const seen = {
      lastGenBody: null as Record<string, unknown> | null,
      lastEditRebalance: null as string | null,
      lastEditImageCount: 0,
      lastVideoForm: {} as Record<string, string>,
    };
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "krea-2", capabilities: { image_generation: true, image_edit: true, image_max_ref_images: 16, image_rebalance: ["legacy", "balanced"] } },
            { id: "minimax-h3", capabilities: { video_generation: true, video_image_cond: false, video_keyframes: true, video_guide_audio: true } },
          ],
        });
      }
      if (url.pathname === "/v1/images/generations") {
        seen.lastGenBody = (await req.json()) as Record<string, unknown>;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/images/edits") {
        const form = await req.formData();
        seen.lastEditRebalance = form.get("rebalance") as string | null;
        seen.lastEditImageCount = form.getAll("image[]").length + form.getAll("image").length;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        const form = await req.formData();
        seen.lastVideoForm = {};
        for (const [k, v] of form.entries()) seen.lastVideoForm[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        return Response.json({ id: "vid-ext", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid-ext") {
        return Response.json({ id: "vid-ext", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/vid-ext/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv({ pollIntervalMs: 15 });
    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    for (let i = 0; i < 10; i++) writeFileSync(join(env.workspaceDir, `ref-${i}.png`), PNG_BYTES);
    writeFileSync(join(env.workspaceDir, "clip.mp4"), MP4_BYTES);
    writeFileSync(join(env.workspaceDir, "song.wav"), silentWav(800));

    const genRes = await env.callTool(env.ownerConvId, GENERATE_IMAGE_TOOL, { prompt: "meadow", rebalance: "balanced" });
    expect(genRes.isError).toBeUndefined();
    expect(seen.lastGenBody?.rebalance).toBe("balanced");

    const editRes = await env.callTool(env.ownerConvId, EDIT_IMAGE_TOOL, {
      prompt: "blend ten",
      image: "ref-0.png",
      additional_images: Array.from({ length: 9 }, (_, i) => `ref-${i + 1}.png`),
      rebalance: "off",
    });
    expect(editRes.isError).toBeUndefined();
    expect(seen.lastEditImageCount).toBe(10);
    expect(seen.lastEditRebalance).toBe("false");

    const mixErr = await env.callTool(env.ownerConvId, GENERATE_VIDEO_TOOL, {
      prompt: "bad",
      input_image: "ref-0.png",
      reference_videos: ["clip.mp4"],
    });
    expect(mixErr.isError).toBe(true);

    const vidRes = await env.callTool(env.ownerConvId, GENERATE_VIDEO_TOOL, {
      prompt: "guided ref2va",
      reference_images: ["ref-0.png"],
      reference_videos: ["clip.mp4"],
      reference_audios: ["song.wav"],
      guide_audio: "song.wav",
      guide_frame: -12,
      sampler: "res_multistep",
      latent_upscale: 2,
      upscale_refine_steps: 4,
    });
    expect(vidRes.isError).toBeUndefined();
    const vidId = parseMediaId(vidRes.content[0]!.text);
    const { generation } = await env.mediaGen.awaitGeneration(vidId, 3_000);
    expect(generation.state).toBe("ready");
    expect(seen.lastVideoForm).toMatchObject({
      task: "ref2va",
      ref_image_1: "[file:ref-image-1.png]",
      ref_video_1: "[file:ref-video-1.mp4]",
      ref_audio_1: "[file:ref-audio-1.wav]",
      guide_audio: "[file:guide-audio.wav]",
      guide_frame: "-12",
      sampler: "res_multistep",
      upscale_refine_steps: "4",
    });
  });

  test("edit_image and generate_video preserve mixed workspacePath and mediaId reference order", async () => {
    const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
    const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02]);
    let seenEditTypes: string[] = [];
    let seenRefImageTypes: string[] = [];
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "krea-2", capabilities: { image_generation: true, image_edit: true, image_max_ref_images: 4 } },
            { id: "minimax-h3", capabilities: { video_generation: true, video_keyframes: true, video_image_cond: false, video_max_ref_images: 4 } },
          ],
        });
      }
      if (url.pathname === "/v1/images/generations") {
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/images/edits") {
        const form = await req.formData();
        seenEditTypes = (form.getAll("image[]") as File[]).map((f) => f.type);
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/v1/videos" && req.method === "POST") {
        const form = await req.formData();
        seenRefImageTypes = [1, 2, 3].map((i) => (form.get(`ref_image_${i}`) as File | null)?.type ?? "");
        return Response.json({ id: "vid-ord", status: "queued", progress: 0 });
      }
      if (url.pathname === "/v1/videos/vid-ord") {
        return Response.json({ id: "vid-ord", status: "completed", progress: 100 });
      }
      if (url.pathname === "/v1/videos/vid-ord/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv({ pollIntervalMs: 15 });
    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    const genRes = await env.callTool(env.ownerConvId, GENERATE_IMAGE_TOOL, { prompt: "gallery png" });
    const galleryId = parseMediaId(genRes.content[0]!.text);
    writeFileSync(join(env.workspaceDir, "first.jpg"), JPEG_BYTES);
    writeFileSync(join(env.workspaceDir, "third.webp"), WEBP_BYTES);

    const editRes = await env.callTool(env.ownerConvId, EDIT_IMAGE_TOOL, {
      prompt: "ordered edit",
      image: "first.jpg",
      additional_images: [galleryId, "third.webp"],
    });
    expect(editRes.isError).toBeUndefined();
    expect(seenEditTypes).toEqual(["image/jpeg", "image/png", "image/webp"]);

    const vidRes = await env.callTool(env.ownerConvId, GENERATE_VIDEO_TOOL, {
      prompt: "ordered ref2va",
      reference_images: ["first.jpg", galleryId, "third.webp"],
    });
    expect(vidRes.isError).toBeUndefined();
    const vidId = parseMediaId(vidRes.content[0]!.text);
    await env.mediaGen.awaitGeneration(vidId, 3_000);
    expect(seenRefImageTypes).toEqual(["image/jpeg", "image/png", "image/webp"]);
  });

  test("registers upscale_image and mask_image only when discovered, with Gemini-safe schemas and execution", async () => {
    let seenUpscaleForm: Record<string, string> | null = null;
    let seenMaskForm: Record<string, string> | null = null;
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "kandinsky-imagesr", capabilities: { image_generation: false, image_upscale: true, upscale_scales: [1, 2, 4], upscale_levels: 3 } },
            { id: "u2netp", capabilities: { image_generation: false, image_mask: true } },
          ],
        });
      }
      if (url.pathname === "/v1/images/edits") {
        const form = await req.formData();
        seenUpscaleForm = {};
        for (const [k, v] of form.entries()) seenUpscaleForm[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }], size: "1024x1024", scale: 2, creativity: 1 });
      }
      if (url.pathname === "/v1/images/mask") {
        const form = await req.formData();
        seenMaskForm = {};
        for (const [k, v] of form.entries()) seenMaskForm[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }], size: "512x512", background: seenMaskForm.background });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv();
    // Unconfigured: zero guidance characters added.
    const baseInstructions = canvasInstructions("http://127.0.0.1:4601");
    expect(canvasInstructions("http://127.0.0.1:4601", undefined, { image: false, imageUpscale: false, imageMask: false, video: false, audio: false })).toBe(baseInstructions);

    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    const tools = await env.listTools("this-computer", env.ownerConvId);
    const names = tools.map((t) => t.name);
    expect(names).not.toContain(GENERATE_IMAGE_TOOL);
    expect(names).not.toContain(EDIT_IMAGE_TOOL);
    expect(names).toContain(UPSCALE_IMAGE_TOOL);
    expect(names).toContain(MASK_IMAGE_TOOL);

    const filterTools = tools.filter((t) => t.name === UPSCALE_IMAGE_TOOL || t.name === MASK_IMAGE_TOOL) as Array<{
      name: string;
      inputSchema: unknown;
    }>;
    const serialized = JSON.stringify(filterTools.map((t) => t.inputSchema));
    expect(serialized).not.toContain('"exclusiveMinimum"');
    expect(serialized).not.toContain('"exclusiveMaximum"');
    expect(serialized).not.toContain('"anyOf"');
    expect(serialized).not.toContain('"oneOf"');
    expect(serialized).not.toContain('"const"');

    const init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions).toContain("upscale_image");
    expect(init.instructions).toContain("mask_image");
    expect(init.instructions).not.toContain("generate_image");

    writeFileSync(join(env.workspaceDir, "photo.png"), PNG_BYTES);
    const upRes = await env.callTool(env.ownerConvId, UPSCALE_IMAGE_TOOL, {
      image: "photo.png",
      scale: 2,
      creativity: 1,
    });
    expect(upRes.isError).toBeUndefined();
    expect(upRes.content[0]!.text).toContain("Image upscaled");
    expect(upRes.content[0]!.text).toContain("scale 2×");
    expect(upRes.content[0]!.text).toContain("creativity 1");
    expect(seenUpscaleForm).toMatchObject({ model: "kandinsky-imagesr", scale: "2", creativity: "1" });
    expect(seenUpscaleForm!.prompt).toBeUndefined();

    const upscaledId = parseMediaId(upRes.content[0]!.text);
    const maskRes = await env.callTool(env.ownerConvId, MASK_IMAGE_TOOL, {
      image: upscaledId,
      background: "auto",
      output_format: "png",
    });
    expect(maskRes.isError).toBeUndefined();
    expect(maskRes.content[0]!.text).toContain("Subject mask created");
    expect(seenMaskForm).toMatchObject({ model: "u2netp", background: "auto", output_format: "png", response_format: "b64_json" });
  });

  test("registers upscale_video only when discovered, with Gemini-safe schema, async wake, and read-only refusal", async () => {
    let seenVideoUpscaleForm: Record<string, string> | null = null;
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "flashvsr-plus",
              capabilities: { image_upscale: true, video_upscale: true, video_generation: false },
            },
          ],
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/videos") {
        const form = await req.formData();
        seenVideoUpscaleForm = {};
        for (const [k, v] of form.entries()) seenVideoUpscaleForm[k] = typeof v === "string" ? v : `[file:${(v as File).name}]`;
        return Response.json({ id: "mcp-vup-1", status: "completed", progress: 100, size: "2560x1408" });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/mcp-vup-1") {
        return Response.json({ id: "mcp-vup-1", status: "completed", progress: 100, size: "2560x1408" });
      }
      if (req.method === "GET" && url.pathname === "/v1/videos/mcp-vup-1/content") {
        return new Response(MP4_BYTES, { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv();
    const baseInstructions = canvasInstructions("http://127.0.0.1:4601");
    expect(
      canvasInstructions("http://127.0.0.1:4601", undefined, {
        image: false,
        imageUpscale: false,
        imageMask: false,
        video: false,
        videoUpscale: false,
        audio: false,
      }),
    ).toBe(baseInstructions);

    // Before discovery: upscale_video is not registered.
    const unconfiguredTools = await env.listTools("this-computer", env.ownerConvId);
    expect(unconfiguredTools.map((t) => t.name)).not.toContain(UPSCALE_VIDEO_TOOL);

    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    const tools = await env.listTools("this-computer", env.ownerConvId);
    const names = tools.map((t) => t.name);
    expect(names).toContain(UPSCALE_VIDEO_TOOL);
    expect(names).not.toContain(GENERATE_VIDEO_TOOL);

    const videoUpscaleTool = tools.find((t) => t.name === UPSCALE_VIDEO_TOOL) as { name: string; inputSchema: unknown };
    const serialized = JSON.stringify(videoUpscaleTool.inputSchema);
    expect(serialized).not.toContain('"exclusiveMinimum"');
    expect(serialized).not.toContain('"exclusiveMaximum"');
    expect(serialized).not.toContain('"anyOf"');
    expect(serialized).not.toContain('"oneOf"');
    expect(serialized).not.toContain('"const"');

    const init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions).toContain("upscale_video");
    expect(init.instructions).not.toContain("generate_video");

    // Read-only side chat refuses save_to.
    writeFileSync(join(env.workspaceDir, "clip.mp4"), MP4_BYTES);
    const roRes = await env.callTool(env.sideConvId, UPSCALE_VIDEO_TOOL, {
      video: "clip.mp4",
      save_to: "out/upscaled.mp4",
    });
    expect(roRes.isError).toBe(true);
    expect(roRes.content[0]!.text).toMatch(/read-only/i);

    // Workspace MP4 path runs asynchronously and wakes conversation.
    const upRes = await env.callTool(env.ownerConvId, UPSCALE_VIDEO_TOOL, {
      video: "clip.mp4",
      scale: 2,
      save_to: "out/upscaled.mp4",
    });
    expect(upRes.isError).toBeUndefined();
    expect(upRes.content[0]!.text).toContain("Video upscale started");
    const mediaId = parseMediaId(upRes.content[0]!.text);
    const done = await env.mediaGen.awaitGeneration(mediaId, 10_000);
    expect(done.generation.state).toBe("ready");
    expect(done.generation.savedPaths).toEqual(["out/upscaled.mp4"]);
    expect(seenVideoUpscaleForm).toMatchObject({ model: "flashvsr-plus", scale: "2" });
    expect(seenVideoUpscaleForm!.prompt).toBeUndefined();
    expect(env.finishedGenerations.map((g) => `${g.id}:${g.state}:${g.mode}`)).toContain(`${mediaId}:ready:upscale_video`);

    // Also works with an existing video mediaId.
    const chainedRes = await env.callTool(env.ownerConvId, UPSCALE_VIDEO_TOOL, {
      video: mediaId,
      scale: 4,
      resume: false,
    });
    expect(chainedRes.isError).toBeUndefined();
    expect(chainedRes.content[0]!.text).toContain("without messaging you");
    const chainedId = parseMediaId(chainedRes.content[0]!.text);
    const chainedDone = await env.mediaGen.awaitGeneration(chainedId, 10_000);
    expect(chainedDone.generation.state).toBe("ready");
  });

  test("generate_3d registers only when discovered, is Gemini-safe, supports cutout + workspace save, and refuses read-only side chats", async () => {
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
    const seenPaths: string[] = [];
    const radiance = serve(async (req) => {
      const url = new URL(req.url);
      seenPaths.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "u2netp", capabilities: { image_mask: true } },
            {
              id: "hunyuan3d-2",
              capabilities: { shape_generation: true, shape_max_steps: 50, shape_resolutions: [128, 512], shape_formats: ["glb", "obj"] },
            },
          ],
        });
      }
      if (url.pathname === "/v1/images/mask") {
        return Response.json({ data: [{ b64_json: b64(PNG_BYTES) }] });
      }
      if (url.pathname === "/send") {
        return Response.json({ uid: "shape_mcp_1" });
      }
      if (url.pathname === "/status/shape_mcp_1") {
        return Response.json({ status: "completed", type: "glb", model_base64: b64(glbBytes) });
      }
      return new Response("not found", { status: 404 });
    });

    const env = setupMcpEnv({ pollIntervalMs: 15 });
    const unconfiguredTools = await env.listTools("this-computer", env.ownerConvId);
    expect(unconfiguredTools.map((t) => t.name)).not.toContain(GENERATE_3D_TOOL);
    const unconfiguredInit = await env.initialize("this-computer", env.ownerConvId);
    expect(unconfiguredInit.instructions).not.toContain("generate_3d");

    env.mediaGen.saveSettings({
      ...defaultMediaGenSettings,
      server: { provider: "openai", url: `http://127.0.0.1:${radiance.port}`, apiKey: "" },
    });
    await env.mediaGen.discoverModels();

    const tools = await env.listTools("this-computer", env.ownerConvId);
    const names = tools.map((t) => t.name);
    expect(names).toContain(GENERATE_3D_TOOL);

    const shapeTool = tools.find((t) => t.name === GENERATE_3D_TOOL) as { name: string; inputSchema: unknown };
    const serialized = JSON.stringify(shapeTool.inputSchema);
    expect(serialized).not.toContain('"exclusiveMinimum"');
    expect(serialized).not.toContain('"anyOf"');

    const init = await env.initialize("this-computer", env.ownerConvId);
    expect(init.instructions).toContain("generate_3d");

    writeFileSync(join(env.workspaceDir, "vase.png"), PNG_BYTES);
    const roRes = await env.callTool(env.sideConvId, GENERATE_3D_TOOL, {
      image: "vase.png",
      save_to: "out/vase.glb",
    });
    expect(roRes.isError).toBe(true);
    expect(roRes.content[0]!.text).toMatch(/read-only/i);

    const res = await env.callTool(env.ownerConvId, GENERATE_3D_TOOL, {
      image: "vase.png",
      format: "glb",
      remove_background: true,
      octree_resolution: 256,
      save_to: "out/vase.glb",
    });
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain("3D shape generation started");
    const mediaId = parseMediaId(res.content[0]!.text);
    const done = await env.mediaGen.awaitGeneration(mediaId, 10_000);
    expect(done.generation.state).toBe("ready");
    expect(done.generation.savedPaths).toEqual(["out/vase.glb"]);
    expect(seenPaths).toContain("POST /v1/images/mask");
    expect(seenPaths).toContain("POST /send");
    expect(seenPaths).toContain("GET /status/shape_mcp_1");
  });
});
