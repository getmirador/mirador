import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { driverFolder, DriverInstaller, unpackCommand } from "../host/computer/driver-installer.ts";
import { driverPackage, type DriverPackage } from "../host/computer/driver-release.ts";
import type { DriverStatus } from "../shared/computer-setup.ts";

const root = mkdtempSync(join(tmpdir(), "computer-installer-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NESTED_EXECUTABLE = "Mirador Computer Control.app/Contents/MacOS/cua-driver";

function archiveOf(files: Record<string, string>) {
  const content = mkdtempSync(join(root, "content-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(content, dirname(path)), { recursive: true });
    writeFileSync(join(content, path), text);
  }
  const archive = `${content}.tar.gz`;
  Bun.spawnSync(["tar", "-czf", `../${basename(archive)}`, ...readdirSync(content)], { cwd: content });
  return readFileSync(archive);
}

const served = {
  "/flat": archiveOf({ "cua-driver": "flat driver", LICENSE: "MIT" }),
  "/nested": archiveOf({ [`cua-driver-rs-2/${NESTED_EXECUTABLE}`]: "mac driver", "cua-driver-rs-2/LICENSE": "MIT" }),
  "/garbage": Buffer.from("not an archive ".repeat(100)),
};

let requests: string[] = [];
let stalling = new Set<string>();

const startedThenStalled = (body: Buffer) => new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(body.subarray(0, 10))) });

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    requests.push(pathname);
    const body = served[pathname as keyof typeof served];
    if (!body) return new Response("not found", { status: 404 });
    return new Response(stalling.delete(pathname) ? startedThenStalled(body) : new Uint8Array(body));
  },
});
afterAll(() => server.stop(true));

beforeEach(() => {
  requests = [];
  stalling = new Set();
});

const sha256 = (content: Buffer) => createHash("sha256").update(content).digest("hex");

const releaseOf = (path: keyof typeof served, changes: Partial<DriverPackage> = {}): DriverPackage => ({
  version: "1.0.0",
  file: "driver.tar.gz",
  url: `http://127.0.0.1:${server.port}${path}`,
  size: served[path].length,
  sha256: sha256(served[path]),
  topFolders: 0,
  executable: "cua-driver",
  ...changes,
});

const nestedRelease = (changes: Partial<DriverPackage> = {}) => releaseOf("/nested", { version: "2.0.0", topFolders: 1, executable: NESTED_EXECUTABLE, ...changes });

function installerFor(release: DriverPackage | null, dataDir = mkdtempSync(join(root, "data-"))) {
  const statuses: DriverStatus[] = [];
  const installer: DriverInstaller = new DriverInstaller({ dataDir, release, onChange: () => statuses.push(installer.status()) });
  return { installer, dataDir, statuses };
}

const computerFiles = (dataDir: string) => readdirSync(join(dataDir, "computer"), { recursive: true }).map(String);

const nothingInstalled = (dataDir: string) => computerFiles(dataDir).filter((path) => path !== "download" && !path.endsWith(".part"));

async function untilDownloading(installer: DriverInstaller) {
  const giveUpAt = Date.now() + 5_000;
  const hasBytes = () => {
    const status = installer.status();
    return status.state === "installing" && status.done > 0;
  };
  while (!hasBytes()) {
    if (Date.now() > giveUpAt) throw new Error("The download never started");
    await Bun.sleep(10);
  }
}

describe("the pinned release", () => {
  test("has a package for each supported system, laid out as its archive is", () => {
    const layoutOf = (platform: NodeJS.Platform, arch: string) => {
      const { file, topFolders, executable, url } = driverPackage(platform, arch)!;
      expect(url).toBe(`https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/${file}`);
      return [file, topFolders, executable];
    };

    expect(layoutOf("linux", "arm64")).toEqual(["cua-driver-rs-0.84.1-linux-arm64-cli.tar.gz", 0, "cua-driver"]);
    expect(layoutOf("linux", "x64")).toEqual(["cua-driver-rs-0.84.1-linux-x86_64-cli.tar.gz", 0, "cua-driver"]);
    expect(layoutOf("win32", "x64")).toEqual(["cua-driver-rs-0.84.1-windows-x86_64-cli.zip", 1, "cua-driver.exe"]);
  });

  test("is Mirador's own app on macOS, which asks for permissions in the app's name", () => {
    const { url, sha256, size, topFolders, executable } = driverPackage("darwin", "arm64")!;
    expect(url).toBe(`https://github.com/getmirador/mirador/releases/download/computer-control-0.84.1-${sha256.slice(0, 7)}/mirador-computer-control-0.84.1-darwin-arm64.tar.gz`);
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(size).toBeGreaterThan(1_000_000);
    expect([topFolders, executable]).toEqual([0, "Mirador Computer Control.app/Contents/MacOS/cua-driver"]);
  });

  test("has none for other systems", () => {
    expect([driverPackage("darwin", "x64"), driverPackage("win32", "arm64"), driverPackage("freebsd", "x64")]).toEqual([null, null, null]);
  });

  test("is unpacked on Windows by Windows' own tar, which reads zip files", () => {
    expect(unpackCommand("win32", { SystemRoot: "D:\\Windows" }, "a.zip", "folder", 1)).toEqual([
      join("D:\\Windows", "System32", "tar.exe"),
      "-xf",
      "a.zip",
      "-C",
      "folder",
      "--strip-components",
      "1",
    ]);
    expect(unpackCommand("linux", {}, "a.tar.gz", "folder", 0)).toEqual(["tar", "-xf", "a.tar.gz", "-C", "folder"]);
  });
});

describe("installing", () => {
  test("downloads, checks and unpacks the release, leaving no archive behind", async () => {
    const { installer, dataDir, statuses } = installerFor(releaseOf("/flat"));
    expect(installer.executable()).toBeNull();

    await installer.install();

    expect(statuses[0]).toEqual({ state: "installing", done: 0, total: served["/flat"].length });
    expect(statuses.at(-1)).toEqual({ state: "installed", version: "1.0.0" });
    expect(installer.executable()).toBe(join(dataDir, "computer", "driver", "cua-driver"));
    expect(readFileSync(installer.executable()!, "utf8")).toBe("flat driver");
    expect(JSON.parse(readFileSync(join(driverFolder(dataDir), ".mirador-release.json"), "utf8"))).toEqual({ version: "1.0.0", sha256: sha256(served["/flat"]) });
    expect(readdirSync(join(dataDir, "computer")).sort()).toEqual(["download", "driver"]);
    expect(readdirSync(join(dataDir, "computer", "download"))).toEqual([]);
  });

  test("strips the archive's top folder, and a later start finds the install", async () => {
    const { installer, dataDir } = installerFor(nestedRelease());
    await installer.install();
    const atNextStart = installerFor(nestedRelease(), dataDir).installer;

    await atNextStart.load();

    expect(atNextStart.status()).toEqual({ state: "installed", version: "2.0.0" });
    expect(readFileSync(atNextStart.executable()!, "utf8")).toBe("mac driver");
    expect(existsSync(join(driverFolder(dataDir), "LICENSE"))).toBe(true);
  });

  test("installs nothing from a download with the wrong checksum", async () => {
    const { installer, dataDir } = installerFor(releaseOf("/flat", { sha256: "0".repeat(64) }));

    await installer.install();

    expect(installer.status()).toMatchObject({ state: "failed", problem: { code: "engine-download-differs" } });
    expect(installer.executable()).toBeNull();
    expect(nothingInstalled(dataDir)).toEqual([]);
  });

  test("installs nothing from an archive that doesn't unpack, and deletes it", async () => {
    const { installer, dataDir } = installerFor(releaseOf("/garbage"));

    await installer.install();

    expect(installer.status()).toMatchObject({ state: "failed", problem: { code: "engine-command-failed", command: "tar -xf" } });
    expect(computerFiles(dataDir)).toEqual(["download"]);
  });

  test("says why when the server has no such file", async () => {
    const { installer } = installerFor({ ...releaseOf("/flat"), url: `http://127.0.0.1:${server.port}/gone` });

    await installer.install();

    expect(installer.status()).toMatchObject({ state: "failed", problem: { code: "engine-download-answered", status: 404 } });
  });

  test("a cancelled install leaves nothing installed", async () => {
    stalling.add("/flat");
    const { installer, dataDir } = installerFor(releaseOf("/flat"));
    const run = installer.install();
    await untilDownloading(installer);

    installer.cancel();
    await run;

    expect(installer.status()).toEqual({ state: "not-installed" });
    expect(installer.executable()).toBeNull();
    expect(nothingInstalled(dataDir)).toEqual([]);
  });

  test("an install asked for right after a cancel starts over", async () => {
    stalling.add("/flat");
    const { installer } = installerFor(releaseOf("/flat"));
    void installer.install();
    await untilDownloading(installer);

    installer.cancel();
    await installer.install();

    expect(installer.status()).toEqual({ state: "installed", version: "1.0.0" });
  });

  test("two installs at once share one run, and an installed release isn't downloaded again", async () => {
    const { installer } = installerFor(releaseOf("/flat"));

    const first = installer.install();
    const second = installer.install();
    await Promise.all([first, second]);
    await installer.install();

    expect(second).toBe(first);
    expect(requests).toEqual(["/flat"]);
  });
});

describe("what is on disk", () => {
  const installedFlat = async () => {
    const { installer, dataDir } = installerFor(releaseOf("/flat"));
    await installer.install();
    return dataDir;
  };

  const loaded = async (release: DriverPackage, dataDir: string) => {
    const { installer } = installerFor(release, dataDir);
    await installer.load();
    return installer;
  };

  test("an install of another version or checksum counts as not installed", async () => {
    const dataDir = await installedFlat();

    const otherVersion = await loaded(releaseOf("/flat", { version: "1.0.1" }), dataDir);
    const otherChecksum = await loaded(releaseOf("/flat", { sha256: "f".repeat(64) }), dataDir);

    expect([otherVersion.status(), otherChecksum.status()]).toEqual([{ state: "not-installed" }, { state: "not-installed" }]);
    expect(otherVersion.executable()).toBeNull();
  });

  test("another version takes the place of the one installed, in the same folder", async () => {
    const dataDir = await installedFlat();
    const newer = await loaded(nestedRelease(), dataDir);

    await newer.install();

    expect(newer.executable()).toBe(join(driverFolder(dataDir), NESTED_EXECUTABLE));
    expect(existsSync(join(driverFolder(dataDir), "cua-driver"))).toBe(false);
    expect(readdirSync(join(dataDir, "computer")).sort()).toEqual(["download", "driver"]);
  });

  test("an unreadable marker or a missing program counts as not installed", async () => {
    const withBrokenMarker = await installedFlat();
    writeFileSync(join(driverFolder(withBrokenMarker), ".mirador-release.json"), "{");
    const withoutProgram = await installedFlat();
    rmSync(join(driverFolder(withoutProgram), "cua-driver"));

    const statuses = await Promise.all([withBrokenMarker, withoutProgram].map(async (dataDir) => (await loaded(releaseOf("/flat"), dataDir)).status()));

    expect(statuses).toEqual([{ state: "not-installed" }, { state: "not-installed" }]);
  });

  test("remove() while it installs cancels that and leaves nothing", async () => {
    stalling.add("/flat");
    const { installer, dataDir } = installerFor(releaseOf("/flat"));
    const run = installer.install();
    await untilDownloading(installer);

    await installer.remove();
    await run;

    expect(installer.status()).toEqual({ state: "not-installed" });
    expect(computerFiles(dataDir)).toEqual([]);
  });

  test("an archive found in the download folder is not trusted for its size", async () => {
    const release = releaseOf("/flat");
    const { installer, dataDir } = installerFor(release);
    const downloads = join(dataDir, "computer", "download");
    mkdirSync(downloads, { recursive: true });
    writeFileSync(join(downloads, release.file), Buffer.alloc(release.size));

    await installer.install();

    expect(installer.status()).toEqual({ state: "installed", version: "1.0.0" });
  });

  test("remove() takes the driver and its downloads away", async () => {
    const dataDir = await installedFlat();
    const installer = await loaded(releaseOf("/flat"), dataDir);

    await installer.remove();

    expect(installer.status()).toEqual({ state: "not-installed" });
    expect(installer.executable()).toBeNull();
    expect(computerFiles(dataDir)).toEqual([]);
  });

  test("an unsupported system has nothing to install", async () => {
    const { installer, dataDir, statuses } = installerFor(null);

    await installer.load();
    await installer.install();
    await installer.remove();

    expect(installer.status()).toEqual({ state: "unsupported" });
    expect(installer.executable()).toBeNull();
    expect(statuses).toEqual([]);
    expect(existsSync(join(dataDir, "computer"))).toBe(false);
  });
});
