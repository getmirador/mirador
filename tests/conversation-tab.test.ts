import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugins } from "../host/apps/plugins.ts";
import { Hub, type BrowserSocket } from "../host/hub.ts";
import type { ServerMessage } from "../shared/protocol.ts";
import { initialStateFor, reducer, type AppState } from "../web/state.ts";
import { canvasPluginHost, storeWithConversation } from "./canvas-plugin-host.ts";
import tally from "./fixtures/workspace-tab-plugins/tally/host.ts";
import { until } from "./until.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "conversation-tab-plugins");
const TALLY_FIXTURES = join(import.meta.dir, "fixtures", "workspace-tab-plugins");
const settled = () => new Promise((resolve) => setTimeout(resolve, 150));

function storeWithTwoConversations() {
  const store = storeWithConversation();
  const first = store.findConversation("c1")!;
  store.insertConversation({ ...first, id: "c2" });
  store.insertWorkspace({ id: "w2", name: "q", path: "/tmp/q", defaultLaunch: { harness: "claude", profileId: null }, createdAt: 2 });
  store.insertConversation({ ...first, id: "c3", workspaceId: "w2" });
  return store;
}

const notebookState = (conversationId: string | null, lines: string[]): ServerMessage => ({
  type: "plugin-tab.state",
  plugin: "notebook",
  workspaceId: "w1",
  ...(conversationId !== null && { conversationId }),
  seq: expect.any(Number),
  shown: true,
  state: { conversationId, lines },
  problem: null,
});

describe("a workspace tab with a state per conversation", () => {
  test("keeps what the user does in one conversation out of the workspace's others", async () => {
    const { plugins } = await canvasPluginHost(FIXTURES, storeWithTwoConversations());
    expect(await plugins.actInWorkspaceTab("notebook", "w1", "milk", "c1")).toEqual({ writtenIn: "c1" });
    expect(await Promise.all(plugins.workspaceTabStateMessages("w1", "c1"))).toEqual([notebookState("c1", ["milk"])]);
    expect(await Promise.all(plugins.workspaceTabStateMessages("w1", "c2"))).toEqual([notebookState("c2", [])]);
  });

  test("shows the workspace's own state to a client that names no conversation", async () => {
    const { plugins } = await canvasPluginHost(FIXTURES, storeWithTwoConversations());
    expect(await plugins.actInWorkspaceTab("notebook", "w1", "eggs")).toEqual({ writtenIn: null });
    expect(await Promise.all(plugins.workspaceTabStateMessages("w1"))).toEqual([notebookState(null, ["eggs"])]);
  });

  test("is asked again, once it changed, for each conversation a page shows it in and no other", async () => {
    const { plugins, toPluginTabs, conversationsShowingPluginTabs, pluginTabsReachedIn } = await canvasPluginHost(FIXTURES, storeWithTwoConversations());
    conversationsShowingPluginTabs.push("c1", null, "deleted since");
    await plugins.actInWorkspaceTab("notebook", "w1", "milk", "c1");
    await until(() => toPluginTabs.length >= 2);
    await settled();
    expect(toPluginTabs).toEqual([notebookState("c1", ["milk"]), notebookState(null, [])]);
    expect(pluginTabsReachedIn).toEqual(["c1", null]);
  });

  test("refuses a conversation of another workspace", async () => {
    const { plugins } = await canvasPluginHost(FIXTURES, storeWithTwoConversations());
    await expect(plugins.actInWorkspaceTab("notebook", "w1", "milk", "c3")).rejects.toThrow("Conversation c3 isn't one of this workspace's.");
  });

  test("leaves a tab without one as it was, whichever conversation the page shows", async () => {
    const seen: (string | null)[] = [];
    const host = { ...tally, workspaceTab: { ...tally.workspaceTab!, state: ({ conversationId }: { conversationId: string | null }) => void seen.push(conversationId) } };
    const { plugins } = await canvasPluginHost(TALLY_FIXTURES, storeWithTwoConversations(), { tally: host });
    const [message] = await Promise.all(plugins.workspaceTabStateMessages("w1", "c1"));
    expect(message).not.toHaveProperty("conversationId");
    expect(seen).toEqual([null]);
    expect(plugins.workspaceTabStateMessages("w1", "c1", { perConversationOnly: true })).toEqual([]);
  });

  test("needs plugin API 41", async () => {
    const folder = mkdtempSync(join(tmpdir(), "mirador-conversation-tab-"));
    cpSync(join(FIXTURES, "notebook"), join(folder, "notebook"), { recursive: true });
    const manifest = join(folder, "notebook", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), api: 40 }));
    const { canvases, problems } = await loadPlugins(folder);
    expect(canvases).toEqual([]);
    expect(problems).toEqual([expect.objectContaining({ messageAbout: { code: "tab-per-conversation-needs-newer-api", brought: 41, named: 40 } })]);
  });
});

describe("a plugin's activity", () => {
  test("names the workspace the conversation is in", async () => {
    const heard: string[] = [];
    const { plugins } = await canvasPluginHost(FIXTURES, storeWithTwoConversations(), {
      notebook: { items: {}, tools: {}, activity: ({ conversationId, workspaceId }) => void heard.push(`${conversationId} in ${workspaceId}`) },
    });
    plugins.activity("c1", { kind: "turn-started" });
    plugins.activity("c3", { kind: "turn-started" });
    await until(() => heard.length >= 2);
    await settled();
    expect(heard).toEqual(["c1 in w1", "c3 in w2"]);
  });
});

describe("the pages that show a workspace's plugin tabs", () => {
  const pageShowing = (hub: Hub, tabs: [string, string | null][]) => {
    const received: string[] = [];
    const data = { isOwner: true, role: "page", pluginTabSubscriptions: new Map(tabs), deviceId: null, readsDeflatedMessages: false, from: { fromAddress: "127.0.0.1", tailscaleUser: null } };
    hub.add({ data, send: (payload: string) => void received.push(JSON.parse(payload).state) } as unknown as BrowserSocket);
    return received;
  };
  const saying = (state: string): ServerMessage => ({ type: "plugin-tab.state", plugin: "notebook", workspaceId: "w1", seq: 1, shown: true, state, problem: null });

  test("get what is said to all of them, or only what is said to those in one conversation", () => {
    const hub = new Hub();
    const inFirst = pageShowing(hub, [["w1", "c1"]]);
    const inSecond = pageShowing(hub, [["w1", "c2"]]);
    const phone = pageShowing(hub, [["w1", null]]);
    const elsewhere = pageShowing(hub, [["w2", "c3"]]);
    expect(hub.conversationsShowingPluginTabs("w1")).toEqual(["c1", "c2", null]);
    hub.publishToPluginTabs("w1", saying("everyone"));
    hub.publishToPluginTabs("w1", saying("first"), "c1");
    hub.publishToPluginTabs("w1", saying("phone"), null);
    expect({ inFirst, inSecond, phone, elsewhere }).toEqual({ inFirst: ["everyone", "first"], inSecond: ["everyone"], phone: ["everyone", "phone"], elsewhere: [] });
  });
});

describe("the page's tab states", () => {
  const arriving = (conversationId: string | undefined, seq: number, state: string): ServerMessage => ({ type: "plugin-tab.state", plugin: "notebook", workspaceId: "w1", ...(conversationId && { conversationId }), seq, shown: true, state, problem: null });
  const receive = (state: AppState, message: ServerMessage) => reducer(state, { type: "server", message });
  const opening = (state: AppState, conversationId: string) => reducer(state, { type: "select", conversationId });

  test("stay apart by conversation, each keeping the newest asked for", () => {
    const opened = opening(opening(initialStateFor(null), "c1"), "c2");
    const page = [arriving(undefined, 1, "workspace"), arriving("c1", 3, "first"), arriving("c2", 4, "second"), arriving("c1", 2, "late")].reduce(receive, opened);
    expect(page.pluginTabs.w1?.notebook?.state).toBe("workspace");
    expect(page.conversationPluginTabs.c1?.notebook?.state).toBe("first");
    expect(page.conversationPluginTabs.c2?.notebook?.state).toBe("second");
  });

  test("go with the conversations whose canvas is no longer kept", () => {
    const opened = receive(opening(initialStateFor(null), "c1"), arriving("c1", 1, "first"));
    const movedOn = ["c2", "c3", "c4", "c5", "c6"].reduce(opening, opened);
    expect(Object.keys(receive(movedOn, arriving("c6", 2, "sixth")).conversationPluginTabs)).toEqual(["c6"]);
  });
});
