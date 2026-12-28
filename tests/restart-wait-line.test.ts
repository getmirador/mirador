import { expect, test } from "bun:test";
import { restartWaitLine } from "../web/restart-wait-line.ts";

const conversation = (id: string, title: string) => ({ id, title, titleSetByUser: true });
const conversations = [conversation("c1", "Fix the build"), conversation("c2", "Write the docs"), conversation("c3", "Tidy up")];

test("names the first two conversations at work and counts the others", () => {
  expect(restartWaitLine(["c2"], conversations)).toBe("The host restarts when idle. At work: Write the docs.");
  expect(restartWaitLine(["c3", "c2", "c1"], conversations)).toBe("The host restarts when idle. At work: Fix the build, Write the docs, and 1 other.");
});

test("counts work that is no conversation the page knows, such as an agent's update", () => {
  expect(restartWaitLine(["c1", "unknown", "unknown too"], conversations)).toBe("The host restarts when idle. At work: Fix the build and 2 others.");
  expect(restartWaitLine(["unknown"], conversations)).toBe("The host restarts when idle. At work: 1 task.");
});

test("says the restart is about to come when nothing works any more", () => {
  expect(restartWaitLine([], conversations)).toBe("No agent is at work. The host restarts in a moment.");
});
