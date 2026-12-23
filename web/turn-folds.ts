import { useMemo, useState } from "react";
import { textsOf } from "../shared/find.ts";
import { startsAuthorGroup, type TimelineBlock, type ToolBlock } from "../shared/timeline.ts";
import { turnsIn } from "../shared/timeline-turns.ts";
import { readableToolTitle } from "../shared/tool-title.ts";
import { toolTitlesOfPlugins } from "./plugin-settings.ts";
import { storedChoice } from "./stored-choice.ts";

const foldFinishedTurns = storedChoice<"off" | "on">("mirador-fold-finished-turns", ["off", "on"], "off");

export const setFoldFinishedTurns = (on: boolean) => foldFinishedTurns.set(on ? "on" : "off");

export const useFoldFinishedTurns = () => foldFinishedTurns.use() === "on";

/** What a finished turn did between the message that began it and its answer, which one line can stand for. */
export interface TurnFold {
  /** The key of the block that began the turn. */
  key: string;
  begunAt: number;
  folded: TimelineBlock[];
  /** The line under the answer saying how long the turn took, which the fold's own line says instead. */
  recapKey: string | null;
  answerKey: string;
  steps: number;
  tookMs: number;
  filesEdited: number;
}

/** One block alone takes no more room than the line that would stand for it. */
const FEWEST_BLOCKS_FOLDED = 2;

const beganByItself = ([first]: TimelineBlock[]) => first!.kind !== "user" && first!.kind !== "command";

const awaitsAnswer = (block: TimelineBlock) => block.kind === "permission" && !block.resolved;

const isStep = (block: TimelineBlock): block is ToolBlock => block.kind === "tool";

const withSubagentsSteps = (steps: ToolBlock[]): ToolBlock[] => steps.flatMap((step) => [step, ...withSubagentsSteps(step.subagent?.blocks.filter(isStep) ?? [])]);

const filesEditedBy = (steps: ToolBlock[]) =>
  new Set(
    withSubagentsSteps(steps)
      .filter(({ status }) => status === "completed")
      .flatMap(({ content }) => content.flatMap((part) => (part.type === "diff" ? [part.path] : []))),
  ).size;

function foldOf(turn: TimelineBlock[]): TurnFold | null {
  const answerAt = turn.findLastIndex((block) => block.kind === "agent" && block.text.trim() !== "");
  const between = turn.slice(beganByItself(turn) ? 0 : 1, Math.max(0, answerAt));
  const folded = between.filter(({ kind }) => kind !== "error");
  const steps = folded.filter(isStep);
  if (steps.length === 0 || folded.length < FEWEST_BLOCKS_FOLDED || turn.some(awaitsAnswer)) return null;
  const [opening] = turn;
  const answer = turn[answerAt]!;
  const recap = turn.slice(answerAt).flatMap((block) => (block.kind === "notice" && block.about.kind === "turn-recap" ? [{ key: block.key, ...block.about }] : []))[0];
  return {
    key: opening!.key,
    begunAt: opening!.at,
    folded,
    recapKey: recap?.key ?? null,
    answerKey: answer.key,
    steps: steps.length,
    tookMs: recap?.tookMs ?? answer.at - opening!.at,
    filesEdited: recap?.filesEdited ?? filesEditedBy(steps),
  };
}

/**
 * The folds of the turns that ended: those begun before the running one, or all of them while none runs. A turn the
 * agent began by itself runs while its conversation is idle, so it counts as ended once another one begins.
 */
export const turnFolds = (timeline: TimelineBlock[], runningSince: number | null): TurnFold[] =>
  turnsIn(timeline)
    .filter((turn, index, turns) => (runningSince === null || turn[0]!.at < runningSince) && !(beganByItself(turn) && index === turns.length - 1))
    .flatMap((turn) => foldOf(turn) ?? []);

const NO_FOLDS: TurnFold[] = [];
const NONE_HELD_OPEN: ReadonlySet<string> = new Set();

/** What the reader's place in the transcript needs around a change to what is folded. */
interface PlaceKeeping {
  isPinned: () => boolean;
  holdPlace: () => void;
  keepPlaceThrough: (change: () => void, lookedAt: Element) => void;
}

/**
 * The folds of the conversation on screen, and which of them the reader has open. A turn that ends while they read
 * further up stays open, so what they read isn't taken from under them.
 */
export function useTurnFolds(timeline: TimelineBlock[], runningSince: number | null, { isPinned, holdPlace, keepPlaceThrough }: PlaceKeeping) {
  const on = useFoldFinishedTurns();
  const folds = useMemo(() => (on ? turnFolds(timeline, runningSince) : NO_FOLDS), [on, timeline, runningSince]);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [ranSince, setRanSince] = useState(runningSince);
  const open = (keys: string[]) => setOpened((before) => (keys.every((key) => before.has(key)) ? before : new Set([...before, ...keys])));
  if (ranSince !== runningSince) {
    setRanSince(runningSince);
    if (ranSince !== null && !isPinned()) {
      holdPlace();
      open(folds.filter(({ begunAt }) => begunAt >= ranSince).map(({ key }) => key));
    }
  }
  const openHolding = (blockKey: string) => open(folds.filter(({ folded }) => folded.some(({ key }) => key === blockKey)).map(({ key }) => key));
  const toggle = (key: string, line: Element) =>
    keepPlaceThrough(() => setOpened((before) => (before.has(key) ? new Set([...before].filter((each) => each !== key)) : new Set([...before, key]))), line);
  return { folds, opened, openHolding, toggle };
}

const titlesShown = (block: TimelineBlock) =>
  isStep(block) ? withSubagentsSteps([block]).map(({ title, rawInput }) => readableToolTitle(title, toolTitlesOfPlugins(), rawInput)) : [];

/** The folds holding a match, which stay open while the reader searches the conversation. */
export const useFoldsHeldOpen = (folds: TurnFold[], matches: ((text: string) => boolean) | null): ReadonlySet<string> =>
  useMemo(() => {
    if (!matches) return NONE_HELD_OPEN;
    const holdsMatch = (block: TimelineBlock) => [...textsOf(block), ...titlesShown(block)].some(matches);
    return new Set(folds.filter(({ folded }) => folded.some(holdsMatch)).map(({ key }) => key));
  }, [folds, matches]);

export interface DrawnEntry {
  block: TimelineBlock;
  startsGroup: boolean;
  /** Its fold's line stands for it. */
  hidden: boolean;
  /** The fold whose line is drawn above it. */
  lineAbove: TurnFold | null;
}

/** The timeline's entries from the first one loaded on, each fold's line above the first of its blocks among them. */
export function drawnEntries(timeline: TimelineBlock[], firstLoaded: number, folds: TurnFold[], open: ReadonlySet<string>): DrawnEntry[] {
  const foldOfBlock = new Map(folds.flatMap((fold) => fold.folded.map(({ key }) => [key, fold] as const)));
  const foldOfRecap = new Map(folds.map((fold) => [fold.recapKey, fold]));
  const foldOfAnswer = new Map(folds.map((fold) => [fold.answerKey, fold]));
  const withLine = new Set<TurnFold>();
  return timeline.slice(firstLoaded).map((block, offset) => {
    const fold = foldOfBlock.get(block.key);
    const lineAbove = fold && !withLine.has(fold) ? fold : null;
    if (lineAbove) withLine.add(lineAbove);
    const recapped = foldOfRecap.get(block.key);
    const answered = foldOfAnswer.get(block.key);
    const followsClosedFold = answered !== undefined && withLine.has(answered) && !open.has(answered.key);
    return {
      block,
      startsGroup: offset === 0 || followsClosedFold || startsAuthorGroup(timeline, firstLoaded + offset),
      hidden: fold ? !open.has(fold.key) : recapped !== undefined && withLine.has(recapped),
      lineAbove,
    };
  });
}
