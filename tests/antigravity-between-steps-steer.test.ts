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
    {} as never,
    {} as never,
    new SystemNotifications(store, hub),
  );
  const internals = conversations as unknown as {
    agentProcesses: Map<string, unknown>;
    sessions: { bind(conversationId: string, sessionId: string): void };
    runtime(conversationId: string): {
      running: boolean;
      turn?: { promptSent?: { text: string; sentAt: number }; stopping?: boolean; stoppedToSteer?: boolean };
      subagentTasksAtWork: Set<string>;
      antigravitySubagents?: import("../host/antigravity-subagents.ts").AntigravitySubagentLinks;
      antigravitySubagentTracker?: import("../host/antigravity-subagents.ts").AntigravitySubagentTracker;
    };
    handleSessionUpdate(notification: SessionNotification): void;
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
    prompts,
    steered,
    cancels,
    deliveredReplies,
    releaseCancel: () => cancelGate.resolve(),
    runtime: () => internals.runtime(conversation.id),
    running: () => internals.runtime(conversation.id).running,
    emit: (update: SessionNotification["update"]) => internals.handleSessionUpdate({ sessionId, update }),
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

test("11. brought task still calls turnsHeard.turnEnded for Turn 1 and stale broughtTaskId does not set stoppedToSteer", async () => {
  const t = makeHarnessTest("antigravity");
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

  expect(turnEvents.filter((e) => e.kind === "start")).toHaveLength(2);
  expect(turnEvents.filter((e) => e.kind === "end")).toHaveLength(1);
  expect(turnEvents.find((e) => e.kind === "end")!.seq).toBe(turnEvents[0]!.seq);

  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
  expect(turnEvents.filter((e) => e.kind === "end")).toHaveLength(2);

  // Stale broughtTaskId queued while running must not set continuingWithSteer / stoppedToSteer.
  const t2 = makeHarnessTest("antigravity");
  t2.conversations.followsBroughtTasksOf({
    conversationsHoldingTasks: () => new Set(),
    stillToRun: (taskId) => taskId !== "stale_task",
    settleLost: () => {},
  });
  const turnA = t2.conversations.send(t2.conversation.id, "Active turn");
  await until(() => t2.prompts.length === 1);

  await t2.conversations.send(t2.conversation.id, "Stale brought task", [], { broughtTaskId: "stale_task" });
  await until(() => t2.cancels.length === 1);
  await turnA;

  const turnEnds = t2.events().filter((e) => e.event.type === "turn-end");
  expect(turnEnds).toHaveLength(1);
  expect((turnEnds[0]!.event as { stoppedToSteer?: true }).stoppedToSteer).toBeUndefined();
  expect(t2.prompts).toHaveLength(1);
  expect(buildTimeline(t2.events()).filter((b) => b.kind === "notice" && b.about.kind === "turn-ended")).toHaveLength(1);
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

test("13. pendingPermissions blocks cancel-steer and resumes once the permission settles", async () => {
  const t = makeHarnessTest("antigravity");
  const turn1 = t.conversations.send(t.conversation.id, "Needs permission");
  await until(() => t.prompts.length === 1);

  const settle = t.waitForUser("perm_call_1");
  await t.conversations.send(t.conversation.id, "Steer after permission");
  await Bun.sleep(40);

  expect(t.cancels).toEqual([]);
  expect(t.conversations.get(t.conversation.id).queuedMessages.map((m) => m.text)).toEqual(["Steer after permission"]);

  settle("allow_once");
  await until(() => t.cancels.length === 1);
  await until(() => t.prompts.length === 2);
  await turn1;

  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer after permission");
  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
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

test("20. a brought task steered mid-turn stays one task: turn 1's turnEnded waits, turn 2 carries the task and finishes it", async () => {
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

  expect(turnEvents.filter((e) => e.kind === "start")).toHaveLength(2);
  expect(turnEvents.filter((e) => e.kind === "end")).toHaveLength(0);
  const userMessages = t
    .events()
    .flatMap(({ event }) => (event.type === "user-message" ? [{ text: event.text, broughtTaskId: event.broughtTaskId }] : []));
  expect(userMessages).toEqual([
    { text: "Brought task 1", broughtTaskId: "task_1" },
    { text: "Steer follow-up", broughtTaskId: "task_1" },
  ]);
  expect(textOfPrompt(t.prompts[1]!.prompt)).toBe("Steer follow-up");

  t.endPrompt(1, "end_turn");
  await until(() => !t.running());
  const ends = turnEvents.filter((e) => e.kind === "end");
  expect(ends).toHaveLength(1);
  expect(ends[0]!.seq).toBe(turnEvents[1]!.seq);
});
