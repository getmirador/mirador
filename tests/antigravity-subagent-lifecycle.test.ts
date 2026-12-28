import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { loadConfig } from "../host/config.ts";
import { ConversationService, agentProcessKey } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { NO_SANDBOXES } from "../host/sandbox/sandboxes.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { ConversationEvent } from "../shared/model.ts";
import { assignmentLine } from "../shared/profile-environment.ts";
import { ANTIGRAVITY_SUBAGENT_META_KEY, buildTimeline, subagentState, subagentsIn } from "../shared/timeline.ts";

const scratch = mkdtempSync(join(tmpdir(), "mirador-agy-lifecycle-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const envLine = (key: string, value: string) => {
  const line = assignmentLine(key, value);
  if (line === null) throw new Error(`Could not format env assignment for ${key}`);
  return line;
};

interface Internals {
  runtime(conversationId: string): {
    harness?: object;
    sessionId?: Promise<string>;
    subagentTasksAtWork: Set<string>;
    running: boolean;
    antigravitySubagentPollTimer?: ReturnType<typeof setInterval>;
    antigravitySubagentTracker?: object;
    antigravitySubagents?: object;
  };
  agentProcesses: Map<string, object>;
  sandboxStarts: WeakMap<object, object>;
  sessionSetupOf(conversation: object): string | null;
  sessions: { bind(conversationId: string, sessionId: string): void };
  handleSessionUpdate(notification: acp.SessionNotification, fromHarness?: object): void;
  handleHarnessExit(harness: object): void;
  releaseSession(conversationId: string, runtime: object, sessionId: string | null): Promise<void>;
  insertConversation(
    workspaceId: string,
    launch: object,
    title: string,
    titleSetByUser: boolean,
    worktree?: object,
    sideChat?: object,
    worksFor?: { inSandbox?: true },
  ): { id: string };
}

interface Fixture {
  store: Store;
  conversations: ConversationService;
  internals: Internals;
  conversationId: string;
  parentSessionId: string;
  appDataDir: string;
  db: Database;
  fakeHome: string;
  emptyPath: string;
  events(): ConversationEvent[];
  subagentStatuses(): Extract<ConversationEvent, { type: "subagent-status" }>[];
  emit(update: acp.SessionUpdate): void;
  writeChildTranscript(childId: string, prompt: string, sender?: string): void;
  upsertSummary(row: { conversationId: string; parentConversationId?: string; status: string; stepCount: number; killed?: boolean }): void;
  resolvePrompt(stopReason?: acp.StopReason): void;
  prepareNextPrompt(): void;
  close(): Promise<void>;
}

function createSummariesDb(appDataDir: string): Database {
  mkdirSync(appDataDir, { recursive: true });
  const db = new Database(join(appDataDir, "conversation_summaries.db"));
  db.run("PRAGMA journal_mode = WAL");
  db.run(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    parent_conversation_id TEXT NOT NULL,
    spawner_conversation_id TEXT NOT NULL DEFAULT '',
    non_top_level INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    not_fully_idle INTEGER NOT NULL DEFAULT 0,
    has_waiting_steps INTEGER NOT NULL DEFAULT 0,
    killed INTEGER NOT NULL DEFAULT 0,
    step_count INTEGER NOT NULL DEFAULT 0
  )`);
  return db;
}

function hostOver(store: Store, dataDir: string) {
  const config = { ...loadConfig({ MIRADOR_DATA_DIR: dataDir }), antigravitySubagentPollMs: 25 };
  return new ConversationService(store, new Hub(), config, {} as never, {} as never, {} as never, new SystemNotifications(store, new Hub()));
}

function createFixture(options?: { inSandbox?: boolean }): Fixture {
  const caseDir = join(scratch, `case-${crypto.randomUUID()}`);
  const project = join(caseDir, "project");
  const dataDir = join(caseDir, "data");
  const fakeHome = join(caseDir, "home");
  const emptyPath = join(caseDir, "empty-bin");
  const appDataDir = join(fakeHome, ".gemini", "antigravity-cli");
  mkdirSync(project, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(emptyPath, { recursive: true });

  const db = createSummariesDb(appDataDir);
  const store = new Store(":memory:");
  store.saveProfile({
    id: "p1",
    name: "agy-test",
    harness: "antigravity",
    environment: [envLine("HOME", fakeHome), envLine("PATH", emptyPath), envLine("AGY_PATH", join(emptyPath, "missing-agy"))].join("\n"),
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
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "antigravity", profileId: "p1" }, createdAt: 1 });

  const conversations = hostOver(store, dataDir);
  const internals = conversations as unknown as Internals;
  const conversation = internals.insertConversation(
    "w1",
    { harness: "antigravity", profileId: "p1" },
    "Untitled",
    false,
    undefined,
    undefined,
    options?.inSandbox ? { inSandbox: true } : undefined,
  );
  const conversationId = conversation.id;
  const parentSessionId = `parent-${crypto.randomUUID()}`;

  let promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
  const agent = {
    closeSession: async () => {},
    cancel: async () => {},
    stop: async () => {},
    prompt: () => promptDeferred.promise,
  };
  internals.agentProcesses.set(
    agentProcessKey({ id: "p1", harness: "antigravity" }, { id: conversationId, harness: "antigravity", profileId: "p1" }, Boolean(options?.inSandbox)),
    agent,
  );
  if (options?.inSandbox) internals.sandboxStarts.set(agent, {});
  internals.sessions.bind(conversationId, parentSessionId);
  const runtime = internals.runtime(conversationId);
  runtime.harness = agent;
  runtime.sessionId = Promise.resolve(parentSessionId);
  store.updateConversation({ ...store.findConversation(conversationId)!, acpSessionId: parentSessionId });
  if (options?.inSandbox) {
    store.setSetupOfSession(conversationId, internals.sessionSetupOf(store.findConversation(conversationId)!));
  }

  const events = () => store.listEvents(conversationId).map(({ event }) => event);
  const subagentStatuses = () =>
    events().filter((event): event is Extract<ConversationEvent, { type: "subagent-status" }> => event.type === "subagent-status");
  const emit = (update: acp.SessionUpdate) => internals.handleSessionUpdate({ sessionId: parentSessionId, update }, agent);
  const writeChildTranscript = (childId: string, prompt: string, sender = parentSessionId) => {
    const folder = join(appDataDir, "brain", childId, ".system_generated", "logs");
    mkdirSync(folder, { recursive: true });
    const content = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T08:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${prompt}\n</SYSTEM_MESSAGE>`;
    writeFileSync(join(folder, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content })}\n`);
  };
  const upsertSummary = ({
    conversationId: childId,
    parentConversationId = parentSessionId,
    status,
    stepCount,
    killed = false,
  }: {
    conversationId: string;
    parentConversationId?: string;
    status: string;
    stepCount: number;
    killed?: boolean;
  }) => {
    db.run(
      `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, killed, step_count)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(conversation_id) DO UPDATE SET parent_conversation_id = excluded.parent_conversation_id, status = excluded.status, killed = excluded.killed, step_count = excluded.step_count`,
      [childId, parentConversationId, status, killed ? 1 : 0, stepCount],
    );
  };

  return {
    store,
    conversations,
    internals,
    conversationId,
    parentSessionId,
    appDataDir,
    db,
    fakeHome,
    emptyPath,
    events,
    subagentStatuses,
    emit,
    writeChildTranscript,
    upsertSummary,
    resolvePrompt: (stopReason: acp.StopReason = "end_turn") => promptDeferred.resolve({ stopReason }),
    prepareNextPrompt: () => {
      promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
    },
    close: async () => {
      await conversations.shutdown();
      db.close();
      store.close();
    },
  };
}

const invokeUpdate = (toolCallId: string, prompt: string): acp.SessionUpdate =>
  ({
    sessionUpdate: "tool_call",
    toolCallId,
    name: "invoke_subagent",
    title: "Run invoke_subagent",
    kind: "other",
    status: "in_progress",
    rawInput: { Role: "Worker", TypeName: "research", Prompt: prompt },
  }) as acp.SessionUpdate;

const sendMessageCompleted = (toolCallId: string, recipient: string): acp.SessionUpdate =>
  ({
    sessionUpdate: "tool_call_update",
    toolCallId,
    name: "send_message",
    title: "Run send_message",
    kind: "other",
    status: "completed",
    rawInput: { Recipient: recipient, Message: "Continue" },
  }) as acp.SessionUpdate;

const manageSubagentsCompleted = (toolCallId: string, rawInput: Record<string, unknown>): acp.SessionUpdate =>
  ({
    sessionUpdate: "tool_call_update",
    toolCallId,
    name: "manage_subagents",
    title: "Run manage_subagents",
    kind: "other",
    status: "completed",
    rawInput,
  }) as acp.SessionUpdate;

async function waitUntil(condition: () => boolean, label: string, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
    await Bun.sleep(10);
  }
}

describe("Antigravity subagent lifecycle in ConversationService", () => {
  test("persists subagent-status completed mid-turn before turn-end when DB moves RUNNING to IDLE", async () => {
    const fixture = createFixture();
    try {
      const childId = "0cdf8688-2808-4832-b8d6-60f43ab88484";
      fixture.writeChildTranscript(childId, "Inspect repository");

      const turn = fixture.conversations.send(fixture.conversationId, "Start");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "turn running");

      fixture.emit(invokeUpdate("call_mid", "Inspect repository"));
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);
      expect(fixture.subagentStatuses()).toEqual([]);

      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(() => fixture.subagentStatuses().length === 1, "mid-turn completed status");
      expect(fixture.subagentStatuses()).toEqual([{ type: "subagent-status", toolCallId: "call_mid", childSessionId: childId, status: "completed" }]);
      expect(fixture.events().some((event) => event.type === "turn-end")).toBe(false);

      fixture.resolvePrompt();
      await turn;
      const types = fixture.events().map((event) => event.type);
      expect(types.indexOf("subagent-status")).toBeLessThan(types.indexOf("turn-end"));
    } finally {
      await fixture.close();
    }
  });

  test("send_message wakeup avoids spurious completed on stale IDLE and emits a second completed after RUNNING to IDLE", async () => {
    const fixture = createFixture();
    try {
      const childId = "c59719b3-d2d5-4f44-a030-7d18632a07af";
      fixture.writeChildTranscript(childId, "Review diff");

      const firstTurn = fixture.conversations.send(fixture.conversationId, "First");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "first turn running");
      fixture.emit(invokeUpdate("call_wake", "Review diff"));
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(() => fixture.subagentStatuses().length === 1, "first completed status");
      fixture.resolvePrompt();
      await firstTurn;

      fixture.prepareNextPrompt();
      const secondTurn = fixture.conversations.send(fixture.conversationId, "Follow up");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "second turn running");
      fixture.emit(sendMessageCompleted("call_send", childId));

      // DB stays briefly IDLE at step_count = 4: no spurious second completed.
      await Bun.sleep(100);
      expect(fixture.subagentStatuses()).toHaveLength(1);

      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5 });
      await Bun.sleep(60);
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6 });
      await waitUntil(() => fixture.subagentStatuses().length === 2, "second completed status");

      expect(fixture.subagentStatuses()).toEqual([
        { type: "subagent-status", toolCallId: "call_wake", childSessionId: childId, status: "completed" },
        { type: "subagent-status", toolCallId: "call_wake", childSessionId: childId, status: "completed" },
      ]);

      fixture.resolvePrompt();
      await secondTurn;
    } finally {
      await fixture.close();
    }
  });

  test("emits running before turn-end when still active at prompt resolution, then completed once DB goes IDLE", async () => {
    const fixture = createFixture();
    try {
      const childId = "11111111-1111-4111-8111-111111111111";
      fixture.writeChildTranscript(childId, "Long background job");

      const turn = fixture.conversations.send(fixture.conversationId, "Go");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "turn running");
      fixture.emit(invokeUpdate("call_bg", "Long background job"));
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });

      fixture.resolvePrompt();
      await turn;

      const afterTurnEvents = fixture.events();
      const runningIndex = afterTurnEvents.findIndex((event) => event.type === "subagent-status" && event.status === "running");
      const turnEndIndex = afterTurnEvents.findIndex((event) => event.type === "turn-end");
      expect(runningIndex).toBeGreaterThanOrEqual(0);
      expect(turnEndIndex).toBeGreaterThan(runningIndex);
      expect(afterTurnEvents[runningIndex]).toEqual({
        type: "subagent-status",
        toolCallId: "call_bg",
        childSessionId: childId,
        status: "running",
      });

      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(() => fixture.subagentStatuses().length === 2, "post-turn completed status");
      expect(fixture.subagentStatuses().at(-1)).toEqual({
        type: "subagent-status",
        toolCallId: "call_bg",
        childSessionId: childId,
        status: "completed",
      });
      expect(fixture.internals.runtime(fixture.conversationId).subagentTasksAtWork.size).toBe(0);
      const latestEvents = fixture.events();
      expect(latestEvents.findLastIndex((event) => event.type === "subagent-status")).toBeGreaterThan(latestEvents.findIndex((event) => event.type === "turn-end"));
    } finally {
      await fixture.close();
    }
  });

  test("recovers cleanly on restart: appends agent-process-ended for running subagents and does not duplicate completed", async () => {
    const runningCaseDir = join(scratch, `restart-running-${crypto.randomUUID()}`);
    const runningProject = join(runningCaseDir, "project");
    mkdirSync(runningProject, { recursive: true });
    const runningStore = new Store(":memory:");
    let runningHost: ConversationService | undefined;
    try {
      runningStore.saveProfile({
        id: "p1",
        name: "agy-restart",
        harness: "antigravity",
        environment: envLine("AGY_PATH", join(runningCaseDir, "missing-agy")),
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
      runningStore.insertWorkspace({ id: "w1", name: "p", path: runningProject, defaultLaunch: { harness: "antigravity", profileId: "p1" }, createdAt: 1 });
      const initialHost = hostOver(runningStore, join(runningCaseDir, "data-1"));
      const conversation = (initialHost as unknown as Internals).insertConversation("w1", { harness: "antigravity", profileId: "p1" }, "Untitled", false);
      runningStore.appendEvent(conversation.id, { type: "user-message", text: "Start" });
      runningStore.appendEvent(conversation.id, { type: "acp", update: invokeUpdate("call_r", "Work forever") });
      runningStore.appendEvent(conversation.id, { type: "subagent-status", toolCallId: "call_r", childSessionId: "child-r", status: "running" });
      runningStore.appendEvent(conversation.id, { type: "turn-end", stopReason: "end_turn" });
      await initialHost.shutdown();

      runningHost = hostOver(runningStore, join(runningCaseDir, "data-2"));
      const recovered = runningStore.listEvents(conversation.id);
      expect(recovered.at(-1)?.event).toEqual({ type: "agent-process-ended" });
      expect(subagentsIn(buildTimeline(recovered)).map((block) => subagentState(block, false))).toEqual(["stopped"]);
    } finally {
      await runningHost?.shutdown();
      runningStore.close();
    }

    const doneCaseDir = join(scratch, `restart-done-${crypto.randomUUID()}`);
    const doneProject = join(doneCaseDir, "project");
    const doneHome = join(doneCaseDir, "home");
    const doneEmptyPath = join(doneCaseDir, "empty-bin");
    const doneAppData = join(doneHome, ".gemini", "antigravity-cli");
    mkdirSync(doneProject, { recursive: true });
    mkdirSync(doneEmptyPath, { recursive: true });
    const doneDb = createSummariesDb(doneAppData);
    const doneStore = new Store(":memory:");
    let reopenedHost: ConversationService | undefined;
    try {
      const parentSessionId = `parent-${crypto.randomUUID()}`;
      const childId = "22222222-2222-4222-8222-222222222222";
      const transcriptDir = join(doneAppData, "brain", childId, ".system_generated", "logs");
      mkdirSync(transcriptDir, { recursive: true });
      const content = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T08:00:00Z sender=${parentSessionId} priority=MESSAGE_PRIORITY_HIGH content=Finished job\n</SYSTEM_MESSAGE>`;
      writeFileSync(join(transcriptDir, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content })}\n`);
      doneDb.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, step_count) VALUES (?1, ?2, 'CASCADE_RUN_STATUS_IDLE', 4)`,
        [childId, parentSessionId],
      );

      doneStore.saveProfile({
        id: "p1",
        name: "agy-done",
        harness: "antigravity",
        environment: [envLine("HOME", doneHome), envLine("PATH", doneEmptyPath), envLine("AGY_PATH", join(doneEmptyPath, "missing-agy"))].join("\n"),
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
      doneStore.insertWorkspace({ id: "w1", name: "p", path: doneProject, defaultLaunch: { harness: "antigravity", profileId: "p1" }, createdAt: 1 });
      const initialHost = hostOver(doneStore, join(doneCaseDir, "data-1"));
      const conversation = (initialHost as unknown as Internals).insertConversation("w1", { harness: "antigravity", profileId: "p1" }, "Untitled", false);
      doneStore.updateConversation({ ...doneStore.findConversation(conversation.id)!, acpSessionId: parentSessionId });
      doneStore.appendEvent(conversation.id, { type: "user-message", text: "Start" });
      doneStore.appendEvent(conversation.id, { type: "acp", update: invokeUpdate("call_done", "Finished job") });
      doneStore.appendEvent(conversation.id, { type: "subagent-status", toolCallId: "call_done", childSessionId: childId, status: "completed" });
      doneStore.appendEvent(conversation.id, { type: "turn-end", stopReason: "end_turn" });
      await initialHost.shutdown();

      reopenedHost = hostOver(doneStore, join(doneCaseDir, "data-2"));
      const internals = reopenedHost as unknown as Internals;
      const promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
      const agent = { closeSession: async () => {}, cancel: async () => {}, stop: async () => {}, prompt: () => promptDeferred.promise };
      internals.agentProcesses.set(`p1/${conversation.id}`, agent);
      internals.sessions.bind(conversation.id, parentSessionId);
      const runtime = internals.runtime(conversation.id);
      runtime.harness = agent;
      runtime.sessionId = Promise.resolve(parentSessionId);

      const turn = reopenedHost.send(conversation.id, "Next");
      await waitUntil(() => runtime.running, "reopened turn running");
      internals.handleSessionUpdate(
        {
          sessionId: parentSessionId,
          update: { sessionUpdate: "tool_call", toolCallId: `${childId}:call_late`, name: "read_file", title: "Read", status: "completed" } as acp.SessionUpdate,
        },
        agent,
      );
      await Bun.sleep(100);
      promptDeferred.resolve({ stopReason: "end_turn" });
      await turn;

      const events = doneStore.listEvents(conversation.id).map(({ event }) => event);
      expect(events.filter((event) => event.type === "agent-process-ended")).toEqual([]);
      expect(events.filter((event) => event.type === "subagent-status")).toEqual([
        { type: "subagent-status", toolCallId: "call_done", childSessionId: childId, status: "completed" },
      ]);
    } finally {
      await reopenedHost?.shutdown();
      doneDb.close();
      doneStore.close();
    }
  });

  test("manage_subagents kill and kill_all persist killed for background subagents, stop polling, and avoid agent-process-ended on restart", async () => {
    const fixture = createFixture();
    let restartedHost: ConversationService | undefined;
    try {
      const childOne = "33333333-3333-4333-8333-333333333333";
      const childTwo = "44444444-4444-4444-8444-444444444444";
      fixture.writeChildTranscript(childOne, "Background one");
      fixture.writeChildTranscript(childTwo, "Background two");

      const turn = fixture.conversations.send(fixture.conversationId, "Launch two");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "turn running");
      fixture.emit(invokeUpdate("call_one", "Background one"));
      fixture.emit(invokeUpdate("call_two", "Background two"));
      fixture.upsertSummary({ conversationId: childOne, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      fixture.upsertSummary({ conversationId: childTwo, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      fixture.resolvePrompt();
      await turn;

      await waitUntil(() => fixture.subagentStatuses().filter((e) => e.status === "running").length === 2, "both running");
      const runtime = fixture.internals.runtime(fixture.conversationId);
      expect(runtime.subagentTasksAtWork.size).toBe(2);

      fixture.emit(manageSubagentsCompleted("call_kill_one", { Action: "kill", ConversationIds: [childOne] }));
      expect(runtime.subagentTasksAtWork.has("call_one")).toBe(false);
      expect(runtime.subagentTasksAtWork.has("call_two")).toBe(true);
      expect(fixture.subagentStatuses().at(-1)).toEqual({
        type: "subagent-status",
        toolCallId: "call_one",
        childSessionId: childOne,
        status: "killed",
      });

      fixture.emit(manageSubagentsCompleted("call_kill_all", { Action: "kill_all" }));
      expect(runtime.subagentTasksAtWork.size).toBe(0);
      expect(runtime.antigravitySubagentPollTimer).toBeUndefined();
      expect(fixture.subagentStatuses().at(-1)).toEqual({
        type: "subagent-status",
        toolCallId: "call_two",
        childSessionId: childTwo,
        status: "killed",
      });

      // Restarting over the killed subagents appends no spurious agent-process-ended.
      restartedHost = hostOver(fixture.store, join(scratch, `restart-after-kill-${crypto.randomUUID()}`));
      expect(fixture.events().filter((event) => event.type === "agent-process-ended")).toEqual([]);
    } finally {
      await restartedHost?.shutdown();
      await fixture.close();
    }
  });

  test("child-prefixed send_message is processed while child-prefixed manage_subagents is ignored", async () => {
    const fixture = createFixture();
    try {
      const childId = "55555555-5555-4555-8555-555555555555";
      const grandchildId = "66666666-6666-4666-8666-666666666666";
      const grandKillId = "77777777-7777-4777-8777-777777777777";
      fixture.writeChildTranscript(childId, "Parent subagent");
      fixture.writeChildTranscript(grandchildId, "Grandchild wakeup", childId);
      fixture.writeChildTranscript(grandKillId, "Grandchild stays alive", childId);

      const firstTurn = fixture.conversations.send(fixture.conversationId, "Nested");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "first turn running");
      fixture.emit(invokeUpdate("call_parent", "Parent subagent"));
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      fixture.emit(invokeUpdate(`${childId}:call_gc`, "Grandchild wakeup"));
      fixture.upsertSummary({ conversationId: grandchildId, parentConversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);
      fixture.upsertSummary({ conversationId: grandchildId, parentConversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(
        () => fixture.subagentStatuses().some((e) => e.toolCallId === `${childId}:call_gc` && e.status === "completed"),
        "grandchild first completed",
      );

      // Child-prefixed send_message wakes the grandchild and avoids spurious completed at stale stepCount 4.
      fixture.emit(sendMessageCompleted(`${childId}:call_send_gc`, grandchildId));
      await Bun.sleep(100);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === `${childId}:call_gc`)).toHaveLength(1);
      fixture.upsertSummary({ conversationId: grandchildId, parentConversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5 });
      await Bun.sleep(60);
      fixture.upsertSummary({ conversationId: grandchildId, parentConversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6 });
      await waitUntil(
        () => fixture.subagentStatuses().filter((e) => e.toolCallId === `${childId}:call_gc` && e.status === "completed").length === 2,
        "grandchild second completed",
      );

      // Child-prefixed manage_subagents kill and kill_all are ignored.
      fixture.emit(invokeUpdate(`${childId}:call_gc_kill`, "Grandchild stays alive"));
      fixture.upsertSummary({ conversationId: grandKillId, parentConversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);
      fixture.emit(manageSubagentsCompleted(`${childId}:call_manage_gc`, { Action: "kill", ConversationIds: [grandKillId] }));
      fixture.emit(manageSubagentsCompleted(`${childId}:call_manage_all`, { Action: "kill_all" }));
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === `${childId}:call_gc_kill`)).toEqual([]);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_parent")).toEqual([]);
      const timeline = buildTimeline(fixture.store.listEvents(fixture.conversationId));
      expect(subagentState(subagentsIn(timeline).find((b) => b.toolCallId === "call_parent")!, true)).toBe("running");
      expect(subagentState(subagentsIn(timeline).find((b) => b.toolCallId === `${childId}:call_gc_kill`)!, true)).toBe("running");

      fixture.resolvePrompt();
      await firstTurn;

      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === `${childId}:call_gc_kill`)).toEqual([
        {
          type: "subagent-status",
          toolCallId: `${childId}:call_gc_kill`,
          childSessionId: grandKillId,
          status: "running",
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("handleHarnessExit clears antigravitySubagentTracker so a stopped subagent is not resurrected as completed when DB turns IDLE", async () => {
    const fixture = createFixture();
    try {
      const childId = "88888888-8888-4888-8888-888888888888";
      fixture.writeChildTranscript(childId, "Crash test");

      const firstTurn = fixture.conversations.send(fixture.conversationId, "Go");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "first turn running");
      fixture.emit(invokeUpdate("call_crash", "Crash test"));
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      fixture.resolvePrompt();
      await firstTurn;

      await waitUntil(() => fixture.subagentStatuses().some((e) => e.toolCallId === "call_crash" && e.status === "running"), "crash subagent running");
      const runtime = fixture.internals.runtime(fixture.conversationId);
      const crashedAgent = runtime.harness!;
      fixture.internals.handleHarnessExit(crashedAgent);

      expect(runtime.antigravitySubagentTracker).toBeUndefined();
      expect(runtime.antigravitySubagents).toBeUndefined();
      expect(runtime.subagentTasksAtWork.size).toBe(0);
      expect(fixture.events().at(-1)).toEqual({ type: "agent-process-ended" });

      // Old DB row later flips IDLE while a new turn polls on a fresh process.
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      const promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
      const nextAgent = { closeSession: async () => {}, cancel: async () => {}, stop: async () => {}, prompt: () => promptDeferred.promise };
      fixture.internals.agentProcesses.set(`p1/${fixture.conversationId}`, nextAgent);
      fixture.internals.sessions.bind(fixture.conversationId, fixture.parentSessionId);
      runtime.harness = nextAgent;
      runtime.sessionId = Promise.resolve(fixture.parentSessionId);
      fixture.store.updateConversation({ ...fixture.store.findConversation(fixture.conversationId)!, acpSessionId: fixture.parentSessionId });

      const secondTurn = fixture.conversations.send(fixture.conversationId, "Next");
      await waitUntil(() => runtime.running, "second turn running");
      fixture.internals.handleSessionUpdate(
        {
          sessionId: fixture.parentSessionId,
          update: { sessionUpdate: "tool_call", toolCallId: `${childId}:call_late`, name: "read_file", title: "Read", status: "completed" } as acp.SessionUpdate,
        },
        nextAgent,
      );
      await Bun.sleep(100);
      promptDeferred.resolve({ stopReason: "end_turn" });
      await secondTurn;

      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_crash")).toEqual([
        { type: "subagent-status", toolCallId: "call_crash", childSessionId: childId, status: "running" },
      ]);
      expect(subagentsIn(buildTimeline(fixture.store.listEvents(fixture.conversationId))).map((block) => subagentState(block, false))).toEqual(["stopped"]);
    } finally {
      await fixture.close();
    }
  });

  test("seeding after an error turn-end prevents a spurious completed on the next turn", async () => {
    const fixture = createFixture();
    try {
      const childId = "99999999-9999-4999-8999-999999999999";
      fixture.writeChildTranscript(childId, "Error turn worker");
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });

      fixture.store.appendEvent(fixture.conversationId, { type: "user-message", text: "Fail" });
      fixture.store.appendEvent(fixture.conversationId, { type: "acp", update: invokeUpdate("call_err", "Error turn worker") });
      fixture.store.appendEvent(fixture.conversationId, { type: "error", message: "Turn exploded", endsTurn: true });

      const runtime = fixture.internals.runtime(fixture.conversationId);
      await fixture.internals.releaseSession(fixture.conversationId, runtime, fixture.parentSessionId);
      expect(runtime.antigravitySubagentTracker).toBeUndefined();

      const promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
      const nextAgent = { closeSession: async () => {}, cancel: async () => {}, stop: async () => {}, prompt: () => promptDeferred.promise };
      fixture.internals.agentProcesses.set(`p1/${fixture.conversationId}`, nextAgent);
      fixture.internals.sessions.bind(fixture.conversationId, fixture.parentSessionId);
      runtime.harness = nextAgent;
      runtime.sessionId = Promise.resolve(fixture.parentSessionId);
      fixture.store.updateConversation({ ...fixture.store.findConversation(fixture.conversationId)!, acpSessionId: fixture.parentSessionId });

      const turn = fixture.conversations.send(fixture.conversationId, "Retry");
      await waitUntil(() => runtime.running, "retry turn running");
      fixture.internals.handleSessionUpdate(
        {
          sessionId: fixture.parentSessionId,
          update: { sessionUpdate: "tool_call", toolCallId: `${childId}:call_after`, name: "read_file", title: "Read", status: "completed" } as acp.SessionUpdate,
        },
        nextAgent,
      );
      await Bun.sleep(100);
      promptDeferred.resolve({ stopReason: "end_turn" });
      await turn;

      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_err")).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test("reopened session with shared 200-char opening keeps old child paired with Turn 1 and tracks Turn 2 child separately", async () => {
    const fixture = createFixture();
    let reopenedHost: ConversationService | undefined;
    try {
      const opening = "P".repeat(210);
      const childA = "aaaaaaaa-1111-4111-8111-111111111111";
      const childB = "bbbbbbbb-2222-4222-8222-222222222222";
      fixture.writeChildTranscript(childA, `${opening} task A`);
      fixture.writeChildTranscript(childB, `${opening} task B`);

      const firstTurn = fixture.conversations.send(fixture.conversationId, "Turn 1");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "turn 1 running");
      fixture.emit(invokeUpdate("call_a", `${opening} task A`));
      fixture.upsertSummary({ conversationId: childA, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);
      fixture.upsertSummary({ conversationId: childA, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(() => fixture.subagentStatuses().some((e) => e.toolCallId === "call_a" && e.status === "completed"), "child A completed");
      fixture.resolvePrompt();
      await firstTurn;

      const runtime1 = fixture.internals.runtime(fixture.conversationId);
      await fixture.internals.releaseSession(fixture.conversationId, runtime1, fixture.parentSessionId);
      await fixture.conversations.shutdown();

      reopenedHost = hostOver(fixture.store, join(scratch, `reopen-prefix-${crypto.randomUUID()}`));
      const internals = reopenedHost as unknown as Internals;
      const promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
      const agent = { closeSession: async () => {}, cancel: async () => {}, stop: async () => {}, prompt: () => promptDeferred.promise };
      internals.agentProcesses.set(`p1/${fixture.conversationId}`, agent);
      internals.sessions.bind(fixture.conversationId, fixture.parentSessionId);
      const runtime2 = internals.runtime(fixture.conversationId);
      runtime2.harness = agent;
      runtime2.sessionId = Promise.resolve(fixture.parentSessionId);
      fixture.store.updateConversation({ ...fixture.store.findConversation(fixture.conversationId)!, acpSessionId: fixture.parentSessionId });

      const secondTurn = reopenedHost.send(fixture.conversationId, "Turn 2");
      await waitUntil(() => runtime2.running, "turn 2 running");
      internals.handleSessionUpdate({ sessionId: fixture.parentSessionId, update: invokeUpdate("call_b", `${opening} task B`) }, agent);
      fixture.upsertSummary({ conversationId: childB, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      internals.handleSessionUpdate(
        {
          sessionId: fixture.parentSessionId,
          update: { sessionUpdate: "tool_call", toolCallId: `${childB}:call_work`, name: "read_file", title: "Read B", status: "completed" } as acp.SessionUpdate,
        },
        agent,
      );
      await Bun.sleep(100);

      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_b")).toEqual([]);
      const midTimeline = buildTimeline(fixture.store.listEvents(fixture.conversationId));
      const cardB = subagentsIn(midTimeline).find((block) => block.toolCallId === "call_b")!;
      expect(subagentState(cardB, true)).toBe("running");
      expect(cardB.subagent.blocks.some((block) => block.kind === "tool" && block.title === "Read B")).toBe(true);

      fixture.upsertSummary({ conversationId: childB, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(() => fixture.subagentStatuses().some((e) => e.toolCallId === "call_b" && e.status === "completed"), "child B completed");
      expect(fixture.subagentStatuses()).toEqual([
        { type: "subagent-status", toolCallId: "call_a", childSessionId: childA, status: "completed" },
        { type: "subagent-status", toolCallId: "call_b", childSessionId: childB, status: "completed" },
      ]);

      promptDeferred.resolve({ stopReason: "end_turn" });
      await secondTurn;
    } finally {
      await reopenedHost?.shutdown();
      await fixture.close();
    }
  });

  test.each(["subagent-status", "meta"] as const)("reopened session with identical prompt restores Turn 1 pair from %s so old idle child does not steal Turn 2 call", async (source) => {
    const caseDir = join(scratch, `reopen-identical-${source}-${crypto.randomUUID()}`);
    const project = join(caseDir, "project");
    const fakeHome = join(caseDir, "home");
    const emptyPath = join(caseDir, "empty-bin");
    const appDataDir = join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(project, { recursive: true });
    mkdirSync(emptyPath, { recursive: true });
    const db = createSummariesDb(appDataDir);
    const store = new Store(":memory:");
    let host1: ConversationService | undefined;
    let host2: ConversationService | undefined;
    try {
      const parentSessionId = `parent-${crypto.randomUUID()}`;
      const childOld = "cccccccc-1111-4111-8111-111111111111";
      const childNew = "dddddddd-2222-4222-8222-222222222222";
      const writeTranscript = (childId: string) => {
        const folder = join(appDataDir, "brain", childId, ".system_generated", "logs");
        mkdirSync(folder, { recursive: true });
        const content = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T08:00:00Z sender=${parentSessionId} priority=MESSAGE_PRIORITY_HIGH content=Identical task\n</SYSTEM_MESSAGE>`;
        writeFileSync(join(folder, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content })}\n`);
      };
      writeTranscript(childOld);
      writeTranscript(childNew);
      db.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, step_count) VALUES (?1, ?2, 'CASCADE_RUN_STATUS_IDLE', 4)`,
        [childOld, parentSessionId],
      );

      store.saveProfile({
        id: "p1",
        name: "agy-identical",
        harness: "antigravity",
        environment: [envLine("HOME", fakeHome), envLine("PATH", emptyPath), envLine("AGY_PATH", join(emptyPath, "missing-agy"))].join("\n"),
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
      store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "antigravity", profileId: "p1" }, createdAt: 1 });
      host1 = hostOver(store, join(caseDir, "data-1"));
      const conversation = (host1 as unknown as Internals).insertConversation("w1", { harness: "antigravity", profileId: "p1" }, "Untitled", false);
      store.updateConversation({ ...store.findConversation(conversation.id)!, acpSessionId: parentSessionId });
      store.appendEvent(conversation.id, { type: "user-message", text: "Turn 1" });
      store.appendEvent(conversation.id, { type: "acp", update: invokeUpdate("call_old", "Identical task") });
      if (source === "subagent-status") {
        store.appendEvent(conversation.id, { type: "subagent-status", toolCallId: "call_old", childSessionId: childOld, status: "completed" });
      } else {
        store.appendEvent(conversation.id, {
          type: "acp",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `${childOld}:call_old_step`,
            name: "read_file",
            title: "Old read",
            status: "completed",
            _meta: { [ANTIGRAVITY_SUBAGENT_META_KEY]: { id: childOld, parentToolCallId: "call_old" } },
          } as acp.SessionUpdate,
        });
      }
      store.appendEvent(conversation.id, { type: "turn-end", stopReason: "end_turn" });
      await host1.shutdown();
      host1 = undefined;

      host2 = hostOver(store, join(caseDir, "data-2"));
      const internals = host2 as unknown as Internals;
      const promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
      const agent = { closeSession: async () => {}, cancel: async () => {}, stop: async () => {}, prompt: () => promptDeferred.promise };
      internals.agentProcesses.set(`p1/${conversation.id}`, agent);
      internals.sessions.bind(conversation.id, parentSessionId);
      const runtime = internals.runtime(conversation.id);
      runtime.harness = agent;
      runtime.sessionId = Promise.resolve(parentSessionId);

      const turn = host2.send(conversation.id, "Turn 2");
      await waitUntil(() => runtime.running, "turn 2 running");
      internals.handleSessionUpdate({ sessionId: parentSessionId, update: invokeUpdate("call_new", "Identical task") }, agent);
      db.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, step_count) VALUES (?1, ?2, 'CASCADE_RUN_STATUS_RUNNING', 2)`,
        [childNew, parentSessionId],
      );
      internals.handleSessionUpdate(
        {
          sessionId: parentSessionId,
          update: { sessionUpdate: "tool_call", toolCallId: `${childNew}:call_new_step`, name: "read_file", title: "New read", status: "completed" } as acp.SessionUpdate,
        },
        agent,
      );
      await Bun.sleep(100);

      const statuses = () => store.listEvents(conversation.id).map(({ event }) => event).filter((e): e is Extract<ConversationEvent, { type: "subagent-status" }> => e.type === "subagent-status");
      expect(statuses().filter((e) => e.toolCallId === "call_new")).toEqual([]);
      const midCardNew = subagentsIn(buildTimeline(store.listEvents(conversation.id))).find((b) => b.toolCallId === "call_new")!;
      expect(midCardNew.subagent.blocks.some((b) => b.kind === "tool" && b.title === "New read")).toBe(true);

      db.run(`UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', step_count = 4 WHERE conversation_id = ?1`, [childNew]);
      await waitUntil(() => statuses().some((e) => e.toolCallId === "call_new" && e.status === "completed"), "new child completed");
      expect(statuses().filter((e) => e.toolCallId === "call_new")).toEqual([
        { type: "subagent-status", toolCallId: "call_new", childSessionId: childNew, status: "completed" },
      ]);

      promptDeferred.resolve({ stopReason: "end_turn" });
      await turn;
    } finally {
      await host1?.shutdown();
      await host2?.shutdown();
      db.close();
      store.close();
    }
  });

  test("two parallel siblings sharing a 200-char opening mark only the finished sibling done", async () => {
    const fixture = createFixture();
    try {
      const opening = "Q".repeat(210);
      const child1 = "11111111-aaaa-4aaa-8aaa-111111111111";
      const child2 = "22222222-bbbb-4bbb-8bbb-222222222222";
      fixture.writeChildTranscript(child1, `${opening} sibling one`);
      fixture.writeChildTranscript(child2, `${opening} sibling two`);

      const turn = fixture.conversations.send(fixture.conversationId, "Parallel");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "turn running");
      fixture.emit(invokeUpdate("call_1", `${opening} sibling one`));
      fixture.emit(invokeUpdate("call_2", `${opening} sibling two`));
      fixture.upsertSummary({ conversationId: child1, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      fixture.upsertSummary({ conversationId: child2, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);

      // Second sibling finishes first.
      fixture.upsertSummary({ conversationId: child2, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(() => fixture.subagentStatuses().length === 1, "sibling 2 completed");
      expect(fixture.subagentStatuses()).toEqual([
        { type: "subagent-status", toolCallId: "call_2", childSessionId: child2, status: "completed" },
      ]);

      fixture.upsertSummary({ conversationId: child1, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 });
      await waitUntil(() => fixture.subagentStatuses().length === 2, "sibling 1 completed");
      expect(fixture.subagentStatuses()).toEqual([
        { type: "subagent-status", toolCallId: "call_2", childSessionId: child2, status: "completed" },
        { type: "subagent-status", toolCallId: "call_1", childSessionId: child1, status: "completed" },
      ]);

      fixture.resolvePrompt();
      await turn;
    } finally {
      await fixture.close();
    }
  });

  test("cancelling a turn stores stopped for active and outliving subagents, stops polling, stays stopped on Turn 2, and allows revival while killed stays final", async () => {
    const fixture = createFixture();
    try {
      const childActive = "11111111-cccc-4ccc-8ccc-111111111111";
      const childOutliving = "22222222-dddd-4ddd-8ddd-222222222222";
      const childKilled = "33333333-eeee-4eee-8eee-333333333333";
      fixture.writeChildTranscript(childActive, "Active child");
      fixture.writeChildTranscript(childOutliving, "Outliving child");
      fixture.writeChildTranscript(childKilled, "Killed child");

      // Turn 1 starts outliving and killed; outliving outlives end_turn, killed is killed via manage_subagents.
      const turn1 = fixture.conversations.send(fixture.conversationId, "Turn 1");
      await waitUntil(() => fixture.internals.runtime(fixture.conversationId).running, "turn 1 running");
      fixture.emit(invokeUpdate("call_outliving", "Outliving child"));
      fixture.emit(invokeUpdate("call_killed", "Killed child"));
      fixture.upsertSummary({ conversationId: childOutliving, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      fixture.upsertSummary({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);
      fixture.emit(manageSubagentsCompleted("call_kill", { Action: "kill", ConversationIds: [childKilled] }));
      fixture.resolvePrompt("end_turn");
      await turn1;

      await waitUntil(
        () => fixture.subagentStatuses().some((e) => e.toolCallId === "call_outliving" && e.status === "running"),
        "outliving running",
      );

      // Turn 2 launches childActive and is cancelled while DB is still RUNNING.
      fixture.prepareNextPrompt();
      const turn2 = fixture.conversations.send(fixture.conversationId, "Turn 2");
      const runtime = fixture.internals.runtime(fixture.conversationId);
      await waitUntil(() => runtime.running, "turn 2 running");
      fixture.emit(invokeUpdate("call_active", "Active child"));
      fixture.upsertSummary({ conversationId: childActive, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);

      fixture.resolvePrompt("cancelled");
      await turn2;

      expect(runtime.antigravitySubagentPollTimer).toBeUndefined();
      expect(runtime.subagentTasksAtWork.size).toBe(0);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_active")).toEqual([
        { type: "subagent-status", toolCallId: "call_active", childSessionId: childActive, status: "stopped" },
      ]);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_outliving")).toEqual([
        { type: "subagent-status", toolCallId: "call_outliving", childSessionId: childOutliving, status: "running" },
        { type: "subagent-status", toolCallId: "call_outliving", childSessionId: childOutliving, status: "stopped" },
      ]);

      // DB flips IDLE with killed = 0 shortly after cancel.
      fixture.upsertSummary({ conversationId: childActive, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 });
      fixture.upsertSummary({ conversationId: childOutliving, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 });
      await Bun.sleep(100);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_active")).toHaveLength(1);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_outliving")).toHaveLength(2);

      // Turn 3 polls the DB (via unrelated invoke) and stopped subagents stay stopped.
      fixture.prepareNextPrompt();
      const turn3 = fixture.conversations.send(fixture.conversationId, "Turn 3");
      await waitUntil(() => runtime.running, "turn 3 running");
      fixture.emit(sendMessageCompleted("call_revive_killed", childKilled));
      fixture.upsertSummary({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5 });
      await Bun.sleep(80);
      fixture.upsertSummary({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 7 });
      await Bun.sleep(80);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_active")).toHaveLength(1);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_outliving")).toHaveLength(2);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_killed")).toEqual([
        { type: "subagent-status", toolCallId: "call_killed", childSessionId: childKilled, status: "killed" },
      ]);

      // Reviving the Stop-cancelled childActive via send_message tracks it past turn-end through completion.
      fixture.emit(sendMessageCompleted("call_revive_active", childActive));
      await Bun.sleep(80);
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_active")).toHaveLength(1);
      fixture.upsertSummary({ conversationId: childActive, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 4 });
      fixture.resolvePrompt("end_turn");
      await turn3;

      await waitUntil(
        () => fixture.subagentStatuses().filter((e) => e.toolCallId === "call_active").at(-1)?.status === "running",
        "revived child running past turn-end",
      );
      fixture.upsertSummary({ conversationId: childActive, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6 });
      await waitUntil(
        () => fixture.subagentStatuses().filter((e) => e.toolCallId === "call_active").at(-1)?.status === "completed",
        "revived child completed",
      );
      expect(fixture.subagentStatuses().filter((e) => e.toolCallId === "call_active")).toEqual([
        { type: "subagent-status", toolCallId: "call_active", childSessionId: childActive, status: "stopped" },
        { type: "subagent-status", toolCallId: "call_active", childSessionId: childActive, status: "running" },
        { type: "subagent-status", toolCallId: "call_active", childSessionId: childActive, status: "completed" },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("Stop leaves an earlier turn's finished subagent done when no status ever came for it", async () => {
    const fixture = createFixture();
    try {
      const runtime = fixture.internals.runtime(fixture.conversationId);
      const cardStates = () =>
        subagentsIn(buildTimeline(fixture.store.listEvents(fixture.conversationId))).map((block) => [block.toolCallId, subagentState(block, runtime.running)]);
      const childWithoutStatus = "77777777-bbbb-4bbb-8bbb-777777777777";
      fixture.writeChildTranscript(childWithoutStatus, "Status we do not know");
      fixture.upsertSummary({ conversationId: childWithoutStatus, status: "CASCADE_RUN_STATUS_UNSPECIFIED", stepCount: 6 });

      const turn1 = fixture.conversations.send(fixture.conversationId, "Turn 1");
      await waitUntil(() => runtime.running, "turn 1 running");
      fixture.emit(invokeUpdate("call_unknown_status", "Status we do not know"));
      fixture.emit(invokeUpdate("call_without_row", "No row at all"));
      await Bun.sleep(60);
      fixture.resolvePrompt("end_turn");
      await turn1;
      expect(cardStates()).toEqual([
        ["call_unknown_status", "done"],
        ["call_without_row", "done"],
      ]);

      fixture.prepareNextPrompt();
      const turn2 = fixture.conversations.send(fixture.conversationId, "Turn 2");
      await waitUntil(() => runtime.running, "turn 2 running");
      fixture.emit(invokeUpdate("call_stopped", "Stopped at work"));
      await fixture.conversations.cancel(fixture.conversationId);
      fixture.resolvePrompt("cancelled");
      await turn2;

      expect(cardStates()).toEqual([
        ["call_unknown_status", "done"],
        ["call_without_row", "done"],
        ["call_stopped", "stopped"],
      ]);
      expect(fixture.subagentStatuses()).toEqual([{ type: "subagent-status", toolCallId: "call_stopped", status: "stopped" }]);
    } finally {
      await fixture.close();
    }
  });

  test("reviving a restart-stopped subagent via send_message tracks it through completion", async () => {
    const caseDir = join(scratch, `revive-restart-stopped-${crypto.randomUUID()}`);
    const project = join(caseDir, "project");
    const fakeHome = join(caseDir, "home");
    const emptyPath = join(caseDir, "empty-bin");
    const appDataDir = join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(project, { recursive: true });
    mkdirSync(emptyPath, { recursive: true });
    const db = createSummariesDb(appDataDir);
    const store = new Store(":memory:");
    let host1: ConversationService | undefined;
    let host2: ConversationService | undefined;
    try {
      const parentSessionId = `parent-${crypto.randomUUID()}`;
      const childId = "44444444-ffff-4fff-8fff-444444444444";
      const transcriptDir = join(appDataDir, "brain", childId, ".system_generated", "logs");
      mkdirSync(transcriptDir, { recursive: true });
      const content = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T08:00:00Z sender=${parentSessionId} priority=MESSAGE_PRIORITY_HIGH content=Restart worker\n</SYSTEM_MESSAGE>`;
      writeFileSync(join(transcriptDir, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content })}\n`);
      db.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, step_count) VALUES (?1, ?2, 'CASCADE_RUN_STATUS_IDLE', 4)`,
        [childId, parentSessionId],
      );

      store.saveProfile({
        id: "p1",
        name: "agy-restart-revive",
        harness: "antigravity",
        environment: [envLine("HOME", fakeHome), envLine("PATH", emptyPath), envLine("AGY_PATH", join(emptyPath, "missing-agy"))].join("\n"),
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
      store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "antigravity", profileId: "p1" }, createdAt: 1 });
      host1 = hostOver(store, join(caseDir, "data-1"));
      const conversation = (host1 as unknown as Internals).insertConversation("w1", { harness: "antigravity", profileId: "p1" }, "Untitled", false);
      store.updateConversation({ ...store.findConversation(conversation.id)!, acpSessionId: parentSessionId });
      store.appendEvent(conversation.id, { type: "user-message", text: "Turn 1" });
      store.appendEvent(conversation.id, { type: "acp", update: invokeUpdate("call_r", "Restart worker") });
      store.appendEvent(conversation.id, { type: "subagent-status", toolCallId: "call_r", childSessionId: childId, status: "running" });
      store.appendEvent(conversation.id, { type: "turn-end", stopReason: "end_turn" });
      await host1.shutdown();
      host1 = undefined;

      host2 = hostOver(store, join(caseDir, "data-2"));
      expect(store.listEvents(conversation.id).at(-1)?.event).toEqual({ type: "agent-process-ended" });

      const internals = host2 as unknown as Internals;
      const promptDeferred = Promise.withResolvers<{ stopReason: acp.StopReason }>();
      const agent = { closeSession: async () => {}, cancel: async () => {}, stop: async () => {}, prompt: () => promptDeferred.promise };
      internals.agentProcesses.set(`p1/${conversation.id}`, agent);
      internals.sessions.bind(conversation.id, parentSessionId);
      const runtime = internals.runtime(conversation.id);
      runtime.harness = agent;
      runtime.sessionId = Promise.resolve(parentSessionId);

      const turn = host2.send(conversation.id, "Turn 2");
      await waitUntil(() => runtime.running, "turn 2 running");
      internals.handleSessionUpdate({ sessionId: parentSessionId, update: sendMessageCompleted("call_send", childId) }, agent);
      const statuses = () => store.listEvents(conversation.id).map(({ event }) => event).filter((e): e is Extract<ConversationEvent, { type: "subagent-status" }> => e.type === "subagent-status");
      await Bun.sleep(80);
      expect(statuses()).toEqual([{ type: "subagent-status", toolCallId: "call_r", childSessionId: childId, status: "running" }]);

      db.run(`UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING', step_count = 5 WHERE conversation_id = ?1`, [childId]);
      await Bun.sleep(60);
      db.run(`UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', step_count = 7 WHERE conversation_id = ?1`, [childId]);
      await waitUntil(() => statuses().some((e) => e.status === "completed"), "restart-stopped child completed");
      expect(statuses()).toEqual([
        { type: "subagent-status", toolCallId: "call_r", childSessionId: childId, status: "running" },
        { type: "subagent-status", toolCallId: "call_r", childSessionId: childId, status: "completed" },
      ]);

      promptDeferred.resolve({ stopReason: "end_turn" });
      await turn;
    } finally {
      await host1?.shutdown();
      await host2?.shutdown();
      db.close();
      store.close();
    }
  });

  test("poll tick during cancel does not emit completed before stopReason cancelled arrives", async () => {
    const fixture = createFixture();
    try {
      const childId = "66666666-aaaa-4aaa-8aaa-666666666666";
      fixture.writeChildTranscript(childId, "Cancel race task");

      const turn = fixture.conversations.send(fixture.conversationId, "Go");
      const runtime = fixture.internals.runtime(fixture.conversationId);
      await waitUntil(() => runtime.running, "turn running");
      fixture.emit(invokeUpdate("call_race", "Cancel race task"));
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 });
      await Bun.sleep(60);

      // Start cancel so runtime.turn.stopping is true, then flip DB IDLE with killed = 0 before prompt resolves.
      await fixture.conversations.cancel(fixture.conversationId);
      fixture.upsertSummary({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4, killed: false });
      await Bun.sleep(100);
      expect(fixture.subagentStatuses()).toEqual([]);

      fixture.resolvePrompt("cancelled");
      await turn;
      expect(fixture.subagentStatuses()).toEqual([
        { type: "subagent-status", toolCallId: "call_race", childSessionId: childId, status: "stopped" },
      ]);
      expect(runtime.antigravitySubagentPollTimer).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });

  test("sandboxed conversation does not poll or emit subagent-status even with a DB present, while still annotating child calls", async () => {
    const fixture = createFixture({ inSandbox: true });
    let sandboxDb: Database | undefined;
    try {
      fixture.conversations.startsSandboxedAgentsIn({ ...NO_SANDBOXES, confirmedRunning: () => true });
      const sandboxed = fixture.store.findConversation(fixture.conversationId)!;
      expect(sandboxed.inSandbox).toBe(true);

      const sandboxAppDataDir = fixture.conversations.antigravityAppDataDirOf(sandboxed);
      expect(sandboxAppDataDir).not.toBe(fixture.appDataDir);
      const childId = "55555555-aaaa-4aaa-8aaa-555555555555";
      const transcriptDir = join(sandboxAppDataDir, "brain", childId, ".system_generated", "logs");
      mkdirSync(transcriptDir, { recursive: true });
      const content = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T08:00:00Z sender=${fixture.parentSessionId} priority=MESSAGE_PRIORITY_HIGH content=Sandboxed task\n</SYSTEM_MESSAGE>`;
      writeFileSync(join(transcriptDir, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content })}\n`);

      // Place an IDLE child row in the sandbox app data dir and a hostile invalid DB file in the profile dir.
      sandboxDb = createSummariesDb(sandboxAppDataDir);
      sandboxDb.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, step_count) VALUES (?1, ?2, 'CASCADE_RUN_STATUS_IDLE', 4)`,
        [childId, fixture.parentSessionId],
      );
      fixture.db.close();
      writeFileSync(join(fixture.appDataDir, "conversation_summaries.db"), "not a valid sqlite database");

      const turn = fixture.conversations.send(fixture.conversationId, "Go");
      const runtime = fixture.internals.runtime(fixture.conversationId);
      await waitUntil(() => runtime.running, "sandboxed turn running");
      expect(fixture.store.findConversation(fixture.conversationId)?.acpSessionId).toBe(fixture.parentSessionId);
      fixture.emit(invokeUpdate("call_sb", "Sandboxed task"));
      fixture.emit({
        sessionUpdate: "tool_call",
        toolCallId: `${childId}:call_child`,
        name: "read_file",
        title: "Read sandbox",
        status: "completed",
      } as acp.SessionUpdate);
      await Bun.sleep(100);
      fixture.resolvePrompt("cancelled");
      await turn;

      expect(runtime.antigravitySubagentPollTimer).toBeUndefined();
      expect(runtime.antigravitySubagentTracker).toBeUndefined();
      expect(fixture.subagentStatuses()).toEqual([]);

      const annotatedChild = fixture.events().find(
        (event) => event.type === "acp" && event.update.sessionUpdate === "tool_call" && event.update.toolCallId === `${childId}:call_child`,
      );
      expect(annotatedChild && annotatedChild.type === "acp" && annotatedChild.update._meta?.[ANTIGRAVITY_SUBAGENT_META_KEY]).toEqual({
        id: childId,
        parentToolCallId: "call_sb",
      });
    } finally {
      sandboxDb?.close();
      await fixture.close();
    }
  });
});
