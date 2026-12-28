import { describe, expect, test } from "bun:test";
import { claudeSessionMeta } from "../host/acp/harnesses.ts";
import { canvasInstructions, canvasPluginInstructions, withoutPluginLines } from "../host/canvas/guidance.ts";
import { canvasServerInstructions } from "../host/canvas/mcp.ts";
import { CanvasPlugins } from "../host/canvas/plugins.ts";
import type { Hub } from "../host/hub.ts";
import type { Store } from "../host/store.ts";
import type { Conversation } from "../shared/model.ts";
import { storeWithConversation } from "./canvas-plugin-host.ts";

const ORIGIN = "http://127.0.0.1:4601";
const HEADING = "# The user's other computers";

function joinComputer(store: Store, name: string, { token = "token", asPerson = false } = {}) {
  const id = crypto.randomUUID();
  store.insertMachine({ id, name, origin: `https://${id}.invalid:4600`, createdAt: 1 });
  if (token) store.setMachineDeviceToken(id, token);
  if (asPerson) store.setMachineJoinedAs(id, { asPerson: true, relayKey: null });
}

function alsoInsert(store: Store, id: string, fields: Partial<Conversation>) {
  store.insertConversation({ ...store.findConversation("c1")!, id, ...fields });
}

const guidanceIn = (store: Store) => new CanvasPlugins(store, {} as Hub, []);

describe("what agents are told of the user's other computers", () => {
  test("names each of them, on one line each, to an ordinary conversation of the owner's", () => {
    const store = storeWithConversation();
    joinComputer(store, "GamerStation");
    joinComputer(store, "Home\nserver\u0007");

    const guidance = guidanceIn(store).guidanceFor("c1");

    expect(guidance.sections).toHaveLength(1);
    expect(guidance.sections![0]).toStartWith(`${HEADING}\nThey run Mirador too: “GamerStation”, “Home server”. When the user wants`);
    expect(guidance.sections![0]).toContain("run `mirador machines` first");
    expect(guidance.sections![0]).toContain("where this computer can already sign in over ssh, do the work that way");
    expect(guidance.sections![0]).toContain("run the command once all the same: it is refused, but shows the user a request on that computer, at the bottom of its sidebar");
    expect(guidance.sections![0]).toContain("at that request or in Settings → Devices, and leave it until they answer, without trying again or polling; never turn that on yourself");
  });

  test("reaches each agent by the way it hears the plugins, and Claude Code only once", () => {
    const store = storeWithConversation();
    joinComputer(store, "GamerStation");
    const guidance = guidanceIn(store).guidanceFor("c1");

    expect(canvasInstructions(ORIGIN, guidance)).toContain(HEADING);
    expect(canvasServerInstructions("codex", "as-needed", ORIGIN, guidance)).toContain(HEADING);
    expect(canvasPluginInstructions(guidance)).toStartWith(HEADING);
    expect(claudeSessionMeta("as-needed", { canvasPlugins: guidance }).systemPrompt.append).toContain(HEADING);
    expect(canvasInstructions(ORIGIN, withoutPluginLines(guidance))).not.toContain(HEADING);
  });

  test("goes to opencode's shared server too", () => {
    const store = storeWithConversation();
    joinComputer(store, "GamerStation");

    expect(guidanceIn(store).guidanceForProfile("p1").sections).toHaveLength(1);
  });

  test("is left out where none of the owner's own computers is joined", () => {
    const store = storeWithConversation();
    joinComputer(store, "Friend's", { asPerson: true });
    joinComputer(store, "Added, never joined", { token: "" });
    const plugins = guidanceIn(store);

    expect(plugins.guidanceFor("c1")).not.toHaveProperty("sections");
    expect(plugins.guidanceForProfile("p1")).not.toHaveProperty("sections");
    expect(canvasPluginInstructions(plugins.guidanceFor("c1"))).toBe("");
  });

  test("is left out for a room, an agent brought to one, a sandbox and a side chat", () => {
    const store = storeWithConversation();
    joinComputer(store, "GamerStation");
    alsoInsert(store, "of-a-room", { roomId: "r1" });
    alsoInsert(store, "brought-into-a-room", { broughtIntoRoom: true });
    alsoInsert(store, "in-a-rooms-workspace", { worksInRoomsWorkspace: true });
    alsoInsert(store, "sandboxed", { inSandbox: true });
    alsoInsert(store, "side-chat", { sideChatOf: "c1" });
    const plugins = guidanceIn(store);

    for (const conversationId of ["of-a-room", "brought-into-a-room", "in-a-rooms-workspace", "sandboxed", "side-chat"]) {
      expect(plugins.guidanceFor(conversationId).sections ?? [], conversationId).toEqual([]);
    }
  });
});
