import { worksForARoom, type Conversation, type HarnessId, type SideChatAccess, type StoredEvent } from "./model.ts";
import { buildTimeline, contentText, type TimelineBlock, type ToolBlock } from "./timeline.ts";

export const SIDE_CHAT_COMMAND = "btw";

/** The question of a `/btw question` message, empty for a bare `/btw`; null for any other message. */
export function sideChatQuestionIn(message: string): string | null {
  const match = /^\s*\/btw(?:\s+([\s\S]*?))?\s*$/.exec(message);
  return match ? (match[1] ?? "") : null;
}

/**
 * The mode each agent stays read-only in, as tried on each agent in November 2026: Claude Code's plan mode blocks
 * commands and asks before edits, Codex's read-only mode sandboxes both, Antigravity's plan mode asks before both, and
 * Mirador answers every such question from a side chat with no. opencode's plan mode blocks edits but still runs
 * commands without asking, and pi has no permissions at all.
 */
const readOnlyModes: Record<HarnessId, string | null> = { claude: "plan", codex: "read-only", antigravity: "plan", opencode: "plan", pi: null, copilot: null, vibe: null, deepseek: null };

const holdsSideChatsToReading: Record<HarnessId, boolean> = { claude: true, codex: true, antigravity: true, opencode: false, pi: false, copilot: false, vibe: false, deepseek: false };

export const sideChatModeOf = (harness: HarnessId) => readOnlyModes[harness];

/** Each agent's mode that asks the most and still lets it change files: Claude Code and Antigravity ask before edits there, Codex before it leaves the folder. */
const fileChangingModes: Record<HarnessId, string | null> = { claude: "default", codex: "workspace-write", antigravity: "default", opencode: null, pi: null, copilot: null, vibe: null, deepseek: null };

export const fileChangingModeOf = (harness: HarnessId) => fileChangingModes[harness];

/**
 * Whether a turn goes on in the mode it started in, whatever mode its session is switched to meanwhile. Codex's does: its
 * adapter passes the mode along with a message only. Claude Code and Antigravity, as tried on each in November 2026, ask
 * about the next edit of a turn switched to plan mode.
 */
export const keepsModeThroughTurn = (harness: HarnessId) => harness === "codex";

/** Whether the agent itself can stop a side chat from changing files and running commands, rather than only ask it not to. */
export const canHoldSideChatsToReading = (harness: HarnessId) => holdsSideChatsToReading[harness];

/** Whether the side chat's agent is stopped from changing files and running commands, rather than only asked not to, or let. */
export const sideChatIsReadOnly = ({ harness, sideChatMayChangeFiles }: Pick<Conversation, "harness" | "sideChatMayChangeFiles">) =>
  canHoldSideChatsToReading(harness) && !sideChatMayChangeFiles;

export const sideChatAccessOf = ({ sideChatMayChangeFiles }: Pick<Conversation, "sideChatMayChangeFiles">): SideChatAccess => (sideChatMayChangeFiles ? "can-change-files" : "read-only");

export const isSideChat = (conversation: Pick<Conversation, "sideChatOf">) => conversation.sideChatOf !== undefined;

/** Who opens a new side chat, beside which conversation, and what its workspace and Settings say side chats may do. */
export interface SideChatOpening {
  parent: Pick<Conversation, "harness" | "roomId" | "broughtIntoRoom" | "sideChatAccess">;
  openedByOwner: boolean;
  /** Null for what Settings say. */
  workspaceChoice: SideChatAccess | null;
  setting: SideChatAccess;
}

/**
 * Whether there is a choice of what the conversation's side chats may do: only where its agent can hold one to reading, as
 * another can't be stopped and is only asked to read, and where it works for no room, as a room's only read.
 */
export const sideChatAccessIsAChoice = (parent: Pick<Conversation, "harness" | "roomId" | "broughtIntoRoom">) =>
  canHoldSideChatsToReading(parent.harness) && !worksForARoom(parent);

/**
 * Whether a new side chat may change files, in the mode of the conversation it is beside: only one the owner opens, where
 * there is a choice and the conversation, else its workspace, else Settings, lets its side chats change files.
 */
export function sideChatMayChangeFiles({ parent, openedByOwner, workspaceChoice, setting }: SideChatOpening): boolean {
  if (!sideChatAccessIsAChoice(parent) || !openedByOwner) return false;
  return (parent.sideChatAccess ?? workspaceChoice ?? setting) === "can-change-files";
}

/** The text as a Markdown quote, each of its lines quoted. */
export const quoted = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");

/** The first line that is not part of a quote: what a side chat that begins with quoted text asks. */
export const askedOutsideQuotes = (message: string) =>
  message
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith(">")) ?? message.trim();

/** About a long working session's worth of messages; older ones are left out of the handover first. */
const HANDOVER_CHARACTERS = 60_000;

/** The end of a message too long to keep whole, after who said it and an ellipsis where its start was. */
function endOfMessage(line: string, maxCharacters: number) {
  const speaker = /^(?:User: |Assistant: |\(tool: )/.exec(line)?.[0] ?? "";
  const cut = `${speaker}…`;
  return cut + endOf(line.slice(speaker.length), Math.max(0, maxCharacters - cut.length));
}

/** The first and last characters of a text, without the half of an emoji that a cut through it would leave. */
const startOf = (text: string, maxCharacters: number) => text.slice(0, maxCharacters).replace(/[\uD800-\uDBFF]$/, "");
const endOf = (text: string, maxCharacters: number) => text.slice(Math.max(0, text.length - maxCharacters)).replace(/^[\uDC00-\uDFFF]/, "");

/**
 * The conversation so far as plain text, newest kept when it is too long: for an agent that cannot copy the session
 * itself. Each message goes through `shown` before anything is cut, so that no cut can leave part of what it masks.
 */
export function conversationAsText(events: StoredEvent[], maxCharacters = HANDOVER_CHARACTERS, shown: (message: string) => string = (message) => message): string {
  return newestWithin(buildTimeline(events).flatMap((block) => lineOf(block, shown)), maxCharacters);
}

interface Line {
  text: string;
  /** Kept however long the conversation is. */
  always?: true;
  /** How much of it is reasoning and results, which have an allowance of their own. */
  detail?: number;
}

function lineOf(block: TimelineBlock, shown: (message: string) => string): Line[] {
  if (block.kind === "user") return [{ text: shown(`User: ${block.text.trim()}`) }];
  if (block.kind === "agent") return [{ text: shown(`Assistant: ${block.text.trim()}`) }];
  if (block.kind === "tool") return [{ text: shown(`(tool: ${block.title})`) }];
  return [];
}

function newestWithin(lines: Line[], maxCharacters: number): string {
  let length = 0;
  let full = false;
  const kept = lines
    .toReversed()
    .map((line, index): string | null => {
      const counted = line.text.length - (line.detail ?? 0);
      full ||= length + counted > maxCharacters;
      if (!full) length += counted + 2;
      if (!full || line.always) return line.text;
      return index === 0 ? endOfMessage(line.text, maxCharacters) : null;
    })
    .toReversed();
  return kept.flatMap((line, index) => line ?? (index === 0 || kept[index - 1] !== null ? ["(earlier messages left out)"] : [])).join("\n\n");
}

/** The reasoning and results handed over beside the messages: about what an agent writes down in a quarter of an hour. */
const UNANSWERED_WORK_CHARACTERS = 30_000;
const RESULT_CHARACTERS = 1_000;

/**
 * The conversation so far for the agent that takes it over. What was done since the agent last finished a turn has no
 * reply that sums it up, so it comes with the agent's reasoning and the results of its tool calls, newest kept, and
 * with the request it was for however long the conversation is. Results go through `shownResult`, as they can hold
 * secrets the conversation never showed.
 */
export function conversationHandedOver(events: StoredEvent[], shownResult: (result: string) => string, maxCharacters = HANDOVER_CHARACTERS, maxWorkCharacters = UNANSWERED_WORK_CHARACTERS): string {
  const answeredUpTo = events.findLast(({ event }) => event.type === "turn-end" && event.stopReason !== "cancelled")?.seq ?? -Infinity;
  let left = maxWorkCharacters;
  const lines = buildTimeline(events)
    .toReversed()
    .flatMap((block): Line[] => {
      if (Number(block.key) <= answeredUpTo) return lineOf(block, (message) => message);
      if (block.kind === "user") return lineOf(block, (message) => message).map((line) => ({ ...line, always: true }));
      if (block.kind === "thought") {
        const reasoning = block.text.trim();
        const end = reasoning.length <= left ? reasoning : left > 1 ? `…${endOf(reasoning, left - 1)}` : "";
        left -= end.length;
        if (end === "") return [];
        const text = `(reasoning: ${end})`;
        return [{ text, detail: text.length }];
      }
      const result = block.kind === "tool" ? startAndEnd(shownResult(resultOf(block)), RESULT_CHARACTERS) : "";
      const fits = result !== "" && result.length <= left;
      if (!fits) return lineOf(block, (message) => message);
      left -= result.length;
      return lineOf(block, (message) => message).map(({ text }) => ({ text: `${text}\n${result}`, detail: result.length + 1 }));
    })
    .toReversed();
  return newestWithin(lines, maxCharacters);
}

const resultOf = ({ content, terminalOutput }: ToolBlock) =>
  [...content.flatMap((part) => (part.type === "content" && part.content.type !== "image" ? [contentText(part.content)] : [])), ...(terminalOutput ? [terminalOutput] : [])].join("\n").trim();

/** A command says how it went at its end, a file what it is at its start. */
const startAndEnd = (text: string, maxCharacters: number) =>
  text.length <= maxCharacters ? text : `${startOf(text, maxCharacters / 2)}\n…\n${endOf(text, maxCharacters / 2)}`;

const SIDE_CHAT_BRIEF_TAG = "mirador-side-chat";

const READING_ONLY =
  "Answer the user's questions directly. Read and search as you need, but do not change files, run commands that change anything, or start on the main conversation's task.";

const CHANGING_FILES =
  "Answer the user's questions directly, and change files or run commands where the user asks you to, but do not start on the main conversation's task. The main conversation's agent may be editing the same files right now: read a file again just before you change it, and say what you changed.";

/**
 * What the agent hears before the side chat's first question. A forked session already holds the conversation; a new
 * one gets it in `handover`.
 */
export function sideChatBrief(handover: string | null, mayChangeFiles: boolean): string {
  const context =
    handover === null
      ? "This session is a copy of the main conversation."
      : `You cannot see the main conversation, so here it is as text:\n<conversation>\n${handover}\n</conversation>`;
  return [
    `<${SIDE_CHAT_BRIEF_TAG}>`,
    "The user opened a side chat to ask about their conversation with an agent, without interrupting it.",
    context,
    "The main conversation goes on without you, and nothing said here reaches it unless the user sends it there.",
    mayChangeFiles ? CHANGING_FILES : READING_ONLY,
    "This side chat has a canvas of its own: the user sees the pages you show and the questions you ask there beside it.",
    `</${SIDE_CHAT_BRIEF_TAG}>`,
  ].join("\n");
}

/** What the agent of a side chat hears with the next message once the user switched what the side chat may do. */
export const sideChatAccessNote = (access: SideChatAccess) =>
  [`<${SIDE_CHAT_BRIEF_TAG}>`, "The user switched what this side chat may do.", access === "can-change-files" ? CHANGING_FILES : READING_ONLY, `</${SIDE_CHAT_BRIEF_TAG}>`].join("\n");

export const isSideChatBrief = (text: string) => text.startsWith(`<${SIDE_CHAT_BRIEF_TAG}>`);

/** A side chat's answer, as the main conversation's message box takes it: quoted, after a line the agent reads to know where it came from. */
export const answerForMainChat = (answer: string) => `From a side chat:\n\n${quoted(answer)}\n\n`;
