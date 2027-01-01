import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { LAZY_CANVAS_ITEM_BYTES } from "../host/low-data.ts";
import { Store } from "../host/store.ts";
import { compactConfigOptions } from "../shared/config-options.ts";
import { COMPACT_SNAPSHOT_HEADER, isCanvasBodyOnHost, OPEN_CONVERSATION_HEADER } from "../shared/low-data.ts";
import type { AskItem, PluginCanvasItem, ShowItem } from "../shared/model.ts";
import { TOKEN_COOKIE, type ServerMessage } from "../shared/protocol.ts";
import { removeOnceFree } from "./remove-once-free.ts";
import { startUnitTestHost, type RunningUnitTestHost } from "./unit-test-host.ts";

const STEP_MS = 20_000;
const root = mkdtempSync(join(tmpdir(), "mirador-low-data-ws-"));
const dataDir = join(root, "data");
const avatarDataUrl = "data:image/png;base64,iVBORw0KGgo=";

const fullConfigOptions: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default", description: "Claude Sonnet 4.5" },
      { value: "sonnet", name: "Claude Sonnet 4.5" },
      { value: "opus", name: "Claude Opus 4.6" },
    ],
  },
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
  { id: "fast", name: "Fast", type: "boolean", currentValue: false },
];

const oldHeavyShow: ShowItem = {
  id: "show-old",
  conversationId: "c1",
  kind: "show",
  title: "Old heavy page",
  status: "shown",
  createdAt: 100,
  updatedAt: 100,
  html: `<section>${"a".repeat(LAZY_CANVAS_ITEM_BYTES + 200)}</section>`,
};

const beforeShow: ShowItem = {
  id: "show-before",
  conversationId: "c1",
  kind: "show",
  title: "Referenced page",
  status: "shown",
  createdAt: 150,
  updatedAt: 150,
  html: `<section>${"b".repeat(LAZY_CANVAS_ITEM_BYTES + 200)}</section>`,
};

const oldHeavyPlugin: PluginCanvasItem = {
  id: "plugin-old",
  conversationId: "c1",
  kind: "plugin",
  plugin: "review",
  type: "review",
  icon: "eye",
  placement: "tab",
  count: "2",
  outcome: "changes",
  title: "Heavy review",
  status: "shown",
  createdAt: 120,
  updatedAt: 125,
  data: { notes: "c".repeat(LAZY_CANVAS_ITEM_BYTES + 200) },
};

const waitingAsk: AskItem = {
  id: "ask-waiting",
  conversationId: "c1",
  kind: "ask",
  title: "Pick approach",
  question: "Which approach?",
  options: [{ label: "One" }, { label: "Two" }],
  shownBefore: ["show-before"],
  status: "waiting",
  createdAt: 200,
  updatedAt: 200,
};

let host: RunningUnitTestHost | undefined;
let token = "";

type SocketClient = {
  received: ServerMessage[];
  send: (msg: unknown) => void;
  waitFor: <T extends ServerMessage["type"]>(
    type: T,
    after?: number,
    matches?: (message: Extract<ServerMessage, { type: T }>) => boolean,
  ) => Promise<Extract<ServerMessage, { type: T }>>;
  close: () => void;
};

async function openSocket(extraHeaders: Record<string, string> = {}): Promise<SocketClient> {
  const origin = `http://127.0.0.1:${host!.port}`;
  const socket = new WebSocket(`ws://127.0.0.1:${host!.port}/ws`, {
    headers: { Cookie: `${TOKEN_COOKIE}=${token}`, Origin: origin, ...extraHeaders },
  } as unknown as string[]);
  const received: ServerMessage[] = [];
  socket.addEventListener("message", (event) => received.push(JSON.parse(String(event.data)) as ServerMessage));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("WebSocket failed to open")));
  });
  return {
    received,
    send: (msg) => socket.send(JSON.stringify(msg)),
    async waitFor(type, after = 0, matches = () => true) {
      const deadline = Date.now() + STEP_MS;
      while (Date.now() < deadline) {
        const found = received
          .slice(after)
          .find((message): message is Extract<ServerMessage, { type: typeof type }> => message.type === type && matches(message as Extract<ServerMessage, { type: typeof type }>));
        if (found) return found;
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for ${type}; saw: ${received.slice(after).map((m) => m.type).join(", ")}`);
    },
    close: () => socket.close(),
  };
}

beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true });
  const seed = new Store(join(dataDir, "state.sqlite"));
  seed.setAvatarSetting(avatarDataUrl);
  seed.setClaudeProgramSetting("no-such-claude-program");
  seed.insertWorkspace({ id: "w1", name: "project", path: root, defaultLaunch: { harness: "claude", profileId: null }, createdAt: 1 });
  for (const id of ["c1", "c2"]) {
    seed.insertConversation({
      id,
      workspaceId: "w1",
      harness: "claude",
      profileId: null,
      title: `Chat ${id}`,
      titleSetByUser: true,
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
      configOptions: id === "c1" ? fullConfigOptions : [],
      createdAt: 1,
      updatedAt: 1,
    });
  }
  seed.appendEvent("c1", { type: "user-message", text: "Hello" });
  seed.appendEvent("c1", { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi!" } } });
  seed.saveCanvasItem(oldHeavyShow);
  seed.saveCanvasItem(oldHeavyPlugin);
  seed.saveCanvasItem(beforeShow);
  seed.saveCanvasItem(waitingAsk);
  seed.close();

  host = await startUnitTestHost({ root, dataDir, env: { SHELL: "/bin/sh" } });
  token = readFileSync(join(dataDir, "browser-token"), "utf8").trim();
}, 90_000);

afterAll(async () => {
  await host?.stop();
  await removeOnceFree(root);
});

test("default clients keep full snapshot configOptions and avatar", async () => {
  const client = await openSocket();
  try {
    const snapshot = await client.waitFor("snapshot");
    expect(snapshot.compactSnapshot).toBeUndefined();
    expect(snapshot.earlySubscribed).toBeUndefined();
    expect(snapshot.avatar).toBe(avatarDataUrl);
    expect(snapshot.conversations.find((c) => c.id === "c1")?.configOptions).toEqual(fullConfigOptions);
  } finally {
    client.close();
  }
});

test("compact snapshot header shrinks configOptions, omits avatar and marks compactSnapshot", async () => {
  const client = await openSocket({ [COMPACT_SNAPSHOT_HEADER]: "1" });
  try {
    const snapshot = await client.waitFor("snapshot");
    expect(snapshot.compactSnapshot).toBe(true);
    expect(snapshot.earlySubscribed).toBeUndefined();
    expect(snapshot.avatar).toBeNull();
    expect(snapshot.conversations.find((c) => c.id === "c1")?.configOptions).toEqual(compactConfigOptions(fullConfigOptions));
  } finally {
    client.close();
  }
});

test("early open header sends conversation.upserted, waiting ask canvas.upserted, lazy history, then snapshot in order", async () => {
  const client = await openSocket({
    [COMPACT_SNAPSHOT_HEADER]: "1",
    [OPEN_CONVERSATION_HEADER]: JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 5, lazyCanvas: true } }),
  });
  try {
    const snapshot = await client.waitFor("snapshot");
    expect(snapshot.compactSnapshot).toBe(true);
    expect(snapshot.earlySubscribed).toBe("c1");
    expect(snapshot.avatar).toBeNull();

    const firstFour = client.received.slice(0, 4);
    expect(firstFour.map((m) => m.type)).toEqual(["conversation.upserted", "canvas.upserted", "conversation.history", "snapshot"]);

    const upserted = firstFour[0] as Extract<ServerMessage, { type: "conversation.upserted" }>;
    expect(upserted.conversation.id).toBe("c1");
    expect(upserted.conversation.configOptions).toEqual(compactConfigOptions(fullConfigOptions));

    const ask = firstFour[1] as Extract<ServerMessage, { type: "canvas.upserted" }>;
    expect(ask.item).toMatchObject({ id: "ask-waiting", kind: "ask", status: "waiting" });

    const history = firstFour[2] as Extract<ServerMessage, { type: "conversation.history" }>;
    expect(history.conversationId).toBe("c1");
    const byId = new Map(history.canvas.map((item) => [item.id, item]));
    expect(isCanvasBodyOnHost(byId.get("show-old")!)).toBe(true);
    expect((byId.get("show-old") as ShowItem).html).toBe("");
    expect(isCanvasBodyOnHost(byId.get("plugin-old")!)).toBe(true);
    expect((byId.get("plugin-old") as PluginCanvasItem).data).toBeNull();
    expect((byId.get("plugin-old") as PluginCanvasItem).count).toBe("2");
    expect(isCanvasBodyOnHost(byId.get("show-before")!)).toBe(false);
    expect(isCanvasBodyOnHost(byId.get("ask-waiting")!)).toBe(false);

    // On-demand canvas.item.get returns full items and null for mismatched conversationId.
    const afterShow = client.received.length;
    client.send({ type: "canvas.item.get", requestId: "req-show", conversationId: "c1", itemId: "show-old" });
    const gotShow = await client.waitFor("canvas.item.got", afterShow, (m) => m.requestId === "req-show");
    expect(gotShow.conversationId).toBe("c1");
    expect(gotShow.item).toEqual(oldHeavyShow);

    const afterPlugin = client.received.length;
    client.send({ type: "canvas.item.get", requestId: "req-plugin", conversationId: "c1", itemId: "plugin-old" });
    const gotPlugin = await client.waitFor("canvas.item.got", afterPlugin, (m) => m.requestId === "req-plugin");
    expect(gotPlugin.item).toEqual(oldHeavyPlugin);

    const afterMismatch = client.received.length;
    client.send({ type: "canvas.item.get", requestId: "req-mismatch", conversationId: "c2", itemId: "show-old" });
    const gotMismatch = await client.waitFor("canvas.item.got", afterMismatch, (m) => m.requestId === "req-mismatch");
    expect(gotMismatch.item).toBeNull();

    // On-demand conversation.config-options.get returns full uncompacted options.
    const afterConfig = client.received.length;
    client.send({ type: "conversation.config-options.get", requestId: "req-cfg", conversationId: "c1" });
    const gotConfig = await client.waitFor("conversation.config-options.got", afterConfig, (m) => m.requestId === "req-cfg");
    expect(gotConfig.conversationId).toBe("c1");
    expect(gotConfig.configOptions).toEqual(fullConfigOptions);
  } finally {
    client.close();
  }
});

test("malformed early open headers are ignored gracefully", async () => {
  for (const header of [
    "not-json",
    JSON.stringify({ conversationId: "", lowData: { latestTurns: 5 } }),
    JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 0 } }),
    JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 1.5 } }),
    JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 1e20 } }),
    JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 5, afterSeq: "nope" } }),
    JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 5, afterSeq: 1.5 } }),
    JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 5, afterSeq: -1 } }),
    JSON.stringify({ conversationId: "c1", lowData: { latestTurns: 5, lazyCanvas: "yes" } }),
  ]) {
    const client = await openSocket({ [OPEN_CONVERSATION_HEADER]: header });
    try {
      const snapshot = await client.waitFor("snapshot");
      expect(client.received[0]?.type).toBe("snapshot");
      expect(snapshot.earlySubscribed).toBeUndefined();
    } finally {
      client.close();
    }
  }
});
