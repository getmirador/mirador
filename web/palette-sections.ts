import type { ReactNode } from "react";
import type { Conversation } from "../shared/model.ts";
import { waitingByUrgency } from "./waiting.ts";

export interface PaletteEntry {
  id: string;
  label: string;
  /** Shown at the right, and searched along with the label. */
  detail?: string;
  /** Shown after the detail and never searched: a conversation's title there must not find the actions on it ahead of the conversation. */
  aside?: string;
  kind: "conversation" | "action";
  run: () => void;
  /** Only on an entry that opens a conversation, which places it in a section. */
  conversation?: Conversation;
  /** Only on a reminder's entry, which follows the recent conversations though its conversation may wait. */
  reminder?: true;
  /** Only on a conversation's own entry: its status, drawn in front. */
  dot?: ReactNode;
}

export type PaletteSectionId = "waiting" | "recent" | "actions" | "startedByAgents";

export interface PaletteSection {
  id: PaletteSectionId;
  entries: PaletteEntry[];
}

const SECTIONS_OF_AN_EMPTY_BOX: PaletteSectionId[] = ["waiting", "recent", "actions"];
const SECTIONS_OF_A_SEARCH: PaletteSectionId[] = ["actions", "waiting", "recent", "startedByAgents"];
const SHORTEST_FORGIVEN_WORD = 3;
const RECENT_IN_AN_EMPTY_BOX = 8;

const wordsOfQuery = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
const searchedText = ({ label, detail }: Pick<PaletteEntry, "label" | "detail">) => `${label} ${detail ?? ""}`.toLowerCase();

function holdsLettersInOrder(word: string, letters: string) {
  let from = 0;
  return [...letters].every((letter) => (from = word.indexOf(letter, from) + 1) > 0);
}

const spellsWithLettersLeftOut = (typed: string, word: string) => typed.length >= SHORTEST_FORGIVEN_WORD && word[0] === typed[0] && holdsLettersInOrder(word, typed);

/** Every word of the query must be in the entry, in any order: as it is, or as a word of the entry with letters left out. */
export function matchesQuery(query: string, entry: Pick<PaletteEntry, "label" | "detail">) {
  const text = searchedText(entry);
  const words = text.split(/[^\p{L}\p{N}]+/u);
  return wordsOfQuery(query).every((typed) => text.includes(typed) || words.some((word) => spellsWithLettersLeftOut(typed, word)));
}

function matchesAsTypedFirst(query: string, entries: PaletteEntry[]) {
  const holdsEveryWordAsTyped = (entry: PaletteEntry) => wordsOfQuery(query).every((typed) => searchedText(entry).includes(typed));
  const matching = entries.filter((entry) => matchesQuery(query, entry));
  return [...matching.filter(holdsEveryWordAsTyped), ...matching.filter((entry) => !holdsEveryWordAsTyped(entry))];
}

/** Conversations first, the most recently active on top and the open one last, so Enter on an empty box switches away from it; the rest as given. */
function inListingOrder(entries: PaletteEntry[], openConversationId: string | null) {
  const isConversationItself = ({ conversation, reminder }: PaletteEntry) => conversation !== undefined && !reminder;
  const isOpen = ({ conversation }: PaletteEntry) => Number(conversation!.id === openConversationId);
  const conversations = entries.filter(isConversationItself).toSorted((a, b) => isOpen(a) - isOpen(b) || b.conversation!.updatedAt - a.conversation!.updatedAt);
  return [...conversations, ...entries.filter((entry) => !isConversationItself(entry))];
}

function mostUrgentFirst(waiting: PaletteEntry[]) {
  const entryOf = new Map(waiting.map((entry) => [entry.conversation!, entry]));
  return waitingByUrgency([...entryOf.keys()]).map((conversation) => entryOf.get(conversation)!);
}

function sectionOf({ conversation, reminder }: PaletteEntry): PaletteSectionId {
  if (!conversation) return "actions";
  if (conversation.startedBy) return "startedByAgents";
  return conversation.waitingFor && !reminder ? "waiting" : "recent";
}

/** What the palette lists, under which headings and in what order; sections with nothing to show are left out. An empty box lists few recent ones, which leaves the actions in sight. */
export function paletteSections(entries: PaletteEntry[], query: string, openConversationId: string | null): PaletteSection[] {
  const listed = inListingOrder(entries, openConversationId);
  const isSearch = wordsOfQuery(query).length > 0;
  const entriesOf = (id: PaletteSectionId) => {
    const inSection = listed.filter((entry) => sectionOf(entry) === id);
    if (id === "waiting") return mostUrgentFirst(inSection);
    return id === "recent" && !isSearch ? inSection.slice(0, RECENT_IN_AN_EMPTY_BOX) : inSection;
  };
  return (isSearch ? SECTIONS_OF_A_SEARCH : SECTIONS_OF_AN_EMPTY_BOX)
    .map((id) => ({ id, entries: matchesAsTypedFirst(query, entriesOf(id)) }))
    .filter((section) => section.entries.length > 0);
}
