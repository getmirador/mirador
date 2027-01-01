import { describe, expect, test } from "bun:test";
import { DEFAULT_SIDE_CHAT_ACCESS, type Conversation, type SideChatAccess, type StoredEvent } from "../shared/model.ts";
import {
  answerForMainChat,
  askedOutsideQuotes,
  canHoldSideChatsToReading,
  conversationAsText,
  conversationHandedOver,
  isSideChatBrief,
  quoted,
  sideChatAccessIsAChoice,
  sideChatAccessNote,
  sideChatBrief,
  sideChatIsReadOnly,
  sideChatMayChangeFiles,
  sideChatModeOf,
  sideChatQuestionIn,
} from "../shared/side-chats.ts";
import { adjacentConversation, conversationsIn, numberedConversation, showsInSidebar } from "../web/navigation.ts";
import { commandFor, type KeyPress } from "../web/shortcuts.ts";
import { askInSideChat, closeSideChat, firstMessage, selectingBeside, showSideChat, sideChatShownBeside as shownBeside, toggleSideChat } from "../web/side-chats.ts";
import { initialState, reducer, selectedOpen, type AppState } from "../web/state.ts";

const userSaid = (seq: number, text: string): StoredEvent => ({ seq, at: seq, event: { type: "user-message", text } });
const agentSaid = (seq: number, text: string): StoredEvent => ({
  seq,
  at: seq,
  event: { type: "acp", update: { sessionUpdate: "agent_message_chunk", messageId: `m${seq}`, content: { type: "text", text } } },
});

describe("/btw", () => {
  test("asks what follows it, and a bare /btw asks nothing yet", () => {
    expect(sideChatQuestionIn("/btw why does the build retry?")).toBe("why does the build retry?");
    expect(sideChatQuestionIn("  /btw  what about\nthe second line?  ")).toBe("what about\nthe second line?");
    expect(sideChatQuestionIn("/btw")).toBe("");
    expect(sideChatQuestionIn("/btwx no")).toBeNull();
    expect(sideChatQuestionIn("so /btw is here")).toBeNull();
  });
});

describe("the side chat's first message", () => {
  test("quotes each selection line by line, the question after them, and is titled by the question", () => {
    const message = firstMessage(["first line\n\nthird line", "another"], "  what does this mean? ");
    expect(message).toBe("> first line\n>\n> third line\n\n> another\n\nwhat does this mean?");
    expect(askedOutsideQuotes(message)).toBe("what does this mean?");
    expect(askedOutsideQuotes(quoted("only a quote"))).toBe("> only a quote");
  });

  test("goes to the main chat as a quote, with a line the agent reads to know where it came from", () => {
    expect(answerForMainChat("It retries\ntwice.")).toBe("From a side chat:\n\n> It retries\n> twice.\n\n");
  });
});

describe("what a side chat's agent hears first", () => {
  test("a copied session needs no conversation, a new one gets it as text, and the fake agent can tell the brief apart", () => {
    const copy = sideChatBrief(null, false);
    expect(copy).toContain("copy of the main conversation");
    expect(copy).not.toContain("<conversation>");
    const handedOver = sideChatBrief("User: hi", false);
    expect(handedOver).toContain("<conversation>\nUser: hi\n</conversation>");
    expect(isSideChatBrief(copy) && isSideChatBrief(handedOver)).toBe(true);
    expect(isSideChatBrief("SAY hello")).toBe(false);
  });

  test("forbids changes to a side chat held to reading, and warns one that may change files of the main conversation's edits", () => {
    const readingOnly = sideChatBrief(null, false);
    expect(readingOnly).toContain("do not change files");
    expect(readingOnly).not.toContain("may be editing");
    const changingFiles = sideChatBrief("User: hi", true);
    expect(changingFiles).not.toContain("do not change files");
    expect(changingFiles).toContain("The main conversation's agent may be editing the same files");
    expect(isSideChatBrief(changingFiles)).toBe(true);
  });

  test("a switch of what the side chat may do is told in the brief's own words, apart from the message", () => {
    expect(sideChatAccessNote("can-change-files")).toContain("change files or run commands where the user asks you to");
    expect(sideChatAccessNote("read-only")).toContain("do not change files");
    expect(isSideChatBrief(sideChatAccessNote("read-only"))).toBe(true);
  });

  test("the conversation as text keeps the newest messages when it is too long", () => {
    const events = [userSaid(1, "first question"), agentSaid(2, "first answer"), userSaid(3, "second question"), agentSaid(4, "second answer")];
    expect(conversationAsText(events)).toBe("User: first question\n\nAssistant: first answer\n\nUser: second question\n\nAssistant: second answer");
    expect(conversationAsText(events, 50)).toBe("(earlier messages left out)\n\nUser: second question\n\nAssistant: second answer");
  });

  test("the conversation as text keeps the end of a newest message too long by itself, after who said it", () => {
    const long = `${"x".repeat(100)} the verdict`;
    expect(conversationAsText([userSaid(1, "first question"), agentSaid(2, long)], 40)).toBe(`(earlier messages left out)\n\nAssistant: …${long.slice(-28)}`);
    expect(conversationAsText([userSaid(1, long)], 40)).toBe(`User: …${long.slice(-33)}`);
  });

  test("the conversation as text shows each message as asked before cutting it, so a cut leaves no part of a masked word", () => {
    const masking = (message: string) => message.replaceAll("hunter2hunter2", "•••");
    const events = [agentSaid(1, `${"x".repeat(50)} hunter2hunter2 done`)];
    expect(conversationAsText(events, 26, masking)).toBe("Assistant: …xxxxx ••• done");
  });
});

describe("the conversation handed to another agent", () => {
  const asIs = (result: string) => result;
  const thought = (seq: number, text: string): StoredEvent => ({
    seq,
    at: seq,
    event: { type: "acp", update: { sessionUpdate: "agent_thought_chunk", messageId: `t${seq}`, content: { type: "text", text } } },
  });
  const ran = (seq: number, title: string, result: string): StoredEvent => ({
    seq,
    at: seq,
    event: { type: "acp", update: { sessionUpdate: "tool_call", toolCallId: `c${seq}`, title, status: "completed", content: [{ type: "content", content: { type: "text", text: result } }] } },
  });
  const turnEnded = (seq: number, stopReason: "end_turn" | "cancelled"): StoredEvent => ({ seq, at: seq, event: { type: "turn-end", stopReason } });

  test("holds the reasoning and results of the work no reply sums up, and only the messages and steps of turns that got one", () => {
    const events = [
      userSaid(1, "plan the parser"), thought(2, "old reasoning"), ran(3, "Read old.ts", "old result"), agentSaid(4, "Here is the plan."), turnEnded(5, "end_turn"),
      userSaid(6, "judge the pictures"), thought(7, "P01a is too dark"), ran(8, "ls", "P01a.jpg"), turnEnded(9, "cancelled"),
    ];
    expect(conversationHandedOver(events, asIs)).toBe(
      "User: plan the parser\n\n(tool: Read old.ts)\n\nAssistant: Here is the plan.\n\nUser: judge the pictures\n\n(reasoning: P01a is too dark)\n\n(tool: ls)\nP01a.jpg",
    );
  });

  test("keeps what several moves in a row cut short", () => {
    const events = [userSaid(1, "judge the pictures"), thought(2, "P01a is too dark"), turnEnded(3, "cancelled"), userSaid(4, "Continue where you left off."), thought(5, "P01b is fine"), turnEnded(6, "cancelled")];
    expect(conversationHandedOver(events, asIs)).toBe("User: judge the pictures\n\n(reasoning: P01a is too dark)\n\nUser: Continue where you left off.\n\n(reasoning: P01b is fine)");
  });

  test("keeps the request of the unfinished work where its steps are too many to keep", () => {
    const steps = Array.from({ length: 20 }, (_, index) => ran(index + 3, `step ${index}`, ""));
    const events = [userSaid(1, "first question"), turnEnded(2, "end_turn"), userSaid(2.5, "judge the pictures"), ...steps];
    expect(conversationHandedOver(events, asIs, 40)).toBe("(earlier messages left out)\n\nUser: judge the pictures\n\n(earlier messages left out)\n\n(tool: step 18)\n\n(tool: step 19)");
  });

  test("reasoning and results have an allowance of their own, so they push no message out", () => {
    const events = [userSaid(1, "judge the pictures"), thought(2, "a".repeat(50)), ran(3, "ls", "b".repeat(30)), thought(4, "c".repeat(20))];
    expect(conversationHandedOver(events, asIs, 50, 60)).toBe(`User: judge the pictures\n\n(reasoning: …${"a".repeat(9)})\n\n(tool: ls)\n${"b".repeat(30)}\n\n(reasoning: ${"c".repeat(20)})`);
  });

  test("shows the start and end of a long result, with its secrets hidden before the cut", () => {
    const hiding = (result: string) => result.replaceAll("hunter2", "•••");
    const long = `hunter2 start ${"x".repeat(2_000)} end hunter2`;
    const handedOver = conversationHandedOver([userSaid(1, "run it"), ran(2, "bun test", long)], hiding);
    expect(handedOver).toContain("(tool: bun test)\n••• start xxx");
    expect(handedOver.endsWith("xxx end •••")).toBe(true);
    expect(handedOver.length).toBeLessThan(1_100);
  });

  test("leaves out a message that went back to the queue after the turn it was sent into had ended", () => {
    const returned: StoredEvent = { seq: 5, at: 5, event: { type: "steered-messages-returned", seqs: [2] } };
    const events = [userSaid(1, "plan the parser"), userSaid(2, "and the tests"), agentSaid(3, "Here is the plan."), turnEnded(4, "end_turn"), returned];
    expect(conversationHandedOver(events, asIs)).toBe("User: plan the parser\n\nAssistant: Here is the plan.");
  });

  test("a subagent still at work from an answered turn doesn't pass for the agent itself", () => {
    const bySubagent = (event: StoredEvent): StoredEvent => {
      if (event.event.type !== "acp") return event;
      return { ...event, event: { type: "acp", update: { ...event.event.update, _meta: { claudeCode: { parentToolUseId: "task" } } } as never } };
    };
    const startedSubagent: StoredEvent = {
      seq: 2,
      at: 2,
      event: { type: "acp", update: { sessionUpdate: "tool_call", toolCallId: "task", title: "Look for the parser", status: "completed", _meta: { claudeCode: { toolName: "Task" } } } },
    };
    const events = [
      userSaid(1, "plan the parser"), startedSubagent, agentSaid(3, "It is being looked for."), turnEnded(4, "end_turn"),
      userSaid(5, "judge the pictures"), bySubagent(thought(6, "where is it")), bySubagent(ran(7, "Read parser.ts", "export")), bySubagent(agentSaid(8, "Found it.")), thought(9, "P01a is too dark"),
    ];
    expect(conversationHandedOver(events, asIs)).toBe(
      "User: plan the parser\n\n(tool: Look for the parser)\n\nAssistant: It is being looked for.\n\nUser: judge the pictures\n\n(reasoning: P01a is too dark)",
    );
  });

  test("cuts no emoji in half", () => {
    const cuts = (length: number) => [
      conversationHandedOver([userSaid(1, "go"), thought(2, "😀".repeat(10))], asIs, 60_000, length),
      conversationHandedOver([userSaid(1, "go"), ran(2, "ls", `${"a".repeat(length)}${"😀".repeat(1_000)}`)], asIs),
      conversationAsText([agentSaid(1, "😀".repeat(30))], length + 20),
    ];
    for (const text of [...cuts(6), ...cuts(7)]) {
      expect(text).toContain("…");
      expect(text.isWellFormed()).toBe(true);
    }
  });
});

describe("read-only", () => {
  test("is a mode of each agent that has one, and is promised only where the agent enforces it", () => {
    expect([sideChatModeOf("claude"), sideChatModeOf("codex"), sideChatModeOf("antigravity"), sideChatModeOf("opencode"), sideChatModeOf("pi"), sideChatModeOf("vibe")]).toEqual([
      "plan",
      "read-only",
      "plan",
      "plan",
      null,
      null,
    ]);
    expect(sideChatIsReadOnly({ harness: "claude" })).toBe(true);
    expect(sideChatIsReadOnly({ harness: "opencode" })).toBe(false);
    expect(sideChatIsReadOnly({ harness: "pi" })).toBe(false);
    expect(sideChatIsReadOnly({ harness: "vibe" })).toBe(false);
  });

  test("is not promised to a side chat that Settings or its workspace let change files", () => {
    expect(sideChatIsReadOnly({ harness: "codex", sideChatMayChangeFiles: true })).toBe(false);
    expect(sideChatIsReadOnly({ harness: "antigravity" })).toBe(true);
  });
});

describe("whether a new side chat may change files", () => {
  const ownConversation = { harness: "claude", roomId: undefined, broughtIntoRoom: undefined } as const;
  const lettingChanges = { parent: ownConversation, openedByOwner: true, workspaceChoice: null, setting: "can-change-files" } as const;

  test("follows Settings unless the workspace chose otherwise, and is read-only by default", () => {
    expect(sideChatMayChangeFiles(lettingChanges)).toBe(true);
    expect(sideChatMayChangeFiles({ ...lettingChanges, setting: "read-only" })).toBe(false);
    expect(sideChatMayChangeFiles({ ...lettingChanges, workspaceChoice: "read-only" })).toBe(false);
    expect(sideChatMayChangeFiles({ ...lettingChanges, setting: "read-only", workspaceChoice: "can-change-files" })).toBe(true);
    expect(sideChatMayChangeFiles({ ...lettingChanges, setting: DEFAULT_SIDE_CHAT_ACCESS })).toBe(false);
  });

  test("follows what the conversation's side chats were switched to ahead of the workspace and Settings, within the same bounds", () => {
    const switchedTo = (sideChatAccess: SideChatAccess) => ({ ...ownConversation, sideChatAccess });
    expect(sideChatMayChangeFiles({ ...lettingChanges, setting: "read-only", workspaceChoice: "read-only", parent: switchedTo("can-change-files") })).toBe(true);
    expect(sideChatMayChangeFiles({ ...lettingChanges, workspaceChoice: "can-change-files", parent: switchedTo("read-only") })).toBe(false);
    expect(sideChatMayChangeFiles({ ...lettingChanges, openedByOwner: false, parent: switchedTo("can-change-files") })).toBe(false);
    expect(sideChatMayChangeFiles({ ...lettingChanges, parent: { ...switchedTo("can-change-files"), roomId: "room" } })).toBe(false);
    expect(sideChatMayChangeFiles({ ...lettingChanges, parent: { ...switchedTo("can-change-files"), harness: "opencode" } })).toBe(false);
  });

  test("can be switched only where an agent can be held to reading, outside rooms", () => {
    expect(sideChatAccessIsAChoice(ownConversation)).toBe(true);
    expect(sideChatAccessIsAChoice({ ...ownConversation, harness: "opencode" })).toBe(false);
    expect(sideChatAccessIsAChoice({ ...ownConversation, harness: "vibe" })).toBe(false);
    expect(sideChatAccessIsAChoice({ ...ownConversation, roomId: "room" })).toBe(false);
    expect(sideChatAccessIsAChoice({ ...ownConversation, broughtIntoRoom: true })).toBe(false);
  });

  test("is only for the owner's side chats of their own conversations", () => {
    expect(sideChatMayChangeFiles({ ...lettingChanges, openedByOwner: false })).toBe(false);
    expect(sideChatMayChangeFiles({ ...lettingChanges, parent: { ...ownConversation, roomId: "room" } })).toBe(false);
    expect(sideChatMayChangeFiles({ ...lettingChanges, parent: { ...ownConversation, broughtIntoRoom: true } })).toBe(false);
  });

  test("is no choice on agents that can't be held to reading, whose side chats can change files anyway", () => {
    expect((["claude", "codex", "antigravity", "opencode", "pi", "copilot", "vibe", "deepseek"] as const).filter(canHoldSideChatsToReading)).toEqual(["claude", "codex", "antigravity"]);
    expect(sideChatMayChangeFiles({ ...lettingChanges, parent: { ...ownConversation, harness: "opencode" } })).toBe(false);
    expect(sideChatIsReadOnly({ harness: "pi", sideChatMayChangeFiles: true })).toBe(false);
  });
});

describe("the sidebar", () => {
  const conversation = (id: string, details: Partial<Conversation> = {}) => ({ id, workspaceId: "w", title: id, position: 0, createdAt: 0, updatedAt: 0, ...details }) as Conversation;
  const conversations = [conversation("main", { position: 0 }), conversation("other", { position: 1 }), conversation("aside", { position: 2, sideChatOf: "main" })];
  const state = { workspaces: [{ id: "w" }] as AppState["workspaces"], conversations, selectedConversationId: "main" };

  test("lists a side chat under its conversation, folded until opened", () => {
    expect(conversationsIn(state, "w").map(({ id }) => id)).toEqual(["main", "aside", "other"]);
    expect(showsInSidebar(conversations[2]!, conversations, new Set())).toBe(false);
    expect(showsInSidebar(conversations[2]!, conversations, new Set(["main"]))).toBe(true);
  });

  test("leaves side chats out of the conversations ⌥↑↓ and ⌥1–9 go to", () => {
    expect(adjacentConversation(state, 1)).toBe("other");
    expect(adjacentConversation({ ...state, selectedConversationId: "other" }, 1)).toBe("main");
    expect(numberedConversation(state, 2)).toBe("other");
  });
});

describe("the page", () => {
  const history = (conversationId: string) => ({ type: "conversation.history" as const, conversationId, events: [userSaid(1, "hello")], canvas: [] });

  test("keeps the history of the side chats it shows, and brings it along when one is opened as a conversation", () => {
    let state = reducer(initialState, { type: "select", conversationId: "main" });
    state = reducer(state, { type: "keep-side-chats", conversationIds: ["aside"] });
    expect(reducer(state, { type: "keep-side-chats", conversationIds: ["aside"] })).toBe(state);
    state = reducer(state, { type: "server", message: history("aside") });
    expect(state.sideChats).toMatchObject([{ conversationId: "aside", loaded: true }]);
    state = reducer(state, { type: "select", conversationId: "aside" });
    expect(selectedOpen(state)).toMatchObject({ conversationId: "aside", loaded: true, events: [userSaid(1, "hello")] });
  });

  test("selecting a side chat, from anywhere, shows it beside its conversation", () => {
    const conversations = [{ id: "main" }, { id: "aside", sideChatOf: "main" }] as Conversation[];
    expect(selectingBeside({ type: "select", conversationId: "aside" }, conversations)).toEqual({ type: "select", conversationId: "main" });
    expect(shownBeside("main")).toEqual({ sideChatId: "aside" });
    expect(selectingBeside({ type: "select", conversationId: "main" }, conversations)).toEqual({ type: "select", conversationId: "main" });
    closeSideChat("main");
  });

  test("the toggle opens a new side chat or puts the column away, and selected text goes in as a quote", () => {
    toggleSideChat("main");
    expect(shownBeside("main")).toEqual({ draft: true, quotes: [] });
    toggleSideChat("main", "some text");
    toggleSideChat("main", "more text");
    expect(shownBeside("main")).toEqual({ draft: true, quotes: ["some text", "more text"] });
    toggleSideChat("main");
    expect(shownBeside("main")).toBeUndefined();
    showSideChat("main", "aside");
    askInSideChat("main");
    expect(shownBeside("main"), "asking again with no text starts another side chat").toEqual({ draft: true, quotes: [] });
    closeSideChat("main");
  });
});

describe("⌥B", () => {
  const press = (code: string, modifiers: Partial<KeyPress> = {}): KeyPress => ({ key: "", code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...modifiers });

  test("opens the side chat, except in a terminal, where shells take it to go back a word", () => {
    expect(commandFor(press("KeyB", { altKey: true }), "typing", true)).toEqual({ type: "side-chat" });
    expect(commandFor(press("KeyB", { altKey: true }), "terminal", true)).toBeNull();
    expect(commandFor(press("KeyB", { altKey: true, shiftKey: true }), "typing", true)).toBeNull();
  });
});
