import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { ConversationReply, StartedConversation } from "../shared/canvas-plugins.ts";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { Hub, socketData, type BrowserSocket } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { Profile, StartedBy } from "../shared/model.ts";
import type { ServerMessage } from "../shared/protocol.ts";
import { removeOnceFree } from "./remove-once-free.ts";
import { until } from "./until.ts";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "delegate-restart-recovery-")));
const openHosts: HostHandle[] = [];
afterAll(async () => {
  for (const host of [...openHosts]) {
    try {
      await host.close();
    } catch {}
  }
  await removeOnceFree(scratch);
});

const profileOf = (id = "p1"): Profile => ({
  id,
  name: "Helper",
  harness: "opencode",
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

interface RunningPrompt {
  sessionId: string;
  text: string;
  resolve: (response: acp.PromptResponse) => void;
  reject: (error: Error) => void;
}

interface HostHandle {
  store: Store;
  hub: Hub;
  received: ServerMessage[];
  conversations: ConversationService;
  internal: {
    agentProcesses: Map<string, unknown>;
    mcpServer: (conversationId: string) => { type: "http"; name: string; url: string; headers: [] };
    harnessFor: (conversation: { profileId: string | null }) => unknown;
    handleSessionUpdate: (notification: acp.SessionNotification) => void;
    deliverOwedReply: (conversationId: string, endedAs?: "finished" | "stopped" | "failed", cause?: unknown) => void;
    notifyTurnEnded: (conversationId: string, outcome: { stopReason: string } | { error: string }) => void;
    runtime: (conversationId: string) => {
      running: boolean;
      holdingQueue: boolean;
      waitsForItsWorktree?: boolean;
      firstMessageForWorktree?: { text: string };
      queuedMessages: { text: string }[];
    };
  };
  promptsBySession: Map<string, string[]>;
  activePrompts: Map<string, RunningPrompt>;
  setHoldNextPrompt: (hold: boolean) => void;
  setReplyForPrompt: (fn: (sessionId: string, text: string) => string) => void;
  notificationsFor: (conversationId: string) => ServerMessage[];
  promptedCount: () => number;
  close: () => Promise<void>;
}

function makeHost({
  dbPath,
  dataDir,
  project,
  initializeStore,
}: {
  dbPath: string;
  dataDir: string;
  project: string;
  initializeStore?: (store: Store) => void;
}): HostHandle {
  const store = new Store(dbPath);
  initializeStore?.(store);
  const hub = new Hub();
  const received: ServerMessage[] = [];
  hub.add({
    data: socketData("page", { deviceId: null, personId: "owner", isOwner: true }),
    send: (payload: string) => received.push(JSON.parse(payload) as ServerMessage),
  } as unknown as BrowserSocket);
  const conversations = new ConversationService(
    store,
    hub,
    loadConfig({ MIRADOR_DATA_DIR: dataDir }),
    { mute: () => {}, unmute: () => {} } as never,
    { deleteConversation: () => {} } as never,
    { deleteConversation: () => {} } as never,
    new SystemNotifications(store, hub),
  );
  const internal = conversations as unknown as HostHandle["internal"];
  internal.mcpServer = () => ({ type: "http", name: "canvas", url: "http://127.0.0.1:1/mcp", headers: [] });

  let sessionNumber = 0;
  let totalPrompts = 0;
  let holdNextPrompt = false;
  let replyForPrompt: (sessionId: string, text: string) => string = (_sid, text) => `Reply to: ${text}`;
  const promptsBySession = new Map<string, string[]>();
  const activePrompts = new Map<string, RunningPrompt>();

  const proc = {
    spec: { id: "opencode", label: "opencode", environment: {} },
    start: async () => ({ agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } }),
    newSession: async () => {
      sessionNumber += 1;
      return { sessionId: `s-${crypto.randomUUID().slice(0, 8)}-${sessionNumber}`, configOptions: [] };
    },
    resumeSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId, configOptions: [] }),
    loadSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId, configOptions: [] }),
    canSteer: () => false,
    stopAsyncTask: async () => false,
    prompt: (sessionId: string, content: acp.ContentBlock[]) => {
      const text = content.map((block) => (block.type === "text" ? block.text : "")).join("");
      totalPrompts += 1;
      promptsBySession.set(sessionId, [...(promptsBySession.get(sessionId) ?? []), text]);
      internal.handleSessionUpdate({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyForPrompt(sessionId, text) } },
      });
      if (!holdNextPrompt) return Promise.resolve({ stopReason: "end_turn" as const });
      return new Promise<acp.PromptResponse>((resolve, reject) => {
        activePrompts.set(sessionId, { sessionId, text, resolve, reject });
      });
    },
    cancel: async (sessionId: string) => {
      const running = activePrompts.get(sessionId);
      if (!running) return;
      activePrompts.delete(sessionId);
      running.resolve({ stopReason: "cancelled" });
    },
    closeSession: async () => {},
    stop: async () => {
      for (const [sessionId, running] of activePrompts) {
        activePrompts.delete(sessionId);
        running.reject(new Error("agent stopped"));
      }
    },
  };

  internal.agentProcesses.set("p1", proc);
  internal.harnessFor = () => proc;

  const handle: HostHandle = {
    store,
    hub,
    received,
    conversations,
    internal,
    promptsBySession,
    activePrompts,
    setHoldNextPrompt: (hold) => (holdNextPrompt = hold),
    setReplyForPrompt: (fn) => (replyForPrompt = fn),
    notificationsFor: (conversationId) =>
      received.filter((message) => message.type === "system-notification" && message.notification.conversationId === conversationId),
    promptedCount: () => totalPrompts,
    close: async () => {
      const index = openHosts.indexOf(handle);
      if (index !== -1) openHosts.splice(index, 1);
      await conversations.shutdown();
      store.close();
    },
  };
  openHosts.push(handle);
  return handle;
}

function makeEnv(prefix: string) {
  const dir = mkdtempSync(join(scratch, `${prefix}-`));
  const project = join(dir, "project");
  const dataDir = join(dir, "data");
  const dbPath = join(dir, "state.sqlite");
  mkdirSync(project, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const seed = (store: Store) => {
    store.saveProfile(profileOf("p1"));
    store.insertWorkspace({ id: "w1", name: "app", path: project, defaultLaunch: { harness: "opencode", profileId: "p1" }, createdAt: 1 });
  };
  return { dir, project, dataDir, dbPath, seed };
}

async function git(directory: string, args: string[]) {
  const child = Bun.spawn(["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  await child.exited;
}

async function initRepo(project: string) {
  await git(project, ["-c", "init.defaultBranch=main", "init", "-q"]);
  await git(project, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(project, "README.md"), "hello\n");
  await git(project, ["add", "-A"]);
  await git(project, ["commit", "-qm", "init"]);
}

const userMessagesIn = (store: Store, conversationId: string) =>
  store.listEvents(conversationId).flatMap(({ event }) => (event.type === "user-message" ? [event.text] : []));

describe("clean restart while a delegate is running", () => {
  test("resumes the delegate without an early reply and delivers its reply to an idle caller once finished", async () => {
    const env = makeEnv("running-idle");
    const host1 = makeHost({ ...env, initializeStore: env.seed });
    const replies1: ConversationReply[] = [];
    host1.conversations.hearRepliesWith((_s, _sb, reply) => void replies1.push(reply), () => true);

    const caller = host1.conversations.create("w1");
    host1.setHoldNextPrompt(true);
    const delegate = host1.conversations.startBeside(caller.id, "delegate", "Helper", "Investigate crash");
    await until(() => host1.activePrompts.size === 1);

    const stoppedTurns = await host1.conversations.prepareForRestart();
    expect(stoppedTurns).toEqual([delegate.id]);
    expect(replies1).toEqual([]);
    expect(host1.store.findConversation(delegate.id)?.startedBy?.reply).toBeNull();
    await host1.close();

    const host2 = makeHost({ ...env });
    const replies2: { started: StartedConversation; startedBy: StartedBy; reply: ConversationReply }[] = [];
    host2.conversations.hearRepliesWith(
      (started, startedBy, reply, onPrompted) => {
        replies2.push({ started, startedBy, reply });
        onPrompted?.();
      },
      () => true,
    );
    host2.setHoldNextPrompt(false);
    host2.setReplyForPrompt((_sid, text) => (text === "Continue where you left off." ? "Root cause found." : "Partial"));

    host2.conversations.resumeAfterRestart(stoppedTurns);
    await until(() => replies2.length === 1);
    await until(() => host2.store.findConversation(delegate.id)?.startedBy?.reply !== null);

    expect(replies2[0]).toMatchObject({
      started: { id: delegate.id },
      startedBy: { conversationId: caller.id, plugin: "delegate" },
      reply: { ended: "finished", text: "Root cause found." },
    });
    expect(host2.store.findConversation(delegate.id)?.startedBy?.reply).toEqual({
      ended: "finished",
      opening: "Root cause found.",
    });
    await host2.close();
  });

  test("delivers reply and settles caller whose held_turn_end was persisted across restart", async () => {
    const env = makeEnv("running-held");
    const host1 = makeHost({ ...env, initializeStore: env.seed });
    host1.conversations.hearRepliesWith(() => {}, () => true);

    const caller = host1.conversations.create("w1");
    host1.store.appendEvent(caller.id, { type: "user-message", text: "Delegate it", imageIds: [] });
    host1.store.appendEvent(caller.id, { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting." } } });
    host1.store.appendEvent(caller.id, { type: "turn-end", stopReason: "end_turn" });

    host1.setHoldNextPrompt(true);
    const delegate = host1.conversations.startBeside(caller.id, "delegate", "Helper", "Run audit");
    await until(() => host1.activePrompts.size === 1);

    host1.internal.notifyTurnEnded(caller.id, { stopReason: "end_turn" });
    expect(host1.store.listHeldTurnEnds()).toEqual([caller.id]);

    const stoppedTurns = await host1.conversations.prepareForRestart();
    expect(stoppedTurns).toEqual([delegate.id]);
    await host1.close();

    const host2 = makeHost({ ...env });
    const replies2: ConversationReply[] = [];
    host2.conversations.hearRepliesWith(
      (_started, _startedBy, reply, onPrompted) => {
        replies2.push(reply);
        onPrompted?.();
      },
      () => true,
    );
    host2.setHoldNextPrompt(false);
    host2.setReplyForPrompt(() => "Audit complete.");

    host2.conversations.resumeAfterRestart(stoppedTurns);
    expect(host2.store.listHeldTurnEnds()).toEqual([caller.id]);
    expect(host2.notificationsFor(caller.id)).toEqual([]);

    await until(() => replies2.length === 1);
    await until(() => host2.store.listHeldTurnEnds().length === 0);

    expect(replies2[0]).toMatchObject({ ended: "finished", text: "Audit complete." });
    expect(host2.notificationsFor(caller.id)).toHaveLength(1);
    await host2.close();
  });

  test("delivers reply cleanly into caller's queue when caller also stopped for restart and has holdingQueue", async () => {
    const env = makeEnv("running-caller-holding");
    const host1 = makeHost({ ...env, initializeStore: env.seed });
    host1.conversations.hearRepliesWith(() => {}, () => true);

    const caller = host1.conversations.create("w1");
    host1.setHoldNextPrompt(true);
    const callerTurn = host1.conversations.send(caller.id, "Coordinate work");
    const delegate = host1.conversations.startBeside(caller.id, "delegate", "Helper", "Check logs");
    await until(() => host1.activePrompts.size === 2);

    const stoppedTurns = await host1.conversations.prepareForRestart();
    await callerTurn.catch(() => {});
    expect(stoppedTurns).toContain(caller.id);
    expect(stoppedTurns).toContain(delegate.id);
    await host1.close();

    const host2 = makeHost({ ...env });
    const callerSessionHold = Promise.withResolvers<void>();
    const callerStarted = Promise.withResolvers<void>();
    const deliveredNotices: string[] = [];

    host2.conversations.hearRepliesWith(
      async (_started, startedBy, reply, onPrompted) => {
        const notice = `Delegate ended: ${reply.text}`;
        deliveredNotices.push(notice);
        await host2.conversations.send(startedBy.conversationId, notice, [], { fromPlugin: "Delegate" });
        onPrompted?.();
      },
      () => true,
    );

    const callerSession = host2.store.findConversation(caller.id)!.acpSessionId!;
    const delegateSession = host2.store.findConversation(delegate.id)!.acpSessionId!;
    const origProc = host2.internal.agentProcesses.get("p1") as { prompt: (sid: string, content: acp.ContentBlock[]) => Promise<acp.PromptResponse> };
    const origPrompt = origProc.prompt;
    let callerHeld = false;
    origProc.prompt = async (sessionId, content) => {
      if (sessionId === callerSession && !callerHeld) {
        callerHeld = true;
        callerStarted.resolve();
        await callerSessionHold.promise;
      }
      if (sessionId === delegateSession) {
        await callerStarted.promise;
        host2.internal.handleSessionUpdate({
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Logs look clean." } },
        });
        return { stopReason: "end_turn" };
      }
      return origPrompt(sessionId, content);
    };

    host2.conversations.resumeAfterRestart(stoppedTurns);
    await callerStarted.promise;
    await until(() => deliveredNotices.length === 1);
    callerSessionHold.resolve();

    await until(() => (host2.promptsBySession.get(callerSession) ?? []).some((t) => t.includes("Logs look clean.")));
    expect(deliveredNotices).toEqual(["Delegate ended: Logs look clean."]);
    expect(host2.store.findConversation(delegate.id)?.startedBy?.reply).toEqual({
      ended: "finished",
      opening: "Logs look clean.",
    });
    await host2.close();
  });
});

describe("clean restart while a worktree delegate is waiting for its worktree", () => {
  test("persists initial prompt ahead of queued user message, ignores shutdown open failure, and resumes without duplicate user-message", async () => {
    const env = makeEnv("worktree-wait");
    await initRepo(env.project);

    const host1 = makeHost({ ...env, initializeStore: env.seed });
    const setupGate = Promise.withResolvers<void>();
    const openEntered = Promise.withResolvers<void>();
    const proc1 = host1.internal.agentProcesses.get("p1") as { newSession: (args?: { cwd?: string }) => Promise<{ sessionId: string; configOptions: [] }> };
    const origNewSession = proc1.newSession;
    proc1.newSession = async (args) => {
      if (args?.cwd === env.project) return origNewSession();
      openEntered.resolve();
      await setupGate.promise;
      throw new Error("shutdown aborted worktree setup");
    };

    const replies1: ConversationReply[] = [];
    host1.conversations.hearRepliesWith((_s, _sb, reply) => void replies1.push(reply), () => true);

    const caller = host1.conversations.create("w1");
    const delegate = await host1.conversations.startInOwnWorktree(caller.id, "delegate", "Helper", "Implement feature X");
    await openEntered.promise;
    expect(host1.internal.runtime(delegate.id).waitsForItsWorktree).toBe(true);

    await host1.conversations.send(delegate.id, "Also add unit tests");
    expect(host1.internal.runtime(delegate.id).queuedMessages.map((m) => m.text)).toEqual(["Also add unit tests"]);

    const stoppedTurns = await host1.conversations.prepareForRestart();
    expect(stoppedTurns).toEqual([delegate.id]);
    expect(host1.internal.runtime(delegate.id).firstMessageForWorktree).toBeUndefined();
    expect(host1.store.findConversation(delegate.id)?.queuedMessages.map((m) => m.text)).toEqual([
      "Implement feature X",
      "Also add unit tests",
    ]);

    setupGate.reject(new Error("shutdown aborted worktree setup"));
    await Bun.sleep(20);
    expect(replies1).toEqual([]);
    expect(host1.store.findConversation(delegate.id)?.startedBy?.reply).toBeNull();
    await host1.close();

    const host2 = makeHost({ ...env });
    const replies2: ConversationReply[] = [];
    host2.conversations.hearRepliesWith(
      (_started, _startedBy, reply, onPrompted) => {
        replies2.push(reply);
        onPrompted?.();
      },
      () => true,
    );
    host2.setReplyForPrompt((_sid, text) => (text === "Implement feature X" ? "Feature X done." : "Tests added."));

    host2.conversations.resumeAfterRestart(stoppedTurns);
    await until(() => replies2.length === 1);
    await until(() => userMessagesIn(host2.store, delegate.id).length === 2);

    expect(userMessagesIn(host2.store, delegate.id)).toEqual(["Implement feature X", "Also add unit tests"]);
    expect(replies2[0]).toMatchObject({ ended: "finished", text: "Feature X done." });
    expect(host2.store.findConversation(delegate.id)?.startedBy?.reply).toEqual({
      ended: "finished",
      opening: "Feature X done.",
    });
    await host2.close();
  });

  test("persists startChoices (model and effort) across restart until the worktree session opens", async () => {
    const env = makeEnv("worktree-choices");
    await git(env.project, ["-c", "init.defaultBranch=main", "init", "-q"]);
    await git(env.project, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(env.project, "README.md"), "base\n");
    await git(env.project, ["add", "-A"]);
    await git(env.project, ["commit", "-qm", "base"]);

    const host1 = makeHost({ ...env, initializeStore: env.seed });
    const openEntered = Promise.withResolvers<void>();
    const setupGate = Promise.withResolvers<never>();
    const proc1 = host1.internal.agentProcesses.get("p1") as { newSession: (args?: { cwd?: string }) => Promise<{ sessionId: string; configOptions: acp.SessionConfigOption[] }> };
    const origNewSession = proc1.newSession;
    proc1.newSession = async (args) => {
      if (args?.cwd === env.project) return origNewSession();
      openEntered.resolve();
      await setupGate.promise;
      throw new Error("shutdown aborted");
    };

    const caller = host1.conversations.create("w1");
    const delegate = await host1.conversations.startInOwnWorktree(caller.id, "delegate", "Helper", "Review diff", undefined, { model: "sonnet", effort: "high" });
    await openEntered.promise;
    expect(host1.store.startChoicesOf(delegate.id)).toEqual({ model: "sonnet", effort: "high" });

    const stoppedTurns = await host1.conversations.prepareForRestart();
    setupGate.reject(new Error("shutdown aborted"));
    await host1.close();

    const host2 = makeHost({ ...env });
    const applied: { configId: string; value: string }[] = [];
    const options: acp.SessionConfigOption[] = [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "sonnet", name: "Sonnet" }] },
      { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
    ];
    const proc2 = host2.internal.agentProcesses.get("p1") as {
      newSession: () => Promise<{ sessionId: string; configOptions: acp.SessionConfigOption[] }>;
      setConfigOption: (sessionId: string, configId: string, value: string) => Promise<{ configOptions: acp.SessionConfigOption[] }>;
    };
    proc2.newSession = async () => ({ sessionId: "s-choices-1", configOptions: options });
    proc2.setConfigOption = async (_sessionId, configId, value) => {
      applied.push({ configId, value });
      return {
        configOptions: options.map((opt) => (opt.id === configId && opt.type === "select" ? { ...opt, currentValue: value } : opt)),
      };
    };

    const replied = Promise.withResolvers<ConversationReply>();
    host2.conversations.hearRepliesWith((_s, _sb, reply, onPrompted) => {
      onPrompted?.();
      replied.resolve(reply);
    }, () => true);

    host2.conversations.resumeAfterRestart(stoppedTurns);
    await replied.promise;

    expect(applied).toEqual([
      { configId: "model", value: "sonnet" },
      { configId: "effort", value: "high" },
    ]);
    expect(host2.store.startChoicesOf(delegate.id)).toBeNull();
    await host2.close();
  });

  test("stopStarted after prepareForRestart drops the persisted initial prompt so the next host never sends it", async () => {
    const env = makeEnv("worktree-stop-after-prepare");
    await git(env.project, ["-c", "init.defaultBranch=main", "init", "-q"]);
    await git(env.project, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(env.project, "README.md"), "base\n");
    await git(env.project, ["add", "-A"]);
    await git(env.project, ["commit", "-qm", "base"]);

    const host1 = makeHost({ ...env, initializeStore: env.seed });
    const openEntered = Promise.withResolvers<void>();
    const setupGate = Promise.withResolvers<never>();
    const proc1 = host1.internal.agentProcesses.get("p1") as { newSession: (args?: { cwd?: string }) => Promise<{ sessionId: string; configOptions: acp.SessionConfigOption[] }> };
    const origNewSession = proc1.newSession;
    proc1.newSession = async (args) => {
      if (args?.cwd === env.project) return origNewSession();
      openEntered.resolve();
      await setupGate.promise;
      throw new Error("shutdown aborted");
    };

    const caller = host1.conversations.create("w1");
    const delegate = await host1.conversations.startInOwnWorktree(caller.id, "delegate", "Helper", "Never run this");
    await openEntered.promise;

    const stoppedTurns = await host1.conversations.prepareForRestart();
    await host1.conversations.stopStarted(caller.id, "delegate", delegate.id);
    expect(host1.store.findConversation(delegate.id)?.queuedMessages).toEqual([]);
    setupGate.reject(new Error("shutdown aborted"));
    await host1.close();

    const host2 = makeHost({ ...env });
    host2.conversations.hearRepliesWith((_s, _sb, _r, onPrompted) => onPrompted?.(), () => true);
    host2.conversations.resumeAfterRestart(stoppedTurns);
    await Bun.sleep(25);

    expect(host2.promptedCount()).toBe(0);
    expect(userMessagesIn(host2.store, delegate.id)).toEqual([]);
    await host2.close();
  });

  test("async hearReply during resumeAfterRestart keeps persisted held_turn_end quiet until prompted", async () => {
    const env = makeEnv("async-held-restart");
    const host1 = makeHost({ ...env, initializeStore: env.seed });
    const caller = host1.conversations.create("w1");
    const delegate = host1.conversations.create("w1");
    host1.store.recordStartedBy(delegate.id, { conversationId: caller.id, plugin: "board" });
    host1.store.appendEvent(caller.id, { type: "user-message", text: "Start", imageIds: [] });
    host1.store.appendEvent(caller.id, { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on delegate." } } });
    host1.store.appendEvent(caller.id, { type: "turn-end", stopReason: "end_turn" });
    host1.store.appendEvent(delegate.id, { type: "user-message", text: "Check", imageIds: [] });
    host1.store.appendEvent(delegate.id, { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } });
    host1.store.appendEvent(delegate.id, { type: "turn-end", stopReason: "end_turn" });
    host1.store.setHeldTurnEnd(caller.id, true);
    await host1.close();

    const host2 = makeHost({ ...env });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    host2.conversations.hearRepliesWith(
      async (_started, startedBy, reply, onPrompted) => {
        entered.resolve();
        await release.promise;
        await host2.conversations.send(startedBy.conversationId, `Done: ${reply.text}`, [], { fromPlugin: "Board" });
        onPrompted?.();
      },
      () => true,
    );

    host2.conversations.resumeAfterRestart([]);
    await entered.promise;
    expect(host2.notificationsFor(caller.id)).toEqual([]);
    expect(host2.store.listHeldTurnEnds()).toEqual([caller.id]);
    expect(host2.store.findConversation(delegate.id)?.startedBy?.reply).toBeNull();

    release.resolve();
    await until(() => host2.store.findConversation(delegate.id)?.startedBy?.reply !== null);
    await until(() => host2.promptedCount() === 1);
    await until(() => host2.notificationsFor(caller.id).length === 1);
    expect(host2.notificationsFor(caller.id)[0]).toMatchObject({
      type: "system-notification",
      notification: { kind: "finished", body: "Finished: Reply to: Done: Done." },
    });
    expect(host2.store.listHeldTurnEnds()).toEqual([]);
    await host2.close();
  });
});

describe("droppable reply window", () => {
  function setupReplyHost(env: ReturnType<typeof makeEnv>) {
    const host = makeHost({ ...env, initializeStore: env.seed });
    const caller = host.conversations.create("w1");
    const delegate = host.conversations.create("w1");
    host.store.recordStartedBy(delegate.id, { conversationId: caller.id, plugin: "board" });
    host.store.appendEvent(delegate.id, { type: "user-message", text: "Do task", imageIds: [] });
    host.store.appendEvent(delegate.id, { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished report." } } });
    host.store.appendEvent(delegate.id, { type: "turn-end", stopReason: "end_turn" });
    return { host, caller, delegate };
  }

  test("keeps delegated_reply NULL until onPrompted and deduplicates concurrent deliverOwedReply calls", async () => {
    const env = makeEnv("window-dedup");
    const { host, delegate } = setupReplyHost(env);
    let calls = 0;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();

    host.conversations.hearRepliesWith(
      async (_started, _startedBy, _reply, onPrompted) => {
        calls += 1;
        entered.resolve();
        await gate.promise;
        onPrompted?.();
      },
      () => true,
    );

    host.internal.deliverOwedReply(delegate.id);
    host.internal.deliverOwedReply(delegate.id);
    await entered.promise;

    expect(calls).toBe(1);
    expect(host.store.findConversation(delegate.id)?.startedBy?.reply).toBeNull();

    gate.resolve();
    await until(() => host.store.findConversation(delegate.id)?.startedBy?.reply !== null);
    expect(host.store.findConversation(delegate.id)?.startedBy?.reply).toEqual({
      ended: "finished",
      opening: "Finished report.",
    });
    await host.close();
  });

  test("if hearReply throws while stopping, leaves delegated_reply NULL and sends no delegate notification so next host retries", async () => {
    const env = makeEnv("window-throw-stopping");
    const { host: host1, caller, delegate } = setupReplyHost(env);
    const entered = Promise.withResolvers<void>();
    const failNow = Promise.withResolvers<void>();
    const originalError = console.error;
    console.error = () => {};

    try {
      host1.conversations.hearRepliesWith(
        async () => {
          entered.resolve();
          await failNow.promise;
          throw new Error("shutdown rejected reply");
        },
        () => true,
      );

      host1.internal.deliverOwedReply(delegate.id);
      await entered.promise;
      const preparing = host1.conversations.prepareForRestart();
      failNow.reject(new Error("shutdown rejected reply"));
      await preparing;

      expect(host1.store.findConversation(delegate.id)?.startedBy?.reply).toBeNull();
      expect(host1.notificationsFor(delegate.id)).toEqual([]);
      await host1.close();

      const host2 = makeHost({ ...env });
      const retried: { callerId: string; reply: ConversationReply }[] = [];
      host2.conversations.hearRepliesWith(
        (_started, startedBy, reply, onPrompted) => {
          retried.push({ callerId: startedBy.conversationId, reply });
          onPrompted?.();
        },
        () => true,
      );
      host2.conversations.resumeAfterRestart([]);
      await until(() => retried.length === 1);
      await until(() => host2.store.findConversation(delegate.id)?.startedBy?.reply !== null);

      expect(retried).toEqual([{ callerId: caller.id, reply: { ended: "finished", text: "Finished report." } }]);
      await host2.close();
    } finally {
      console.error = originalError;
    }
  });

  test("prepareForRestart waits for in-flight hearReply, which queues notice on caller instead of starting a turn mid-shutdown", async () => {
    const env = makeEnv("window-wait-shutdown");
    const { host, caller, delegate } = setupReplyHost(env);
    const entered = Promise.withResolvers<void>();
    const allowFinish = Promise.withResolvers<void>();
    let prepareDone = false;

    host.conversations.hearRepliesWith(
      async (_started, startedBy, reply, onPrompted) => {
        entered.resolve();
        await allowFinish.promise;
        await host.conversations.send(startedBy.conversationId, `Reply: ${reply.text}`, [], { fromPlugin: "Board" });
        onPrompted?.();
      },
      () => true,
    );

    host.internal.deliverOwedReply(delegate.id);
    await entered.promise;

    const preparePromise = host.conversations.prepareForRestart().then((turns) => {
      prepareDone = true;
      return turns;
    });
    await Bun.sleep(25);
    expect(prepareDone).toBe(false);

    allowFinish.resolve();
    await preparePromise;

    expect(host.promptedCount()).toBe(0);
    expect(host.store.findConversation(caller.id)?.queuedMessages.map((m) => m.text)).toEqual(["Reply: Finished report."]);
    expect(host.store.findConversation(delegate.id)?.startedBy?.reply).toEqual({
      ended: "finished",
      opening: "Finished report.",
    });
    await host.close();
  });

  test("does not emit a delegate notification if hearReply throws after onPrompted already ran", async () => {
    const env = makeEnv("window-throw-after-prompt");
    const { host, delegate } = setupReplyHost(env);
    const done = Promise.withResolvers<void>();
    const originalError = console.error;
    console.error = () => {};
    try {
      host.conversations.hearRepliesWith(
        async (_started, _startedBy, _reply, onPrompted) => {
          onPrompted?.();
          queueMicrotask(() => done.resolve());
          throw new Error("post-prompt failure");
        },
        () => true,
      );

      host.internal.deliverOwedReply(delegate.id);
      await done.promise;
      await Bun.sleep(10);

      expect(host.store.findConversation(delegate.id)?.startedBy?.reply).not.toBeNull();
      expect(host.notificationsFor(delegate.id)).toEqual([]);
      await host.close();
    } finally {
      console.error = originalError;
    }
  });

  test("prepareForRestart does not wait for post-prompt hearReply work once onPrompted already ran", async () => {
    const env = makeEnv("window-post-prompt-restart");
    const { host, delegate } = setupReplyHost(env);
    const prompted = Promise.withResolvers<void>();
    const neverEnding = Promise.withResolvers<void>();

    host.conversations.hearRepliesWith(
      async (_started, _startedBy, _reply, onPrompted) => {
        onPrompted?.();
        prompted.resolve();
        await neverEnding.promise;
      },
      () => true,
    );

    host.internal.deliverOwedReply(delegate.id);
    await prompted.promise;

    const startedAt = Date.now();
    await host.conversations.prepareForRestart();
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    neverEnding.resolve();
    await host.close();
  });
});

describe("hard crash recovery", () => {
  test("running_turns orphan delivers ended: failed for the crashed delegate on resumeAfterRestart([])", async () => {
    const env = makeEnv("hard-crash");
    const crashedStore = new Store(env.dbPath);
    env.seed(crashedStore);
    const caller = {
      id: "caller-crash",
      workspaceId: "w1",
      harness: "opencode" as const,
      profileId: "p1",
      title: "Caller",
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
    };
    const delegate = { ...caller, id: "delegate-crash", title: "Delegate" };
    crashedStore.insertConversation(caller);
    crashedStore.insertConversation(delegate);
    crashedStore.recordStartedBy(delegate.id, { conversationId: caller.id, plugin: "delegate" });
    crashedStore.appendEvent(delegate.id, { type: "user-message", text: "Long task", imageIds: [] });
    crashedStore.appendEvent(delegate.id, { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Halfway..." } } });
    crashedStore.turnStarted(delegate.id);
    crashedStore.close();

    const host2 = makeHost({ ...env });
    const replies: { started: StartedConversation; reply: ConversationReply }[] = [];
    host2.conversations.hearRepliesWith(
      (started, _startedBy, reply, onPrompted) => {
        replies.push({ started, reply });
        onPrompted?.();
      },
      () => true,
    );

    host2.conversations.resumeAfterRestart([]);
    await until(() => replies.length === 1);
    await until(() => host2.store.findConversation(delegate.id)?.startedBy?.reply !== null);

    expect(replies[0]).toMatchObject({
      started: { id: delegate.id },
      reply: { ended: "failed", text: "Halfway..." },
    });
    expect(host2.store.findConversation(delegate.id)?.startedBy?.reply).toEqual({
      ended: "failed",
      opening: "Halfway...",
    });
    await host2.close();
  });
});
