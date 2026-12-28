import type { ConversationReply } from "../shared/canvas-plugins.ts";
import { MIN_SEARCH_LENGTH } from "../shared/find.ts";
import { replyOf } from "../shared/last-words.ts";
import { harnessLabels, worksForARoom, type Conversation, type WaitingFor, type Workspace } from "../shared/model.ts";
import { conversationAsText } from "../shared/side-chats.ts";
import { ANSWER_SPAN_EVENTS, answerSpan, askedFromCommandLine, type AnswerSpan } from "./command-line-asks.ts";
import type { HostConfig } from "./config.ts";
import type { ConversationService } from "./conversations.ts";
import { profileNamed } from "./profiles.ts";
import type { ConversationSearch } from "./search.ts";
import { scrubbingOf } from "./share-scrubbing.ts";
import { scrubbed } from "./shared-view.ts";
import type { Store } from "./store.ts";

const MOST_LISTED = 50;
/** A conversation asked from another machine can ask back, and so on without end. */
export const MOST_ASKED_AT_WORK = 5;

export const ANSWERS_WAITED_FOR = ["permission", "question", "network"] as const;
export type AnswerWaitedFor = (typeof ANSWERS_WAITED_FOR)[number];

/** A finished or failed turn that waits to be seen waits for no answer. */
const answerWaitedFor = (waitingFor: WaitingFor | null): AnswerWaitedFor | null => ANSWERS_WAITED_FOR.find((each) => each === waitingFor) ?? null;

export const CONVERSATION_STATES = ["needs you", "working", "failed", "idle"] as const;
export type ConversationState = (typeof CONVERSATION_STATES)[number];

export interface ListedConversation {
  id: string;
  title: string;
  workspace: string;
  profile: string;
  state: ConversationState;
  lastActivity: number;
}

export interface ConversationListing {
  conversations: ListedConversation[];
  leftOut: number;
}

export interface ConversationRead {
  title: string;
  state: ConversationState;
  text: string;
}

/** What was asked: the answer is to the first ask after the event `after`. */
export interface Asked {
  conversationId: string;
  after: number;
}

export type AskedReply =
  | {
      working: true;
      waitingFor: AnswerWaitedFor | null;
      /** While its plan's usage limit is reached: when the agent goes on by itself. */
      continuesAt: number | null;
    }
  | { working: false; ended: ConversationReply["ended"]; text: string | null; problem: string | null };

function textIn(body: unknown, field: string): string | undefined {
  const value = (body as Record<string, unknown> | null | undefined)?.[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`"${field}" must be text.`);
  return value;
}

function taskIn(body: unknown) {
  const task = textIn(body, "task");
  if (!task?.trim()) throw new Error("The task is empty.");
  return task;
}

const otherWorkBegan = (span: AnswerSpan | null) => span !== null && span.until !== null;

const lastActivityOf = ({ lastMessageAt, lastReplyAt, createdAt }: Conversation) => Math.max(lastMessageAt ?? 0, lastReplyAt ?? 0, createdAt);

type Conversations = Pick<ConversationService, "list" | "get" | "send" | "startFromScript" | "moreIsToCome">;

/**
 * What `mirador conversations`, `read` and `ask` do in the running host, for an agent or a script, often of another
 * computer. Conversations that work for a room are as if there were none: room text drives them.
 */
export class CommandLineConversations {
  /** The latest ask of each conversation asked, by the event it came after. */
  private readonly asked = new Map<string, number>();
  /** Asks on their way to a new conversation, which count towards the limit before there is a conversation to count. */
  private starting = 0;

  constructor(
    private readonly store: Store,
    private readonly conversations: Conversations,
    private readonly search: Pick<ConversationSearch, "find">,
    private readonly tokens: Pick<HostConfig, "browserToken" | "scriptToken">,
  ) {}

  list({ workspace, search }: { workspace?: string | null; search?: string | null } = {}): ConversationListing {
    const inWorkspace = typeof workspace === "string" ? this.workspaceNamed(workspace).id : null;
    const found = typeof search === "string" ? this.matching(search) : null;
    const listed = this.conversations
      .list()
      .filter((conversation) => !this.isHidden(conversation))
      .filter(({ id, workspaceId }) => (inWorkspace === null || workspaceId === inWorkspace) && (found === null || found.has(id)))
      .toSorted((one, other) => lastActivityOf(other) - lastActivityOf(one));
    return {
      conversations: listed.slice(0, MOST_LISTED).map((conversation) => this.listed(conversation)),
      leftOut: Math.max(0, listed.length - MOST_LISTED),
    };
  }

  read(conversationId: string): ConversationRead {
    const conversation = this.existing(conversationId);
    const masking = this.maskingFor(conversation);
    return {
      title: masking(conversation.title),
      state: this.stateOf(conversation),
      text: conversationAsText(this.store.listEvents(conversation.id), undefined, masking),
    };
  }

  async start(request: unknown, otherComputer?: string): Promise<Asked> {
    const task = taskIn(request);
    const workspaceName = textIn(request, "workspace");
    if (!workspaceName) throw new Error("Name the workspace.");
    const workspace = this.workspaceNamed(workspaceName);
    const profileName = textIn(request, "profile");
    const profile = profileName === undefined ? undefined : profileNamed(this.store, profileName);
    const title = textIn(request, "title")?.trim() || task.trim().split(/\r?\n/)[0]!;
    this.refuseOverTheLimit();
    this.starting += 1;
    try {
      const { id } = await this.conversations.startFromScript(workspace.id, askedFromCommandLine(task, otherComputer), title, profile);
      this.asked.set(id, 0);
      return { conversationId: id, after: 0 };
    } finally {
      this.starting -= 1;
    }
  }

  ask(conversationId: string, request: unknown, otherComputer?: string): Asked {
    const task = taskIn(request);
    const conversation = this.existing(conversationId);
    if (answerWaitedFor(conversation.waitingFor)) throw new Error(`Conversation ${conversationId} waits for you: answer it in Mirador first.`);
    if (this.conversations.moreIsToCome(conversationId)) {
      throw new Error(`Conversation ${conversationId} is working now; try again when it is done, or start a new one with --workspace.`);
    }
    this.refuseOverTheLimit();
    const after = this.store.lastEventSeq(conversationId);
    this.asked.set(conversationId, after);
    // Its promise settles only when the turn ends.
    this.conversations.send(conversationId, askedFromCommandLine(task, otherComputer), [], { fromScript: true }).catch(() => {});
    return { conversationId, after };
  }

  /** Polled every second, so while there is nothing to answer yet, no turn's events are read. */
  reply(conversationId: string, after?: number): AskedReply {
    const conversation = this.existing(conversationId);
    const span = this.answerIn(conversationId, after) ?? (after === undefined ? this.latestTurn(conversationId) : null);
    const waitingFor = answerWaitedFor(conversation.waitingFor);
    if (!otherWorkBegan(span) && (waitingFor !== null || this.conversations.moreIsToCome(conversationId))) {
      return { working: true, waitingFor, continuesAt: conversation.usageLimit?.continuesAt ?? null };
    }
    const masking = this.maskingFor(conversation);
    if (!span) return { working: false, ended: "failed", text: null, problem: masking(conversation.statusDetail ?? "The turn never began.") };
    const { text, ended, problem } = replyOf(this.store.listEventsBetween(conversationId, span.from, span.until ?? Number.MAX_SAFE_INTEGER));
    return { working: false, ended, text: text && masking(text), problem: problem ? masking(problem) : null };
  }

  private answerIn(conversationId: string, after?: number) {
    return answerSpan(this.store.listEventsOfTypes(conversationId, ANSWER_SPAN_EVENTS), after);
  }

  private latestTurn(conversationId: string): AnswerSpan | null {
    const start = this.store.latestTurnStart(conversationId);
    return start && { from: start.seq, until: null };
  }

  private isHidden(conversation: Conversation) {
    return worksForARoom(conversation) || this.store.findWorkspace(conversation.workspaceId)?.forBroughtAgents === true;
  }

  private existing(conversationId: string): Conversation {
    const conversation = this.store.findConversation(conversationId);
    if (!conversation || this.isHidden(conversation)) throw new Error(`There is no conversation ${conversationId} in this Mirador.`);
    return this.conversations.get(conversationId);
  }

  private stateOf({ id, status, waitingFor }: Conversation): ConversationState {
    if (answerWaitedFor(waitingFor)) return "needs you";
    if (this.conversations.moreIsToCome(id)) return "working";
    return status === "error" ? "failed" : "idle";
  }

  private listed(conversation: Conversation): ListedConversation {
    const { id, title, workspaceId, profileId, harness } = conversation;
    return {
      id,
      title: this.maskingFor(conversation)(title),
      workspace: this.store.findWorkspace(workspaceId)?.name ?? "",
      profile: (profileId && this.store.findProfile(profileId)?.name) || harnessLabels[harness],
      state: this.stateOf(conversation),
      lastActivity: lastActivityOf(conversation),
    };
  }

  /** Known secrets masked, but no folder shortened nor long random string masked, as paths and commit hashes are what an agent asks for. */
  private maskingFor(conversation: Conversation) {
    const { secrets } = scrubbingOf(this.store, conversation, this.tokens.browserToken);
    const scrubbing = { secrets: [...secrets, this.tokens.scriptToken], places: [] };
    return (text: string) => scrubbed(text, scrubbing, (rest) => rest);
  }

  private matching(search: string): Set<string> {
    if (search.trim().length < MIN_SEARCH_LENGTH) throw new Error(`Search for at least ${MIN_SEARCH_LENGTH} characters.`);
    return new Set(this.search.find(search).map(({ conversationId }) => conversationId));
  }

  private workspaceNamed(given: string): Workspace {
    const workspaces = this.store.listWorkspaces().filter(({ forBroughtAgents }) => !forBroughtAgents);
    const folder = given.replace(/(?<=.)[/\\]+$/, "");
    const exact = workspaces.find(({ id }) => id === given) ?? workspaces.find(({ path }) => path === folder);
    if (exact) return exact;
    const named = workspaces.filter(({ name }) => name.toLowerCase() === given.toLowerCase());
    if (named.length === 1) return named[0]!;
    if (named.length > 1) throw new Error(`More than one workspace is named ${given}; give one's folder instead: ${named.map(({ path }) => path).join(", ")}.`);
    throw new Error(`There is no workspace ${given}; the workspaces are ${workspaces.map(({ name }) => name).join(", ")}.`);
  }

  private refuseOverTheLimit() {
    this.asked.forEach((after, conversationId) => {
      const answered = !this.conversations.moreIsToCome(conversationId) || otherWorkBegan(this.answerIn(conversationId, after));
      if (answered) this.asked.delete(conversationId);
    });
    if (this.asked.size + this.starting >= MOST_ASKED_AT_WORK) {
      throw new Error(`${MOST_ASKED_AT_WORK} conversations asked with mirador ask are working now, the most at once; try again when one is done.`);
    }
  }
}
