import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanvasMcpEndpoints } from "../host/canvas/mcp.ts";
import { CanvasService } from "../host/canvas/service.ts";
import type { RoomTools } from "../host/canvas/room-tools.ts";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import { Store } from "../host/store.ts";
import type { HarnessId } from "../shared/model.ts";

const scratch = mkdtempSync(join(tmpdir(), "conversation-title-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function hostWithAConversation(harness: HarnessId = "pi") {
  const store = new Store(":memory:");
  store.saveProfile({
    id: "profile",
    name: "p",
    harness,
    environment: "",
    prelaunch: "",
    model: null,
    mode: null,
    effort: null,
    bypassPermissions: false,
    askMode: "wait",
    color: null,
    pluginsOff: [],
    createdAt: 1,
  });
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness, profileId: "profile" }, createdAt: 1 });
  const config = loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) });
  const hub = new Hub();
  const notifications = new SystemNotifications(store, hub);
  const conversations = new ConversationService(store, hub, config, {} as never, {} as never, {} as never, notifications);
  const canvas = new CanvasService(store, hub, conversations, notifications, ["http://127.0.0.1:4601"]);
  const endpoints = new CanvasMcpEndpoints({ canvas, conversations, assetsOrigin: "http://127.0.0.1:4601", store, rooms: {} as RoomTools });
  return { conversations, conversation: conversations.create("w1"), endpoints };
}

test("the agent's title replaces the first line of the user's message, and is not the user's own name", () => {
  const { conversations, conversation } = hostWithAConversation();

  expect(conversations.retitleFromAgent(conversation.id, "  Parser and lexer  ")).toBe("Parser and lexer");

  expect(conversations.get(conversation.id)).toMatchObject({ title: "Parser and lexer", titleSetByUser: false });
});

test("only the first line of the agent's title becomes the name", () => {
  const { conversations, conversation } = hostWithAConversation();

  expect(conversations.retitleFromAgent(conversation.id, "Parser and lexer\nand the code generator")).toBe("Parser and lexer");
});

test("a name the user gave the conversation stands against the agent's title", () => {
  const { conversations, conversation } = hostWithAConversation();
  conversations.rename(conversation.id, "My parser work");

  expect(conversations.retitleFromAgent(conversation.id, "Something else")).toBeNull();

  expect(conversations.get(conversation.id).title).toBe("My parser work");
});

test("an agent gives the conversation a title of at least one character", () => {
  const { conversations, conversation } = hostWithAConversation();

  expect(() => conversations.retitleFromAgent(conversation.id, " \n\t ")).toThrow("A conversation needs a name.");
});

test("the title tool is loaded up front only for an agent that doesn't name its conversations itself", async () => {
  const loadedUpFrontFor = async (harness: HarnessId) => {
    const { conversation, endpoints } = hostWithAConversation(harness);
    const response = await endpoints.handle(
      conversation.id,
      new Request(`http://127.0.0.1/mcp/${conversation.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    const answer = (await response.text()).split("\n").find((line) => line.startsWith("data:"))!;
    const { tools } = JSON.parse(answer.slice("data:".length)).result as { tools: { name: string; _meta?: Record<string, unknown> }[] };
    return tools.find(({ name }) => name === "title_conversation")!._meta?.["anthropic/alwaysLoad"] === true;
  };
  expect(await loadedUpFrontFor("claude")).toBe(false);
  expect(await loadedUpFrontFor("pi")).toBe(true);
});
