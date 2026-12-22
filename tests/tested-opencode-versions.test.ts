import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isNewerVersion } from "../shared/newer-version.ts";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

test("the Windows workflow and the Linux image test the same current and old opencode", () => {
  const onWindows = [...read(".github/workflows/windows-e2e.yml").matchAll(/@opencode\/cli@([\d.]+)/g)].map(([, version]) => version!);
  const dockerfile = read("scripts/linux-test.Dockerfile");
  const inLinux = ["OPENCODE_VERSION", "OLD_OPENCODE_VERSION"].map((name) => dockerfile.match(new RegExp(`^ARG ${name}=([\\d.]+)$`, "m"))?.[1] ?? "");
  expect(onWindows).toEqual(inLinux);
  expect(isNewerVersion(inLinux[0]!, inLinux[1]!)).toBe(true);
});
