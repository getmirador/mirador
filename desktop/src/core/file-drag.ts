import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_DRAGGABLE_PATHS = 500;

export interface ResolveDraggablePathsOptions {
  exists?: (path: string) => boolean;
  isAbsolutePath?: (path: string) => boolean;
}

/** Whether `path` is a Windows drive or UNC absolute path (rejecting drive-relative `\foo` or `/foo`). */
export const isWindowsAbsolutePath = (path: string): boolean => /^([a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(path);

/** Normalizes forward slashes to backslashes for Windows Shell APIs such as `ILCreateFromPathW`. */
export const normalizeWindowsPath = (path: string): string => path.replaceAll("/", "\\");

function entryExistsOnDisk(path: string): boolean {
  try {
    // Use lstatSync so broken symlinks (which Commander can move/copy internally) aren't silently dropped.
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Filters a plugin's requested file-drag paths down to unique, existing, absolute local paths.
 * Rejects relative/drive-relative paths, NUL bytes, and Commander-style virtual archive paths (`archive.zip::inner`).
 */
export function resolveDraggablePaths(paths: readonly unknown[], options: ResolveDraggablePathsOptions = {}): string[] {
  const exists = options.exists ?? entryExistsOnDisk;
  const isAbsolutePath = options.isAbsolutePath ?? (process.platform === "win32" ? isWindowsAbsolutePath : isAbsolute);
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (raw.includes("\0") || raw.includes("::")) continue;
    if (!isAbsolutePath(raw) || seen.has(raw)) continue;
    let present = false;
    try {
      present = exists(raw);
    } catch {
      present = false;
    }
    if (!present) continue;
    seen.add(raw);
    resolved.push(raw);
    if (resolved.length >= MAX_DRAGGABLE_PATHS) break;
  }
  return resolved;
}

/** Double-NUL-terminated UTF-8 list of strings (`a\0b\0\0`) for native C drag helpers. */
export function packNullSeparatedUtf8(values: readonly string[]): Buffer {
  if (values.length === 0) return Buffer.alloc(2);
  return Buffer.from(`${values.join("\0")}\0\0`, "utf8");
}

/** Double-NUL-terminated UTF-16LE list of strings (`a\0b\0\0`) for Windows Shell / `DROPFILES`. */
export function packNullSeparatedUtf16(values: readonly string[]): Buffer {
  if (values.length === 0) return Buffer.alloc(4);
  return Buffer.from(`${values.join("\0")}\0\0`, "utf16le");
}

/** Percent-encoded `file://` URIs for GTK3 `gtk_selection_data_set_uris` (`text/uri-list`). */
export function fileUrisForLinux(paths: readonly string[]): string[] {
  return paths.map((path) => pathToFileURL(path).href);
}
