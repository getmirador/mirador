import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { CanvasService } from "../host/canvas/service.ts";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";

const scratch = mkdtempSync(join(tmpdir(), "at-work-for-a-restart-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const QUESTION_CALL = "toolu_question";

/** An agent whose turns run until cancelled. */
function hangingAgent() {
  const prompted = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const agent = {
    spec: { id: "opencode", label: "opencode" },
    start: async () => ({}),
    newSession: async () => ({ sessionId: `session-${crypto.randomUUID()}` }),
    prompt: async () => {
      prompted.resolve();
      await cancelled.promise;
      return { stopReason: "cancelled" };
    },
    cancel: async () => cancelled.resolve(),
    closeSession: async () => {},
    stopAsyncTask: async () => false,
  };
  return { agent, prompted: prompted.promise };
}

function serviceWith(agent: unknown) {
  const store = new Store(":memory:");
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  mkdirSync(project);
  store.saveProfile({ id: "p1", name: "Agent", harness: "opencode", environment: "", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: false, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "opencode", profileId: "p1" }, createdAt: 1 });
  const config = loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) });
  const conversations = new ConversationService(store, new Hub(), config, { mute() {}, unmute() {} } as never, {} as never, {} as never, new SystemNotifications(store, new Hub()));
  const internals = conversations as unknown as { agentProcesses: Map<string, unknown>; handleSessionUpdate: (notification: SessionNotification) => void };
  internals.agentProcesses.set("p1", agent);
  const canvas = new CanvasService(store, new Hub(), conversations, new SystemNotifications(store, new Hub()), []);
  conversations.seesAsksInToolCallsWith((conversationId, toolCallId) => canvas.asksInToolCall(conversationId, toolCallId));
  const report = (conversationId: string, update: SessionUpdate) => internals.handleSessionUpdate({ sessionId: store.findConversation(conversationId)!.acpSessionId!, update });
  const callsTool = (conversationId: string, toolCallId: string) => report(conversationId, { sessionUpdate: "tool_call", toolCallId, title: toolCallId, status: "in_progress" });
  const asks = (conversationId: string, toolCallId?: string) => {
    const question = canvas.openAsk(conversationId, { question: "Which one?", options: [{ label: "This" }, { label: "That" }] }, { awaitsToolResult: true });
    void canvas.waitForAnswerDuringTurn(question, new AbortController().signal, null, toolCallId).catch(() => {});
    return question.id;
  };
  return { conversations, canvas, report, callsTool, asks };
}

async function turnAtWork() {
  const { agent, prompted } = hangingAgent();
  const service = serviceWith(agent);
  const { id } = service.conversations.create("w1");
  const turnEnded = service.conversations.send(id, "Fix the build");
  await prompted;
  const stopTurn = async () => {
    await service.conversations.cancel(id);
    await turnEnded;
  };
  return { ...service, id, stopTurn };
}

async function turnThatOnlyAsks() {
  const turn = await turnAtWork();
  turn.callsTool(turn.id, QUESTION_CALL);
  return { ...turn, questionId: turn.asks(turn.id, QUESTION_CALL) };
}

test("a turn is at work until it ends", async () => {
  const { conversations, id, stopTurn } = await turnAtWork();
  expect(conversations.atWorkForARestart()).toEqual([id]);
  await stopTurn();
  expect(conversations.atWorkForARestart()).toEqual([]);
});

test("a turn that only waits for the user's answer isn't, until the answer comes", async () => {
  const { conversations, canvas, id, questionId } = await turnThatOnlyAsks();
  expect(conversations.atWorkForARestart()).toEqual([]);
  canvas.answer(questionId, { label: "This" });
  await Bun.sleep(0);
  expect(conversations.atWorkForARestart()).toEqual([id]);
});

test("one that runs another tool beside its question is at work", async () => {
  const { conversations, callsTool, id } = await turnThatOnlyAsks();
  callsTool(id, "toolu_build");
  expect(conversations.atWorkForARestart()).toEqual([id]);
});

test("one whose question isn't the tool call it has open is at work, as a form or another agent's question is", async () => {
  const { conversations, callsTool, asks, id } = await turnAtWork();
  callsTool(id, "toolu_build");
  asks(id);
  expect(conversations.atWorkForARestart()).toEqual([id]);
});

test("one that a message is queued behind is at work, as the restart would send that past the question", async () => {
  const { conversations, id } = await turnThatOnlyAsks();
  await conversations.send(id, "And the docs");
  expect(conversations.atWorkForARestart()).toEqual([id]);
});

test("one whose answers are to come as the next message is at work, as it goes on without them", async () => {
  const { conversations, id } = await turnThatOnlyAsks();
  conversations.setAskMode(id, "next-message");
  expect(conversations.atWorkForARestart()).toEqual([id]);
});

test("one that another conversation waits for is at work, as that would hear it ended", async () => {
  const { agent, prompted } = hangingAgent();
  const { conversations, callsTool, asks } = serviceWith(agent);
  const caller = conversations.create("w1");
  const { id } = conversations.startBeside(caller.id, "board", "Agent", "Review the change");
  await prompted;
  callsTool(id, QUESTION_CALL);
  asks(id, QUESTION_CALL);
  expect(conversations.atWorkForARestart()).toEqual([id]);
});

test("a background task is at work after its turn, until it ends or the agent turns out to have lost it", async () => {
  const { conversations, report, id, stopTurn } = await turnAtWork();
  const spawn = (asyncTaskId: string) => report(id, { sessionUpdate: "async_task_spawned", asyncTaskId, name: "Dev server", taskType: "local_bash", description: "Dev server", showInTranscript: true, canStop: true } as never);
  spawn("t1");
  spawn("t2");
  await stopTurn();
  expect(conversations.atWorkForARestart()).toEqual([id]);
  report(id, { sessionUpdate: "async_task_state_update", asyncTaskId: "t1", state: "completed" } as never);
  expect(conversations.atWorkForARestart()).toEqual([id]);
  await conversations.stopAsyncTask(id, "t2");
  expect(conversations.atWorkForARestart()).toEqual([]);
});

test("an agent's update is at work until its updater exits", async () => {
  const { conversations } = serviceWith(hangingAgent().agent);
  const updater = Promise.withResolvers<number>();
  conversations.whileUpdatingAgent("opencode", "opencode", () => ({ exited: updater.promise }));
  expect(conversations.atWorkForARestart()).toEqual(["opencode"]);
  updater.resolve(1);
  await Bun.sleep(0);
  expect(conversations.atWorkForARestart()).toEqual([]);
});
