import { describe, expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { ASK_IN_CANVAS } from "../host/canvas/reply-check.ts";
import { answerSpan, askedFromCommandLine, withoutAskFraming } from "../host/command-line-asks.ts";
import { CommandLineConversations, MOST_ASKED_AT_WORK } from "../host/command-line-conversations.ts";
import { ConversationSearch } from "../host/search.ts";
import { Store } from "../host/store.ts";
import { replyOf } from "../shared/last-words.ts";
import type { Conversation, ConversationEvent, StoredEvent, UsageLimitWait, WaitingFor } from "../shared/model.ts";

const stored = (...events: ConversationEvent[]): StoredEvent[] => events.map((event, index) => ({ seq: index + 1, at: (index + 1) * 1000, event }));
const agentText = (text: string): ConversationEvent => ({ type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } as SessionUpdate });
const asked = (task: string, more: { continuesTurn?: true } = {}): ConversationEvent => ({ type: "user-message", text: askedFromCommandLine(task), fromScript: true, ...more });
const typed = (text: string): ConversationEvent => ({ type: "user-message", text });
const fromScript = (text: string): ConversationEvent => ({ type: "user-message", text, fromScript: true });
const fromMirador = (text: string): ConversationEvent => ({ type: "user-message", text, fromScript: true, fromMirador: true });
const turnEnd: ConversationEvent = { type: "turn-end", stopReason: "end_turn" };
const stopped: ConversationEvent = { type: "turn-end", stopReason: "cancelled" };

/** The answer `mirador ask` gives from these events, and whether other work began after it. */
function answerOf(events: StoredEvent[], after?: number) {
  const span = answerSpan(events, after);
  if (!span) return null;
  const turns = events.filter(({ seq }) => seq >= span.from && (span.until === null || seq < span.until));
  return { ...replyOf(turns), otherWorkBegan: span.until !== null };
}

describe("the answer to an ask", () => {
  test("is the agent's last message in the turn the ask began", () => {
    const events = stored(asked("how many?"), agentText("Counting."), { type: "acp", update: { sessionUpdate: "tool_call", toolCallId: "t", title: "ls", status: "completed" } }, agentText("42 files."), turnEnd);
    expect(answerOf(events, 0)).toEqual({ text: "42 files.", ended: "finished", otherWorkBegan: false });
  });

  test("goes on through the turns a job's end, Mirador's nudge or a plugin's message brings", () => {
    const events = stored(
      asked("build it"),
      agentText("Waiting for the build."),
      turnEnd,
      fromScript("The build ended."),
      agentText("Now the tests:"),
      turnEnd,
      fromMirador("Continue where you left off."),
      agentText("Waiting for a reviewer."),
      turnEnd,
      { type: "user-message", text: "The review passed.", fromPlugin: "Delegate" },
      agentText("All done."),
      turnEnd,
    );
    expect(answerOf(events, 0)).toEqual({ text: "All done.", ended: "finished", otherWorkBegan: false });
  });

  test("ends where the owner's next message starts a turn", () => {
    const events = stored(asked("how many?"), agentText("42."), turnEnd, typed("and now?"), agentText("43."), turnEnd);
    expect(answerOf(events, 0)).toEqual({ text: "42.", ended: "finished", otherWorkBegan: true });
  });

  test("keeps a turn the owner's message joined while it ran", () => {
    const events = stored(asked("check a"), agentText("Looking."), typed("check b too"), agentText("Both are fine."), turnEnd);
    expect(answerOf(events, 0)).toEqual({ text: "Both are fine.", ended: "finished", otherWorkBegan: false });
  });

  test("goes on through the owner's answer to a question the agent asked on the canvas", () => {
    const events = stored(asked("tidy up"), agentText("I asked on the canvas."), turnEnd, { type: "user-message", text: "Yes, delete them", answersQuestion: "q1" }, agentText("Deleted."), turnEnd);
    expect(answerOf(events, 0)).toEqual({ text: "Deleted.", ended: "finished", otherWorkBegan: false });
  });

  test("ends before Mirador's canvas follow-up, whose reply would replace it", () => {
    const events = stored(asked("choose one"), agentText("Which one?"), turnEnd, fromMirador(ASK_IN_CANVAS), agentText("Asked on the canvas."), turnEnd);
    expect(answerOf(events, 0)).toEqual({ text: "Which one?", ended: "finished", otherWorkBegan: true });
  });

  test("is that of the first ask after `after`, or without it of the latest ask", () => {
    const events = stored(asked("first"), agentText("one"), turnEnd, asked("second"), agentText("two"), turnEnd);
    expect(answerOf(events, 0)).toEqual({ text: "one", ended: "finished", otherWorkBegan: true });
    expect(answerOf(events, 3)?.text).toBe("two");
    expect(answerOf(events)?.text).toBe("two");
  });

  test("is the whole of a turn carried on after a restart, which repeats the ask", () => {
    const events = stored(asked("long job"), agentText("Half done."), stopped, asked("long job", { continuesTurn: true }), agentText("All done."), turnEnd);
    expect(answerSpan(events)).toEqual({ from: 1, until: null });
    expect(answerOf(events)).toEqual({ text: "All done.", ended: "finished", otherWorkBegan: false });
    expect(answerSpan(events, 1)).toBeNull();
  });

  test("says how a turn the user stopped or an error cut short ended", () => {
    expect(answerOf(stored(asked("a"), stopped), 0)).toEqual({ text: null, ended: "stopped", otherWorkBegan: false });
    expect(answerOf(stored(asked("a"), { type: "error", message: "overloaded", endsTurn: true }), 0)).toEqual({ text: null, ended: "failed", problem: "overloaded", otherWorkBegan: false });
  });

  test("is nowhere without an ask", () => {
    expect(answerSpan(stored(typed("hello"), agentText("hi"), turnEnd))).toBeNull();
    expect(answerSpan(stored(typed(askedFromCommandLine("pasted by the owner")), agentText("hi"), turnEnd))).toBeNull();
  });

  test("is framed so that no task runs as a command", () => {
    expect(askedFromCommandLine("/clear").startsWith("/")).toBe(false);
    expect(withoutAskFraming(askedFromCommandLine("two\n\nparagraphs"))).toBe("two\n\nparagraphs");
    expect(withoutAskFraming("two\n\nparagraphs")).toBe("two\n\nparagraphs");
  });
});

const TOKEN = "supersecretvalue123";
const HASH = "0123456789abcdef0123456789abcdef01234567";

/** The command line's side of a host over a real store, its conversations at work only as the test says. */
function host() {
  const store = new Store(":memory:");
  const saveProfile = (id: string, name: string, environment = "") =>
    store.saveProfile({ id, name, harness: "claude", environment, prelaunch: "", model: null, mode: null, effort: null, bypassPermissions: false, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 });
  saveProfile("p1", "Work", `API_TOKEN=${TOKEN}`);
  saveProfile("p2", "Other");
  const addWorkspace = (id: string, name: string, path: string, forBroughtAgents?: true) =>
    store.insertWorkspace({ id, name, path, defaultLaunch: { harness: "claude", profileId: "p1" }, createdAt: 1, ...(forBroughtAgents && { forBroughtAgents }) });
  addWorkspace("w1", "mirador", "/home/me/mirador");
  addWorkspace("w2", "site", "/home/me/a/site");
  addWorkspace("w3", "Site", "/home/me/b/site");
  addWorkspace("wb", "brought", "/home/me/brought", true);

  const working = new Set<string>();
  const waiting = new Map<string, WaitingFor>();
  const statuses = new Map<string, Pick<Conversation, "status" | "statusDetail">>();
  const usageLimits = new Map<string, UsageLimitWait>();
  const sent: { conversationId: string; text: string; fromScript?: boolean }[] = [];
  const started: { workspaceId: string; prompt: string; title: string; profile?: string }[] = [];
  const overlaid = (conversation: Conversation): Conversation => ({ ...conversation, waitingFor: waiting.get(conversation.id) ?? null, usageLimit: usageLimits.get(conversation.id) ?? null, ...statuses.get(conversation.id) });
  const insert = (id: string, fields: Partial<Conversation> = {}) =>
    store.insertConversation({
      id,
      workspaceId: "w1",
      harness: "claude",
      profileId: "p1",
      title: id,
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
      configOptions: [],
      createdAt: 1,
      updatedAt: 1,
      ...fields,
    });
  const commandLine = new CommandLineConversations(
    store,
    {
      list: () => store.listConversations().map(overlaid),
      get: (id: string) => overlaid(store.findConversation(id)!),
      send: async (conversationId: string, text: string, _images?: string[], options?: { fromScript?: boolean }) => {
        sent.push({ conversationId, text, fromScript: options?.fromScript });
        working.add(conversationId);
      },
      startFromScript: async (workspaceId, prompt, title, profile) => {
        await Bun.sleep(1);
        const conversation = insert(`new-${started.length + 1}`, { workspaceId, title });
        started.push({ workspaceId, prompt, title, profile: profile?.name });
        working.add(conversation.id);
        return conversation;
      },
      moreIsToCome: (id: string) => working.has(id),
    },
    new ConversationSearch(store),
    { browserToken: "the-browser-token", scriptToken: "the-script-token" },
  );
  const say = (conversationId: string, ...events: ConversationEvent[]) => events.forEach((event) => store.appendEvent(conversationId, event));
  return { store, commandLine, insert, say, working, waiting, statuses, usageLimits, sent, started };
}

const noSuch = (id: string) => `There is no conversation ${id} in this Mirador.`;

describe("the command line's conversations", () => {
  test("leave out those that work for a room, as if there were none", async () => {
    const { commandLine, insert, say } = host();
    insert("mine");
    insert("of-a-room", { roomId: "r1" });
    insert("brought", { broughtIntoRoom: true });
    insert("in-rooms-workspace", { worksInRoomsWorkspace: true });
    insert("in-brought-folder", { workspaceId: "wb" });
    for (const id of ["of-a-room", "brought", "in-rooms-workspace", "in-brought-folder"]) say(id, typed("a secret plan"), turnEnd);
    expect(commandLine.list().conversations.map(({ id }) => id)).toEqual(["mine"]);
    expect(commandLine.list({ search: "secret plan" }).conversations).toEqual([]);
    for (const id of ["of-a-room", "brought", "in-rooms-workspace", "in-brought-folder", "nowhere"]) {
      expect(() => commandLine.read(id)).toThrow(noSuch(id));
      expect(() => commandLine.ask(id, { task: "go" })).toThrow(noSuch(id));
      expect(() => commandLine.reply(id)).toThrow(noSuch(id));
    }
    expect(() => commandLine.list({ workspace: "brought" })).toThrow("There is no workspace brought; the workspaces are Site, site, mirador.");
    await expect(commandLine.start({ workspace: "wb", task: "go" })).rejects.toThrow("There is no workspace wb");
  });

  test("are listed with the last active first, each with its state", () => {
    const { commandLine, insert, say, working, waiting, statuses } = host();
    insert("older", { createdAt: 10 });
    insert("newer", { createdAt: 20 });
    insert("asks", { createdAt: 5, profileId: null });
    insert("broken", { createdAt: 4 });
    insert("unseen", { createdAt: 3, workspaceId: "w2" });
    say("older", typed("hello"), turnEnd);
    working.add("newer");
    waiting.set("asks", "question");
    working.add("asks");
    statuses.set("broken", { status: "error", statusDetail: "no such agent" });
    waiting.set("unseen", "finished");
    const listed = commandLine.list().conversations;
    expect(listed.map(({ id, state }) => [id, state])).toEqual([
      ["older", "idle"],
      ["newer", "working"],
      ["asks", "needs you"],
      ["broken", "failed"],
      ["unseen", "idle"],
    ]);
    expect(listed[1]).toEqual({ id: "newer", title: "newer", workspace: "mirador", profile: "Work", state: "working", lastActivity: 20 });
    expect(listed[2]!.profile).toBe("Claude Code");
    expect(commandLine.list({ workspace: "w2" }).conversations.map(({ id }) => id)).toEqual(["unseen"]);
    expect(commandLine.list({ search: "hello" }).conversations.map(({ id }) => id)).toEqual(["older"]);
    expect(() => commandLine.list({ search: "h" })).toThrow("Search for at least 2 characters.");
  });

  test("are listed 50 at most, saying how many are left out", () => {
    const { commandLine, insert } = host();
    Array.from({ length: 53 }, (_, index) => insert(`c${index}`, { createdAt: index + 1 }));
    const { conversations, leftOut } = commandLine.list();
    expect(conversations).toHaveLength(50);
    expect(conversations[0]!.id).toBe("c52");
    expect(leftOut).toBe(3);
  });

  test("start in the workspace named by id, folder or name, on the profile named", async () => {
    const { commandLine, started } = host();
    for (const workspace of ["w1", "/home/me/mirador", "/home/me/mirador/", "MIRADOR"]) await commandLine.start({ workspace, task: "go" });
    expect(started.map(({ workspaceId }) => workspaceId)).toEqual(["w1", "w1", "w1", "w1"]);
    await expect(commandLine.start({ workspace: "site", task: "go" })).rejects.toThrow("More than one workspace is named site; give one's folder instead: /home/me/b/site, /home/me/a/site.");
    await expect(commandLine.start({ workspace: "nothing", task: "go" })).rejects.toThrow("There is no workspace nothing; the workspaces are Site, site, mirador.");
    await expect(commandLine.start({ workspace: "w1", profile: "nobody", task: "go" })).rejects.toThrow("the profiles are Other, Work");
  });

  test("are titled with the task's first line unless given a title, and sent the task framed", async () => {
    const { commandLine, started } = host();
    expect(await commandLine.start({ workspace: "mirador", profile: "other", task: "\n  Fix the tests\nall of them" })).toEqual({ conversationId: "new-1", after: 0 });
    await commandLine.start({ workspace: "mirador", title: " Nightly ", task: "run" });
    expect(started).toEqual([
      { workspaceId: "w1", prompt: askedFromCommandLine("\n  Fix the tests\nall of them"), title: "Fix the tests", profile: "Other" },
      { workspaceId: "w1", prompt: askedFromCommandLine("run"), title: "Nightly", profile: undefined },
    ]);
  });

  test("refuse a task that is empty or not text", async () => {
    const { commandLine, insert } = host();
    insert("mine");
    for (const request of [null, {}, { task: "  \n" }]) expect(() => commandLine.ask("mine", request)).toThrow("The task is empty.");
    expect(() => commandLine.ask("mine", { task: 7 })).toThrow('"task" must be text.');
    await expect(commandLine.start({ workspace: ["w1"], task: "go" })).rejects.toThrow('"workspace" must be text.');
    await expect(commandLine.start({ task: "go" })).rejects.toThrow("Name the workspace.");
  });

  test("are asked only while idle and not waiting for the owner", () => {
    const { commandLine, insert, say, working, waiting, sent } = host();
    insert("mine");
    say("mine", typed("hello"), turnEnd);
    for (const waitsFor of ["permission", "question", "network"] as const) {
      waiting.set("mine", waitsFor);
      expect(() => commandLine.ask("mine", { task: "go" })).toThrow("Conversation mine waits for you: answer it in Mirador first.");
    }
    waiting.set("mine", "finished");
    working.add("mine");
    expect(() => commandLine.ask("mine", { task: "go" })).toThrow("Conversation mine is working now; try again when it is done, or start a new one with --workspace.");
    working.delete("mine");
    expect(commandLine.ask("mine", { task: "go" })).toEqual({ conversationId: "mine", after: 2 });
    expect(sent).toEqual([{ conversationId: "mine", text: askedFromCommandLine("go"), fromScript: true }]);
  });

  test(`work at most ${MOST_ASKED_AT_WORK} at once, however many asks arrive together`, async () => {
    const { commandLine, insert, working } = host();
    const together = await Promise.allSettled(Array.from({ length: MOST_ASKED_AT_WORK + 2 }, () => commandLine.start({ workspace: "w1", task: "go" })));
    expect(together.filter(({ status }) => status === "fulfilled")).toHaveLength(MOST_ASKED_AT_WORK);
    insert("mine");
    expect(() => commandLine.ask("mine", { task: "go" })).toThrow("are working now");
    await expect(commandLine.start({ workspace: "w1", task: "go" })).rejects.toThrow("are working now");
    working.delete("new-1");
    expect(commandLine.ask("mine", { task: "go" }).conversationId).toBe("mine");
  });

  test("count towards that no longer once the owner goes on in them", async () => {
    const { commandLine, say } = host();
    const started = await Promise.all(Array.from({ length: MOST_ASKED_AT_WORK }, () => commandLine.start({ workspace: "w1", task: "go" })));
    started.forEach(({ conversationId }) => say(conversationId, asked("go"), agentText("Done."), turnEnd));
    await expect(commandLine.start({ workspace: "w1", task: "go" })).rejects.toThrow("are working now");
    say(started[0]!.conversationId, typed("now something else"));
    expect((await commandLine.start({ workspace: "w1", task: "go" })).conversationId).toBe("new-6");
  });

  test("answer only once nothing more is to come, or other work began", () => {
    const { commandLine, insert, say, working, waiting } = host();
    insert("mine");
    const { after } = commandLine.ask("mine", { task: "go" });
    expect(commandLine.reply("mine", after)).toEqual({ working: true, waitingFor: null, continuesAt: null });
    say("mine", asked("go"), agentText("May I?"));
    waiting.set("mine", "permission");
    expect(commandLine.reply("mine", after)).toEqual({ working: true, waitingFor: "permission", continuesAt: null });
    waiting.set("mine", "unread");
    expect(commandLine.reply("mine", after)).toEqual({ working: true, waitingFor: null, continuesAt: null });
    say("mine", agentText(" Done."), turnEnd);
    working.delete("mine");
    expect(commandLine.reply("mine", after)).toEqual({ working: false, ended: "finished", text: "May I? Done.", problem: null });
    say("mine", typed("more"));
    working.add("mine");
    expect(commandLine.reply("mine", after)).toEqual({ working: false, ended: "finished", text: "May I? Done.", problem: null });
  });

  test("wait for the owner's answer to a question that outlasts its turn", () => {
    const { commandLine, insert, say, working, waiting } = host();
    insert("mine");
    commandLine.ask("mine", { task: "tidy up" });
    say("mine", asked("tidy up"), agentText("I asked on the canvas."), turnEnd);
    working.delete("mine");
    waiting.set("mine", "question");
    expect(commandLine.reply("mine", 0)).toEqual({ working: true, waitingFor: "question", continuesAt: null });
    waiting.delete("mine");
    say("mine", { type: "user-message", text: "Yes", answersQuestion: "q1" }, agentText("Deleted."), turnEnd);
    expect(commandLine.reply("mine", 0)).toEqual({ working: false, ended: "finished", text: "Deleted.", problem: null });
  });

  test("say when they go on by themselves after a usage limit", () => {
    const { commandLine, insert, usageLimits } = host();
    insert("mine");
    commandLine.ask("mine", { task: "go" });
    usageLimits.set("mine", { resetsAt: 1_000, continuesAt: 2_000 });
    expect(commandLine.reply("mine", 0)).toEqual({ working: true, waitingFor: null, continuesAt: 2_000 });
  });

  test("answer that the turn never began, with why, when no ask reached the conversation", () => {
    const { commandLine, insert, statuses } = host();
    insert("never");
    statuses.set("never", { status: "error", statusDetail: "could not make the worktree" });
    expect(commandLine.reply("never", 0)).toEqual({ working: false, ended: "failed", text: null, problem: "could not make the worktree" });
    statuses.delete("never");
    expect(commandLine.reply("never")).toEqual({ working: false, ended: "failed", text: null, problem: "The turn never began." });
  });

  test("answer for the latest turn when no ask was ever made there", () => {
    const { commandLine, insert, say } = host();
    insert("mine");
    say("mine", typed("first"), agentText("one"), turnEnd, typed("second"), agentText("two"), turnEnd);
    expect(commandLine.reply("mine")).toEqual({ working: false, ended: "finished", text: "two", problem: null });
  });

  test("mask known secrets in what they give out, and leave paths and commit hashes", () => {
    const { commandLine, insert, say } = host();
    insert("mine", { title: `Deploy with ${TOKEN}` });
    const said = `Committed ${HASH} in /home/me/mirador/host with ${TOKEN}, the-browser-token and the-script-token.`;
    const shown = `Committed ${HASH} in /home/me/mirador/host with •••, ••• and •••.`;
    say("mine", asked(`use ${TOKEN}`), agentText(said), turnEnd);
    const read = commandLine.read("mine");
    expect(read.title).toBe("Deploy with •••");
    expect(read.text).toBe(`User: ${askedFromCommandLine("use •••")}\n\nAssistant: ${shown}`);
    expect(commandLine.list().conversations[0]!.title).toBe("Deploy with •••");
    expect(commandLine.reply("mine", 0)).toEqual({ working: false, ended: "finished", text: shown, problem: null });
    say("mine", asked("again"), { type: "error", message: `rejected ${TOKEN}`, endsTurn: true });
    expect(commandLine.reply("mine")).toEqual({ working: false, ended: "failed", text: null, problem: "rejected •••" });
  });
});
