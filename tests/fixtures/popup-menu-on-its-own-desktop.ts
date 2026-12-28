/** Opens the Windows tray menu on a desktop nobody sees, presses the keys it is given in it, and prints what was chosen. */
import { dlopen } from "bun:ffi";
import { chooseFromPopupMenu } from "../../desktop/src/bun/windows-popup-menu.ts";

const { items, runs } = JSON.parse(process.argv[2]) as { items: Parameters<typeof chooseFromPopupMenu>[0]; runs: number[][] };
const GENERIC_ALL = 0x10000000;
const KEY_DOWN = 0x100;

const user32 = dlopen("user32.dll", {
  CreateDesktopW: { args: ["ptr", "ptr", "ptr", "u32", "u32", "ptr"], returns: "ptr" },
  SetThreadDesktop: { args: ["ptr"], returns: "i32" },
  PostThreadMessageW: { args: ["u32", "u32", "u64", "i64"], returns: "i32" },
}).symbols;
const kernel32 = dlopen("kernel32.dll", { GetCurrentThreadId: { args: [], returns: "u32" } }).symbols;

const desktop = user32.CreateDesktopW(Buffer.from(`mirador-test-${process.pid}\0`, "utf16le"), null, null, 0, GENERIC_ALL, null);
if (!desktop || !user32.SetThreadDesktop(desktop)) throw new Error("No desktop of its own for the menu.");

const chosen = runs.map((keys) => {
  for (const key of keys) user32.PostThreadMessageW(kernel32.GetCurrentThreadId(), KEY_DOWN, BigInt(key), 0n);
  return chooseFromPopupMenu(items);
});
console.log(JSON.stringify(chosen));
