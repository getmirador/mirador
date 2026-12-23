import { describe, expect, test } from "bun:test";
import type { Conversation } from "../shared/model.ts";
import type { ServerMessage } from "../shared/protocol.ts";
import { initialState, reducer, type AppState } from "../web/state.ts";
import { snapshotMessage } from "./snapshot-message.ts";

const fromHost = (state: AppState, message: ServerMessage) => reducer(state, { type: "server", message });
const conversation = (id: string, more: Partial<Conversation> = {}) => ({ id, workspaceId: "w1", title: id, waitingFor: null, ...more }) as Conversation;
const appears = (state: AppState, id: string, more?: Partial<Conversation>) => fromHost(state, { type: "conversation.upserted", conversation: conversation(id, more) });
const isOurs = (state: AppState, conversationId: string, requestId = "ours") => fromHost(state, { type: "conversation.created", requestId, conversationId });

const asked = reducer(fromHost(initialState, snapshotMessage()), { type: "awaiting-conversation", workspaceId: "w1", requestId: "ours" });

describe("a new conversation this page asked for", () => {
  test("opens as soon as it appears, also from a host that never says which one it made", () => {
    expect(appears(asked, "mine").selectedConversationId).toBe("mine");
    expect(isOurs(appears(asked, "mine"), "mine").selectedConversationId).toBe("mine");
  });

  test("takes the place of another window's that appeared first", () => {
    const both = appears(appears(asked, "theirs"), "mine");
    expect(both.selectedConversationId).toBe("theirs");
    expect(isOurs(both, "mine").selectedConversationId).toBe("mine");
  });

  test("leaves the user where they went meanwhile", () => {
    const elsewhere = reducer(appears(appears(asked, "theirs"), "mine"), { type: "select", conversationId: null });
    expect(isOurs(elsewhere, "mine").selectedConversationId).toBeNull();
  });

  test("is never a task an agent started, nor a side chat", () => {
    const withTask = appears(asked, "task", { startedBy: { conversationId: "caller", plugin: "delegate" } as Conversation["startedBy"] });
    const withSideChat = appears(withTask, "aside", { sideChatOf: "caller" });
    expect(withSideChat.selectedConversationId).toBeNull();
    expect(appears(withSideChat, "mine").selectedConversationId).toBe("mine");
  });

  test("is never one a plugin keeps for its own work", () => {
    expect(appears(asked, "plugins own", { ownedByPlugin: "race" }).selectedConversationId).toBeNull();
  });

  test("is waited for no longer once the host says it couldn't make it, while another request's failure changes nothing", () => {
    const failed = (requestId: string) => fromHost(asked, { type: "error", message: "No repository here.", problem: { code: "worktree-needs-repository" }, requestId } as ServerMessage);
    expect(appears(failed("ours"), "theirs").selectedConversationId).toBeNull();
    expect(appears(failed("another"), "mine").selectedConversationId).toBe("mine");
  });

  test("is not one that appears after it, nor one made for an earlier request", () => {
    const opened = appears(asked, "mine");
    expect(appears(opened, "later").selectedConversationId).toBe("mine");
    expect(isOurs(appears(opened, "later"), "later", "earlier").selectedConversationId).toBe("mine");
  });
});
