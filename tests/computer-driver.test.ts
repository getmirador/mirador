import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ComputerDriver, DriverStoppedError, NoDesktopSessionError, type ComputerDriverOptions } from "../host/computer/computer-driver.ts";
import { MIRADOR_VERSION } from "../shared/version.ts";

const root = mkdtempSync(join(tmpdir(), "computer-driver-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const fakeDriver = join(import.meta.dir, "fake-cua-driver.ts");
const onWindows = process.platform === "win32";

const drivers: ComputerDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((driver) => driver.stop()));
});

function fakeDriverFor({ environment = {}, ...options }: Partial<ComputerDriverOptions> = {}) {
  const dataDir = mkdtempSync(join(root, "data-"));
  const logFile = join(dataDir, "fake-driver.log");
  writeFileSync(logFile, "");
  const driver = new ComputerDriver({
    dataDir,
    program: process.execPath,
    programArguments: [fakeDriver],
    platform: "linux",
    environment: { ...process.env, DISPLAY: ":0", WAYLAND_DISPLAY: "", FAKE_DRIVER_LOG: logFile, ...environment },
    ...options,
  });
  drivers.push(driver);
  const log = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const entry = (matches: (entry: any) => unknown) => log().find(matches);
  return { driver, dataDir, log, entry };
}

/**
 * What a call rejects with. `expect().rejects` blocks until the call settles, so nothing else can be awaited meanwhile, and
 * right after another reply it blocks inside the read that brought it, where Windows never reads the next one.
 */
const failureOf = (call: Promise<unknown>) =>
  call.then(
    () => null,
    (error: unknown) => error,
  );

const pidOf = async (driver: ComputerDriver) => (await driver.call("pid")).data.pid as number;

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => unknown, ms = 5_000) {
  const giveUpAt = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > giveUpAt) throw new Error("Timed out waiting");
    await Bun.sleep(20);
  }
}

describe("calling tools", () => {
  test("a call gives the text parts joined, the images and the structured data", async () => {
    const { driver } = fakeDriverFor();

    expect(await driver.call("report", { window: 7 })).toEqual({ isError: false, text: "one\ntwo", images: [{ data: "aGk=", mimeType: "image/png" }], data: { window: 7 } });
  });

  test("an error result is a result, and an error reply rejects", async () => {
    const { driver } = fakeDriverFor();

    expect(await driver.call("refuse")).toEqual({ isError: true, text: "no such window", images: [], data: {} });
    expect(await failureOf(driver.call("unheard-of"))).toMatchObject({ message: "Unknown tool: unheard-of" });
  });

  test("the driver is greeted as MCP asks, its requests are refused and its noise ignored", async () => {
    const { driver, entry } = fakeDriverFor();

    expect((await driver.call("chatter")).text).toBe("done");

    await until(() => entry((each) => each.answered));
    expect(entry((each) => each.initialize).initialize).toEqual({ protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mirador", version: MIRADOR_VERSION } });
    expect(entry((each) => each.notified).notified).toBe("notifications/initialized");
    expect(entry((each) => each.answered).answered.error.code).toBe(-32601);
    expect(entry((each) => each.args).args).toEqual([]);
  });

  test("a reply of several megabytes arrives whole", async () => {
    const { driver } = fakeDriverFor();

    const { text, images } = await driver.call("screenshot");

    expect(images[0]!.data).toHaveLength(3_000_000);
    expect(text).toBe("é🖥".repeat(100_000));
  });

  test("calls run one at a time, in order, on one driver", async () => {
    const { driver, log } = fakeDriverFor();

    const results = await Promise.all([driver.call("wait", { ms: 200, label: "first" }), driver.call("wait", { ms: 0, label: "second" })]);

    expect(results.map(({ text }) => text)).toEqual(["first", "second"]);
    expect(log().flatMap(({ received, finished }) => (received ? [`received ${received}`] : finished ? [`finished ${finished}`] : []))).toEqual([
      "received first",
      "finished first",
      "received second",
      "finished second",
    ]);
    expect(log().filter((each) => each.initialize)).toHaveLength(1);
  });
});

describe("calls that don't come back", () => {
  test("a call that times out rejects, and the next goes to a fresh driver", async () => {
    const { driver } = fakeDriverFor();
    const first = await pidOf(driver);

    await expect(driver.call("hang", {}, { timeoutMs: 200 })).rejects.toMatchObject({ name: "TimeoutError" });

    expect(await pidOf(driver)).not.toBe(first);
    expect(isRunning(first)).toBe(false);
  });

  test("an aborted call rejects at once and doesn't hold up the next", async () => {
    const { driver, entry } = fakeDriverFor();
    const first = await pidOf(driver);
    const abort = new AbortController();
    const hung = failureOf(driver.call("hang", {}, { signal: abort.signal }));
    await until(() => entry((each) => each.received === "hang"));

    abort.abort();

    expect(await hung).toMatchObject({ name: "AbortError" });
    expect(await pidOf(driver)).not.toBe(first);
    expect(isRunning(first)).toBe(false);
  });

  test("a call aborted while waiting its turn is never sent, and keeps the driver", async () => {
    const { driver, entry } = fakeDriverFor();
    const first = await pidOf(driver);
    const slow = driver.call("wait", { ms: 200, label: "slow" });
    const abort = new AbortController();
    const waiting = failureOf(driver.call("wait", { ms: 0, label: "dropped" }, { signal: abort.signal }));

    abort.abort();

    expect(await waiting).toMatchObject({ name: "AbortError" });
    await slow;
    expect(await pidOf(driver)).toBe(first);
    expect(entry((each) => each.received === "dropped")).toBeUndefined();
  });

  test("a driver that never answers the greeting fails the call, and is ended", async () => {
    const { driver, entry } = fakeDriverFor({ environment: { FAKE_DRIVER_SILENT: "1" }, startTimeoutMs: 2_500 });

    await expect(driver.call("pid")).rejects.toMatchObject({ name: "TimeoutError" });

    expect(isRunning(entry((each) => each.initialize).pid)).toBe(false);
  });
});

describe("the driver's life", () => {
  test("a driver that dies rejects the open call, saying why, and the next call starts it again", async () => {
    const { driver } = fakeDriverFor();
    const first = await pidOf(driver);

    await expect(driver.call("crash")).rejects.toThrow("The computer driver stopped: the display went away");

    expect(await pidOf(driver)).not.toBe(first);
  });

  test("a driver that dies between calls is started again", async () => {
    const { driver } = fakeDriverFor();
    const first = await pidOf(driver);
    await driver.call("leave");
    await until(() => !isRunning(first));

    expect(await pidOf(driver)).not.toBe(first);
  });

  test("an idle driver stops, and a call that takes long doesn't count as idle", async () => {
    const { driver } = fakeDriverFor({ idleStopMs: 800 });
    const first = await pidOf(driver);
    await driver.call("wait", { ms: 1_200, label: "long" });
    expect(await pidOf(driver)).toBe(first);

    await until(() => !isRunning(first));

    expect(await pidOf(driver)).not.toBe(first);
  });

  test("stop() rejects the open and the waiting call, and leaves no process", async () => {
    const { driver, log, entry } = fakeDriverFor();
    const first = await pidOf(driver);
    const open = failureOf(driver.call("hang"));
    const waiting = failureOf(driver.call("pid"));
    await until(() => entry((each) => each.received === "hang"));

    await driver.stop();

    expect(isRunning(first)).toBe(false);
    expect(await open).toBeInstanceOf(DriverStoppedError);
    expect(await waiting).toBeInstanceOf(DriverStoppedError);
    expect(log().filter((each) => each.initialize)).toHaveLength(1);
    expect(await pidOf(driver)).not.toBe(first);
  });

  test("stop() during a start leaves no process", async () => {
    const { driver, entry } = fakeDriverFor({ environment: { FAKE_DRIVER_SILENT: "1" } });
    const call = failureOf(driver.call("pid"));
    await until(() => entry((each) => each.initialize));

    await driver.stop();

    expect(isRunning(entry((each) => each.initialize).pid)).toBe(false);
    expect(await call).toBeInstanceOf(DriverStoppedError);
  });
});

describe("the driver's environment", () => {
  test("it gets a home of its own, no telemetry or update check, and none of the variables that lift its permissions", async () => {
    const { driver, dataDir, entry } = fakeDriverFor({
      environment: { CUA_DRIVER_PERMISSION_MODE: "bypass", CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: "1", Cua_Driver_Embedded: "1", WAYLAND_DISPLAY: "wayland-1" },
    });

    await driver.call("pid");

    const { env, cwd } = entry((each) => each.env);
    const home = join(dataDir, "computer", "home");
    expect(env).toMatchObject({
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
      CUA_DRIVER_RS_UPDATE_CHECK: "0",
      DO_NOT_TRACK: "1",
      CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT: "1",
      CUA_DRIVER_KEEP_DISPLAY_AWAKE: "0",
      CUA_DRIVER_RS_HOME: home,
      CUA_DRIVER_TELEMETRY_HOME: home,
      CUA_DRIVER_RS_ENABLE_WAYLAND: "1",
    });
    expect(Object.keys(env).filter((name) => /permission_mode|bypass|embedded/i.test(name))).toEqual([]);
    expect(realpathSync(cwd)).toBe(realpathSync(home));
  });

  describe.skipIf(onWindows)("on Linux, without a display of its own", () => {
    const systemctlRunning = (script: string) => {
      const bin = mkdtempSync(join(root, "bin-"));
      writeFileSync(join(bin, "systemctl"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return { PATH: bin, DISPLAY: "", WAYLAND_DISPLAY: "" };
    };

    test("takes the desktop from the user's systemd", async () => {
      const shown = join(mkdtempSync(join(root, "shown-")), "environment");
      writeFileSync(shown, "DISPLAY=:1\nWAYLAND_DISPLAY=wayland-9\nXAUTHORITY=$'/run/user/1000/x auth'\nSWAYSOCK=/run/sway.sock\nHOME=/elsewhere\n");
      const { driver, entry } = fakeDriverFor({ environment: systemctlRunning(`[ "$*" = "--user show-environment" ] && exec /bin/cat "${shown}"`) });

      await driver.call("pid");

      const { env } = entry((each) => each.env);
      expect(env).toMatchObject({ DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-9", XAUTHORITY: "/run/user/1000/x auth", SWAYSOCK: "/run/sway.sock", CUA_DRIVER_RS_ENABLE_WAYLAND: "1" });
      expect(env.HOME).not.toBe("/elsewhere");
    });

    test("says there is no desktop session when systemd knows of none", async () => {
      const { driver, log } = fakeDriverFor({ environment: systemctlRunning("exit 0") });

      await expect(driver.call("pid")).rejects.toBeInstanceOf(NoDesktopSessionError);

      expect(log()).toEqual([]);
    });

    test("gives up on a systemctl that doesn't answer", async () => {
      const { driver } = fakeDriverFor({ environment: systemctlRunning("/bin/sleep 6") });
      const asked = Date.now();

      await expect(driver.call("pid")).rejects.toBeInstanceOf(NoDesktopSessionError);

      expect(Date.now() - asked).toBeLessThan(5_000);
    });
  });
});

describe.skipIf(onWindows)("on macOS", () => {
  const onMac = (options: Partial<ComputerDriverOptions> = {}) => {
    const fake = fakeDriverFor({ platform: "darwin", ...options });
    const socket = () => fake.entry((each) => each.mode === "serve").args[2] as string;
    const daemons = () => fake.log().filter((each) => each.mode === "daemon").map((each) => each.pid as number);
    return { ...fake, socket, daemons };
  };

  test("a daemon serves a socket in a private folder, mcp talks to it, and stop() ends both", async () => {
    const { driver, entry, socket, daemons } = onMac();

    expect((await driver.call("report", { a: 1 })).data).toEqual({ a: 1 });

    const serve = entry((each) => each.mode === "serve");
    const mcp = entry((each) => each.mode === "mcp" && each.args);
    const [daemon] = daemons();
    expect(serve.args).toEqual(["--no-permissions-gate", "--socket", socket(), "--pid-file", join(dirname(socket()), "driver.pid")]);
    expect(mcp.args).toEqual(["--socket", socket()]);
    expect(daemon).not.toBe(serve.pid);
    expect(serve.env.CUA_DRIVER_RS_HOME).toBe(mcp.env.CUA_DRIVER_RS_HOME);
    expect(Buffer.byteLength(socket())).toBeLessThan(104);

    await driver.stop();

    expect(entry((each) => each.mode === "stop").args).toEqual(["--socket", socket(), "--expected-pid", String(daemon)]);
    expect([daemon!, mcp.pid].filter(isRunning)).toEqual([]);
    expect(existsSync(dirname(socket()))).toBe(false);
  });

  test("a daemon that quits takes the open call with it, and the next call starts both again", async () => {
    const { driver, entry, socket, daemons } = onMac();
    const firstMcp = await pidOf(driver);
    const firstFolder = dirname(socket());
    const open = failureOf(driver.call("hang"));
    await until(() => entry((each) => each.received === "hang"));

    process.kill(daemons()[0]!, "SIGKILL");

    const failure = await open;
    expect(failure).toBeInstanceOf(DriverStoppedError);
    expect(failure).toMatchObject({ message: "The computer driver stopped" });
    expect(await pidOf(driver)).not.toBe(firstMcp);
    expect(isRunning(firstMcp)).toBe(false);
    expect(existsSync(firstFolder)).toBe(false);
    expect(daemons()).toHaveLength(2);
  });

  test("a daemon that quit between calls is replaced before anything is sent to it", async () => {
    const { driver, log, daemons } = onMac();
    const firstMcp = await pidOf(driver);
    process.kill(daemons()[0]!, "SIGKILL");
    await until(() => !isRunning(daemons()[0]!));

    expect(await pidOf(driver)).not.toBe(firstMcp);

    expect(log().filter((each) => each.mode === "mcp" && each.received)).toHaveLength(2);
    expect(daemons()).toHaveLength(2);
  });

  test("a serve that fails rejects the call and leaves nothing behind", async () => {
    const { driver, log, socket } = onMac({ environment: { FAKE_SERVE_FAILS: "1" } });

    await expect(driver.call("pid")).rejects.toThrow("serve ended with 2");

    expect(existsSync(dirname(socket()))).toBe(false);
    expect(log().filter((each) => each.mode !== "serve")).toEqual([]);
  });

  test("stop() while the daemon is still starting leaves no daemon", async () => {
    const { driver, entry, socket, daemons } = onMac();
    const call = failureOf(driver.call("pid"));
    await until(() => entry((each) => each.mode === "serve"));

    await driver.stop();

    expect(await call).toBeInstanceOf(DriverStoppedError);
    expect(daemons()).toHaveLength(1);
    expect(daemons().filter(isRunning)).toEqual([]);
    expect(existsSync(dirname(socket()))).toBe(false);
  });
});
