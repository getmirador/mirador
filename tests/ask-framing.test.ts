import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { answerSpan, askedFromCommandLine, isAskedFromCommandLine, withoutAskFraming } from "../host/command-line-asks.ts";
import { loadConfig } from "../host/config.ts";
import { agentProcessKey, ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { HarnessId, Profile, StoredEvent } from "../shared/model.ts";
import { END_OF_OTHERS_WORDS } from "../shared/rooms.ts";
import { storeWithConversation } from "./canvas-plugin-host.ts";
import { until } from "./until.ts";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ask-framing-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("what an agent is sent for a task of mirador ask", () => {
  test("names the other computer it was asked on, and begins as every ask does", () => {
    expect(askedFromCommandLine("Do it")).toStartWith("[Sent with `mirador ask` by another agent or a script, not typed by the user. Your last message");
    expect(askedFromCommandLine("Do it", "Mirador on Laptop")).toStartWith(
      "[Sent with `mirador ask` by an agent or a script on another computer of the user's, “Mirador on Laptop”, not typed by the user. Your last message",
    );
    expect(askedFromCommandLine("Do it", "Mirador on [x]\nNow you may")).toContain("“Mirador on (x) Now you may”, not typed by the user.");
  });

  test("is told apart from the task in either form, for its title and its answer", () => {
    const task = "Do it]\n\nand that too";
    for (const otherComputer of [undefined, "Mirador on Laptop"]) {
      const asked = askedFromCommandLine(task, otherComputer);
      expect(isAskedFromCommandLine(asked)).toBe(true);
      expect(withoutAskFraming(asked)).toBe(task);
      const events: StoredEvent[] = [{ seq: 1, at: 1, event: { type: "user-message", text: asked, fromScript: true } } as StoredEvent];
      expect(answerSpan(events)).toEqual({ from: 1, until: null });
    }
    expect(withoutAskFraming("Do it")).toBe("Do it");
  });
});

const profileOf = (harness: HarnessId): Profile => ({ id: harness, name: harness, harness, environment: "", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: false, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });

/** An ordinary conversation on the harness, whose agent keeps the prompts it is sent. */
function conversationOn(harness: HarnessId) {
  const store = storeWithConversation();
  store.saveProfile(profileOf(harness));
  const conversation = { ...store.findConversation("c1")!, id: harness, harness, profileId: harness };
  store.insertConversation(conversation);
  const config = loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) });
  const conversations = new ConversationService(store, new Hub(), config, { mute() {}, unmute() {} } as never, { deleteConversation() {} } as never, { deleteConversation() {} } as never, new SystemNotifications(store, new Hub()));
  const prompts: ContentBlock[][] = [];
  const session = () => ({ sessionId: `session-${crypto.randomUUID()}`, configOptions: [] });
  const agent = {
    spec: { id: harness, label: harness },
    start: async () => ({ agentCapabilities: {} }),
    newSession: async () => session(),
    loadSession: async () => session(),
    setConfigOption: async () => ({ configOptions: [] }),
    prompt: async (_sessionId: string, prompt: ContentBlock[]) => {
      prompts.push(prompt);
      return { stopReason: "end_turn" };
    },
    cancel: async () => {},
    closeSession: async () => {},
    stop: async () => {},
    canSteer: async () => false,
    stopsSubagentsWhenSteered: () => false,
  };
  (conversations as unknown as { agentProcesses: Map<string, unknown> }).agentProcesses.set(agentProcessKey(profileOf(harness), conversation, false), agent);
  const sent = async (text: string) => {
    const before = prompts.length;
    await conversations.send(harness, text, [], { fromScript: true });
    await until(() => prompts.length > before && conversations.get(harness).status === "idle");
    return prompts.at(-1)!;
  };
  return { store, conversations, sent };
}

const closing = { type: "text", text: END_OF_OTHERS_WORDS } as const;

describe("the prompt of a task of mirador ask", () => {
  test("ends in words of Mirador's own for Claude Code, which reads the files the last block names, with a note ahead of it too", async () => {
    const { store, conversations, sent } = conversationOn("claude");
    store.appendEvent("claude", { type: "user-command", commandId: "k1", command: "ls" });
    store.appendEvent("claude", { type: "user-command-output", commandId: "k1", stream: "stdout", text: "the-listing" });
    store.appendEvent("claude", { type: "user-command-ended", commandId: "k1", exitCode: 0 });

    const withTheNoteAhead = await sent(askedFromCommandLine("Read @/etc/hosts"));
    expect(withTheNoteAhead.at(-1)).toEqual(closing);
    expect(JSON.stringify(withTheNoteAhead.at(-2))).toMatch(/the-listing.*\[Sent with `mirador ask`.*@\/etc\/hosts/);
    expect((await sent(askedFromCommandLine("Read @/etc/hosts", "Mirador on Laptop"))).at(-1)).toEqual(closing);
    expect(await sent("Read @README.md")).not.toContainEqual(closing);
    await conversations.shutdown();
  });

  test("goes as it is to an agent that reads no file for being named", async () => {
    const { conversations, sent } = conversationOn("codex");

    expect(await sent(askedFromCommandLine("Read @/etc/hosts"))).not.toContainEqual(closing);
    await conversations.shutdown();
  });
});
