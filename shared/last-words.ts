import type { ConversationReply } from "./canvas-plugins.ts";
import { endsTurnWithSpend, type StoredEvent } from "./model.ts";
import { lastGraphemes } from "./text-cut.ts";
import { buildTimeline } from "./timeline.ts";

/** A few lines on a phone's Waiting card. */
export const LAST_WORDS_GRAPHEMES = 400;

/** Where a message cut from the front reads on cleanly: at its next line, else its next word, when one comes early on. */
function cleanStart(kept: string) {
  const earlyOn = kept.length / 2;
  const nextLine = kept.indexOf("\n");
  if (nextLine !== -1 && nextLine < earlyOn) return nextLine + 1;
  const nextWord = kept.search(/\s/);
  return nextWord !== -1 && nextWord < earlyOn ? nextWord + 1 : 0;
}

/**
 * The end of what the agent said last in a turn's events, for a Waiting card to show: its last message, cut from the
 * front after an ellipsis when long; null when the agent said nothing in words.
 */
export function lastWordsOf(turn: StoredEvent[]): string | null {
  const last = buildTimeline(turn).findLast(({ kind }) => kind === "agent");
  const message = last?.kind === "agent" ? last.text.trim() : "";
  if (!message) return null;
  const kept = lastGraphemes(message, LAST_WORDS_GRAPHEMES);
  return kept === message ? message : `…${kept.slice(cleanStart(kept)).trimStart()}`;
}

const AGENT_ANSWERS = new Set<string>(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);

/** Whether the agent answered anything in a turn: words, thoughts or a tool call. */
export const agentAnsweredIn = (turn: StoredEvent[]) => turn.some(({ event }) => event.type === "acp" && AGENT_ANSWERS.has(event.update.sessionUpdate));

/** What the agent said last in a turn's events, in full, and how the turn ended; a turn with no end in them failed. */
export function replyOf(turn: StoredEvent[]): ConversationReply {
  const last = buildTimeline(turn).findLast(({ kind }) => kind === "agent");
  const text = last?.kind === "agent" && last.text.trim() ? last.text.trim() : null;
  // A turn stopped for a restart and carried on after it holds the end of both parts.
  const end = turn.map(({ event }) => event).findLast(endsTurnWithSpend);
  if (end?.type === "turn-end") return { text, ended: end.stopReason === "cancelled" ? "stopped" : "finished" };
  return { text, ended: "failed", ...(end && { problem: end.message }) };
}
