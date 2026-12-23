import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, RequestPermissionRequest, RequestPermissionResponse, SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { ConversationEvent } from "../shared/model.ts";
import { removeOnceFree } from "./remove-once-free.ts";

const scratch = mkdtempSync(join(tmpdir(), "computer-conversation-"));
export const removeScratch = () => removeOnceFree(scratch);

interface Inside {
  agentProcesses: Map<string, unknown>;
  runtime(conversationId: string): { outsideTurn?: unknown };
  handleSessionUpdate(notification: SessionNotification): void;
  handlePermissionRequest(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
  handleHarnessExit(harness: unknown): void;
}

export const inside = (conversations: ConversationService) => conversations as unknown as Inside;

export async function until(condition: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

/** An agent that holds every answer until the test gives it, so that turns stay running as long as a test needs. */
function heldAgent() {
  const promptedSessions: string[] = [];
  const held: (() => void)[] = [];
  const cancelled = new Set<string>();
  const answer = () => held.splice(0).forEach((release) => release());
  const agent = {
    spec: { id: "claude", label: "Claude Code" },
    start: async () => ({ agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } } }),
    newSession: async () => ({ sessionId: `session-${crypto.randomUUID()}`, configOptions: [] }),
    forkSession: async () => ({ sessionId: `session-${crypto.randomUUID()}`, configOptions: [] }),
    resumeSession: async () => ({ configOptions: [] }),
    loadSession: async () => ({ configOptions: [] }),
    setConfigOption: async () => ({ configOptions: [] }),
    prompt: async (sessionId: string, _prompt: ContentBlock[]) => {
      promptedSessions.push(sessionId);
      await new Promise<void>((release) => held.push(release));
      return { stopReason: cancelled.delete(sessionId) ? "cancelled" : "end_turn" };
    },
    stopsSubagentsWhenSteered: () => false,
    canSteer: async () => false,
    steer: async () => "rejected",
    cancel: async (sessionId: string) => {
      cancelled.add(sessionId);
      answer();
    },
    closeSession: async () => {},
    stop: async () => {},
  };
  return { agent, promptedSessions, answer };
}

export function computerHost({ store = new Store(":memory:"), bypassPermissions = false } = {}) {
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  mkdirSync(project, { recursive: true });
  const profile = { id: "p1", name: "p", harness: "claude", environment: "", prelaunch: "", model: null, mode: null, effort: null, bypassPermissions, askMode: "wait", color: null, pluginsOff: [], createdAt: 1 } as const;
  store.saveProfile({ ...profile, pluginsOff: [] });
  store.saveProfile({ ...profile, id: "p2", name: "q", pluginsOff: [] });
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "claude", profileId: "p1" }, createdAt: 1 });
  const config = loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) });
  const hub = new Hub();
  const published: string[] = [];
  hub.publishEvent = (...sent) => void published.push(JSON.stringify(sent));
  hub.broadcast = (sent) => void published.push(JSON.stringify(sent));
  const { agent, promptedSessions, answer } = heldAgent();
  const serve = () => {
    const conversations = new ConversationService(store, hub, config, { mute: () => {}, unmute: () => {} } as never, { deleteConversation: () => {} } as never, { deleteConversation: () => {} } as never, new SystemNotifications(store, hub));
    inside(conversations).agentProcesses.set("p1", agent);
    inside(conversations).agentProcesses.set("p2", agent);
    return conversations;
  };
  const conversations = serve();
  const conversation = conversations.create("w1", { harness: "claude", profileId: "p1" });

  /** Sends a message and leaves its turn running until `end`. */
  const startTurn = async (conversationId = conversation.id) => {
    const promptsBefore = promptedSessions.length;
    const turn = conversations.prompt(conversationId, "Look at the app");
    await until(() => promptedSessions.length > promptsBefore);
    const sessionId = promptedSessions.at(-1)!;
    const update = (sent: SessionUpdate) => inside(conversations).handleSessionUpdate({ sessionId, update: sent });
    const end = async () => {
      answer();
      await turn;
    };
    return { sessionId, turn, update, end };
  };

  const events = (conversationId = conversation.id) => store.listEvents(conversationId).map(({ event }) => event);
  const cards = (conversationId = conversation.id) => events(conversationId).filter((event): event is Extract<ConversationEvent, { type: "permission" }> => event.type === "permission");
  const waiting = (conversationId = conversation.id) => conversations.waitingPermissions(conversationId).map(({ request }) => request);
  const respond = (optionId: string | null, conversationId = conversation.id) => conversations.respondToPermission(conversationId, waiting(conversationId)[0]!.permissionId, optionId);

  return { store, conversations, conversation, agent, serve, published, startTurn, events, cards, waiting, respond, answerTurns: answer };
}

/** With its turn under way, outside of which no computer request is asked. */
export async function hostWithARunningTurn() {
  const host = computerHost();
  return { ...host, ...(await host.startTurn()) };
}
