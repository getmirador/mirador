import { describe, expect, test } from "bun:test";
import type { Conversation } from "../shared/model.ts";
import { matchesQuery, paletteSections, type PaletteEntry } from "../web/palette-sections.ts";

const own = (label: string, conversation: Partial<Conversation> = {}, entry: Partial<PaletteEntry> = {}): PaletteEntry => ({
  id: label,
  label,
  kind: "conversation",
  run: () => {},
  conversation: { id: label, waitingFor: null, updatedAt: 0, ...conversation } as Conversation,
  ...entry,
});
const action = (label: string, entry: Partial<PaletteEntry> = {}): PaletteEntry => ({ id: label, label, kind: "action", run: () => {}, ...entry });
const startedByAnAgent: Partial<Conversation> = { startedBy: { conversationId: "caller", plugin: "delegate", reply: null, dismissed: false } };

const listed = (entries: PaletteEntry[], query = "", openConversationId: string | null = null) =>
  paletteSections(entries, query, openConversationId).map(({ id, entries }): [string, string[]] => [id, entries.map(({ label }) => label)]);

describe("paletteSections", () => {
  const entries = [
    own("Old page", { updatedAt: 1 }),
    own("Delegated page", { updatedAt: 9, ...startedByAnAgent }),
    own("Waiting page", { updatedAt: 2, waitingFor: "finished" }),
    action("Open a page"),
    own("New page", { updatedAt: 3 }),
  ];

  test("an empty box lists what waits, then the recent ones, then the actions, and no task an agent started", () => {
    const sections: [string, string[]][] = [
      ["waiting", ["Waiting page"]],
      ["recent", ["New page", "Old page"]],
      ["actions", ["Open a page"]],
    ];
    expect(listed(entries)).toEqual(sections);
    expect(listed(entries, "   ")).toEqual(sections);
  });

  test("a query lists the matching actions first and the tasks agents started last", () => {
    expect(listed(entries, "page")).toEqual([
      ["actions", ["Open a page"]],
      ["waiting", ["Waiting page"]],
      ["recent", ["New page", "Old page"]],
      ["startedByAgents", ["Delegated page"]],
    ]);
  });

  test("leaves out a section with nothing in it", () => {
    expect(listed(entries, "delegated")).toEqual([["startedByAgents", ["Delegated page"]]]);
    expect(listed(entries, "nowhere")).toEqual([]);
  });

  test("puts decisions first among those waiting, and a task an agent started never among them", () => {
    const waiting = [
      own("Finished", { waitingFor: "finished", updatedAt: 3 }),
      own("Asked", { waitingFor: "question", updatedAt: 1 }),
      own("Failed", { waitingFor: "error", updatedAt: 2 }),
      own("Task asks", { waitingFor: "question", ...startedByAnAgent }),
    ];
    expect(listed(waiting)).toEqual([["waiting", ["Asked", "Failed", "Finished"]]]);
    expect(listed(waiting, "task")).toEqual([["startedByAgents", ["Task asks"]]]);
  });

  test("keeps the open conversation last among the recent ones, however recently it was active", () => {
    const conversations = [own("Open", { updatedAt: 3 }), own("Older", { updatedAt: 1 }), own("Newer", { updatedAt: 2 }), action("Settings")];
    expect(listed(conversations, "", "Open")).toEqual([
      ["recent", ["Newer", "Older", "Open"]],
      ["actions", ["Settings"]],
    ]);
  });

  test("an empty box lists the eight most recent conversations, and a query searches them all", () => {
    const conversations = Array.from({ length: 10 }, (_, age) => own(`Page ${age}`, { updatedAt: 100 - age }));
    expect(listed(conversations)).toEqual([["recent", ["Page 0", "Page 1", "Page 2", "Page 3", "Page 4", "Page 5", "Page 6", "Page 7"]]]);
    expect(listed(conversations, "page")[0]![1]).toHaveLength(10);
  });

  test("keeps the open conversation last among those waiting as urgently", () => {
    const waiting = [own("Open", { waitingFor: "question", updatedAt: 2 }), own("Other", { waitingFor: "permission", updatedAt: 1 })];
    expect(listed(waiting, "", "Open")).toEqual([["waiting", ["Other", "Open"]]]);
  });

  test("lists a reminder after the recent conversations, never as waiting, and that of an agent's task with the agents' tasks", () => {
    const reminded = [
      own("Reminder: recent", { updatedAt: 9 }, { reminder: true }),
      own("Reminder: waiting", { waitingFor: "question" }, { reminder: true }),
      own("Reminder: task", startedByAnAgent, { reminder: true }),
      own("Recent", { updatedAt: 1 }),
    ];
    expect(listed(reminded)).toEqual([["recent", ["Recent", "Reminder: recent", "Reminder: waiting"]]]);
    expect(listed(reminded, "task").map(([section]) => section)).toEqual(["startedByAgents"]);
  });

  test("lists the matches as typed before those with letters left out, otherwise in the order given", () => {
    const actions = [action("Lagoon"), action("Sign in: login"), action("Long gone"), action("lgn settings")];
    expect(listed(actions, "lgn")).toEqual([["actions", ["lgn settings", "Lagoon", "Sign in: login"]]]);
  });
});

describe("matchesQuery with letters left out", () => {
  const entry = { label: "Fix the login-page", detail: "second-project" };

  test("finds a word that begins alike and holds the typed letters in their order", () => {
    expect(matchesQuery("lgn", entry)).toBe(true);
    expect(matchesQuery("LGN pge", entry)).toBe(true);
    expect(matchesQuery("prjct the", entry)).toBe(true);
    expect(matchesQuery("prjct billing", entry)).toBe(false);
  });

  test("forgives nothing in a word under three letters, another first letter or another order", () => {
    expect(matchesQuery("lg", entry)).toBe(false);
    expect(matchesQuery("ogn", { label: "login" })).toBe(false);
    expect(matchesQuery("lng", { label: "login" })).toBe(false);
  });

  test("keeps the letters of one typed word within one word of the entry", () => {
    expect(matchesQuery("fth", entry)).toBe(false);
    expect(matchesQuery("lpg", entry)).toBe(false);
  });

  test("leaves what is shown but not searched unmatched", () => {
    const actionOnAConversation = action("Fork conversation", { aside: "Settings page" });
    expect(matchesQuery("settings", actionOnAConversation)).toBe(false);
    expect(matchesQuery("settings", action("Open", { detail: "Settings page" }))).toBe(true);
    expect(listed([actionOnAConversation], "settings")).toEqual([]);
  });
});
