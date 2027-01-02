import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { Hub, socketData, type BrowserSocket } from "../host/hub.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import { Store } from "../host/store.ts";
import type { ServerMessage } from "../shared/protocol.ts";
import { until } from "./until.ts";

const scratch = mkdtempSync(join(tmpdir(), "mirador-delegated-turn-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * A host whose agent can't start, watched by one page showing nothing: c0 is the caller, c1 the conversation the board
 * plugin's tool started from it, c2 one the user started themselves, and c3 one a plugin that doesn't tell its caller
 * started from c0.
 */
function hostWithAgentThatFails({ callerStays = true } = {}) {
  const hostDir = mkdtempSync(join(scratch, "host-"));
  const workspacePath = join(hostDir, "project");
  mkdirSync(workspacePath);
  const store = new Store(":memory:");
  store.saveProfile({ id: "p1", name: "failing", harness: "claude", environment: "CLAUDE_CODE_EXECUTABLE=/usr/bin/false", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: false, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });
  store.insertWorkspace({ id: "w1", name: "project", path: workspacePath, defaultLaunch: { harness: "claude", profileId: "p1" }, createdAt: 1 });
  if (callerStays) store.insertConversation(conversation("c0"));
  store.insertConversation(conversation("c1"));
  store.insertConversation(conversation("c2"));
  store.insertConversation(conversation("c3"));
  store.recordStartedBy("c1", { conversationId: "c0", plugin: "board" });
  store.recordStartedBy("c3", { conversationId: "c0", plugin: "untold" });
  const hub = new Hub();
  const received: ServerMessage[] = [];
  hub.add({ data: socketData("page", { deviceId: null, personId: "owner", isOwner: true }), send: (payload: string) => received.push(JSON.parse(payload) as ServerMessage) } as unknown as BrowserSocket);
  const config = loadConfig({ MIRADOR_DATA_DIR: join(hostDir, "data") });
  const conversations = new ConversationService(store, hub, config, {} as never, {} as never, {} as never, new SystemNotifications(store, hub));
  conversations.hearRepliesWith(
    () => {},
    (plugin) => plugin === "board",
  );
  const needsTheUser = (conversationId: string) =>
    received.flatMap((message) => (message.type === "system-notification" && message.notification.conversationId === conversationId ? [message.notification.kind] : []));
  return { store, conversations, needsTheUser };
}

const conversation = (id: string) => ({
  id,
  workspaceId: "w1",
  harness: "claude" as const,
  profileId: "p1",
  title: id,
  titleSetByUser: false,
  acpSessionId: null,
  askMode: "wait" as const,
  bypassPermissions: false,
  status: "idle" as const,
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

describe("a turn that ended asks something of the user", () => {
  test("but nothing of one a plugin's tool started while its caller is here: the plugin tells that caller how its work ended", async () => {
    const { conversations, needsTheUser } = hostWithAgentThatFails();
    await conversations.send("c1", "Find the callers");
    expect(needsTheUser("c1")).toEqual([]);
    expect(conversations.get("c1").waitingFor).toBeNull();
    expect(conversations.get("c1").lastWords).toBeNull();
    void conversations.shutdown();
  });

  test("and of the turns after the one the plugin heard of, which it never hears", async () => {
    const { conversations, needsTheUser } = hostWithAgentThatFails();
    await conversations.send("c1", "Find the callers");
    expect(needsTheUser("c1")).toEqual([]);
    await conversations.send("c1", "And their tests?");
    expect(needsTheUser("c1")).toEqual(["error"]);
    expect(conversations.get("c1").waitingFor).toBe("error");
    void conversations.shutdown();
  });

  test("and of one whose caller was deleted, as of any conversation", async () => {
    const { conversations, needsTheUser } = hostWithAgentThatFails({ callerStays: false });
    await conversations.send("c1", "Find the callers");
    expect(needsTheUser("c1")).toEqual(["error"]);
    expect(conversations.get("c1").waitingFor).toBe("error");
    void conversations.shutdown();
  });

  test("and of one whose plugin won't tell its caller, uninstalled, with no replied or not saying so in its plugin.json, as of any conversation", async () => {
    const { conversations, needsTheUser } = hostWithAgentThatFails();
    await conversations.send("c3", "Find the callers");
    expect(needsTheUser("c3")).toEqual(["error"]);
    expect(conversations.get("c3").waitingFor).toBe("error");
    void conversations.shutdown();
  });

  test("and of one the user started themselves", async () => {
    const { conversations, needsTheUser } = hostWithAgentThatFails();
    await conversations.send("c2", "Find the callers");
    expect(needsTheUser("c2")).toEqual(["error"]);
    expect(conversations.get("c2").waitingFor).toBe("error");
    void conversations.shutdown();
  });
});

describe("a caller ending its turn while delegated tasks are running or reporting back", () => {
  type TurnEndDriver = {
    notifyTurnEnded(conversationId: string, outcome: { stopReason: string } | { error: string }): void;
    deliverOwedReply(conversationId: string, endedAs?: "finished" | "stopped" | "failed"): void;
    sendQueueAfterPromptsThatWaited(conversationId: string): void;
    settleHeldTurnEnd(conversationId: string): void;
    runtime(conversationId: string): {
      running: boolean;
      steerInFlight?: boolean;
      outsideTurn?: { shown: boolean; settled: Promise<void>; lastMessage: string; lastChunk: string; lastReplyMessageId: string | null };
      queuedMessages: unknown[];
      harness?: unknown;
      turn?: { ended: boolean; steered: unknown[] };
    };
  };

  function callerHost({
    withBoard = true,
    withSecondBoard = false,
    withUntold = false,
    dbPath = ":memory:",
    callerFold,
    callerOwnedByPlugin,
  }: {
    withBoard?: boolean;
    withSecondBoard?: boolean;
    withUntold?: boolean;
    dbPath?: string;
    callerFold?: { key: string; name: string };
    callerOwnedByPlugin?: string;
  } = {}) {
    const hostDir = mkdtempSync(join(scratch, "caller-"));
    const workspacePath = join(hostDir, "project");
    mkdirSync(workspacePath);
    const store = new Store(dbPath);
    store.saveProfile({ id: "p1", name: "failing", harness: "claude", environment: "CLAUDE_CODE_EXECUTABLE=/usr/bin/false", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: false, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });
    store.insertWorkspace({ id: "w1", name: "project", path: workspacePath, defaultLaunch: { harness: "claude", profileId: "p1" }, createdAt: 1 });
    store.insertConversation({
      ...conversation("c0"),
      ...(callerFold && { pluginFold: callerFold }),
      ...(callerOwnedByPlugin && { ownedByPlugin: callerOwnedByPlugin }),
    });
    if (withBoard) {
      store.insertConversation(conversation("c1"));
      store.recordStartedBy("c1", { conversationId: "c0", plugin: "board" });
    }
    if (withSecondBoard) {
      store.insertConversation(conversation("c2"));
      store.recordStartedBy("c2", { conversationId: "c0", plugin: "board" });
    }
    if (withUntold) {
      store.insertConversation(conversation("c3"));
      store.recordStartedBy("c3", { conversationId: "c0", plugin: "untold" });
    }
    const hub = new Hub();
    const received: ServerMessage[] = [];
    const page = { data: socketData("page", { deviceId: null, personId: "owner", isOwner: true }), send: (payload: string) => received.push(JSON.parse(payload) as ServerMessage) } as unknown as BrowserSocket;
    hub.add(page);
    const config = loadConfig({ MIRADOR_DATA_DIR: join(hostDir, "data") });
    const conversations = new ConversationService(
      store,
      hub,
      config,
      { unmute: () => {} } as never,
      { deleteConversation: () => {} } as never,
      { deleteConversation: () => {} } as never,
      new SystemNotifications(store, hub),
    );
    const driver = conversations as unknown as TurnEndDriver;
    const notificationsFor = (conversationId: string) =>
      received.flatMap((message) => (message.type === "system-notification" && message.notification.conversationId === conversationId ? [message.notification] : []));
    const needsTheUser = (conversationId: string) => notificationsFor(conversationId).map((notification) => notification.kind);
    return { store, hub, page, hostDir, config, conversations, driver, needsTheUser, notificationsFor };
  }

  function recordFinishedTurn(store: Store, conversationId: string, text = "Done") {
    store.appendEvent(conversationId, { type: "user-message", text: "go", imageIds: [] });
    store.appendEvent(conversationId, { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
    store.appendEvent(conversationId, { type: "turn-end", stopReason: "end_turn" });
  }

  function recordErrorTurn(store: Store, conversationId: string, message = "boom") {
    store.appendEvent(conversationId, { type: "user-message", text: "go", imageIds: [] });
    store.appendEvent(conversationId, { type: "error", message, endsTurn: true });
  }

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

  test("stays quiet on end_turn while a tellsCaller delegated conversation is unfinished", () => {
    const { conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    conversations.hearRepliesWith(
      () => {},
      (plugin) => plugin === "board",
    );
    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();
    expect(conversations.waiting()).toMatchObject({ count: 0, mostUrgent: null });
    void conversations.shutdown();
  });

  test("notifies finished on end_turn when only a non-tellsCaller delegated conversation is unfinished", () => {
    const { conversations, driver, needsTheUser } = callerHost({ withBoard: false, withUntold: true });
    conversations.hearRepliesWith(
      () => {},
      (plugin) => plugin === "board",
    );
    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    void conversations.shutdown();
  });

  test("still notifies error when a caller fails while a tellsCaller delegated conversation is unfinished", () => {
    const { conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    conversations.hearRepliesWith(
      () => {},
      (plugin) => plugin === "board",
    );
    driver.notifyTurnEnded("c0", { error: "boom" });
    expect(needsTheUser("c0")).toEqual(["error"]);
    expect(conversations.get("c0").waitingFor).toBe("error");
    void conversations.shutdown();
  });

  test("stays quiet while a reply is still being delivered, then records it and notifies once onPrompted runs even before hearReply resolves", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    let firePrompted!: () => void;
    let resolvePrompt!: () => void;
    const promptedGate = new Promise<void>((resolve) => (firePrompted = resolve));
    const replyGate = new Promise<void>((resolve) => (resolvePrompt = resolve));
    let hearReplyEntered!: () => void;
    const entered = new Promise<void>((resolve) => (hearReplyEntered = resolve));

    conversations.hearRepliesWith(
      async (_started, _startedBy, _reply, onPrompted) => {
        hearReplyEntered();
        await promptedGate;
        onPrompted?.();
        await replyGate;
      },
      (plugin) => plugin === "board",
    );

    driver.deliverOwedReply("c1", "finished");
    await entered;
    expect(store.findConversation("c1")?.startedBy?.reply).toBeNull();

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();

    firePrompted();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.findConversation("c1")?.startedBy?.reply).not.toBeNull();

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");

    resolvePrompt();
    await Promise.resolve();
    void conversations.shutdown();
  });

  test("settles a held finished turn end when the delegate's replied returns without prompting", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "Winner chosen");
    conversations.hearRepliesWith(
      async () => {
        // Simulates race-with-judge where raceOver already prompted the caller before the judge's replied runs.
      },
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    driver.deliverOwedReply("c1", "finished");
    await until(() => needsTheUser("c0").length > 0);
    await flush();

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    expect(conversations.waiting()).toMatchObject({ count: 1, mostUrgent: "done" });
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });

  test("settles a held finished turn end when an overlapping replied finishes after another context prompted the caller", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true, withSecondBoard: true });
    recordFinishedTurn(store, "c0", "Final answer");
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (resolveFirst = resolve));
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => (firstEntered = resolve));

    conversations.hearRepliesWith(
      async (started) => {
        if (started.id === "c1") {
          firstEntered();
          await firstGate;
        }
      },
      (plugin) => plugin === "board",
    );

    driver.deliverOwedReply("c1", "finished");
    await entered;
    driver.deliverOwedReply("c2", "finished");
    await flush();

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();

    resolveFirst();
    await until(() => needsTheUser("c0").length > 0);
    await flush();

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    void conversations.shutdown();
  });

  test("settles the caller's held turn end and notifies on the delegate when replied throws", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "All done");
    const originalError = console.error;
    console.error = () => {};
    try {
      conversations.hearRepliesWith(
        async () => {
          throw new Error("plugin boom");
        },
        (plugin) => plugin === "board",
      );

      driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
      expect(needsTheUser("c0")).toEqual([]);

      driver.deliverOwedReply("c1", "finished");
      await until(() => needsTheUser("c0").length > 0);
      await flush();

      expect(needsTheUser("c1")).toEqual(["finished"]);
      expect(needsTheUser("c0")).toEqual(["finished"]);
      expect(conversations.get("c0").waitingFor).toBe("finished");
    } finally {
      console.error = originalError;
    }
    void conversations.shutdown();
  });

  test("does not retroactively notify after markSeen while a turn end is held", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "All done");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    conversations.markSeen("c0");
    expect(store.listHeldTurnEnds()).toEqual([]);

    driver.deliverOwedReply("c1", "finished");
    await flush();

    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();
    void conversations.shutdown();
  });

  test("does not hold or retroactively notify a turn end that happened while the caller was watched", async () => {
    const { store, page, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "All done");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    page.data.presence = { conversationId: "c0", attentive: true, sideChatId: null, roomId: null, visible: true };
    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual([]);

    page.data.presence = { conversationId: "c0", attentive: false, sideChatId: null, roomId: null, visible: true };
    driver.deliverOwedReply("c1", "finished");
    await flush();

    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();
    void conversations.shutdown();
  });

  test("settles a held turn end persisted across a host restart", () => {
    const dbPath = join(mkdtempSync(join(scratch, "restart-")), "state.sqlite");
    const { store, config, conversations, driver, needsTheUser } = callerHost({ withBoard: true, dbPath });
    recordFinishedTurn(store, "c0", "Ready before restart");
    conversations.hearRepliesWith(
      () => {},
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual([]);
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);
    store.recordDelegatedReply("c1", { ended: "finished", opening: "Done" });
    void conversations.shutdown();
    store.close();

    const reopened = new Store(dbPath);
    const restartedReceived: ServerMessage[] = [];
    const restartedHub = new Hub();
    restartedHub.add({ data: socketData("page", { deviceId: null, personId: "owner", isOwner: true }), send: (payload: string) => restartedReceived.push(JSON.parse(payload) as ServerMessage) } as unknown as BrowserSocket);
    const restarted = new ConversationService(reopened, restartedHub, config, {} as never, {} as never, {} as never, new SystemNotifications(reopened, restartedHub));
    restarted.hearRepliesWith(
      () => {},
      (plugin) => plugin === "board",
    );
    restarted.resumeAfterRestart([]);

    const restartedNeeds = restartedReceived.flatMap((message) =>
      message.type === "system-notification" && message.notification.conversationId === "c0" ? [message.notification.kind] : [],
    );
    expect(restartedNeeds).toEqual(["finished"]);
    expect(restarted.get("c0").waitingFor).toBe("finished");
    expect(reopened.listHeldTurnEnds()).toEqual([]);
    void restarted.shutdown();
    reopened.close();
  });

  test("bringUpForPlugin holds a finished turn end while a tellsCaller delegate is unfinished, then notifies when it settles", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({
      withBoard: true,
      callerFold: { key: "tasks", name: "Tasks" },
      callerOwnedByPlugin: "board",
    });
    recordFinishedTurn(store, "c0", "Waiting on delegate");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    conversations.bringUpForPlugin("w1", "board", "c0");
    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    driver.deliverOwedReply("c1", "finished");
    await until(() => needsTheUser("c0").length > 0);
    await flush();

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    void conversations.shutdown();
  });

  test("bringUpForPlugin notifies error immediately even while a tellsCaller delegate is unfinished", () => {
    const { store, conversations, needsTheUser } = callerHost({
      withBoard: true,
      callerFold: { key: "tasks", name: "Tasks" },
      callerOwnedByPlugin: "board",
    });
    recordErrorTurn(store, "c0", "failed");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    conversations.bringUpForPlugin("w1", "board", "c0");
    expect(needsTheUser("c0")).toEqual(["error"]);
    expect(conversations.get("c0").waitingFor).toBe("error");
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });

  test("does not settle a held turn end prematurely while the caller is running or has queued messages", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true, withSecondBoard: true });
    recordFinishedTurn(store, "c0", "Done");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    const rt = driver.runtime("c0");
    rt.running = true;
    driver.deliverOwedReply("c1", "finished");
    await flush();
    expect(needsTheUser("c0")).toEqual([]);
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    rt.running = false;
    rt.queuedMessages.push({ id: "q1", text: "follow up", imageIds: [], at: 1 });
    driver.deliverOwedReply("c2", "finished");
    await flush();
    expect(needsTheUser("c0")).toEqual([]);
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);
    void conversations.shutdown();
  });

  test("defers settling a held turn end while outsideTurn is active, then settles once sendQueueAfterPromptsThatWaited runs", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "Finished during keep-alive");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    const rt = driver.runtime("c0");
    rt.outsideTurn = { shown: false, settled: Promise.resolve(), lastMessage: "", lastChunk: "", lastReplyMessageId: null };
    driver.deliverOwedReply("c1", "finished");
    await flush();

    expect(needsTheUser("c0")).toEqual([]);
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    rt.outsideTurn = undefined;
    driver.sendQueueAfterPromptsThatWaited("c0");
    await until(() => needsTheUser("c0").length > 0);
    await flush();

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });

  test("holds a finished turn end while steerInFlight, notifies errors immediately, and settles from the prior turn after a late steered message in a non-git folder", async () => {
    const { store, conversations, driver, needsTheUser, notificationsFor } = callerHost({ withBoard: false });
    recordFinishedTurn(store, "c0", "Original reply text");
    conversations.hearRepliesWith(
      () => {},
      (plugin) => plugin === "board",
    );

    const rt = driver.runtime("c0");
    rt.steerInFlight = true;
    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(needsTheUser("c0")).toEqual([]);
    expect(conversations.get("c0").waitingFor).toBeNull();
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    // Simulate a late steered user-message appended after turn-end in a non-git folder (no checkpoint).
    store.appendEvent("c0", { type: "user-message", text: "steered after turn end", imageIds: [] });
    rt.steerInFlight = false;
    driver.settleHeldTurnEnd("c0");

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(notificationsFor("c0")[0]?.body).toContain("Original reply text");
    expect(conversations.get("c0").waitingFor).toBe("finished");
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();

    const errorCase = callerHost({ withBoard: false });
    errorCase.conversations.hearRepliesWith(
      () => {},
      (plugin) => plugin === "board",
    );
    errorCase.driver.runtime("c0").steerInFlight = true;
    errorCase.driver.notifyTurnEnded("c0", { error: "boom" });
    expect(errorCase.needsTheUser("c0")).toEqual(["error"]);
    expect(errorCase.conversations.get("c0").waitingFor).toBe("error");
    expect(errorCase.store.listHeldTurnEnds()).toEqual([]);
    void errorCase.conversations.shutdown();
  });

  test("keeps holding after steerInFlight clears while a tellsCaller delegate is still unfinished", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "Waiting on steer and delegate");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    const rt = driver.runtime("c0");
    rt.steerInFlight = true;
    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    rt.steerInFlight = false;
    driver.settleHeldTurnEnd("c0");
    expect(needsTheUser("c0")).toEqual([]);
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    driver.deliverOwedReply("c1", "finished");
    await until(() => needsTheUser("c0").length > 0);
    await flush();

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });

  test("markUnread while a turn end is held does not swallow the finished notification when the delegate settles", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "Done after delegate");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    conversations.markUnread("c0");
    expect(conversations.get("c0").waitingFor).toBe("unread");

    driver.deliverOwedReply("c1", "finished");
    await until(() => needsTheUser("c0").length > 0);
    await flush();

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });

  test("deleting a running delegate settles the caller's held turn end", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "Delegate was deleted");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    conversations.delete("c1");
    await until(() => needsTheUser("c0").length > 0);
    await flush();

    expect(needsTheUser("c0")).toEqual(["finished"]);
    expect(conversations.get("c0").waitingFor).toBe("finished");
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });

  test("deleting the caller while a delegate reply is in flight cleans up without errors or stray notifications", async () => {
    const { store, conversations, driver, needsTheUser } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "Caller going away");
    let releaseReply!: () => void;
    const replyGate = new Promise<void>((resolve) => (releaseReply = resolve));
    let replyEntered!: () => void;
    const entered = new Promise<void>((resolve) => (replyEntered = resolve));

    conversations.hearRepliesWith(
      async () => {
        replyEntered();
        await replyGate;
      },
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    driver.deliverOwedReply("c1", "finished");
    await entered;

    conversations.delete("c0");
    expect(store.listHeldTurnEnds()).toEqual([]);

    releaseReply();
    await flush();

    expect(needsTheUser("c0")).toEqual([]);
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });

  test("starting a new turn through prompt() clears held_turn_end in SQLite even if the agent fails", async () => {
    const { store, conversations, driver } = callerHost({ withBoard: true });
    recordFinishedTurn(store, "c0", "Previous turn");
    conversations.hearRepliesWith(
      async () => {},
      (plugin) => plugin === "board",
    );

    driver.notifyTurnEnded("c0", { stopReason: "end_turn" });
    expect(store.listHeldTurnEnds()).toEqual(["c0"]);

    await conversations.send("c0", "next");
    expect(store.listHeldTurnEnds()).toEqual([]);
    void conversations.shutdown();
  });
});
