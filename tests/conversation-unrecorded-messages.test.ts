import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { HarnessId } from "../shared/model.ts";

const scratch = mkdtempSync(join(tmpdir(), "conversation-unrecorded-messages-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const OVERLOADED = "503 Overloaded";

/** An agent that answers every message at once, or fails on it without a word while overloaded, and writes down the texts of each message it got. */
function agentOf(name: string, harness: HarnessId) {
  const agent = { prompts: [] as string[][], overloaded: false, signedOut: false };
  let sessions = 0;
  const process = {
    spec: { id: harness, label: harness },
    start: async () => ({ agentCapabilities: { sessionCapabilities: { resume: {} } } }),
    newSession: async () => {
      if (agent.signedOut) throw new Error("Not signed in");
      return { sessionId: `${name}-session-${++sessions}`, configOptions: [] };
    },
    resumeSession: async () => ({ configOptions: [] }),
    prompt: async (_sessionId: string, prompt: ContentBlock[]) => {
      agent.prompts.push(prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])));
      if (agent.overloaded) throw new Error(OVERLOADED);
      return { stopReason: "end_turn" };
    },
    cancel: async () => {},
    closeSession: async () => {},
    stop: async () => {},
  };
  return Object.assign(agent, { process });
}

function hostOn(profiles: Record<string, HarnessId>) {
  const store = new Store(":memory:");
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  mkdirSync(project);
  const agents = Object.entries(profiles).map(([id, harness]) => {
    store.saveProfile({ id, name: id, harness, environment: "", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: false, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });
    return agentOf(id, harness);
  });
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "pi", profileId: "work" }, createdAt: 1 });
  const start = () => {
    const conversations = new ConversationService(store, new Hub(), loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) }), { mute() {}, unmute() {} } as never, {} as never, {} as never, new SystemNotifications(store, new Hub()));
    const { agentProcesses } = conversations as unknown as { agentProcesses: Map<string, unknown> };
    Object.keys(profiles).forEach((id, index) => agentProcesses.set(id, agents[index]!.process));
    conversations.resumeAfterRestart([]);
    return conversations;
  };
  return { conversations: start(), restart: start, agents };
}

async function until(condition: () => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

const isIdle = (conversations: ConversationService, id: string) => conversations.get(id).status === "idle";

test("a first message the agent failed on without a word reaches it after a host restart, once", async () => {
  const { conversations, restart, agents } = hostOn({ work: "pi" });
  const work = agents[0]!;
  const { id } = conversations.create("w1");
  work.overloaded = true;
  await conversations.send(id, "plan the parser", []);

  const overloadedStill = restart();
  await overloadedStill.send(id, "please", []);
  expect(work.prompts[1]).toEqual([expect.stringContaining("<conversation>\nUser: plan the parser\n</conversation>"), "please"]);

  work.overloaded = false;
  const restarted = restart();
  await restarted.send(id, "go on", []);
  expect(work.prompts[2]).toEqual([expect.stringContaining("<conversation>\nUser: plan the parser\n\nUser: please\n</conversation>"), "go on"]);
  await restarted.send(id, "and its tests", []);
  expect(work.prompts[3]).toEqual(["and its tests"]);
});

test("the agent the conversation moved to hears again what came before the move too", async () => {
  const { conversations, restart, agents } = hostOn({ work: "pi", spare: "opencode" });
  const spare = agents[1]!;
  const { id } = conversations.create("w1");
  await conversations.send(id, "plan the parser", []);
  await conversations.setProfile(id, "spare");
  await until(() => isIdle(conversations, id));
  spare.overloaded = true;
  await conversations.send(id, "write the parser", []);

  spare.overloaded = false;
  await restart().send(id, "go on", []);
  expect(spare.prompts[1]![0]).toContain("User: plan the parser\n\nUser: write the parser");
});

test("a side chat's first question its agent failed on reaches it after a host restart, with what the side chat is", async () => {
  const { conversations, restart, agents } = hostOn({ work: "pi" });
  const work = agents[0]!;
  const main = conversations.create("w1");
  await conversations.send(main.id, "plan the parser", []);
  work.overloaded = true;
  const sideChat = conversations.startSideChat(main.id, "What does this do");
  await until(() => work.prompts.length === 2 && isIdle(conversations, sideChat.id));
  const [sideChatBrief] = work.prompts[1]!;
  expect(sideChatBrief).toContain("User: plan the parser");

  work.overloaded = false;
  await restart().send(sideChat.id, "go on", []);
  expect(work.prompts[2]).toEqual([sideChatBrief!, expect.stringContaining("User: What does this do"), "go on"]);
});

test("a command sent first, or a message whose picture is gone, doesn't take its place", async () => {
  const { conversations, restart, agents } = hostOn({ work: "pi" });
  const work = agents[0]!;
  const { id } = conversations.create("w1");
  work.overloaded = true;
  await conversations.send(id, "plan the parser", []);
  work.overloaded = false;
  const restarted = restart();
  await restarted.send(id, "/cost", []);
  expect(work.prompts[1]).toEqual(["/cost"]);
  await restarted.send(id, "like in this picture", ["gone"]);
  expect(work.prompts).toHaveLength(2);

  await restarted.send(id, "go on", []);
  expect(work.prompts[2]).toEqual([expect.stringContaining("<conversation>\nUser: plan the parser\n</conversation>"), "go on"]);
});

test("a message that never reached the agent isn't told again, nor anything from before a /clear", async () => {
  const { conversations, restart, agents } = hostOn({ work: "pi" });
  const work = agents[0]!;
  work.signedOut = true;
  const { id } = conversations.create("w1");
  await conversations.send(id, "hello", []);
  work.signedOut = false;
  await conversations.send(id, "hello again", []);
  expect(work.prompts).toEqual([["hello again"]]);

  const cleared = conversations.create("w1");
  work.overloaded = true;
  await conversations.send(cleared.id, "plan the parser", []);
  work.overloaded = false;
  await conversations.send(cleared.id, "/clear", []);
  await until(() => isIdle(conversations, cleared.id));
  await restart().send(cleared.id, "plan the lexer", []);
  expect(work.prompts.at(-1)).toEqual(["plan the lexer"]);
});
