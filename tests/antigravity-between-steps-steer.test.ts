import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { loadConfig } from "../host/config.ts";
import { answerSpan, askedFromCommandLine } from "../host/command-line-asks.ts";
import { agentProcessKey, ConversationService, steersBetweenStepsByCancel } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { ConversationReply } from "../shared/canvas-plugins.ts";
import type { HarnessId } from "../shared/model.ts";
import { stoppedMessage } from "../shared/prompt-history.ts";
import { spokenTurn } from "../shared/spoken-replies.ts";
import { buildTimeline } from "../shared/timeline.ts";

const scratch = mkdtempSync(join(tmpdir(), "antigravity-between-steps-steer-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const sessionId = "ses_agy_steer";

interface RecordedPrompt {
  prompt: ContentBlock[];
  resolver: ReturnType<typeof Promise.withResolvers<{ stopReason: string }>>;
}

function makeHarnessTest(
  harness: HarnessId = "antigravity",
  options: {
    nativeCanSteer?: boolean;
    startedBy?: { plugin: string; conversationId: string; title: string };
    beforePrompt?: () => Promise<void>;
    delayCancel?: boolean;
    failCancelOnce?: boolean;
    images?: { contentBlock(conversationId: string, imageId: string): Promise<ContentBlock> };
  } = {},
) {
  const store = new Store(":memory:");
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  mkdirSync(project);
  store.saveProfile({ id: "p1", name: "p", harness, environment: "", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: false, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness, profileId: "p1" }, createdAt: 1 });
  const hub = new Hub();
  const conversations = new ConversationService(
    store,
    hub,
    { ...loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) }), antigravitySubagentPollMs: 60_000 },
    {} as never,
    (options.images ?? {}) as never,
    {} as never,
    new SystemNotifications(store, hub),
  );
  const internals = conversations as unknown as {
    agentProcesses: Map<string, unknown>;
    sessions: { bind(conversationId: string, sessionId: string): void };
    runtime(conversationId: string): {
      running: boolean;
      turn?: { promptSent?: { text: string; sentAt: number }; stopping?: boolean; stoppedToSteer?: boolean };
      permissionArriving?: Promise<unknown>;
      permissionsArriving: number;
      subagentTasksAtWork: Set<string>;
      antigravitySubagents?: import("../host/antigravity-subagents.ts").AntigravitySubagentLinks;
      antigravitySubagentTracker?: import("../host/antigravity-subagents.ts").AntigravitySubagentTracker;
    };
    handleSessionUpdate(notification: SessionNotification): void;
    handlePermissionRequest(
      request: {
        sessionId: string;
        toolCall: { toolCallId: string; title: string; kind?: string; status?: string };
        options: { optionId: string; name: string; kind: "allow_once" | "reject_once" }[];
      },
      signal: AbortSignal,
    ): Promise<{ outcome: { outcome: string; optionId?: string } }>;
    pollAntigravitySubagents(conversationId: string, opts: { turnEnded: boolean }): void;
    followSubagentTaskStatus(conversationId: string, toolCallId: string, status: string): void;
    promptContent(conversationId: string, text: string, imageIds: string[], carriesAnAsk?: boolean): Promise<ContentBlock[]>;
    waitForUser(
      conversationId: string,
      request: {
        toolCall: { toolCallId: string; title: string };
        options: { optionId: string; name: string; kind: "allow_once" | "reject_once" }[];
        asked: unknown;
        allowOptionId?: string;
        approvedBy?: "yolo";
      },
      answered: (optionId: string | null) => void,
    ): (optionId: string | null) => void;
    antigravityAppDataDirOf(conversation: unknown): string;
    takeUpFolderChangesAfterTurn(conversationId: string): void;
  };

  let callerId: string | undefined;
  const deliveredReplies: ConversationReply[] = [];
  if (options.startedBy) {
    const caller = conversations.create("w1", { harness, profileId: "p1" });
    callerId = caller.id;
    conversations.hearRepliesWith(
      (_started, _by, reply) => {
        deliveredReplies.push(reply);
      },
      (plugin) => plugin === options.startedBy!.plugin,
    );
  }
  const conversation = conversations.create("w1", { harness, profileId: "p1" });
  if (options.startedBy && callerId) {
    store.recordStartedBy(conversation.id, { conversationId: callerId, plugin: options.startedBy.plugin });
  }
  store.updateConversation({ ...store.findConversation(conversation.id)!, acpSessionId: sessionId });

  const prompts: RecordedPrompt[] = [];
  const steered: ContentBlock[][] = [];
  const cancels: string[] = [];
  const cancelGate = Promise.withResolvers<void>();
  let failCancelLeft = options.failCancelOnce ? 1 : 0;

  const agent = {
    prompt: (_sessionId: string, prompt: ContentBlock[]) => {
      const resolver = Promise.withResolvers<{ stopReason: string }>();
      prompts.push({ prompt, resolver });
      return resolver.promise;
    },
    stopsSubagentsWhenSteered: () => false,
    canSteer: async () => options.nativeCanSteer ?? false,
    steer: async (_sessionId: string, prompt: ContentBlock[]) => {
      steered.push(prompt);
      return "injected";
    },
    cancel: async (sid: string) => {
      cancels.push(sid);
      if (failCancelLeft > 0) {
        failCancelLeft -= 1;
        throw new Error("synthetic cancel failure");
      }
      if (options.delayCancel) await cancelGate.promise;
      const active = prompts.at(-1);
      if (active) active.resolver.resolve({ stopReason: "cancelled" });
    },
  };

  internals.agentProcesses.set(agentProcessKey({ id: "p1", harness }, conversation, false), agent);
  internals.sessions.bind(conversation.id, sessionId);
  Object.assign(internals.runtime(conversation.id), { sessionId: Promise.resolve(sessionId), harness: agent });

  if (options.beforePrompt) {
    const origPromptContent = internals.promptContent.bind(internals);
    let first = true;
    internals.promptContent = async (cid, text, imageIds, carriesAnAsk) => {
      if (first) {
        first = false;
        await options.beforePrompt!();
      }
      return origPromptContent(cid, text, imageIds, carriesAnAsk);
    };
  }

  return {
    store,
    conversations,
    conversation,
    internals,
    prompts,
    steered,
    cancels,
    deliveredReplies,
    releaseCancel: () => cancelGate.resolve(),
    runtime: () => internals.runtime(conversation.id),
    running: () => internals.runtime(conversation.id).running,
    emit: (update: SessionNotification["update"]) => internals.handleSessionUpdate({ sessionId, update }),
    pollSubagents: (turnEnded = false) => internals.pollAntigravitySubagents(conversation.id, { turnEnded }),
    subagentStatus: (toolCallId: string, status: string) => internals.followSubagentTaskStatus(conversation.id, toolCallId, status),
    waitForUser: (
      toolCallId: string,
      answered: (optionId: string | null) => void = () => {},
    ) =>
      internals.waitForUser(
        conversation.id,
        {
          toolCall: { toolCallId, title: "Run command" },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
          asked: { toolKind: "execute", title: "Run command", command: "Run command", paths: [] },
          allowOptionId: "allow_once",
        },
        answered,
      ),
    events: () => store.listEvents(conversation.id),
    endPrompt: (index: number, stopReason = "end_turn") => prompts[index]!.resolver.resolve({ stopReason }),
  };
}

async function until(condition: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

const textOfPrompt = (blocks: ContentBlock[]) => blocks.map((b) => (b.type === "text" ? b.text : "")).join("");

test("steersBetweenStepsByCancel matches only antigravity", () => {
  expect(steersBetweenStepsByCancel("antigravity")).toBe(true);
  expect(steersBetweenStepsByCancel("opencode")).toBe(false);
  expect(steersBetweenStepsByCancel("vibe")).toBe(false);
  expect(steersBetweenStepsByCancel("claude")).toBe(false);
  expect(steersBetweenStepsByCancel("pi")).toBe(false);
  expect(steersBetweenStepsByCancel("codex")).toBe(false);
});

test("1. waits for an open tool call to finish, then cancels turn 1 and starts turn 2 with stoppedToSteer: true and no cancelled notice", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Run step 1");
  await until(() => t.prompts.length === 1);

  t.emit({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "run_command", kind: "execute", status: "in_progress" });
  await t.conversations.send(t.conversation.id, "Do step 2 instead");
  await Bun.sleep(40);

  expect(t.cancels).toEqual([]);
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["Do step 2 instead"]);

  t.emit({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" });
  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Do step 2 instead");
  expect(t.conversations.get(t.conversation.id).queuedMessages).toEqual([]);

  t.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done step 2" } });
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());

  const events = t.events();
  const turnEnds = events.filter((e) => e.event.type === "turn-end");
  expect(turnEnds).toHaveLength(2);
  expect((turnEnds[0]!.event as { stopReason: string; stoppedToSteer?: true }).stopReason).toBe("cancelled");
  expect((turnEnds[0]!.event as { stopReason: string; stoppedToSteer?: true }).stoppedToSteer).toBe(true);
  expect((turnEnds[1]!.event as { stopReason: string; stoppedToSteer?: true }).stopReason).toBe("end_turn");

  const timeline = buildTimeline(events);
  const cancelledNotices = timeline.filter((b) => b.kind === "notice" && b.about.kind === "turn-ended");
  expect(cancelledNotices).toHaveLength(0);
  expect(stoppedMessage(events)).toBeNull();
});

test("2. steering while thinking/writing (no open tool call, after promptSent) cancels immediately and starts turn 2", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Write a long essay");
  await until(() => t.prompts.length === 1);

  t.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } });
  await t.conversations.send(t.conversation.id, "Actually keep it short");

  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Actually keep it short");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("3. steering before promptSent waits until the prompt goes out, then cancels and starts turn 2", async () => {
  const gate = Promise.withResolvers<void>();
  const t = makeHarnessTest("antigravity", { beforePrompt: () => gate.promise });
  const turn1 = t.conversations.send(t.conversation.id, "First prompt");
  await until(() => t.running());
  expect(t.prompts).toHaveLength(0);

  await t.conversations.send(t.conversation.id, "Steer early");
  await Bun.sleep(40);
  expect(t.cancels).toEqual([]);
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["Steer early"]);

  gate.resolve();
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(t.cancels).toHaveLength(1);
  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer early");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("4. queue [A (afterTurn), B (steer), C (steer)] combines B and C into turn 2, leaving A for turn 3", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  t.emit({ sessionUpdate: "tool_call", toolCallId: "call_hold", title: "run_command", kind: "execute", status: "in_progress" });
  await t.conversations.send(t.conversation.id, "A after turn", [], { afterTurn: true });
  await t.conversations.send(t.conversation.id, "B steer");
  await t.conversations.send(t.conversation.id, "C steer");
  await Bun.sleep(40);

  expect(t.cancels).toEqual([]);
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["A after turn", "B steer", "C steer"]);

  t.emit({ sessionUpdate: "tool_call_update", toolCallId: "call_hold", status: "completed" });
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(t.cancels).toHaveLength(1);
  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("B steer\n\nC steer");
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["A after turn"]);

  const userMessagesDuringTurn2 = buildTimeline(t.events()).filter((b) => b.kind === "user");
  expect(userMessagesDuringTurn2.map((b) => (b as { text: string }).text)).toEqual(["Turn 1", "B steer", "C steer"]);

  t.endPrompt(1, "end_turn");
  await until(() => t.prompts.length === 3);
  expect(t.cancels).toHaveLength(1);
  expect(textOfPrompt(t.prompts[2]!.prompt)).toBe("A after turn");
  t.endPrompt(2, "end_turn");
  await until(() => !t.running());
});

test("5. active Antigravity subagent blocks cancel-steering until tracker.reconcile settles it; failed invoke_subagent does not block", async () => {
  const t = makeHarnessTest("antigravity");
  const childId = "11111111-1111-4111-8111-111111111111";
  const turn1 = t.conversations.send(t.conversation.id, "Delegate work");
  await until(() => t.prompts.length === 1);

  t.emit({
    sessionUpdate: "tool_call",
    toolCallId: "inv_fail",
    title: "invoke_subagent",
    name: "invoke_subagent",
    rawInput: { Prompt: "fails immediately" },
    status: "in_progress",
  } as never);
  t.emit({
    sessionUpdate: "tool_call_update",
    toolCallId: "inv_fail",
    status: "failed",
  });
  await until(() => !t.runtime().antigravitySubagentTracker?.hasActive());

  t.emit({
    sessionUpdate: "tool_call",
    toolCallId: "inv_ok",
    title: "invoke_subagent",
    name: "invoke_subagent",
    rawInput: { Prompt: "runs in background" },
    status: "in_progress",
  } as never);
  t.emit({ sessionUpdate: "tool_call_update", toolCallId: "inv_ok", status: "completed" });
  t.subagentStatus("inv_ok", "running");

  await t.conversations.send(t.conversation.id, "After subagent");
  await Bun.sleep(40);
  expect(t.cancels).toEqual([]);

  const links = t.runtime().antigravitySubagents!;
  const tracker = t.runtime().antigravitySubagentTracker!;
  links.restore(childId, "inv_ok");
  const runningTransitions = tracker.reconcile(
    [
      {
        conversationId: childId,
        parentConversationId: sessionId,
        status: "CASCADE_RUN_STATUS_RUNNING",
        notFullyIdle: false,
        hasWaitingSteps: false,
        killed: false,
        stepCount: 2,
      },
    ],
    links,
    sessionId,
    { turnEnded: false },
  );
  expect(runningTransitions).toEqual([]);
  expect(tracker.hasActive()).toBe(true);
  await Bun.sleep(20);
  expect(t.cancels).toEqual([]);

  const completedTransitions = tracker.reconcile(
    [
      {
        conversationId: childId,
        parentConversationId: sessionId,
        status: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: false,
        hasWaitingSteps: false,
        killed: false,
        stepCount: 3,
      },
    ],
    links,
    sessionId,
    { turnEnded: false },
  );
  expect(completedTransitions).toEqual([{ toolCallId: "inv_ok", childSessionId: childId, status: "completed" }]);
  expect(tracker.hasActive()).toBe(false);
  for (const { toolCallId, status } of completedTransitions) {
    t.subagentStatus(toolCallId, status);
  }

  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("After subagent");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("6. explicit manual cancel() overrides stoppedToSteer so Turn ended: cancelled is shown", async () => {
  const t = makeHarnessTest("antigravity", { delayCancel: true });
  const turn1 = t.conversations.send(t.conversation.id, "Start work");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Steer message");
  await until(() => t.cancels.length === 1);
  expect(t.runtime().turn?.stoppedToSteer).toBe(true);

  const cancelling = t.conversations.cancel(t.conversation.id);
  expect(t.runtime().turn?.stoppedToSteer).toBe(false);
  t.releaseCancel();
  await cancelling;
  await turn1;

  const events = t.events();
  const turnEnd = events.find((e) => e.event.type === "turn-end");
  expect((turnEnd!.event as { stoppedToSteer?: true }).stoppedToSteer).toBeUndefined();
  const notices = buildTimeline(events).filter((b) => b.kind === "notice" && b.about.kind === "turn-ended");
  expect(notices).toHaveLength(1);
});

test("7. delegated conversation does not deliver stopped on a steer-stop; delivers reply after turn 2 finishes", async () => {
  const t = makeHarnessTest("antigravity", { startedBy: { plugin: "delegate", conversationId: "placeholder", title: "Delegated task" } });
  const turn1 = t.conversations.send(t.conversation.id, "First delegated step");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Refined instruction");
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(t.deliveredReplies).toEqual([]);

  t.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final delegated answer" } });
  t.endPrompt(1, "end_turn");
  await until(() => t.deliveredReplies.length === 1);

  expect(t.deliveredReplies[0]!.ended).toBe("finished");
  expect(t.deliveredReplies[0]!.text).toContain("Final delegated answer");
});

test("8. when canSteer() returns true on Antigravity, native steer() is used instead of cancel", async () => {
  const t = makeHarnessTest("antigravity", { nativeCanSteer: true });
  const turn1 = t.conversations.send(t.conversation.id, "First prompt");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Native steer");
  await until(() => t.steered.length === 1);

  expect(t.cancels).toEqual([]);
  expect(textOfPrompt(t.steered[0]!)).toBe("Native steer");
  t.endPrompt(0, "end_turn");
  await turn1;
});

test("9. non-Antigravity non-steering harnesses (opencode, vibe) do not cancel-steer", async () => {
  for (const harness of ["opencode", "vibe"] as const) {
    const t = makeHarnessTest(harness, { nativeCanSteer: false });
    const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
    await until(() => t.prompts.length === 1);

    await t.conversations.send(t.conversation.id, "Should wait");
    await Bun.sleep(40);

    expect(t.cancels).toEqual([]);
    expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["Should wait"]);

    t.endPrompt(0, "end_turn");
    await until(() => t.prompts.length === 2);
    await turn1;
    expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Should wait");
    t.endPrompt(1, "end_turn");
    await until(() => !t.running());
  }
});

test("10. child-to-parent send_message (Recipient === sessionId) does not block future steering", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  t.emit({
    sessionUpdate: "tool_call",
    toolCallId: "22222222-2222-4222-8222-222222222222:send_back",
    title: "send_message",
    name: "send_message",
    rawInput: { Recipient: sessionId, Message: "report back" },
    status: "in_progress",
  } as never);
  t.emit({
    sessionUpdate: "tool_call_update",
    toolCallId: "22222222-2222-4222-8222-222222222222:send_back",
    status: "completed",
  });

  expect(t.runtime().antigravitySubagentTracker?.hasActive() ?? false).toBe(false);

  await t.conversations.send(t.conversation.id, "Steer after child report");
  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer after child report");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("11. distinct brought tasks and room prompts do not cancel-steer or merge into the running turn, and stale broughtTaskId does not cancel Turn 1", async () => {
  // Stale broughtTaskId queued while running must NOT cancel Turn 1 at all; it is dropped cleanly once Turn 1 ends.
  const t = makeHarnessTest("antigravity");
  t.conversations.followsBroughtTasksOf({
    conversationsHoldingTasks: () => new Set(),
    stillToRun: (taskId) => taskId !== "stale_task",
    settleLost: () => {},
  });
  const turnA = t.conversations.send(t.conversation.id, "Active turn");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Stale brought task", [], { broughtTaskId: "stale_task" });
  await Bun.sleep(40);
  expect(t.cancels).toEqual([]);

  t.endPrompt(0, "end_turn");
  await turnA;
  await until(() => !t.running());
  expect(t.prompts).toHaveLength(1);
  expect(t.conversations.get(t.conversation.id).queuedMessages).toEqual([]);
  const turnEnds = t.events().filter((e) => e.event.type === "turn-end");
  expect(turnEnds).toHaveLength(1);
  expect((turnEnds[0]!.event as { stoppedToSteer?: true }).stoppedToSteer).toBeUndefined();

  // A live broughtTaskId ("task_2") queued alongside a user steer must neither cancel Turn 1 ("task_1") nor merge into extraMessages.
  const t2 = makeHarnessTest("antigravity");
  t2.conversations.followsBroughtTasksOf({
    conversationsHoldingTasks: () => new Set(),
    stillToRun: (taskId) => taskId === "task_1" || taskId === "task_2",
    settleLost: () => {},
  });
  const turnEvents: { kind: "start" | "end"; seq: number }[] = [];
  t2.conversations.hearTurnsWith({
    turnStarted: (_cid, seq) => turnEvents.push({ kind: "start", seq }),
    turnEnded: (_cid, seq) => turnEvents.push({ kind: "end", seq }),
  });

  const turn1 = t2.conversations.send(t2.conversation.id, "Brought task 1", [], { broughtTaskId: "task_1" });
  await until(() => t2.prompts.length === 1);

  // Queueing task_2 alone (even with afterTurn: false) must not cancel task_1.
  await t2.conversations.send(t2.conversation.id, "Brought task 2", [], { broughtTaskId: "task_2" });
  await Bun.sleep(40);
  expect(t2.cancels).toEqual([]);

  // Now a user steer message arrives: it steers task_1 while leaving task_2 untouched in the queue.
  await t2.conversations.send(t2.conversation.id, "Steer task 1");
  await until(() => t2.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t2.prompts[1]!.prompt)).toBe("Steer task 1");
  expect(t2.conversations.get(t2.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["Brought task 2"]);
  expect(turnEvents).toEqual([{ kind: "start", seq: turnEvents[0]!.seq }]);

  // Finishing the steered turn ends task_1 once (at task_1's original seq), then starts task_2 as its own turn.
  t2.endPrompt(1, "end_turn");
  await until(() => t2.prompts.length === 3);
  expect(textOfPrompt(t2.prompts[2]!.prompt)).toBe("Brought task 2");
  expect(turnEvents.filter((e) => e.kind === "end")).toEqual([{ kind: "end", seq: turnEvents[0]!.seq }]);
  expect(turnEvents.filter((e) => e.kind === "start")).toHaveLength(2);

  t2.endPrompt(2, "end_turn");
  await until(() => !t2.running());
  expect(turnEvents.filter((e) => e.kind === "end")).toHaveLength(2);
  expect(turnEvents.filter((e) => e.kind === "end")[1]!.seq).toBe(turnEvents.filter((e) => e.kind === "start")[1]!.seq);
});

test("12. answerSpan and spokenTurn ignore stoppedToSteer: true turn-end events", () => {
  const events = [
    { seq: 1, at: 1, event: { type: "user-message" as const, text: askedFromCommandLine("Do A"), fromScript: true as const } },
    { seq: 2, at: 2, event: { type: "turn-end" as const, stopReason: "cancelled" as const, stoppedToSteer: true as const } },
    { seq: 3, at: 3, event: { type: "user-message" as const, text: "Adjust A" } },
    { seq: 4, at: 4, event: { type: "turn-end" as const, stopReason: "end_turn" as const } },
  ];
  expect(answerSpan(events)).toEqual({ from: 1, until: null });
  expect(spokenTurn(events, 0)).toBe("ended");
  expect(spokenTurn(events.slice(0, 3), 0)).toBe("going-on");

  const withNextTurn = [
    ...events,
    { seq: 5, at: 5, event: { type: "user-message" as const, text: "Unrelated turn" } },
    { seq: 6, at: 6, event: { type: "turn-end" as const, stopReason: "end_turn" as const } },
  ];
  expect(answerSpan(withNextTurn)).toEqual({ from: 1, until: 5 });
});

test("13. pending permission blocks cancel-steer: denying cancels immediately, approving waits for the approved tool to finish (or next agent text), and arriving permissions block too", async () => {
  // 13a. Denying a permission triggers cancel-steer immediately.
  const denied = makeHarnessTest("antigravity");
  const denyTurn = denied.conversations.send(denied.conversation.id, "Needs permission");
  await until(() => denied.prompts.length === 1);

  const settleDeny = denied.waitForUser("perm_call_deny");
  await denied.conversations.send(denied.conversation.id, "Steer after deny");
  await Bun.sleep(40);
  expect(denied.cancels).toEqual([]);

  settleDeny("reject_once");
  await until(() => denied.cancels.length === 1);
  await until(() => denied.prompts.length === 2);
  await denyTurn;
  expect(textOfPrompt(denied.prompts[1]!.prompt)).toBe("Steer after deny");
  denied.endPrompt(1, "end_turn");
  await until(() => !denied.running());

  // 13b. Approving a permission waits until the approved tool_call runs and finishes.
  const approved = makeHarnessTest("antigravity");
  const approveTurn = approved.conversations.send(approved.conversation.id, "Needs permission");
  await until(() => approved.prompts.length === 1);

  const settleApprove = approved.waitForUser("perm_call_approve");
  await approved.conversations.send(approved.conversation.id, "Steer after approved tool");
  await Bun.sleep(40);
  expect(approved.cancels).toEqual([]);

  settleApprove("allow_once");
  await Bun.sleep(40);
  expect(approved.cancels).toEqual([]);

  approved.emit({ sessionUpdate: "tool_call", toolCallId: "perm_call_approve", title: "run_command", kind: "execute", status: "in_progress" });
  await Bun.sleep(40);
  expect(approved.cancels).toEqual([]);

  approved.emit({ sessionUpdate: "tool_call_update", toolCallId: "perm_call_approve", status: "completed" });
  await until(() => approved.cancels.length === 1);
  await until(() => approved.prompts.length === 2);
  await approveTurn;
  expect(textOfPrompt(approved.prompts[1]!.prompt)).toBe("Steer after approved tool");
  approved.endPrompt(1, "end_turn");
  await until(() => !approved.running());

  // 13c. Approving a permission when the agent moves straight to text without emitting tool_call still unblocks steering.
  const movedOn = makeHarnessTest("antigravity");
  const moveTurn = movedOn.conversations.send(movedOn.conversation.id, "Needs permission");
  await until(() => movedOn.prompts.length === 1);
  const settleMove = movedOn.waitForUser("perm_call_skip");
  await movedOn.conversations.send(movedOn.conversation.id, "Steer when text follows");
  settleMove("allow_once");
  await Bun.sleep(40);
  expect(movedOn.cancels).toEqual([]);

  movedOn.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Moving on" } });
  await until(() => movedOn.cancels.length === 1);
  await until(() => movedOn.prompts.length === 2);
  await moveTurn;
  movedOn.endPrompt(1, "end_turn");
  await until(() => !movedOn.running());

  // 13d. A permission held inside handlePermissionRequest's real inArrivalOrder async window blocks cancel-steer via try/finally.
  const arriving = makeHarnessTest("antigravity");
  const arriveTurn = arriving.conversations.send(arriving.conversation.id, "Arriving permission");
  await until(() => arriving.prompts.length === 1);
  const arrivalGate = Promise.withResolvers<void>();
  arriving.runtime().permissionArriving = arrivalGate.promise;
  const ac = new AbortController();
  const permPromise = arriving.internals.handlePermissionRequest(
    { sessionId, toolCall: { toolCallId: "perm_in_flight", title: "Run" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] },
    ac.signal,
  );
  await until(() => arriving.runtime().permissionsArriving === 1);
  await arriving.conversations.send(arriving.conversation.id, "Steer after arrival");
  await Bun.sleep(40);
  expect(arriving.cancels).toEqual([]);

  ac.abort();
  arrivalGate.resolve();
  await permPromise;
  expect(arriving.runtime().permissionsArriving).toBe(0);
  await until(() => arriving.cancels.length === 1);
  await until(() => arriving.prompts.length === 2);
  await arriveTurn;
  arriving.endPrompt(1, "end_turn");
  await until(() => !arriving.running());

  // 13e. Auto-approve (YOLO) waits for the approved tool_call, including a one-shot already-completed tool_call.
  const yolo = makeHarnessTest("antigravity");
  yolo.conversations.setBypassPermissions(yolo.conversation.id, true);
  const yoloTurn = yolo.conversations.send(yolo.conversation.id, "Auto-approved tool");
  await until(() => yolo.prompts.length === 1);
  const yoloRes = await yolo.internals.handlePermissionRequest(
    { sessionId, toolCall: { toolCallId: "perm_yolo_call", title: "Run" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] },
    new AbortController().signal,
  );
  expect(yoloRes).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
  await yolo.conversations.send(yolo.conversation.id, "Steer after yolo tool");
  await Bun.sleep(40);
  expect(yolo.cancels).toEqual([]);

  yolo.emit({ sessionUpdate: "tool_call", toolCallId: "perm_yolo_call", title: "run_command", kind: "execute", status: "completed" });
  await until(() => yolo.cancels.length === 1);
  await until(() => yolo.prompts.length === 2);
  await yoloTurn;
  yolo.endPrompt(1, "end_turn");
  await until(() => !yolo.running());

  // 13f. A subagent's approved tool call that never emits tool_call clears once the subagent ends/is killed.
  const subPerm = makeHarnessTest("antigravity");
  const childUuid = "44444444-4444-4444-8444-444444444444";
  const subPermTurn = subPerm.conversations.send(subPerm.conversation.id, "Subagent permission");
  await until(() => subPerm.prompts.length === 1);
  subPerm.subagentStatus("inv_sub_perm", "running");
  const settleSub = subPerm.waitForUser(`${childUuid}:call_never_emitted`);
  await subPerm.conversations.send(subPerm.conversation.id, "Steer after subagent ends");
  settleSub("allow_once");
  // Main-agent text must NOT clear the child's approved tool call while the subagent is still running.
  subPerm.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent still waiting" } });
  await Bun.sleep(40);
  expect(subPerm.cancels).toEqual([]);

  // Once the subagent ends, the stale child approvedToolCalls entry is cleared and cancel-steer fires.
  subPerm.subagentStatus("inv_sub_perm", "killed");
  await until(() => subPerm.cancels.length === 1);
  await until(() => subPerm.prompts.length === 2);
  await subPermTurn;
  subPerm.endPrompt(1, "end_turn");
  await until(() => !subPerm.running());
});

test("14. removing or toggling the queued steer message while cancel() is in flight shows Turn ended: cancelled", async () => {
  for (const action of ["remove", "toggle"] as const) {
    const t = makeHarnessTest("antigravity", { delayCancel: true });
    const turn1 = t.conversations.send(t.conversation.id, "Start work");
    await until(() => t.prompts.length === 1);

    await t.conversations.send(t.conversation.id, "Steer message");
    await until(() => t.cancels.length === 1);
    const queuedId = t.conversations.get(t.conversation.id).queuedMessages[0]!.id;

    if (action === "remove") t.conversations.removeQueuedMessage(t.conversation.id, queuedId);
    else t.conversations.setQueuedMessageAfterTurn(t.conversation.id, queuedId, true);

    t.releaseCancel();
    await turn1;
    if (action === "remove") await until(() => !t.running());

    const events = t.events();
    const turnEnd = events.find((e) => e.event.type === "turn-end");
    expect((turnEnd!.event as { stoppedToSteer?: true }).stoppedToSteer).toBeUndefined();
    const notices = buildTimeline(events).filter((b) => b.kind === "notice" && b.about.kind === "turn-ended");
    expect(notices).toHaveLength(1);
    if (action === "toggle") {
      // Because it was toggled to afterTurn, sendNextQueuedMessage still sends it as a new turn after Turn 1 ends.
      await until(() => t.prompts.length === 2);
      expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer message");
      t.endPrompt(1, "end_turn");
      await until(() => !t.running());
    }
  }
});

test("15. toggling afterTurn from true to false mid-turn triggers cancel-steer", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Toggle me", [], { afterTurn: true });
  await Bun.sleep(40);
  expect(t.cancels).toEqual([]);

  const queuedId = t.conversations.get(t.conversation.id).queuedMessages[0]!.id;
  t.conversations.setQueuedMessageAfterTurn(t.conversation.id, queuedId, false);

  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Toggle me");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("16. /clear separates queued steer messages so only messages before /clear steer turn 1", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  t.emit({ sessionUpdate: "tool_call", toolCallId: "call_hold", title: "run_command", kind: "execute", status: "in_progress" });
  await t.conversations.send(t.conversation.id, "Before clear");
  await t.conversations.send(t.conversation.id, "/clear");
  await t.conversations.send(t.conversation.id, "After clear");
  await Bun.sleep(40);
  expect(t.cancels).toEqual([]);

  t.emit({ sessionUpdate: "tool_call_update", toolCallId: "call_hold", status: "completed" });
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Before clear");
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["/clear", "After clear"]);
  t.endPrompt(1, "end_turn");
  await until(() => t.conversations.get(t.conversation.id).queuedMessages.length < 2);
});

test("17. open subagent tool call (openToolCalls.oldest()) blocks cancel-steer until it completes", async () => {
  const t = makeHarnessTest("antigravity");
  const subCallId = "33333333-3333-4333-8333-333333333333:call_sub";
  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  t.emit({ sessionUpdate: "tool_call", toolCallId: subCallId, title: "run_command", kind: "execute", status: "in_progress" });
  await t.conversations.send(t.conversation.id, "Steer after subagent tool");
  await Bun.sleep(40);

  expect(t.cancels).toEqual([]);
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["Steer after subagent tool"]);

  t.emit({ sessionUpdate: "tool_call_update", toolCallId: subCallId, status: "completed" });
  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer after subagent tool");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("18. hearActivity emits turn-started once and turn-ended once across Turn 1 -> Turn 2", async () => {
  const t = makeHarnessTest("antigravity");
  const activities: { kind: string; ended?: string }[] = [];
  t.conversations.hearActivityWith((_cid, activity) => {
    if (activity.kind === "turn-started" || activity.kind === "turn-ended") activities.push(activity as { kind: string; ended?: string });
  });

  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Turn 2 steer");
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(activities).toEqual([{ kind: "turn-started" }]);

  t.endPrompt(1, "end_turn");
  await until(() => !t.running());

  expect(activities).toEqual([{ kind: "turn-started" }, { kind: "turn-ended", ended: "finished" }]);
});

test("19. cancel-steer streams Turn 2's reply at once instead of holding it as the cancelled turn's", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Wait on the model");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Steer before any reply");
  await until(() => t.prompts.length === 2);
  await turn1;

  t.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Short " }, messageId: "step-2" } as never);
  t.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" }, messageId: "step-2" } as never);

  const streamed = t
    .events()
    .flatMap(({ event }) => (event.type === "acp" && event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text" ? [event.update.content.text] : []));
  expect(streamed).toEqual(["Short ", "answer"]);

  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("20. a brought task steered mid-turn stays one turn for turnsHeard, keeps broughtTasksInHand, and does not stamp broughtTaskId onto the user steer message", async () => {
  const t = makeHarnessTest("antigravity");
  t.conversations.followsBroughtTasksOf({
    conversationsHoldingTasks: () => new Set([t.conversation.id]),
    stillToRun: (taskId) => taskId === "task_1",
    settleLost: () => {},
  });
  const turnEvents: { kind: "start" | "end"; seq: number }[] = [];
  t.conversations.hearTurnsWith({
    turnStarted: (_cid, seq) => turnEvents.push({ kind: "start", seq }),
    turnEnded: (_cid, seq) => turnEvents.push({ kind: "end", seq }),
  });
  const turn1 = t.conversations.send(t.conversation.id, "Brought task 1", [], { broughtTaskId: "task_1" });
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Steer follow-up");
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(turnEvents).toEqual([{ kind: "start", seq: turnEvents[0]!.seq }]);
  expect(t.conversations.broughtTasksInHand(t.conversation.id)).toEqual(["task_1"]);
  const userMessages = t
    .events()
    .flatMap(({ event }) => (event.type === "user-message" ? [{ text: event.text, broughtTaskId: event.broughtTaskId }] : []));
  expect(userMessages).toEqual([
    { text: "Brought task 1", broughtTaskId: "task_1" },
    { text: "Steer follow-up", broughtTaskId: undefined },
  ]);
  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer follow-up");

  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
  expect(turnEvents).toEqual([
    { kind: "start", seq: turnEvents[0]!.seq },
    { kind: "end", seq: turnEvents[0]!.seq },
  ]);
  expect(t.conversations.broughtTasksInHand(t.conversation.id)).toEqual([]);
});

test("21. steering an own room agent or brought-agent followup emits one turnStarted and one turnEnded at Turn 1's seq, even across repeated steers", async () => {
  for (const initialOptions of [{ roomMessageId: "room_msg_1" }, { fromScript: true }] as const) {
    const t = makeHarnessTest("antigravity");
    const turnEvents: { kind: "start" | "end"; seq: number }[] = [];
    t.conversations.hearTurnsWith({
      turnStarted: (_cid, seq) => turnEvents.push({ kind: "start", seq }),
      turnEnded: (_cid, seq) => turnEvents.push({ kind: "end", seq }),
    });

    const turn1 = t.conversations.send(t.conversation.id, "Initial prompt", [], initialOptions);
    await until(() => t.prompts.length === 1);
    const seq1 = turnEvents[0]!.seq;

    // A queued roomMessageId must not cancel-steer Turn 1.
    await t.conversations.send(t.conversation.id, "Next room prompt", [], { roomMessageId: "room_msg_2" });
    await Bun.sleep(40);
    expect(t.cancels).toEqual([]);

    // First steer continues Turn 1 seamlessly.
    await t.conversations.send(t.conversation.id, "Steer 1");
    await until(() => t.prompts.length === 2);
    await turn1;
    expect(turnEvents).toEqual([{ kind: "start", seq: seq1 }]);

    // Second steer continues the same logical turn again.
    await t.conversations.send(t.conversation.id, "Steer 2");
    await until(() => t.prompts.length === 3);
    expect(turnEvents).toEqual([{ kind: "start", seq: seq1 }]);
    expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["Next room prompt"]);

    // Ending Turn 3 fires turnEnded ONCE with Turn 1's seq, then starts the queued room prompt cleanly.
    t.endPrompt(2, "end_turn");
    await until(() => t.prompts.length === 4);
    expect(turnEvents.filter((e) => e.kind === "end")).toEqual([{ kind: "end", seq: seq1 }]);
    expect(turnEvents.filter((e) => e.kind === "start")).toHaveLength(2);

    t.endPrompt(3, "end_turn");
    await until(() => !t.running());
    expect(turnEvents.filter((e) => e.kind === "end")).toHaveLength(2);
    expect(turnEvents.filter((e) => e.kind === "end")[1]!.seq).toBe(turnEvents.filter((e) => e.kind === "start")[1]!.seq);
  }
});

test("22. harness.cancel() rejecting resets stopping and stoppedToSteer so subsequent steering or Stop still works", async () => {
  const t = makeHarnessTest("antigravity", { failCancelOnce: true });
  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "Steer after failed cancel");
  await until(() => t.cancels.length === 1);
  await Bun.sleep(30);

  expect(t.running()).toBe(true);
  expect(t.runtime().turn?.stopping).toBe(false);
  expect(t.runtime().turn?.stoppedToSteer).toBe(false);

  // Another steer attempt (e.g. a second queued message) succeeds now that flags were reset.
  await t.conversations.send(t.conversation.id, "Second steer");
  await until(() => t.cancels.length === 2);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer after failed cancel\n\nSecond steer");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("23. natural end_turn racing with in-flight cancel-steer ends Turn 1 cleanly and still sends queued steer next", async () => {
  const t = makeHarnessTest("antigravity", { delayCancel: true });
  const turnEvents: { kind: "start" | "end"; seq: number }[] = [];
  t.conversations.hearTurnsWith({
    turnStarted: (_cid, seq) => turnEvents.push({ kind: "start", seq }),
    turnEnded: (_cid, seq) => turnEvents.push({ kind: "end", seq }),
  });

  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  await t.conversations.send(t.conversation.id, "After turn msg", [], { afterTurn: true });
  await t.conversations.send(t.conversation.id, "Steer msg");
  await until(() => t.cancels.length === 1);

  // Model finishes naturally before cancel() resolves.
  t.endPrompt(0, "end_turn");
  await turn1;
  await until(() => t.prompts.length === 2);
  t.releaseCancel();

  const turn1End = t.events().find((e) => e.event.type === "turn-end");
  expect(turn1End?.event).toMatchObject({ type: "turn-end", stopReason: "end_turn" });
  expect((turn1End?.event as { stoppedToSteer?: true }).stoppedToSteer).toBeUndefined();
  expect(turnEvents.filter((e) => e.kind === "end")).toEqual([{ kind: "end", seq: turnEvents[0]!.seq }]);
  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer msg");
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["After turn msg"]);

  t.endPrompt(1, "end_turn");
  await until(() => t.prompts.length === 3);
  t.endPrompt(2, "end_turn");
  await until(() => !t.running());
});

test("24. combining multiple queued steer messages preserves imageIds across extraMessages", async () => {
  const t = makeHarnessTest("antigravity", {
    images: {
      contentBlock: async (_cid, imageId) => ({ type: "text", text: `[image:${imageId}]` }),
    },
  });
  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  t.emit({ sessionUpdate: "tool_call", toolCallId: "call_img", title: "run_command", kind: "execute", status: "in_progress" });
  await t.conversations.send(t.conversation.id, "First steer", ["img_1"]);
  await t.conversations.send(t.conversation.id, "Second steer", ["img_2", "img_3"]);

  t.emit({ sessionUpdate: "tool_call_update", toolCallId: "call_img", status: "completed" });
  await until(() => t.prompts.length === 2);
  await turn1;

  const blocks = t.prompts[1]!.prompt.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text);
  expect(blocks).toEqual(["First steer\n\nSecond steer", "[image:img_1]", "[image:img_2]", "[image:img_3]"]);

  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("25. pollAntigravitySubagents wakes cancel-steer when hasActive flips true -> false without emitting a transition", async () => {
  const t = makeHarnessTest("antigravity");
  const { Database } = await import("bun:sqlite");
  const appDataDir = join(scratch, `agy-poll-${crypto.randomUUID()}`);
  mkdirSync(appDataDir, { recursive: true });
  t.internals.antigravityAppDataDirOf = () => appDataDir;
  const db = new Database(join(appDataDir, "conversation_summaries.db"));
  db.run(
    `CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT NOT NULL,
      status TEXT NOT NULL,
      not_fully_idle INTEGER DEFAULT 0,
      has_waiting_steps INTEGER DEFAULT 0,
      killed INTEGER DEFAULT 0,
      step_count INTEGER DEFAULT 0
    )`,
  );
  db.close();

  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  // send_message to an unresolvable recipient marks tracker active, blocking cancel-steer.
  t.emit({
    sessionUpdate: "tool_call",
    toolCallId: "call_send_unknown",
    name: "send_message",
    title: "send_message",
    status: "in_progress",
    rawInput: { Recipient: "nonexistent-child-id" },
  } as never);
  t.emit({ sessionUpdate: "tool_call_update", toolCallId: "call_send_unknown", status: "completed" });

  await t.conversations.send(t.conversation.id, "Steer after unresolvable recipient");
  await Bun.sleep(40);
  expect(t.cancels).toEqual([]);

  // Poll 1: still in grace window. Poll 2: pruned with transitions = [] -> must wake steering!
  t.pollSubagents(false);
  await Bun.sleep(20);
  expect(t.cancels).toEqual([]);

  t.pollSubagents(false);
  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer after unresolvable recipient");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
});

test("26. if steer queue empties before sendNextQueuedMessage runs while an afterTurn message remains, Turn 1 settles cleanly before afterTurn starts", async () => {
  const t = makeHarnessTest("antigravity");
  const activities: { kind: string; ended?: string }[] = [];
  t.conversations.hearActivityWith((_cid, activity) => {
    if (activity.kind === "turn-started" || activity.kind === "turn-ended") activities.push(activity as { kind: string; ended?: string });
  });
  const turnEvents: { kind: "start" | "end"; seq: number }[] = [];
  t.conversations.hearTurnsWith({
    turnStarted: (_cid, seq) => turnEvents.push({ kind: "start", seq }),
    turnEnded: (_cid, seq) => turnEvents.push({ kind: "end", seq }),
  });

  const turn1 = t.conversations.send(t.conversation.id, "Turn 1");
  await until(() => t.prompts.length === 1);

  t.emit({ sessionUpdate: "tool_call", toolCallId: "call_hold", title: "run_command", kind: "execute", status: "in_progress" });
  await t.conversations.send(t.conversation.id, "After turn only", [], { afterTurn: true });
  await t.conversations.send(t.conversation.id, "Steer that vanishes");

  // Simulate the steer message being removed after continuingWithSteer was latched (right before sendNextQueuedMessage).
  const steerId = t.conversations.get(t.conversation.id).queuedMessages[1]!.id;
  const origTurnIsOver = (t.internals as unknown as { turnIsOver: (...args: unknown[]) => void }).turnIsOver.bind(t.internals);
  let removed = false;
  (t.internals as unknown as { turnIsOver: (...args: unknown[]) => void }).turnIsOver = (...args: unknown[]) => {
    if (!removed) {
      removed = true;
      t.conversations.removeQueuedMessage(t.conversation.id, steerId);
    }
    return origTurnIsOver(...args);
  };

  t.emit({ sessionUpdate: "tool_call_update", toolCallId: "call_hold", status: "completed" });
  await until(() => t.prompts.length === 2);
  await turn1;

  // Turn 1's turn-ended and turnsHeard.turnEnded must have fired BEFORE the afterTurn turn started!
  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("After turn only");
  expect(activities).toEqual([
    { kind: "turn-started" },
    { kind: "turn-ended", ended: "stopped" },
    { kind: "turn-started" },
  ]);
  expect(turnEvents).toEqual([
    { kind: "start", seq: turnEvents[0]!.seq },
    { kind: "end", seq: turnEvents[0]!.seq },
    { kind: "start", seq: turnEvents[2]!.seq },
  ]);

  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
  expect(activities).toEqual([
    { kind: "turn-started" },
    { kind: "turn-ended", ended: "stopped" },
    { kind: "turn-started" },
    { kind: "turn-ended", ended: "finished" },
  ]);
});
