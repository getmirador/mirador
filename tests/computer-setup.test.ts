import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSetup } from "../host/computer/computer-setup.ts";
import type { ComputerStatus } from "../shared/computer-setup.ts";
import { serveFakeDriverRelease } from "./fake-driver-release.ts";
import { removeOnceFree } from "./remove-once-free.ts";

const onWindows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "computer-setup-"));
const download = await serveFakeDriverRelease(join(root, "release"));
afterAll(async () => {
  download.stop();
  await removeOnceFree(root);
});

const changedVariables = ["FAKE_DRIVER_GRANTS", "FAKE_DRIVER_LOG", "DISPLAY", "WAYLAND_DISPLAY", "PATH"] as const;
const variablesBefore = Object.fromEntries(changedVariables.map((name) => [name, process.env[name]]));
const running: ComputerSetup[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((setup) => setup.stop()));
  for (const name of changedVariables) {
    if (variablesBefore[name] === undefined) delete process.env[name];
    else process.env[name] = variablesBefore[name];
  }
});

function setupOn(platform: NodeJS.Platform, { dataDir = mkdtempSync(join(root, "data-")), on = false, release = download.release as typeof download.release | null, systemVersion = "27.3.0" } = {}) {
  const grantsFile = join(dataDir, "grants.json");
  const logFile = join(dataDir, "log");
  process.env.FAKE_DRIVER_GRANTS = grantsFile;
  process.env.FAKE_DRIVER_LOG = logFile;
  process.env.DISPLAY = ":0";
  const allow = (accessibility: boolean, screen_recording: boolean) => writeFileSync(grantsFile, JSON.stringify({ accessibility, screen_recording }));
  const seen: ComputerStatus[] = [];
  const opened: string[][] = [];
  const displayEvents: string[] = [];
  const setup: ComputerSetup = new ComputerSetup({
    open: (args) => opened.push(args),
    systemVersion,
    dataDir,
    platform,
    release,
    holdDisplayAwake: () => {
      displayEvents.push("held");
      return { release: () => displayEvents.push("released") };
    },
    permissions: { refusal: () => null, allowsWithoutAsking: () => true, ask: async () => "denied", allowed: () => [], allow() {} },
    switchedOn: { get: () => on, set: (now) => (on = now) },
    onChange: () => seen.push(setup.status()),
  });
  running.push(setup);
  const starts = () => readFileSync(logFile, "utf8").split("\n").filter((line) => line.includes('"mode":"mcp"') && line.includes('"cwd"')).length;
  return { setup, seen, allow, dataDir, starts, opened, displayEvents };
}

describe.skipIf(onWindows)("on macOS", () => {
  test("setting it up downloads the driver, then waits for what macOS has to allow", async () => {
    const { setup, seen, allow, starts } = setupOn("darwin");
    allow(false, false);
    expect(setup.status()).toMatchObject({ driver: { state: "not-installed" }, on: false, system: "macos", downloadBytes: download.release.size, grants: null });
    expect(setup.isOn()).toBe(false);
    await setup.setUp();
    expect(seen.map(({ driver }) => driver.state)).toContain("installing");
    expect(setup.status()).toMatchObject({ driver: { state: "installed" }, on: true, grants: { accessibility: false, screenRecording: false }, problem: null });
    allow(true, true);
    await setup.check();
    expect(setup.status().grants).toEqual({ accessibility: true, screenRecording: true });
    expect(starts()).toBe(2);
    await setup.check();
    expect(starts()).toBe(2);
  });

  test("the page can open its lists and show the driver to add to them", async () => {
    const { setup, opened, dataDir } = setupOn("darwin");
    await setup.handle({ type: "computer.show-driver" });
    expect(opened).toEqual([]);
    await setup.handle({ type: "computer.set-up" });
    await setup.handle({ type: "computer.show-grant", grant: "accessibility" });
    await setup.handle({ type: "computer.show-grant", grant: "screenRecording" });
    await setup.handle({ type: "computer.show-driver" });
    expect(opened.map((args) => args.join(" "))).toEqual([expect.stringContaining("?Privacy_Accessibility"), expect.stringContaining("?Privacy_ScreenCapture"), `-R ${join(dataDir, "computer", "driver", "cua-driver")}`]);
    const onLinux = setupOn("linux");
    await onLinux.setup.handle({ type: "computer.show-grant", grant: "accessibility" });
    expect(onLinux.opened).toEqual([]);

    const appRelease = { ...download.release, executable: "Mirador Computer Control.app/Contents/MacOS/cua-driver" };
    const withApp = setupOn("darwin", { release: appRelease });
    const appDir = join(withApp.dataDir, "computer", "driver", "Mirador Computer Control.app");
    mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(appDir, "Contents", "MacOS", "cua-driver"), "");
    writeFileSync(join(withApp.dataDir, "computer", "driver", ".mirador-release.json"), JSON.stringify({ version: appRelease.version, sha256: appRelease.sha256 }));
    await withApp.setup.load();
    await withApp.setup.handle({ type: "computer.show-driver" });
    expect(withApp.opened).toEqual([["-R", appDir]]);
  });

  test("asking again while nothing changes tells the page nothing", async () => {
    const { setup, seen, allow } = setupOn("darwin");
    allow(true, false);
    await setup.setUp();
    const told = seen.length;
    await Promise.all([setup.check(), setup.check()]);
    await setup.check();
    expect(seen).toHaveLength(told);
  });
});

test("only a newer macOS leaves adding the driver to its lists to the user", () => {
  expect(setupOn("darwin").setup.status().grantsAddedByHand).toBe(true);
  expect(setupOn("darwin", { systemVersion: "25.1.0" }).setup.status().grantsAddedByHand).toBe(false);
  expect(setupOn("linux").setup.status().grantsAddedByHand).toBe(false);
});

describe.skipIf(onWindows)("driverAppPath", () => {
  test("is null before install, points at the driver or .app on macOS after install, and stays null on Linux", async () => {
    const onMac = setupOn("darwin");
    expect(onMac.setup.status().driverAppPath).toBeNull();
    await onMac.setup.setUp();
    expect(onMac.setup.status().driverAppPath).toBe(join(onMac.dataDir, "computer", "driver", "cua-driver"));
    await onMac.setup.remove();
    expect(onMac.setup.status().driverAppPath).toBeNull();

    const appRelease = { ...download.release, executable: "Mirador Computer Control.app/Contents/MacOS/cua-driver" };
    const nestedDataDir = join(mkdtempSync(join(root, "parent.app-")), "Holder.app", "data");
    mkdirSync(nestedDataDir, { recursive: true });
    const withApp = setupOn("darwin", { dataDir: nestedDataDir, release: appRelease });
    expect(withApp.setup.status().driverAppPath).toBeNull();
    const appDir = join(withApp.dataDir, "computer", "driver", "Mirador Computer Control.app");
    mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(appDir, "Contents", "MacOS", "cua-driver"), "");
    writeFileSync(join(withApp.dataDir, "computer", "driver", ".mirador-release.json"), JSON.stringify({ version: appRelease.version, sha256: appRelease.sha256 }));
    await withApp.setup.load();
    expect(withApp.setup.status().driverAppPath).toBe(appDir);

    const onLinux = setupOn("linux");
    expect(onLinux.setup.status().driverAppPath).toBeNull();
    await onLinux.setup.setUp();
    expect(onLinux.setup.status().driverAppPath).toBeNull();
  });
});

test("agents can use it once it is set up, until it is switched off or removed", async () => {
  const { setup } = setupOn("linux");
  await setup.setUp();
  expect(setup.isOn()).toBe(true);
  expect((await setup.control!.apps("a")).text).toContain("Notes");
  await setup.switchTo(false);
  expect(setup.isOn()).toBe(false);
  await expect(setup.control!.apps("a")).rejects.toThrow("Computer control is off");
  await setup.switchTo(true);
  expect((await setup.control!.apps("a")).text).toContain("Notes");
  await setup.remove();
  expect(setup.status()).toMatchObject({ driver: { state: "not-installed" }, on: false });
  expect(setup.isOn()).toBe(false);
});

test.each<NodeJS.Platform>(onWindows ? ["linux"] : ["linux", "darwin"])("removed while it is set up or checked, nothing of it comes back (%s)", async (platform) => {
  const { setup, dataDir, allow } = setupOn(platform);
  allow(false, false);
  await setup.setUp();
  const checked = setup.check();
  const removed = setup.remove();
  const switchedBackOn = setup.switchTo(true);
  expect(setup.isOn()).toBe(false);
  await Promise.all([checked, removed, switchedBackOn]);
  expect(setup.status()).toMatchObject({ driver: { state: "not-installed" }, grants: null, problem: null });
  expect(existsSync(join(dataDir, "computer", "driver"))).toBe(false);

  await Promise.all([setup.remove(), setup.setUp()]);
  expect(setup.status()).toMatchObject({ driver: { state: "installed" }, on: true, problem: null });
});

test("switched off in the middle of a check, it has no problem to show", async () => {
  const { setup, seen } = setupOn("linux");
  await setup.setUp();
  const checked = setup.check();
  await setup.switchTo(false);
  await checked;
  await setup.switchTo(true);
  expect(seen.map(({ problem }) => problem).filter(Boolean)).toEqual([]);
});

test("a host started again finds it set up", async () => {
  const { setup, dataDir } = setupOn("linux");
  await setup.setUp();
  await setup.stop();
  const again = setupOn("linux", { dataDir, on: true }).setup;
  await again.load();
  expect(again.isOn()).toBe(true);
});

test("a computer without a desktop session is said to have none, until it has one", async () => {
  const { setup } = setupOn("linux");
  await setup.setUp();
  await setup.switchTo(false);
  const folderWithoutSystemctl = root;
  Object.assign(process.env, { DISPLAY: "", WAYLAND_DISPLAY: "", PATH: folderWithoutSystemctl });
  await setup.switchTo(true);
  expect(setup.status().problem).toEqual({ code: "no-desktop-session" });
  Object.assign(process.env, { DISPLAY: ":0", PATH: variablesBefore.PATH });
  await setup.check();
  expect(setup.status().problem).toBeNull();
});

test("a system the driver has no version for offers nothing", async () => {
  const { setup } = setupOn("linux", { release: null });
  expect(setup.control).toBeNull();
  await setup.setUp();
  expect(setup.status()).toMatchObject({ driver: { state: "unsupported" }, downloadBytes: 0 });
  expect(setup.isOn()).toBe(false);
});

describe("keeping the display awake", () => {
  test.each<NodeJS.Platform>(onWindows ? ["linux"] : ["linux", "darwin"])("setting up and checking never hold the display awake (%s)", async (platform) => {
    const { setup, allow, displayEvents } = setupOn(platform);
    allow(true, true);
    await setup.setUp();
    await setup.check();
    expect(displayEvents).toEqual([]);
  });

  test("active work holds the display awake, and switching off, removing, and stopping each release it", async () => {
    const { setup, displayEvents } = setupOn("linux");
    await setup.setUp();
    expect(displayEvents).toEqual([]);

    await setup.control!.apps("a");
    expect(displayEvents).toEqual(["held"]);
    await setup.switchTo(false);
    expect(displayEvents).toEqual(["held", "released"]);

    await setup.switchTo(true);
    await setup.control!.apps("a");
    expect(displayEvents).toEqual(["held", "released", "held"]);
    await setup.stop();
    expect(displayEvents).toEqual(["held", "released", "held", "released"]);

    await setup.control!.apps("a");
    expect(displayEvents).toEqual(["held", "released", "held", "released", "held"]);
    await setup.remove();
    expect(displayEvents).toEqual(["held", "released", "held", "released", "held", "released"]);
  });
});
