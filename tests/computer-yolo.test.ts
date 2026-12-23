import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../host/store.ts";
import { computerYoloCovers } from "../shared/computer.ts";
import { computerHost, hostWithARunningTurn, inside, removeScratch, until } from "./computer-conversation.ts";
import { removeOnceFree } from "./remove-once-free.ts";

const databases = mkdtempSync(join(tmpdir(), "computer-yolo-"));
const databaseFile = join(databases, "state.sqlite");
const storeOnDisk = new Store(databaseFile);
afterAll(async () => {
  storeOnDisk.close();
  await removeScratch();
  await removeOnceFree(databases);
});

const CONTROL = { app: "Safari", wants: "control" as const };
const FOREGROUND = { app: "Safari", wants: "foreground" as const };

const askToRun = (sessionId: string) => ({
  sessionId,
  toolCall: { toolCallId: "run", title: "rm -rf build", kind: "execute" as const },
  options: [{ optionId: "yes", name: "Allow", kind: "allow_once" as const }],
});

describe("YOLO never approves a computer request", () => {
  test("on before it is asked", async () => {
    const { conversations, conversation, waiting, respond, end } = await hostWithARunningTurn();
    conversations.setBypassPermissions(conversation.id, true);

    const answer = conversations.askForComputer(conversation.id, CONTROL);

    expect(waiting()).toHaveLength(1);
    respond("deny");
    expect(await answer).toBe("denied");
    await end();
  });

  test("switched on while it waits", async () => {
    const { conversations, conversation, waiting, respond, end } = await hostWithARunningTurn();
    const answer = conversations.askForComputer(conversation.id, CONTROL);

    conversations.setBypassPermissions(conversation.id, true);

    expect(waiting()).toHaveLength(1);
    respond("deny");
    expect(await answer).toBe("denied");
    await end();
  });

  test("taken from the parent as a side chat is promoted", async () => {
    const { store, conversations, conversation, startTurn, waiting, respond, answerTurns } = computerHost();
    store.setSideChatAccess("can-change-files");
    const { end } = await startTurn();
    const sideChat = conversations.startSideChat(conversation.id, "Try it", store.ownerId());
    await until(() => conversations.get(sideChat.id).status === "running");
    const sessionId = store.findConversation(sideChat.id)!.acpSessionId!;
    const ordinary = inside(conversations).handlePermissionRequest(askToRun(sessionId), new AbortController().signal);
    await until(() => waiting(sideChat.id).length === 1);
    const answer = conversations.askForComputer(sideChat.id, CONTROL);
    conversations.setBypassPermissions(conversation.id, true);

    await conversations.promoteSideChat(sideChat.id);

    expect(await ordinary).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(waiting(sideChat.id).map(({ computer }) => computer)).toEqual([CONTROL]);
    respond("deny", sideChat.id);
    expect(await answer).toBe("denied");
    answerTurns();
    await end();
  });
});

describe("the computer's YOLO", () => {
  test("covers control, and not the foreground", () => {
    expect([computerYoloCovers(CONTROL), computerYoloCovers(FOREGROUND)]).toEqual([true, false]);
  });

  test("approves the control request waiting and the later ones without a card, and no foreground one", async () => {
    const { conversations, conversation, cards, waiting, respond, end } = await hostWithARunningTurn();
    const control = conversations.askForComputer(conversation.id, CONTROL);
    const foreground = conversations.askForComputer(conversation.id, FOREGROUND);

    conversations.setComputerYolo(conversation.id, true);

    expect(await control).toBe("conversation");
    expect(await conversations.askForComputer(conversation.id, { app: "Notes", wants: "control" })).toBe("conversation");
    expect(cards()).toHaveLength(2);
    expect(waiting().map(({ computer }) => computer)).toEqual([FOREGROUND]);
    respond("deny");
    expect(await foreground).toBe("denied");
    await end();
  });

  test("approves no ordinary permission request, waiting or new", async () => {
    const { conversations, conversation, startTurn, waiting, respond, answerTurns } = computerHost();
    const { sessionId, end } = await startTurn();
    const before = inside(conversations).handlePermissionRequest(askToRun(sessionId), new AbortController().signal);
    await until(() => waiting().length === 1);

    conversations.setComputerYolo(conversation.id, true);
    const after = inside(conversations).handlePermissionRequest(askToRun(sessionId), new AbortController().signal);
    await until(() => waiting().length === 2);

    respond(null);
    respond(null);
    expect([await before, await after]).toEqual([{ outcome: { outcome: "cancelled" } }, { outcome: { outcome: "cancelled" } }]);
    answerTurns();
    await end();
  });

  test("is off once switched off, and absent from a conversation that never had it", async () => {
    const { conversations, conversation, waiting, respond, end } = await hostWithARunningTurn();
    expect("computerYolo" in conversations.get(conversation.id)).toBe(false);
    conversations.setComputerYolo(conversation.id, true);

    conversations.setComputerYolo(conversation.id, false);
    const answer = conversations.askForComputer(conversation.id, CONTROL);

    expect("computerYolo" in conversations.get(conversation.id)).toBe(false);
    expect(waiting()).toHaveLength(1);
    respond("conversation");
    expect(await answer).toBe("conversation");
    await end();
  });

  test("survives a reload of the store and a move to another profile", async () => {
    const { conversations, conversation } = computerHost({ store: storeOnDisk });
    conversations.setComputerYolo(conversation.id, true);
    await conversations.setProfile(conversation.id, "p2");
    expect(conversations.get(conversation.id).computerYolo).toBe(true);

    const reloaded = new Store(databaseFile);

    expect(reloaded.findConversation(conversation.id)?.computerYolo).toBe(true);
    reloaded.close();
  });
});

describe("no other conversation takes the computer's YOLO", () => {
  async function withTheComputersYolo() {
    const host = computerHost();
    host.store.setSideChatAccess("can-change-files");
    await (await host.startTurn()).end();
    host.conversations.setComputerYolo(host.conversation.id, true);
    const has = (conversationId: string) => host.conversations.get(conversationId).computerYolo === true;
    return { ...host, has };
  }

  test("not a fork", async () => {
    const { conversations, conversation, has } = await withTheComputersYolo();

    expect(has(conversations.fork(conversation.id).id)).toBe(false);
  });

  test("not a side chat, nor the conversation it is promoted into", async () => {
    const { conversations, conversation, store, has, answerTurns } = await withTheComputersYolo();

    const sideChat = conversations.startSideChat(conversation.id, "And this?", store.ownerId());
    expect(has(sideChat.id)).toBe(false);
    await conversations.promoteSideChat(sideChat.id);

    expect(has(sideChat.id)).toBe(false);
    expect(has(conversation.id)).toBe(true);
    answerTurns();
  });

  test("not one a plugin starts beside it", async () => {
    const { conversations, conversation, store, has } = await withTheComputersYolo();
    const startedByAPlugin = (conversations as unknown as { createFor(caller: unknown, plugin: string, profile: unknown): { id: string } }).createFor(
      conversations.get(conversation.id),
      "delegate",
      store.findProfile("p2"),
    );

    expect(has(startedByAPlugin.id)).toBe(false);
  });
});

describe("the apps allowed in a conversation", () => {
  test("are kept once each, not taken by a fork, and go with the conversation", async () => {
    const { store, conversations, conversation, startTurn } = computerHost();
    await (await startTurn()).end();
    store.allowComputerApp(conversation.id, "com.apple.Safari");
    store.allowComputerApp(conversation.id, "com.apple.Notes");
    store.allowComputerApp(conversation.id, "com.apple.Safari");

    expect(store.computerAppsAllowed(conversation.id).toSorted()).toEqual(["com.apple.Notes", "com.apple.Safari"]);
    expect(store.computerAppsAllowed(conversations.fork(conversation.id).id)).toEqual([]);
    conversations.delete(conversation.id);
    expect(store.computerAppsAllowed(conversation.id)).toEqual([]);
  });
});
