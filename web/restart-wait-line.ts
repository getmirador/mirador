import type { Conversation } from "../shared/model.ts";
import { formatList, t } from "./i18n/index.ts";
import { shownTitle } from "./shown-title.ts";

const CONVERSATIONS_NAMED = 2;

/** What a restart asked for once the agents are idle still waits for: the first few conversations by name, and how much else there is, work of no conversation among it. */
export function restartWaitLine(waitsFor: string[], conversations: Pick<Conversation, "id" | "title" | "titleSetByUser">[]) {
  if (waitsFor.length === 0) return t.shell.app.restartsInAMoment;
  const named = conversations.filter(({ id }) => waitsFor.includes(id)).slice(0, CONVERSATIONS_NAMED);
  const others = waitsFor.length - named.length;
  const names = named.map(shownTitle);
  return t.shell.app.restartsOnceIdle(formatList(others > 0 ? [...names, t.shell.app.othersAtWork(others, names.length)] : names));
}
