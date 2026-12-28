import { expect, test } from "bun:test";
import { join } from "node:path";
import type { NativeTrayItem } from "../desktop/src/core/tray-menu.ts";

const KEY = { enter: 0x0d, escape: 0x1b, up: 0x26, down: 0x28 };

const items: NativeTrayItem[] = [
  { type: "normal", label: "Needs you: Fix R&&D · mirador", action: "open-conversation:c-7" },
  { type: "separator" },
  { type: "normal", label: "Open", action: "open" },
  { type: "normal", label: "Open at login", action: "toggle-open-at-login", checked: true },
  { type: "separator" },
  { type: "normal", label: "Quit", action: "quit" },
];

test.if(process.platform === "win32")("on Windows the tray's menu gives the action of the item chosen in it, and nothing when it is closed", () => {
  const runs = [
    [KEY.up, KEY.enter],
    [KEY.down, KEY.enter],
    [KEY.down, KEY.down, KEY.enter],
    [KEY.up, KEY.up, KEY.enter],
    [KEY.down, KEY.escape],
  ];
  const { stdout, stderr } = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures", "popup-menu-on-its-own-desktop.ts"), JSON.stringify({ items, runs })], { timeout: 15_000 });
  expect(stderr.toString()).toBe("");
  expect(JSON.parse(stdout.toString())).toEqual(["quit", "open-conversation:c-7", "open", "toggle-open-at-login", null]);
});
