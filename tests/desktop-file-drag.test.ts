import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cc } from "bun:ffi";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fileUrisForLinux,
  isWindowsAbsolutePath,
  MAX_DRAGGABLE_PATHS,
  normalizeWindowsPath,
  packNullSeparatedUtf8,
  packNullSeparatedUtf16,
  resolveDraggablePaths,
} from "../desktop/src/core/file-drag.ts";
import { LINUX_FILE_DRAG_C_SOURCE } from "../desktop/src/bun/linux-file-drag.ts";
import { verifyMacOSFileDragHelper } from "../desktop/src/bun/macos-file-drag.ts";
import { WINDOWS_FILE_DRAG_C_SOURCE } from "../desktop/src/bun/windows-file-drag.ts";

function compileCSource(name: string, source: string, symbols: Parameters<typeof cc>[0]["symbols"]): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), `mirador-cc-${name}-`));
  try {
    const file = join(dir, `${name}.c`);
    writeFileSync(file, source, { mode: 0o600 });
    return cc({ source: file, flags: "-nostdlib", symbols }).symbols as Record<string, unknown>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("native file drag path preparation", () => {
  let root: string;
  let fileA: string;
  let fileB: string;
  let dirA: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "mirador-file-drag-"));
    fileA = join(root, "report final.pdf");
    fileB = join(root, "notes #1 & 100%.txt");
    dirA = join(root, "folder");
    writeFileSync(fileA, "pdf");
    writeFileSync(fileB, "notes");
    mkdirSync(dirA);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("keeps unique existing absolute files and folders, and drops relative, missing, archive, and malformed entries", () => {
    const missing = join(root, "does-not-exist.txt");
    const brokenLink = join(root, "dangling.link");
    symlinkSync(missing, brokenLink);
    const archiveEntry = `${fileA}::inner/file.txt`;
    const result = resolveDraggablePaths([
      fileA,
      fileA,
      "relative/path.txt",
      missing,
      archiveEntry,
      `${fileA}\0extra`,
      "",
      null,
      42,
      dirA,
      brokenLink,
      fileB,
    ]);
    expect(result).toEqual([fileA, dirA, brokenLink, fileB]);
  });

  test("validates and normalizes Windows drive and UNC absolute paths on any platform", () => {
    expect(isWindowsAbsolutePath("C:\\Users\\demo\\file.txt")).toBe(true);
    expect(isWindowsAbsolutePath("D:/work/report.pdf")).toBe(true);
    expect(isWindowsAbsolutePath("\\\\fileserver\\share\\doc.docx")).toBe(true);
    expect(isWindowsAbsolutePath("relative\\file.txt")).toBe(false);
    expect(isWindowsAbsolutePath("\\drive-relative\\file.txt")).toBe(false);
    expect(isWindowsAbsolutePath("/unix/path")).toBe(false);
    expect(normalizeWindowsPath("D:/work/sub/report.pdf")).toBe("D:\\work\\sub\\report.pdf");

    const present = new Set(["C:\\Users\\demo\\a.txt", "\\\\srv\\share\\b.txt"]);
    const resolved = resolveDraggablePaths(["C:\\Users\\demo\\a.txt", "a.txt", "C:\\Users\\demo\\missing.txt", "\\\\srv\\share\\b.txt"], {
      exists: (p) => present.has(p),
      isAbsolutePath: isWindowsAbsolutePath,
    });
    expect(resolved).toEqual(["C:\\Users\\demo\\a.txt", "\\\\srv\\share\\b.txt"]);
  });

  test("caps the path count at MAX_DRAGGABLE_PATHS", () => {
    const many = Array.from({ length: MAX_DRAGGABLE_PATHS + 50 }, (_, index) => `/tmp/file-${index}.txt`);
    const resolved = resolveDraggablePaths(many, { exists: () => true, isAbsolutePath: () => true });
    expect(resolved).toHaveLength(MAX_DRAGGABLE_PATHS);
    expect(resolved[0]).toBe("/tmp/file-0.txt");
    expect(resolved.at(-1)).toBe(`/tmp/file-${MAX_DRAGGABLE_PATHS - 1}.txt`);
  });

  test("packs UTF-8 and UTF-16LE paths with double-NUL terminators", () => {
    expect(packNullSeparatedUtf8([])).toEqual(Buffer.from([0, 0]));
    expect(packNullSeparatedUtf8(["/tmp/a", "/tmp/café"])).toEqual(Buffer.from("/tmp/a\0/tmp/café\0\0", "utf8"));

    expect(packNullSeparatedUtf16([])).toEqual(Buffer.from([0, 0, 0, 0]));
    expect(packNullSeparatedUtf16(["C:\\a", "C:\\b"])).toEqual(Buffer.from("C:\\a\0C:\\b\0\0", "utf16le"));
  });

  test("encodes Linux file URIs with spaces, hashes, and percent signs safely", () => {
    const uris = fileUrisForLinux([fileA, fileB]);
    expect(uris[0]).toEndWith("/report%20final.pdf");
    expect(uris[1]).toEndWith("/notes%20%231%20&%20100%25.txt");
    expect(fileURLToPath(uris[0]!)).toBe(fileA);
    expect(fileURLToPath(uris[1]!)).toBe(fileB);
    for (const uri of uris) {
      expect(uri).toStartWith("file://");
      expect(uri).not.toContain("\n");
    }
  });

  test("compiles the Windows and Linux native C drag helpers cleanly under -nostdlib", () => {
    const win = compileCSource("win-drag", WINDOWS_FILE_DRAG_C_SOURCE, {
      setup: { args: Array(29).fill("ptr"), returns: "void" },
      schedule_drag: { args: ["ptr", "ptr", "u32", "u32"], returns: "i32" },
    });
    expect(typeof win.schedule_drag).toBe("function");

    const linux = compileCSource("linux-drag", LINUX_FILE_DRAG_C_SOURCE, {
      setup: { args: Array(28).fill("ptr"), returns: "void" },
      prepare_window: { args: ["ptr"], returns: "i32" },
      schedule_drag: { args: ["ptr", "ptr", "i32"], returns: "i32" },
    });
    expect(typeof linux.schedule_drag).toBe("function");
  });

  test.skipIf(process.platform !== "darwin")("builds real macOS AppKit NSDraggingItems, icons (including >8 icon reuse), drag source, and NSEvent", () => {
    expect(verifyMacOSFileDragHelper([fileA, fileB, dirA])).toBe(3);
    const twelve = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? fileA : fileB));
    expect(verifyMacOSFileDragHelper(twelve)).toBe(12);
  });
});
