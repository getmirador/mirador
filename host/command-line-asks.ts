import { endsTurnWithSpend, type ConversationEvent, type StoredEvent } from "../shared/model.ts";
import { shownToAgents } from "../shared/rooms.ts";
import { isCanvasFollowUp } from "./canvas/reply-check.ts";

/** How every version's framing begins, so asks made before an update are still known. */
const FRAMING_BEGINS = "[Sent with `mirador ask`";
const FRAMING_ENDS =
  ", not typed by the user. Your last message goes back as the answer, so put the whole answer in it, and any question too: whoever asked sees neither the canvas nor your other messages. Do the work in this conversation, and don't pass it on with `mirador ask`.]\n\n";

const askedBy = (otherComputer: string | undefined) =>
  otherComputer === undefined ? "by another agent or a script" : `by an agent or a script on another computer of the user's, “${shownToAgents(otherComputer)}”`;

/**
 * What the agent is sent for a task of `mirador ask`, asked here or on the user's computer named `otherComputer`; the
 * line ahead of it also keeps a task such as /clear from running as a command.
 */
export const askedFromCommandLine = (task: string, otherComputer?: string) => `${FRAMING_BEGINS} ${askedBy(otherComputer)}${FRAMING_ENDS}${task}`;

export const isAskedFromCommandLine = (text: string) => text.startsWith(FRAMING_BEGINS);

export function withoutAskFraming(text: string) {
  const framingEndsAt = isAskedFromCommandLine(text) ? text.indexOf(FRAMING_ENDS) : -1;
  return framingEndsAt < 0 ? text : text.slice(framingEndsAt + FRAMING_ENDS.length);
}

/** The events `answerSpan` is told by. */
export const ANSWER_SPAN_EVENTS = ["user-message", "turn-end", "error"] as const satisfies ConversationEvent["type"][];

/** The events that answer an ask: from its message up to, not including, the one that starts other work, if one has. */
export interface AnswerSpan {
  from: number;
  until: number | null;
}

/** A turn carried on after a restart or an error repeats or follows its message, and is the same work. */
const isAsk = (event: ConversationEvent) => event.type === "user-message" && event.fromScript === true && !event.continuesTurn && isAskedFromCommandLine(event.text);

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
  const startsATurn = (index: number) => {
    const previous = turnMarks[index - 1]!.event;
    return endsTurnWithSpend(previous) && !(previous.type === "turn-end" && previous.stoppedToSteer === true);
  };
  const otherWork = turnMarks.find(({ seq, event }, index) => seq > asked.seq && isOtherWork(event) && startsATurn(index));
  return { from: asked.seq, until: otherWork?.seq ?? null };
}
