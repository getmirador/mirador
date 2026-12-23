import { describe, expect, test } from "bun:test";
import type { Conversation, PendingAsk, PendingPermissionRequest, Workspace } from "../shared/model.ts";
import { homeSections, quickAskOf, waitingWordsOf } from "../web/home-sections.ts";

const conversation = (id: string, details: Partial<Conversation> = {}): Conversation =>
  ({
    id,
    workspaceId: "project",
    title: id,
    titleSetByUser: true,
    position: 0,
    createdAt: 0,
    status: "idle",
    waitingFor: null,
    pendingRequest: null,
    lastWords: null,
    jobWaits: [],
    ...details,
  }) as Conversation;

const startedBy = (conversationId: string) => ({ conversationId, plugin: "delegate", reply: null, dismissed: false });
const putAway = { at: Date.now() + 3_600_000, mode: "away" as const };

const homeOf = (conversations: Conversation[], lists: Partial<Parameters<typeof homeSections>[0]> = {}) => {
  const { waiting, atWork, recent } = homeSections({
    workspaces: [{ id: "project", name: "project" } as Workspace],
    conversations,
    broughtConversations: [],
    broughtShownInRooms: false,
    ...lists,
  });
  return { waiting: waiting.map(({ id }) => id), atWork: atWork.map(({ id }) => id), recent: recent.map(({ id }) => id) };
};

describe("what the home page shows", () => {
  test("what waits for you comes most urgent first, and in the sidebar's order within one urgency", () => {
    const { waiting } = homeOf([
      conversation("unread", { waitingFor: "unread", position: 1 }),
      conversation("done", { waitingFor: "finished", position: 2 }),
      conversation("second question", { waitingFor: "question", position: 4 }),
      conversation("failed", { waitingFor: "error", position: 5 }),
      conversation("first question", { waitingFor: "permission", position: 3 }),
    ]);
    expect(waiting).toEqual(["first question", "second question", "failed", "done", "unread"]);
  });

  test("what waits for you takes in the tasks delegated in rooms, and the brought agents that ask you where joined rooms show", () => {
    const lists = {
      rooms: [{ id: "room", name: "Queue" }],
      roomConversations: [{ id: "agent", roomId: "room" }],
      broughtConversations: [conversation("brought", { waitingFor: "question" }), conversation("brought and done", { waitingFor: "finished" })],
    };
    const delegated = conversation("delegated in a room", { waitingFor: "finished", startedBy: startedBy("agent") });
    expect(homeOf([delegated], lists).waiting).toEqual(["delegated in a room"]);
    expect(homeOf([delegated], { ...lists, broughtShownInRooms: true }).waiting).toEqual(["brought", "delegated in a room"]);
  });

  test("at work are the running and starting ones of your own, newest first", () => {
    const { atWork } = homeOf([
      conversation("running", { status: "running", createdAt: 1 }),
      conversation("starting", { status: "starting", createdAt: 2 }),
      conversation("delegated", { status: "running", startedBy: startedBy("running") }),
      conversation("side chat", { status: "running", sideChatOf: "running" }),
      conversation("idle"),
      conversation("broken", { status: "error" }),
    ]);
    expect(atWork).toEqual(["starting", "running"]);
  });

  test("a conversation that waits for you while its turn runs shows only as waiting", () => {
    const home = homeOf([conversation("asking", { status: "running", waitingFor: "question" }), conversation("working", { status: "running" })]);
    expect(home).toEqual({ waiting: ["asking"], atWork: ["working"], recent: [] });
  });

  test("recent are the five last written in, answered or made, leaving out the ones at work, started for another, put away or kept in a fold", () => {
    const { atWork, recent } = homeOf([
      conversation("made", { createdAt: 10 }),
      conversation("written in", { createdAt: 1, lastMessageAt: 70 }),
      conversation("answered", { createdAt: 2, lastReplyAt: 60 }),
      conversation("fourth", { createdAt: 8 }),
      conversation("fifth", { createdAt: 7 }),
      conversation("sixth", { createdAt: 6 }),
      conversation("working", { status: "running", createdAt: 100 }),
      conversation("delegated", { createdAt: 101, startedBy: startedBy("made") }),
      conversation("side chat", { createdAt: 102, sideChatOf: "made" }),
      conversation("put away", { createdAt: 103, reminder: putAway }),
      conversation("routine run", { createdAt: 104, ownedByPlugin: "routines", pluginFold: { key: "nightly", name: "Nightly" } }),
      conversation("back from being put away", { createdAt: 9, reminder: { ...putAway, due: true } }),
    ]);
    expect(atWork).toEqual(["working"]);
    expect(recent).toEqual(["written in", "answered", "made", "back from being put away", "fourth"]);
  });

  test("nothing is listed as recent while something waits", () => {
    const home = homeOf([conversation("done", { waitingFor: "finished" }), conversation("quiet")]);
    expect(home).toEqual({ waiting: ["done"], atWork: [], recent: [] });
  });
});

const ask = (details: Partial<PendingAsk> = {}): PendingAsk => ({
  kind: "ask",
  itemId: "item",
  question: "Which layout?",
  choices: [{ label: "Grid" }, { label: "List" }],
  allowOther: true,
  multiple: false,
  questions: 1,
  previews: false,
  ...details,
});

const choices = (count: number) => Array.from({ length: count }, (_, index) => ({ label: `${index}` }));

describe("a question a button each can answer", () => {
  const quick = (pendingRequest: PendingAsk) => quickAskOf({ pendingRequest }) !== null;

  test("is one question, one pick, from one to four choices", () => {
    expect(quick(ask())).toBe(true);
    expect(quick(ask({ choices: choices(1) }))).toBe(true);
    expect(quick(ask({ choices: choices(4) }))).toBe(true);
  });

  test("is not one that only the conversation can answer", () => {
    expect(quick(ask({ choices: [] }))).toBe(false);
    expect(quick(ask({ choices: choices(5) }))).toBe(false);
    expect(quick(ask({ questions: 2 }))).toBe(false);
    expect(quick(ask({ multiple: true }))).toBe(false);
    expect(quick(ask({ previews: true }))).toBe(false);
    expect(quick(ask({ secret: true }))).toBe(false);
  });

  test("is never a permission, nor a conversation that asks nothing", () => {
    const permission: PendingPermissionRequest = { kind: "permission", permissionId: "p", title: "Run it", toolKind: "execute", command: "ls", description: null, options: [] };
    expect(quickAskOf({ pendingRequest: permission })).toBeNull();
    expect(quickAskOf({ pendingRequest: null })).toBeNull();
  });
});

describe("what a waiting conversation says", () => {
  const permission = (command: string | null): PendingPermissionRequest => ({ kind: "permission", permissionId: "p", title: "Edit config.ts", toolKind: "edit", command, description: null, options: [] });

  test("is the question it asks, the command it would run, else the tool's title, else the end of what it said", () => {
    expect(waitingWordsOf({ pendingRequest: ask(), lastWords: "Done." })).toBe("Which layout?");
    expect(waitingWordsOf({ pendingRequest: permission("rm -rf build"), lastWords: null })).toBe("rm -rf build");
    expect(waitingWordsOf({ pendingRequest: permission(null), lastWords: null })).toBe("Edit config.ts");
    expect(waitingWordsOf({ pendingRequest: { ...permission(null), computer: { app: "Notes", wants: "foreground" } }, lastWords: null })).toBe("Bring Notes to the front");
    expect(waitingWordsOf({ pendingRequest: null, lastWords: "All tests pass." })).toBe("All tests pass.");
    expect(waitingWordsOf({ pendingRequest: null, lastWords: null })).toBeNull();
  });
});
