import { afterAll, describe, expect, test } from "bun:test";
import { NO_SANDBOX } from "../shared/sandbox.ts";
import { computerHost, hostWithARunningTurn, inside, removeScratch, until } from "./computer-conversation.ts";

afterAll(removeScratch);

const SAFARI = { app: "Safari", wants: "control" as const, reach: "browser" as const };
const SAFARI_IN_FRONT = { app: "Safari", wants: "foreground" as const };

describe("a computer request", () => {
  test("waits as a permission like any other, lists what it asks for, and is allowed", async () => {
    const { conversations, conversation, cards, waiting, respond, events, end } = await hostWithARunningTurn();

    const answer = conversations.askForComputer(conversation.id, SAFARI);

    expect(cards()).toEqual([
      expect.objectContaining({
        computer: SAFARI,
        toolCall: { toolCallId: expect.stringMatching(/^computer-[0-9a-f-]{36}$/), kind: "other", title: "Control Safari" },
        options: [
          { optionId: "conversation", kind: "allow_once", name: "Allow in this conversation" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      }),
    ]);
    expect(waiting()).toEqual([expect.objectContaining({ kind: "permission", title: "Control Safari", computer: SAFARI })]);
    expect(conversations.get(conversation.id)).toMatchObject({ waitingFor: "permission", pendingRequest: { computer: SAFARI } });
    respond("conversation");
    expect(await answer).toBe("conversation");
    expect(waiting()).toEqual([]);
    expect(events().at(-1)).toMatchObject({ type: "permission-resolved", optionId: "conversation" });
    await end();
  });

  test("for the foreground says it takes the mouse and keyboard, and is denied", async () => {
    const { conversations, conversation, cards, respond, end } = await hostWithARunningTurn();

    const answer = conversations.askForComputer(conversation.id, SAFARI_IN_FRONT);

    expect(cards()[0]!.toolCall.title).toBe("Bring Safari to the front and use the mouse and keyboard");
    expect(cards()[0]!.options).toEqual([
      { optionId: "turn", kind: "allow_once", name: "Allow until this turn ends" },
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "conversation", kind: "allow_once", name: "Allow in this conversation" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ]);
    respond("deny");
    expect(await answer).toBe("denied");
    await end();
  });

  test.each(["turn", "once", "conversation"] as const)("for the foreground is answered with how long it is allowed: %s", async (leave) => {
    const { conversations, conversation, respond, end } = await hostWithARunningTurn();
    const answer = conversations.askForComputer(conversation.id, SAFARI_IN_FRONT);

    respond(leave);

    expect(await answer).toBe(leave);
    await end();
  });

  test("for control can't be answered with a length it doesn't offer", async () => {
    const { conversations, conversation, respond, end } = await hostWithARunningTurn();
    const answer = conversations.askForComputer(conversation.id, SAFARI);

    respond("turn");

    expect(await answer).toBe("denied");
    await end();
  });

  test("asked again while it waits joins the waiting one, and another app or want gets its own", async () => {
    const { conversations, conversation, cards, waiting, respond, end } = await hostWithARunningTurn();

    const first = conversations.askForComputer(conversation.id, SAFARI);
    const again = conversations.askForComputer(conversation.id, { app: "safari", wants: "control" });
    expect(cards()).toHaveLength(1);
    const otherApp = conversations.askForComputer(conversation.id, { app: "Notes", wants: "control" });
    const otherWant = conversations.askForComputer(conversation.id, SAFARI_IN_FRONT);
    expect(cards()).toHaveLength(3);

    respond("conversation");
    expect([await first, await again]).toEqual(["conversation", "conversation"]);
    respond("deny");
    respond("deny");
    expect([await otherApp, await otherWant]).toEqual(["denied", "denied"]);
    expect(waiting()).toEqual([]);
    await end();
  });
});

describe("a waiting computer request is withdrawn", () => {
  test("when its turn is stopped", async () => {
    const { conversations, conversation, startTurn, waiting } = computerHost();
    const { turn } = await startTurn();
    const answer = conversations.askForComputer(conversation.id, SAFARI);

    await conversations.cancel(conversation.id);

    expect(await answer).toBe("withdrawn");
    await turn;
    expect(waiting()).toEqual([]);
  });

  test("when computer control is switched off", async () => {
    const { conversations, conversation, startTurn, waiting, cards } = computerHost();
    const { end } = await startTurn();
    const answer = conversations.askForComputer(conversation.id, SAFARI);

    conversations.endAllComputerWork();

    expect(await answer).toBe("withdrawn");
    expect(waiting()).toEqual([]);
    expect(cards()).toHaveLength(1);
    await end();
  });

  test("and no other is taken once the turn was told to stop, though the agent hasn't ended it yet", async () => {
    const { conversations, conversation, agent, startTurn, waiting, answerTurns } = computerHost();
    const { turn } = await startTurn();
    agent.cancel = async () => {};

    await conversations.cancel(conversation.id);

    expect(conversations.computerRefusal(conversation.id)).toContain("Wait for your next turn");
    expect(await conversations.askForComputer(conversation.id, SAFARI)).toBe("denied");
    expect(waiting()).toEqual([]);
    answerTurns();
    await turn;
    await startTurn();
    expect(conversations.computerRefusal(conversation.id)).toBeNull();
    answerTurns();
  });

  test("when its turn ends, which leaves an ordinary request waiting as before", async () => {
    const { conversations, conversation, startTurn, waiting } = computerHost();
    const { sessionId, end } = await startTurn();
    const ordinary = inside(conversations).handlePermissionRequest(
      { sessionId, toolCall: { toolCallId: "run", title: "rm -rf build", kind: "execute" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] },
      new AbortController().signal,
    );
    await until(() => waiting().length === 1);
    const answer = conversations.askForComputer(conversation.id, SAFARI);

    await end();

    expect(await answer).toBe("withdrawn");
    expect(waiting().map(({ title }) => title)).toEqual(["rm -rf build"]);
    conversations.respondToPermission(conversation.id, waiting()[0]!.permissionId, "yes");
    expect(await ordinary).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
  });

  test("when the agent's process exits", async () => {
    const { conversations, conversation, agent, end } = await hostWithARunningTurn();
    const answer = conversations.askForComputer(conversation.id, SAFARI);

    inside(conversations).handleHarnessExit(agent);

    expect(await answer).toBe("withdrawn");
    await end();
  });

  test("when the conversation is deleted", async () => {
    const { conversations, conversation, answerTurns } = await hostWithARunningTurn();
    const answer = conversations.askForComputer(conversation.id, SAFARI);

    conversations.delete(conversation.id);

    expect(await answer).toBe("withdrawn");
    expect(await conversations.askForComputer(conversation.id, SAFARI)).toBe("withdrawn");
    answerTurns();
  });
});

describe("whoever listens hears that the computer work is over", () => {
  test("when the turn ends, when it is stopped, forced or not, when the agent's process exits and when the conversation is deleted", async () => {
    const { conversations, conversation, agent, startTurn } = computerHost();
    const heard: string[] = [];
    conversations.onComputerWorkOver((conversationId) => heard.push(conversationId));
    const heardSince = () => heard.splice(0);

    await (await startTurn()).end();
    expect(heardSince()).toContain(conversation.id);

    await conversations.cancel(conversation.id);
    expect(heardSince()).toContain(conversation.id);

    await conversations.cancel(conversation.id, { force: true });
    expect(heardSince()).toContain(conversation.id);

    inside(conversations).agentProcesses.set("p1", agent);
    await (await startTurn()).end();
    heardSince();
    inside(conversations).handleHarnessExit(agent);
    expect(heardSince()).toContain(conversation.id);

    conversations.delete(conversation.id);
    expect(heardSince()).toContain(conversation.id);
  });

  test("and its failing keeps the turn's end as it was", async () => {
    const { conversations, conversation, startTurn, events } = computerHost();
    conversations.onComputerWorkOver(() => {
      throw new Error("the driver is gone");
    });

    await (await startTurn()).end();

    expect(events().at(-1)).toMatchObject({ type: "turn-end", stopReason: "end_turn" });
    expect(conversations.get(conversation.id).status).toBe("idle");
  });
});

describe("the computer tools are refused", () => {
  const refused = async (host: ReturnType<typeof computerHost>, conversationId: string, why: RegExp) => {
    expect(host.conversations.computerRefusal(conversationId)).toMatch(why);
    expect(await host.conversations.askForComputer(conversationId, SAFARI)).toBe("denied");
    expect(host.cards(conversationId)).toEqual([]);
    expect(() => host.conversations.setComputerYolo(conversationId, true)).toThrow();
    host.conversations.setComputerYolo(conversationId, false);
  };

  test("to a side chat that may only read", async () => {
    const host = computerHost();
    const { end } = await host.startTurn();
    const sideChat = host.conversations.startSideChat(host.conversation.id, "What is this?", host.store.ownerId());

    expect(host.conversations.computerRefusal(host.conversation.id)).toBeNull();
    await refused(host, sideChat.id, /side chat/);
    await end();
  });

  test("to a conversation that works for a room", async () => {
    const host = computerHost();

    const brought = host.conversations.createBroughtIntoRoom("w1", { harness: "claude", profileId: "p1" }, "Brought", false);

    await refused(host, brought.id, /room/);
  });

  test("to a conversation that runs in a sandbox", async () => {
    const host = computerHost();
    host.store.setWorkspaceSandbox("w1", { ...NO_SANDBOX, on: true });

    const sandboxed = host.conversations.create("w1", { harness: "claude", profileId: "p1" });

    await refused(host, sandboxed.id, /sandbox/);
  });

  test("while no turn is under way, which switching the computer's YOLO on does not mind", async () => {
    const { conversations, conversation, cards, startTurn } = computerHost();
    const refusedNow = async () => {
      expect(conversations.computerRefusal(conversation.id)).toMatch(/your next turn/);
      expect(await conversations.askForComputer(conversation.id, SAFARI)).toBe("denied");
    };

    await refusedNow();
    await (await startTurn()).end();
    await refusedNow();
    expect(cards()).toEqual([]);
    conversations.setComputerYolo(conversation.id, true);

    expect(conversations.get(conversation.id).computerYolo).toBe(true);
  });
});

describe("the computer tools run without the agent's own prompt", () => {
  test("in a conversation that does not work for a room", async () => {
    const { conversations, startTurn } = computerHost();
    const { sessionId, end } = await startTurn();

    const answer = await inside(conversations).handlePermissionRequest(
      { sessionId, toolCall: { toolCallId: "look", title: "mcp__canvas__computer_look" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] },
      new AbortController().signal,
    );

    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    await end();
  });
});
