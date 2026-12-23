import type { BrowserWindow } from "electrobun/main";
import { resolveDraggablePaths } from "../core/file-drag.ts";
import { prepareLinuxFileDrag, startLinuxFileDrag } from "./linux-file-drag.ts";
import { startMacOSFileDrag } from "./macos-file-drag.ts";
import { startWindowsFileDrag } from "./windows-file-drag.ts";

/** Hooks a newly opened desktop window for native file drags (Linux needs primary button-press events for Wayland/GTK3). */
export function prepareNativeFileDrag(window: BrowserWindow): void {
  if (process.platform !== "linux") return;
  try {
    // Only pass window.ptr (GtkWindow*): window.webview.ptr is Electrobun's C++ AbstractView* wrapper, not a GtkWidget*.
    prepareLinuxFileDrag(window.ptr);
  } catch (error) {
    console.error("Could not prepare window for native file drag:", error);
  }
}

/** Starts an OS-native file drag session for existing local paths from a desktop window. */
export function startNativeFileDrag(window: BrowserWindow | null, paths: readonly unknown[]): boolean {
  if (!window) return false;
  const validPaths = resolveDraggablePaths(paths);
  if (validPaths.length === 0) return false;
  try {
    if (process.platform === "darwin") return startMacOSFileDrag(window.ptr, validPaths);
    if (process.platform === "win32") return startWindowsFileDrag(window.ptr, validPaths);
    if (process.platform === "linux") return startLinuxFileDrag(window.ptr, validPaths);
  } catch (error) {
    console.error("Could not start native file drag:", error);
  }
  return false;
}
