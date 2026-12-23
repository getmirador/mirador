import { lastActivityOf } from "../shared/conversation-order.ts";
import type { Conversation, PendingAsk } from "../shared/model.ts";
import { isPutAway } from "../shared/reminders.ts";
import { computerRequestTitle } from "./computer-request.ts";
import { t } from "./i18n/index.ts";
import { conversationsWaitingForYou, isKeptInFold, type WaitingLists } from "./navigation.ts";

const RECENT_SHOWN = 5;
const MOST_QUICK_ANSWERS = 4;

export interface HomeSections {
  waiting: Conversation[];
  atWork: Conversation[];
  recent: Conversation[];
}

const isAtWork = ({ status }: Conversation) => status === "running" || status === "starting";

const worksForAnotherConversation = ({ startedBy, sideChatOf }: Conversation) => startedBy !== undefined || sideChatOf !== undefined;

const isWorthComingBackTo = (conversation: Conversation) => !isAtWork(conversation) && !isPutAway(conversation.reminder) && !isKeptInFold(conversation);

export function homeSections(state: WaitingLists): HomeSections {
  const waiting = conversationsWaitingForYou(state);
  const waitingIds = new Set(waiting.map(({ id }) => id));
  const others = state.conversations
    .filter((conversation) => !waitingIds.has(conversation.id) && !worksForAnotherConversation(conversation))
    .sort((a, b) => lastActivityOf(b) - lastActivityOf(a));
  return {
    waiting,
    atWork: others.filter(isAtWork),
    recent: waiting.length > 0 ? [] : others.filter(isWorthComingBackTo).slice(0, RECENT_SHOWN),
  };
}

/** The pending question that is one pick from a few answers, so that a button each can give it without opening the conversation. */
export function quickAskOf({ pendingRequest }: Pick<Conversation, "pendingRequest">): PendingAsk | null {
  if (pendingRequest?.kind !== "ask") return null;
  const { questions, multiple, previews, secret, choices } = pendingRequest;
  const isOnePickOfAFew = questions === 1 && !multiple && !previews && !secret && choices.length >= 1 && choices.length <= MOST_QUICK_ANSWERS;
  return isOnePickOfAFew ? pendingRequest : null;
}

/** What it asks, what it would run, or else the end of what it said. */
export function waitingWordsOf({ pendingRequest, lastWords }: Pick<Conversation, "pendingRequest" | "lastWords">): string | null {
  switch (pendingRequest?.kind) {
    case "ask":
      return pendingRequest.question;
    case "permission":
      return pendingRequest.computer ? computerRequestTitle(pendingRequest.computer, t.computer.card) : (pendingRequest.command ?? pendingRequest.title);
    default:
      return lastWords;
  }
}
