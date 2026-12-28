import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanvasMcpEndpoints, type CanvasRequestFrom } from "../host/canvas/mcp.ts";
import { CanvasService } from "../host/canvas/service.ts";
import type { RoomTools } from "../host/canvas/room-tools.ts";
import { COMPUTER_CANVAS_TOOLS } from "../host/canvas/tool-names.ts";
import { ComputerControl, type ComputerAnswer } from "../host/computer/computer-control.ts";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { HarnessId } from "../shared/model.ts";
import { ALL_OF_CLAUDE_SETUP } from "../shared/room-agent-setup.ts";
import { DEFAULT_PERMISSION_PRESET } from "../shared/room-permissions.ts";
import { NO_SANDBOX } from "../shared/sandbox.ts";
import { FakeDesktop, listingOf, SCREENSHOT, windowOf } from "./fake-desktop.ts";

const scratch = mkdtempSync(join(tmpdir(), "computer-tools-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface ToolReply {
  isError?: boolean;
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
}

function agentWithComputer({ harness = "claude", ask = async () => "conversation" as const }: { harness?: HarnessId; ask?: () => Promise<ComputerAnswer> } = {}) {
  const store = new Store(":memory:");
  const hub = new Hub();
  store.saveProfile({ id: "p1", name: "p", harness, environment: "", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: true, askMode: "wait", color: null, pluginsOff: [], keepCacheWarm: false, createdAt: 1 });
  store.insertWorkspace({ id: "w1", name: "p", path: scratch, defaultLaunch: { harness, profileId: "p1" }, createdAt: 1 });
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
  const notifications = new SystemNotifications(store, hub);
  const conversations = new ConversationService(store, hub, loadConfig({ MIRADOR_DATA_DIR: join(scratch, crypto.randomUUID()) }), {} as never, {} as never, {} as never, notifications);
  const conversation = conversations.create("w1", { harness, profileId: "p1" });
  const inRoom = { ...store.findConversation(conversation.id)!, id: crypto.randomUUID(), roomId: "r1" };
  store.insertConversation(inRoom);

  const desktop = new FakeDesktop();
  desktop.apps = [listingOf("Notes", { pid: 10 })];
  desktop.windows = [windowOf(1, "Notes", "Shopping", { pid: 10 })];
  const allowed: string[] = [];
  const state = { on: true };
  const computer = new ComputerControl({
    driver: desktop,
    platform: "linux",
    isOn: () => state.on,
    permissions: { refusal: () => null, allowsWithoutAsking: () => false, ask, allowed: () => allowed, allow: (_conversationId, what) => void allowed.push(what) },
  });
  const canvas = new CanvasService(store, hub, conversations, notifications, ["http://127.0.0.1:4601"]);
  const endpoints = new CanvasMcpEndpoints({ canvas, conversations, assetsOrigin: "http://127.0.0.1:4601", store, rooms: {} as RoomTools, computer, antigravityAskWaitMs: 5 });

  const request = async <T>(method: string, params: object, { conversationId = conversation.id, from = "this-computer" as CanvasRequestFrom } = {}) => {
    const sent = new Request(`http://127.0.0.1/mcp/${conversationId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const response = await (from === "sandbox" ? endpoints.handleFromSandbox(conversationId, sent) : endpoints.handle(conversationId, sent));
    const body = await response.text();
    const line = body.split("\n").find((each) => each.startsWith("data:"));
    return JSON.parse(line ? line.slice("data:".length) : body).result as T;
  };
  const toolsOf = async (options?: Parameters<typeof request>[2]) =>
    (await request<{ tools: { name: string; annotations?: object; inputSchema: object; _meta?: Record<string, unknown> }[] }>("tools/list", {}, options)).tools.filter(({ name }) => name.startsWith("computer_"));
  const instructionsOf = async (options?: Parameters<typeof request>[2]) =>
    (await request<{ instructions: string }>("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }, options)).instructions;
  const use = (name: string, args: object = {}) => request<ToolReply>("tools/call", { name, arguments: args });
  return { conversation, inRoom, desktop, state, toolsOf, instructionsOf, use };
}

test("your own agents get the tools while computer control is on", async () => {
  const { toolsOf, state } = agentWithComputer();
  expect((await toolsOf()).map(({ name }) => name).sort()).toEqual([...COMPUTER_CANVAS_TOOLS].sort());
  state.on = false;
  expect(await toolsOf()).toEqual([]);
});

test("a room's agent and one in a sandbox get none of them", async () => {
  const { toolsOf, inRoom } = agentWithComputer();
  expect(await toolsOf({ conversationId: inRoom.id })).toEqual([]);
  expect(await toolsOf({ from: "sandbox" })).toEqual([]);
});

test("Claude Code loads the tools when it needs them, told by a line of the instructions when that is", async () => {
  const { toolsOf, instructionsOf, inRoom, state } = agentWithComputer();
  expect((await toolsOf()).filter(({ _meta }) => _meta?.["anthropic/alwaysLoad"])).toEqual([]);
  expect((await instructionsOf()).split("\n")).toContain("- computer_* tools: work in the user's desktop apps that have no command, API or tool of their own.");
  expect(await instructionsOf({ conversationId: inRoom.id })).not.toContain("computer_");
  expect(await instructionsOf({ from: "sandbox" })).not.toContain("computer_");
  state.on = false;
  expect(await instructionsOf()).not.toContain("computer_");
});

test("the tools say which only look and which act, to Codex too", async () => {
  const { toolsOf } = agentWithComputer({ harness: "codex" });
  const hints = Object.fromEntries((await toolsOf()).map(({ name, annotations }) => [name, annotations]));
  expect(hints).toMatchObject({
    computer_apps: { readOnlyHint: true },
    computer_look: { readOnlyHint: true },
    computer_open: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    computer_act: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  });
});

test("no schema has an exclusive minimum, which Gemini refuses", async () => {
  expect(JSON.stringify(await agentWithComputer().toolsOf())).not.toContain("exclusiveMinimum");
});

test("a look brings the window's text and its screenshot, and an action reaches the window", async () => {
  const { use, desktop } = agentWithComputer();
  const look = await use("computer_look", { window: 1 });
  expect(look.isError).toBeFalsy();
  expect(look.content.map(({ type }) => type)).toEqual(["text", "image"]);
  expect(look.content[1]).toMatchObject({ data: SCREENSHOT, mimeType: "image/png" });
  const acted = await use("computer_act", { window: 1, action: "click", element: "s00000001:1", scope: "desktop" });
  expect(acted.isError).toBeFalsy();
  expect(desktop.callsOf("click")).toEqual([{ element_token: "s00000001:1", session: expect.any(String) }]);
});

test("a refusal is told to the agent as the tool's error", async () => {
  const { use } = agentWithComputer({ ask: async () => "denied" });
  expect(await use("computer_open", { app: "Notes" })).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("The user said no") }] });
  expect(await use("computer_act", { window: 1, action: "click" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("click needs an element") }] });
});

test("an agent that waits a short time for a tool hears in time that the user hasn't answered", async () => {
  const { use } = agentWithComputer({ harness: "antigravity", ask: () => new Promise(() => {}) });
  expect(await use("computer_look", { window: 1 })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Call this again to go on waiting") }] });
});
