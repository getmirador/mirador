import { dlopen } from "bun:ffi";
import type { NativeTrayItem } from "../core/tray-menu.ts";

const MENU_ITEM = { grayed: 0x1, checked: 0x8, separator: 0x800 } as const;
const HIDDEN_POPUP_WINDOW = 0x80000000;
const TOOL_WINDOW = 0x80;
const NO_MESSAGE = 0;
/** TPM_RETURNCMD | TPM_NONOTIFY | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON */
const RETURN_THE_CHOICE_OPENING_UPWARDS = 0x100 | 0x80 | 0x20 | 0x2;

const user32 = () =>
  dlopen("user32.dll", {
    CreateWindowExW: { args: ["u32", "ptr", "ptr", "u32", "i32", "i32", "i32", "i32", "ptr", "ptr", "ptr", "ptr"], returns: "ptr" },
    DestroyWindow: { args: ["ptr"], returns: "i32" },
    CreatePopupMenu: { args: [], returns: "ptr" },
    AppendMenuW: { args: ["ptr", "u32", "u64", "ptr"], returns: "i32" },
    DestroyMenu: { args: ["ptr"], returns: "i32" },
    GetCursorPos: { args: ["ptr"], returns: "i32" },
    SetForegroundWindow: { args: ["ptr"], returns: "i32" },
    TrackPopupMenu: { args: ["ptr", "u32", "i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
    PostMessageW: { args: ["ptr", "u32", "u64", "i64"], returns: "i32" },
  }).symbols;

let loaded: ReturnType<typeof user32> | null = null;

const wideString = (text: string) => Buffer.from(`${text}\0`, "utf16le");

/** An item's id is its place in the list, counted from 1, as 0 is Windows' answer for no choice. */
function buildMenu(windows: ReturnType<typeof user32>, items: readonly NativeTrayItem[]) {
  const menu = windows.CreatePopupMenu();
  if (!menu) throw new Error("Windows made no menu for the tray icon.");
  for (const [index, item] of items.entries()) {
    if (item.type === "separator") windows.AppendMenuW(menu, MENU_ITEM.separator, 0n, null);
    else {
      const flags = (item.enabled === false ? MENU_ITEM.grayed : 0) | (item.checked ? MENU_ITEM.checked : 0);
      windows.AppendMenuW(menu, flags, BigInt(index + 1), wideString(item.label));
    }
  }
  return menu;
}

/**
 * Shows a menu at the mouse pointer and waits for the choice, holding its thread meanwhile; null when it is closed
 * without one. The menu closes on a click elsewhere only while a window of this app is in front, so it gets a hidden
 * one, which goes with it: a window left on a thread that reads no messages would hang those who send to all windows.
 */
export function chooseFromPopupMenu(items: readonly NativeTrayItem[]): string | null {
  const windows = (loaded ??= user32());
  const owner = windows.CreateWindowExW(TOOL_WINDOW, wideString("STATIC"), wideString(""), HIDDEN_POPUP_WINDOW, 0, 0, 0, 0, null, null, null, null);
  if (!owner) throw new Error("Windows made no window for the tray icon's menu.");
  try {
    const menu = buildMenu(windows, items);
    try {
      const pointer = new Int32Array(2);
      windows.GetCursorPos(pointer);
      windows.SetForegroundWindow(owner);
      const chosen = items[windows.TrackPopupMenu(menu, RETURN_THE_CHOICE_OPENING_UPWARDS, pointer[0], pointer[1], 0, owner, null) - 1];
      windows.PostMessageW(owner, NO_MESSAGE, 0n, 0n);
      return chosen?.type === "normal" ? (chosen.action ?? null) : null;
    } finally {
      windows.DestroyMenu(menu);
    }
  } finally {
    windows.DestroyWindow(owner);
  }
}
