import { describe, expect, test } from "bun:test";
import { renameWhenFree } from "../host/rename-when-free.ts";

const failingWith = (code: string) => Object.assign(new Error(code), { code });

/** A rename that fails with `code` the first `times` times, then succeeds; counts its tries. */
function renameHeld(code: string, times: number) {
  const tries: string[] = [];
  const rename = (from: string, to: string) => {
    tries.push(`${from} -> ${to}`);
    if (tries.length <= times) throw failingWith(code);
  };
  return { rename, tries };
}

describe("renaming a folder another process still holds", () => {
  const isWindows = process.platform === "win32";

  test("tries again until it is let go", async () => {
    for (const code of isWindows ? ["EPERM", "EACCES", "EBUSY"] : ["EBUSY"]) {
      const { rename, tries } = renameHeld(code, 2);
      await renameWhenFree("staged", "plugin", rename);
      expect(tries).toEqual(["staged -> plugin", "staged -> plugin", "staged -> plugin"]);
    }
  });

  test("fails with the system's error once the folder stays held past the wait", async () => {
    const { rename } = renameHeld("EBUSY", Infinity);
    await expect(renameWhenFree("staged", "plugin", rename, 300)).rejects.toMatchObject({ code: "EBUSY" });
  });

  test.skipIf(isWindows)("fails at once for a missing permission, which only Windows also answers for a held folder", async () => {
    for (const code of ["EPERM", "EACCES"]) {
      const { rename, tries } = renameHeld(code, Infinity);
      await expect(renameWhenFree("staged", "plugin", rename)).rejects.toMatchObject({ code });
      expect(tries).toHaveLength(1);
    }
  });

  test("fails at once for any other error", async () => {
    const { rename, tries } = renameHeld("ENOENT", Infinity);
    await expect(renameWhenFree("staged", "plugin", rename)).rejects.toMatchObject({ code: "ENOENT" });
    expect(tries).toHaveLength(1);
  });
});
