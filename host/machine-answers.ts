import {
  ANSWERS_WAITED_FOR,
  CONVERSATION_STATES,
  type Asked,
  type AskedReply,
  type ConversationListing,
  type ConversationRead,
  type ListedConversation,
} from "./command-line-conversations.ts";

/*
 * What another computer's Mirador answered, taken for what it should be: only the fields known here, each of its kind,
 * or null. That computer may run another version, or have been taken over, and its words go to an agent of this one.
 */

const ENDINGS = ["finished", "stopped", "failed"] as const;

const fieldsOf = (answer: unknown) => (answer ?? {}) as Record<string, unknown>;
const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => Number.isFinite(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isOneOf = <T extends string>(known: readonly T[], value: unknown): value is T => (known as readonly unknown[]).includes(value);
const orNull = <T>(is: (value: unknown) => value is T) => (value: unknown): value is T | null => value === null || is(value);
const isTextOrNull = orNull(isText);
const isNumberOrNull = orNull(isNumber);
const isAwaited = orNull((value) => isOneOf(ANSWERS_WAITED_FOR, value));

export const isConversationId = (value: unknown): value is string => isText(value) && /^[\w-]+$/.test(value);

export function letInAnswered(answer: unknown): boolean | null {
  const { letIn } = fieldsOf(answer);
  return typeof letIn === "boolean" ? letIn : null;
}

function listedConversation(answer: unknown): ListedConversation | null {
  const { id, title, workspace, profile, state, lastActivity } = fieldsOf(answer);
  const isWhole = isConversationId(id) && isText(title) && isText(workspace) && isText(profile) && isOneOf(CONVERSATION_STATES, state) && isNumber(lastActivity);
  return isWhole ? { id, title, workspace, profile, state, lastActivity } : null;
}

export function listingAnswered(answer: unknown): ConversationListing | null {
  const { conversations, leftOut } = fieldsOf(answer);
  if (!Array.isArray(conversations) || !isCount(leftOut)) return null;
  const listed = conversations.map(listedConversation).filter((each) => each !== null);
  return listed.length === conversations.length ? { conversations: listed, leftOut } : null;
}

export function conversationAnswered(answer: unknown): ConversationRead | null {
  const { title, state, text } = fieldsOf(answer);
  return isText(title) && isOneOf(CONVERSATION_STATES, state) && isText(text) ? { title, state, text } : null;
}

export function askedAnswered(answer: unknown): Asked | null {
  const { conversationId, after } = fieldsOf(answer);
  return isConversationId(conversationId) && isCount(after) ? { conversationId, after } : null;
}

export function replyAnswered(answer: unknown): AskedReply | null {
  const { working, waitingFor, continuesAt, ended, text, problem } = fieldsOf(answer);
  if (working === true) return isAwaited(waitingFor) && isNumberOrNull(continuesAt) ? { working, waitingFor, continuesAt } : null;
  return working === false && isOneOf(ENDINGS, ended) && isTextOrNull(text) && isTextOrNull(problem) ? { working, ended, text, problem } : null;
}
