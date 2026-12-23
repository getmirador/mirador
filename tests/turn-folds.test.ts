import { describe, expect, test } from "bun:test";
import type { TimelineBlock, ToolBlock } from "../shared/timeline.ts";
import { drawnEntries, turnFolds } from "../web/turn-folds.ts";

const user = (key: string, at: number): TimelineBlock => ({ kind: "user", key, at, text: "do it" });
const agent = (key: string, at: number, text = "done"): TimelineBlock => ({ kind: "agent", key, at, text });
const tool = (key: string, at: number, editedPaths: string[] = []): TimelineBlock => ({
  kind: "tool",
  key,
  at,
  toolCallId: key,
  title: key,
  status: "completed",
  content: editedPaths.map((path) => ({ type: "diff", path, oldText: "a", newText: "b" })),
  locations: [],
});
const recap = (key: string, at: number, tookMs: number, filesEdited: number): TimelineBlock => ({ kind: "notice", key, at, text: "", about: { kind: "turn-recap", tookMs, filesEdited } });
const failure = (key: string, at: number): TimelineBlock => ({ kind: "error", key, at, message: "no" });
const permission = (key: string, at: number, resolved: boolean): TimelineBlock => ({
  kind: "permission",
  key,
  at,
  permissionId: key,
  toolCall: { toolCallId: key },
  options: [],
  resolved,
  chosenOptionId: null,
});

const keysOf = (blocks: TimelineBlock[]) => blocks.map(({ key }) => key);
const foldedKeys = (timeline: TimelineBlock[], runningSince: number | null = null) => turnFolds(timeline, runningSince).map(({ folded }) => keysOf(folded));

describe("the folds of finished turns", () => {
  test("stand for what came between the message and the answer, with its steps, time and distinct files", () => {
    const timeline = [user("u", 1000), agent("a1", 2000, "I look first"), tool("t1", 3000, ["a.ts"]), tool("t2", 4000, ["a.ts", "b.ts"]), agent("a2", 9000)];
    const [fold] = turnFolds(timeline, null);
    expect(keysOf(fold!.folded)).toEqual(["a1", "t1", "t2"]);
    expect(fold).toMatchObject({ key: "u", answerKey: "a2", recapKey: null, steps: 2, tookMs: 8000, filesEdited: 2 });
  });

  test("take the time and files from the turn's recap where it has one", () => {
    const [fold] = turnFolds([user("u", 1000), tool("t1", 2000), tool("t2", 3000), agent("a", 4000), recap("r", 200_000, 199_000, 4)], null);
    expect(fold).toMatchObject({ recapKey: "r", tookMs: 199_000, filesEdited: 4 });
  });

  test("leave the running turn and those after it alone", () => {
    const timeline = [user("u1", 10), tool("t1", 11), tool("t2", 12), agent("a1", 13), user("u2", 20), tool("t3", 21), tool("t4", 22), agent("a2", 23)];
    expect(foldedKeys(timeline, 20)).toEqual([["t1", "t2"]]);
    expect(foldedKeys(timeline, 10)).toEqual([]);
    expect(foldedKeys(timeline)).toEqual([["t1", "t2"], ["t3", "t4"]]);
  });

  test("leave a turn alone that has no answer, no steps, or no more than one entry before its answer", () => {
    expect(foldedKeys([user("u", 10), tool("t1", 11), tool("t2", 12)])).toEqual([]);
    expect(foldedKeys([user("u", 10), agent("a1", 11), agent("a2", 12), agent("a3", 13)])).toEqual([]);
    expect(foldedKeys([user("u", 10), tool("t1", 11), agent("a", 12)])).toEqual([]);
  });

  test("keep errors in sight, and a turn open while an approval in it waits", () => {
    expect(foldedKeys([user("u", 10), tool("t1", 11), failure("e", 12), tool("t2", 13), agent("a", 14)])).toEqual([["t1", "t2"]]);
    const asking = (resolved: boolean) => [user("u", 10), tool("t1", 11), permission("p", 12, resolved), tool("t2", 13), agent("a", 14)];
    expect(foldedKeys(asking(false))).toEqual([]);
    expect(foldedKeys(asking(true))).toEqual([["t1", "p", "t2"]]);
  });

  test("take in the text that began a turn the agent began by itself, once another turn began after it", () => {
    const byItself: TimelineBlock[] = [{ kind: "agent", key: "a1", at: 10, text: "The job ended.", startsTurn: true }, tool("t", 11), agent("a2", 12)];
    expect(foldedKeys(byItself)).toEqual([]);
    expect(foldedKeys([...byItself, user("u", 20)])).toEqual([["a1", "t"]]);
  });

  test("keep a turn open while an approval waits after its answer too, as a background subagent's does", () => {
    const turn = (resolved: boolean) => [user("u", 10), tool("t1", 11), tool("t2", 12), agent("a", 13), permission("p", 14, resolved)];
    expect(foldedKeys(turn(false))).toEqual([]);
    expect(foldedKeys(turn(true))).toEqual([["t1", "t2"]]);
  });

  test("count the files subagents edited, and none an edit that didn't go through would have", () => {
    const edits = tool("edit", 1, ["sub.ts"]) as ToolBlock;
    const delegated: TimelineBlock = { ...(tool("task", 11) as ToolBlock), subagent: { blocks: [edits] } as ToolBlock["subagent"] };
    const turnedDown: TimelineBlock = { ...(tool("denied", 12, ["no.ts"]) as ToolBlock), status: "failed" };
    expect(turnFolds([user("u", 10), delegated, turnedDown, agent("a", 13)], null)[0]!.filesEdited).toBe(1);
  });
});

describe("the entries drawn", () => {
  const timeline = [user("u", 10), agent("a1", 11), tool("t1", 12), tool("t2", 13), agent("a2", 14), recap("r", 15, 4, 0)];
  const folds = turnFolds(timeline, null);
  const drawn = (firstLoaded: number, open: string[] = []) => drawnEntries(timeline, firstLoaded, folds, new Set(open));

  test("are as many as the timeline's loaded blocks, folded or not", () => {
    expect(keysOf(drawn(0).map(({ block }) => block))).toEqual(keysOf(timeline));
    expect(drawn(2)).toHaveLength(4);
  });

  test("have the fold's line above the first folded one, and the answer headed with its author while it is closed", () => {
    const closed = drawn(0);
    expect(closed.filter(({ lineAbove }) => lineAbove).map(({ block }) => block.key)).toEqual(["a1"]);
    expect(closed.filter(({ hidden }) => hidden).map(({ block }) => block.key)).toEqual(["a1", "t1", "t2", "r"]);
    expect(closed.find(({ block }) => block.key === "a2")!.startsGroup).toBe(true);
  });

  test("show again in an open fold, all but the recap its line already says", () => {
    const opened = drawn(0, ["u"]);
    expect(opened.filter(({ hidden }) => hidden).map(({ block }) => block.key)).toEqual(["r"]);
    expect(opened.find(({ block }) => block.key === "a2")!.startsGroup).toBe(false);
  });

  test("keep the line where only the end of a fold is loaded, and the recap where none of it is", () => {
    expect(drawn(3)[0]!.lineAbove?.key).toBe("u");
    expect(drawn(4).filter(({ lineAbove, hidden }) => lineAbove || hidden)).toEqual([]);
  });
});
