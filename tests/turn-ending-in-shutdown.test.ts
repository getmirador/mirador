import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../host/config.ts";
import { agentProcessKey, ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";

const scratch = mkdtempSync(join(tmpdir(), "turn-ending-in-shutdown-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const sessionId = "ses_stopped";

async function until(condition: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await Bun.sleep(5);
  }
}

/** A conversation whose agent answers nothing: its turn ends only as the agent's process stops. */
async function conversationInATurn() {
  const store = new Store(":memory:");
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  mkdirSync(project);
  const environment = `CLAUDE_CONFIG_DIR=${join(scratch, "claude")}`;
  store.saveProfile({ id: "p1", name: "p", harness: "claude", environment, prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: true, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "claude", profileId: "p1" }, createdAt: 1 });
  const config = loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) });
  const conversations = new ConversationService(store, new Hub(), config, {} as never, {} as never, {} as never, new SystemNotifications(store, new Hub()));
  const internals = conversations as unknown as {
    agentProcesses: Map<string, unknown>;
    sessions: { bind(conversationId: string, sessionId: string): void };
    runtime(conversationId: string): { running: boolean; turn?: { steered: object[]; promptSent?: object } };
  };
  const conversation = conversations.create("w1", { harness: "claude", profileId: "p1" });
  let processGone = (_error: Error) => {};
  const agent = {
    prompt: () => new Promise((_resolve, reject) => (processGone = reject)),
    cancel: async () => {},
    stop: async () => processGone(new Error("the agent process ended")),
  };
  internals.agentProcesses.set(agentProcessKey({ id: "p1", harness: "claude" }, conversation, false), agent);
  internals.sessions.bind(conversation.id, sessionId);
  const runtime = internals.runtime(conversation.id);
  Object.assign(runtime, { sessionId: Promise.resolve(sessionId), harness: agent });
  const turn = conversations.prompt(conversation.id, "Long task");
  await until(() => runtime.turn?.promptSent !== undefined);
  return { store, conversations, conversation, runtime, turn };
}

test("a message that joined a turn the shutdown ends is back in the queue before the store closes", async () => {
  const { store, conversations, conversation, runtime, turn } = await conversationInATurn();
  const joined = { text: "And this too", imageIds: [] };
  runtime.turn!.steered.push({ sessionId, steeredAt: Date.now(), messages: [joined], seqs: [], commandIds: [] });
  const errors = spyOn(console, "error").mockImplementation(() => {});

  await conversations.shutdown();
  const events = store.listEvents(conversation.id).map(({ event }) => event.type);
  const { status } = store.findConversation(conversation.id)!;
  store.close();
  await turn;
  const logged = errors.mock.calls.map((words) => words.join(" "));
  errors.mockRestore();

  expect(events).toContain("steered-messages-returned");
  expect(status).not.toBe("running");
  expect(logged.join("\n")).not.toContain("closed database");
});
