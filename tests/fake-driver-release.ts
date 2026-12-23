import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { DriverPackage } from "../host/computer/driver-release.ts";

/** A program running the fake driver on Bun, even for Playwright's Node; Windows can't start a script without an extension. */
function writeProgram(folder: string) {
  const fakeDriver = join(import.meta.dirname, "fake-cua-driver.ts");
  const [name, script] = process.platform === "win32" ? ["cua-driver.cmd", `@bun "${fakeDriver}" %*\r\n`] : ["cua-driver", `#!/bin/sh\nexec bun '${fakeDriver}' "$@"\n`];
  writeFileSync(join(folder, name), script);
  chmodSync(join(folder, name), 0o755);
  return name;
}

/** Serves an archive to download in the pinned driver's place, whose program is the fake driver; Playwright's Node runs it too. */
export async function serveFakeDriverRelease(folder: string) {
  const content = join(folder, "content");
  const archive = join(folder, "driver.tar.gz");
  mkdirSync(content, { recursive: true });
  const executable = writeProgram(content);
  spawnSync("tar", ["-czf", archive, "-C", content, executable]);
  const bytes = readFileSync(archive);
  const server = createServer((_request, response) => response.writeHead(200, { "Content-Length": bytes.length }).end(bytes)).listen(0, "127.0.0.1");
  await once(server, "listening");
  const release: DriverPackage = {
    version: "0.0.1",
    file: "driver.tar.gz",
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/driver.tar.gz`,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    topFolders: 0,
    executable,
  };
  const stop = () => {
    server.closeAllConnections();
    server.close();
  };
  return { release, stop };
}
