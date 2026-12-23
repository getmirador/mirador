import { expect, test } from "bun:test";
import { shortcutsMatching } from "../web/Palette.tsx";
import { shortcutHelp } from "../web/shortcuts.ts";

const actionsOf = (groups: ReturnType<typeof shortcutHelp>) => groups.flatMap(({ shortcuts }) => shortcuts.map(({ action }) => action));

test("the shortcut list names each action once, on macOS and elsewhere", () => {
  for (const mac of [true, false]) {
    const actions = actionsOf(shortcutHelp(mac));
    expect(new Set(actions).size).toBe(actions.length);
  }
});

test("the filter keeps shortcuts whose action, keys or group hold every word, and drops empty groups", () => {
  const terminalSplit = shortcutsMatching("split shell", shortcutHelp(true));
  expect(terminalSplit.map(({ title }) => title)).toEqual(["In a terminal"]);
  expect(actionsOf(terminalSplit)).toEqual(["In a terminal: split it, the new shell right of it / below it"]);
  expect(actionsOf(shortcutsMatching("⌘K", shortcutHelp(true)))).toContain("Palette: go to a conversation, start one, open a dialog (in a terminal, clears it instead)");
  expect(shortcutsMatching("no such thing", shortcutHelp(true))).toEqual([]);
});
