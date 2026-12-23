import { expect, test } from "bun:test";
import { foldSteps } from "../web/canvas-bar-folds.ts";

const tabs = [
  { key: "changes", isTool: false },
  { key: "beads", isTool: true },
  { key: "github", isTool: true },
  { key: "stage", isTool: true },
];

test("tools leave the bar one by one from the last, before Point and ask and the conversation's own tabs", () => {
  expect(foldSteps(tabs, null)).toEqual([
    { level: 0, foldedTabs: [] },
    { level: 1, foldedTabs: [] },
    { level: 1, foldedTabs: ["stage"] },
    { level: 1, foldedTabs: ["github", "stage"] },
    { level: 1, foldedTabs: ["beads", "github", "stage"] },
    { level: 2, foldedTabs: ["beads", "github", "stage"] },
    { level: 3, foldedTabs: ["changes", "beads", "github", "stage"] },
    { level: 4, foldedTabs: ["changes", "beads", "github", "stage"] },
  ]);
});

test("the open tab leaves the bar only at the last step", () => {
  const steps = foldSteps(tabs, "stage");
  expect(steps.slice(0, -1).filter(({ foldedTabs }) => foldedTabs.includes("stage"))).toEqual([]);
  expect(steps.at(-1)!.foldedTabs).toContain("stage");
});
