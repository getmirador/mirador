import { expect, test } from "bun:test";
import { computerStateOf, isComputerOn, waitsForGrants, type ComputerStatus } from "../shared/computer-setup.ts";
import { mayAskForComputer } from "../shared/computer.ts";
import type { Conversation } from "../shared/model.ts";

const ready: ComputerStatus = {
  driver: { state: "installed", version: "1.0.0" },
  downloadBytes: 1,
  system: "macos",
  on: true,
  grants: { accessibility: true, screenRecording: true },
  grantsAddedByHand: true,
  driverAppPath: null,
  problem: null,
};

test("computer control is on once its driver is installed and it is switched on", () => {
  expect(isComputerOn(ready)).toBe(true);
  expect(isComputerOn({ ...ready, on: false })).toBe(false);
  expect(isComputerOn({ ...ready, driver: { state: "not-installed" } })).toBe(false);
});

test("its state tells off, a problem, and on macOS that nobody asked for its grants yet", () => {
  expect(computerStateOf(ready)).toBe("ready");
  expect(computerStateOf({ ...ready, on: false, problem: { code: "no-desktop-session" } })).toBe("off");
  expect(computerStateOf({ ...ready, problem: { code: "no-desktop-session" } })).toBe("problem");
  expect(computerStateOf({ ...ready, grants: null })).toBe("checking");
  expect(computerStateOf({ ...ready, system: "linux", grants: null })).toBe("ready");
});

test("it waits for grants only once macOS said that one is missing", () => {
  expect(waitsForGrants(ready)).toBe(false);
  expect(waitsForGrants({ ...ready, grants: null })).toBe(false);
  expect(waitsForGrants({ ...ready, grants: { accessibility: true, screenRecording: false } })).toBe(true);
});

test("a read-only side chat, a sandboxed conversation and one that works for a room may not ask for it", () => {
  const mayAsk = (conversation: Partial<Conversation>) => mayAskForComputer(conversation as Conversation);
  expect(mayAsk({})).toBe(true);
  expect(mayAsk({ sideChatOf: "c1", sideChatMayChangeFiles: true })).toBe(true);
  expect(mayAsk({ sideChatOf: "c1" })).toBe(false);
  expect(mayAsk({ inSandbox: true })).toBe(false);
  expect(mayAsk({ roomId: "r1" })).toBe(false);
});
