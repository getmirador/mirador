import { describe, expect, test } from "bun:test";
import type { Conversation } from "../shared/model.ts";
import { delegatedGroups, needsClearFinishedForAll } from "../web/delegated-groups.ts";

const task = (plugin: string, finished: boolean) => ({ startedBy: { conversationId: "caller", plugin, reply: finished ? { ended: "finished", text: "" } : null } }) as unknown as Conversation;
const working = (plugin: string) => task(plugin, false);
const finished = (plugin: string) => task(plugin, true);
const needsOne = (...tasks: Conversation[]) => needsClearFinishedForAll(delegatedGroups(tasks));

describe("one Clear finished for all delegated tasks", () => {
  test("is there for finished tasks of several plugins, and for those of a plugin that isn't known", () => {
    expect(needsOne(finished("board"), finished("race"))).toBe(true);
    expect(needsOne(finished("board"), finished("board"), finished("race"))).toBe(true);
    expect(needsOne(finished(""), finished(""))).toBe(true);
  });

  test("is not there when one plugin's group has all that finished, whatever else still works", () => {
    expect(needsOne(finished("board"), finished("board"))).toBe(false);
    expect(needsOne(finished("board"), finished("board"), working("race"))).toBe(false);
  });

  test("is not there for a single finished task, which has its own Dismiss", () => {
    expect(needsOne(finished("board"), working("race"))).toBe(false);
    expect(needsOne(working("board"), working("board"))).toBe(false);
  });
});
