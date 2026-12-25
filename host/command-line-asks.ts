import { endsTurnWithSpend, type ConversationEvent, type StoredEvent } from "../shared/model.ts";
import { isCanvasFollowUp } from "./canvas/reply-check.ts";

const FRAMING =
  "[Sent with `mirador ask` by another agent or a script, not typed by the user. Your last message goes back as the answer, so put the whole answer in it, and any question too: whoever asked sees neither the canvas nor your other messages. Do the work in this conversation, and don't pass it on with `mirador ask`.]\n\n";
/** How every version's framing begins, so asks made before an update are still known. */
const FRAMING_BEGINS = "[Sent with `mirador ask`";

/** What the agent is sent for a task of `mirador ask`; the line ahead of it also keeps a task such as /clear from running as a command. */
export const askedFromCommandLine = (task: string) => `${FRAMING}${task}`;

export const withoutAskFraming = (text: string) => (text.startsWith(FRAMING) ? text.slice(FRAMING.length) : text);

/** The events `answerSpan` is told by. */
export const ANSWER_SPAN_EVENTS = ["user-message", "turn-end", "error"] as const satisfies ConversationEvent["type"][];

/** The events that answer an ask: from its message up to, not including, the one that starts other work, if one has. */
export interface AnswerSpan {
  from: number;
  until: number | null;
}

/** A turn carried on after a restart or an error repeats or follows its message, and is the same work. */
const isAsk = (event: ConversationEvent) => event.type === "user-message" && event.fromScript === true && !event.continuesTurn && event.text.startsWith(FRAMING_BEGINS);

/** Another ask, Mirador's canvas follow-up, whose reply would replace the answer, or a message the owner typed, other than an answer to the agent's question. */
function isOtherWork(event: ConversationEvent) {
  if (event.type !== "user-message" || event.continuesTurn) return false;
  const typedByTheOwner = !event.fromScript && !event.fromMirador && !event.fromPlugin && !event.answersQuestion;
  return isAsk(event) || isCanvasFollowUp(event.text) || typedByTheOwner;
}

/**
 * Where the answer to the first ask after `after` lies among a conversation's events, or without `after` to the latest
 * ask; null when there is no such ask. A message that joined a running turn, rather than starting one, leaves the turn
 * to the answer.
 */
export function answerSpan(events: StoredEvent[], after?: number): AnswerSpan | null {
  const turnMarks = events.filter(({ event }) => event.type === "user-message" || endsTurnWithSpend(event));
  const asks = turnMarks.filter(({ event }) => isAsk(event));
  const asked = after === undefined ? asks.at(-1) : asks.find(({ seq }) => seq > after);
  if (!asked) return null;
  const startsATurn = (index: number) => endsTurnWithSpend(turnMarks[index - 1]!.event);
  const otherWork = turnMarks.find(({ seq, event }, index) => seq > asked.seq && isOtherWork(event) && startsATurn(index));
  return { from: asked.seq, until: otherWork?.seq ?? null };
}
