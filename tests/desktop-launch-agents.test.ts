import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundHostAgent } from "../desktop/src/core/background-host.ts";
import { hostArgv } from "../desktop/src/core/host-command.ts";
import {
  hostAgentLabel,
  hostAgentPlist,
  launchAgentPath,
  launchctl,
  openAtLoginArgv,
  openAtLoginLabel,
  openAtLoginPlist,
} from "../desktop/src/core/launch-agents.ts";
import type { CommandRunner } from "../desktop/src/core/commands.ts";
import { LaunchAgent } from "../desktop/src/core/launchd.ts";
import { applyOpenAtLoginAtLaunch, MainAppLoginItem, OpenAtLogin, setOpenAtLogin, SwitchedOffInSystemSettings, type LoginItem } from "../desktop/src/core/open-at-login.ts";
import { platformServices, type PlatformContext } from "../desktop/src/core/platform-services.ts";
import { MainAppStatus, mainAppService, type MainAppService } from "../desktop/src/core/service-management.ts";
import { defaultSettings, SettingsStore } from "../desktop/src/core/settings.ts";

const settings = defaultSettings({ hostDirectory: "/repo", bun: "/bun/bin/bun" });
const directories: string[] = [];

function scratchDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "mirador-launchd-"));
  directories.push(directory);
  return directory;
}

afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

class FakeLaunchctl {
  calls: string[][] = [];
  loaded = false;

  run: CommandRunner = async (argv) => {
    this.calls.push(argv);
    const [, verb] = argv;
    if (verb === "print") return { exitCode: this.loaded ? 0 : 113, output: "" };
    if (verb === "bootstrap") this.loaded = true;
    if (verb === "bootout") this.loaded = false;
    return { exitCode: 0, output: "" };
  };

  verbs = () => this.calls.map(([, verb]) => verb).filter((verb) => verb !== "print");
}

describe("launch agent labels", () => {
  test("derive from the port so a dev build never meets the real app's agents", () => {
    expect(hostAgentLabel(4600)).toBe("com.sodre90.mirador.host.4600");
    expect(openAtLoginLabel(4600)).toBe("com.sodre90.mirador.open-at-login.4600");
    expect(hostAgentLabel(4790)).not.toBe(hostAgentLabel(4600));
    expect(openAtLoginLabel(4790)).not.toBe(openAtLoginLabel(4600));
  });

  test.skipIf(process.platform === "win32")("live in the user's LaunchAgents folder", () => {
    expect(launchAgentPath("/Users/me", "x.y")).toBe("/Users/me/Library/LaunchAgents/x.y.plist");
  });
});

describe("host launch agent plist", () => {
  const plist = hostAgentPlist({
    label: "x.host.4600",
    argv: hostArgv("/bin/zsh", "/bun/bin/bun", {}, "/repo"),
    workingDirectory: "/repo",
    logPath: "/data/logs/host.log",
  });

  test("starts the host through a login shell at load and keeps it alive", () => {
    expect(plist).toContain("<key>Label</key>\n  <string>x.host.4600</string>");
    expect(plist).toContain('<string>/bin/zsh</string>\n    <string>-ilc</string>\n    <string>cd -- "$0" &amp;&amp; exec "$@"</string>\n    <string>/repo</string>');
    expect(plist).toContain("<string>/bun/bin/bun</string>\n    <string>host/main.ts</string>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/repo</string>");
    expect(plist).toContain("<key>StandardOutPath</key>\n  <string>/data/logs/host.log</string>");
  });

  test("starts the host in fish's own syntax when the login shell is fish", () => {
    const fishPlist = hostAgentPlist({ label: "x.host.4600", argv: hostArgv("/opt/homebrew/bin/fish", "/bun/bin/bun", {}, "/repo"), workingDirectory: "/repo", logPath: "/data/logs/host.log" });
    expect(fishPlist).toContain("<string>-ilc</string>\n    <string>cd -- $argv[1] &amp;&amp; exec $argv[2..-1]</string>\n    <string>/repo</string>");
  });

  test("never carries environment values, and nothing at all for the real app's defaults", () => {
    expect(plist).not.toContain("EnvironmentVariables");
    expect(plist).not.toContain("MIRADOR_");
  });

  test("carries a dev port's overrides only as arguments", () => {
    const dev = hostAgentPlist({ label: "x", argv: hostArgv("/bin/zsh", "/bun", { MIRADOR_PORT: "4790" }, "/repo"), workingDirectory: "/repo", logPath: "/l" });
    expect(dev).toContain("<string>MIRADOR_PORT=4790</string>");
    expect(dev).not.toContain("EnvironmentVariables");
  });

  test("escapes XML in paths", () => {
    const tricky = hostAgentPlist({ label: "x", argv: ["/a&b/<bun>"], workingDirectory: "/r", logPath: "/l" });
    expect(tricky).toContain("<string>/a&amp;b/&lt;bun&gt;</string>");
  });
});

describe("open at login plist", () => {
  test("opens the app bundle at load", () => {
    const plist = openAtLoginPlist({ label: "x.login.4600", appPath: "/Applications/Mirador.app", overrides: {} });
    expect(plist).toContain("<string>/usr/bin/open</string>\n    <string>-a</string>\n    <string>/Applications/Mirador.app</string>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).not.toContain("KeepAlive");
    expect(plist).not.toContain("MIRADOR_");
  });

  test("hands a dev port's overrides to the app with open's --env", () => {
    expect(openAtLoginArgv({ appPath: "/A.app", overrides: { MIRADOR_PORT: "4790", MIRADOR_DATA_DIR: "/s" } })).toEqual([
      "/usr/bin/open", "-a", "/A.app", "--env", "MIRADOR_PORT=4790", "--env", "MIRADOR_DATA_DIR=/s",
    ]);
  });
});

describe("launchctl commands", () => {
  test("target the user's gui domain", () => {
    expect(launchctl.bootstrap(501, "/p.plist")).toEqual(["launchctl", "bootstrap", "gui/501", "/p.plist"]);
    expect(launchctl.bootout(501, "x.y")).toEqual(["launchctl", "bootout", "gui/501/x.y"]);
    expect(launchctl.kickstart(501, "x.y")).toEqual(["launchctl", "kickstart", "-k", "gui/501/x.y"]);
    expect(launchctl.print(501, "x.y")).toEqual(["launchctl", "print", "gui/501/x.y"]);
  });
});

describe("launch agent service", () => {
  test("loads by bootstrapping the written plist and unloads then deletes it on uninstall", async () => {
    const launchd = new FakeLaunchctl();
    const plistPath = join(scratchDirectory(), "Library", "LaunchAgents", "x.y.plist");
    const agent = new LaunchAgent("x.y", plistPath, 501, launchd.run);

    agent.writePlist("<plist/>");
    await agent.bootstrap();
    expect(await agent.isLoaded()).toBe(true);
    expect(launchd.calls).toContainEqual(["launchctl", "bootstrap", "gui/501", plistPath]);

    await agent.uninstall();
    expect(launchd.verbs()).toEqual(["bootstrap", "bootout"]);
    expect(existsSync(plistPath)).toBe(false);
  });

  test("uninstalling an agent that was never loaded only deletes the file", async () => {
    const launchd = new FakeLaunchctl();
    const plistPath = join(scratchDirectory(), "x.y.plist");
    const agent = new LaunchAgent("x.y", plistPath, 501, launchd.run);
    agent.writePlist("<plist/>");
    await agent.uninstall();
    expect(launchd.verbs()).toEqual([]);
    expect(existsSync(plistPath)).toBe(false);
  });

  test("explains a failed launchctl call", async () => {
    const failing: CommandRunner = async () => ({ exitCode: 5, output: "Input/output error" });
    const agent = new LaunchAgent("x.y", join(scratchDirectory(), "x.y.plist"), 501, failing);
    await expect(agent.bootstrap()).rejects.toThrow("Could not load x.y: Input/output error");
  });
});

describe("background host agent", () => {
  function setup() {
    const launchd = new FakeLaunchctl();
    const directory = scratchDirectory();
    const logPath = join(directory, "data", "logs", "host.log");
    const agent = new LaunchAgent("x.host.4600", join(directory, "x.host.4600.plist"), 501, launchd.run);
    return { launchd, agent, background: new BackgroundHostAgent(agent, { shell: "/bin/zsh", overrides: {}, logPath }) };
  }

  test("writes the plist and bootstraps it the first time", async () => {
    const { launchd, agent, background } = setup();
    await background.ensureLoaded(settings);
    expect(launchd.verbs()).toEqual(["bootstrap"]);
    expect(readFileSync(agent.plistPath, "utf8")).toContain("<string>/bun/bin/bun</string>");
  });

  test("leaves an already loaded, unchanged agent alone", async () => {
    const { launchd, background } = setup();
    await background.ensureLoaded(settings);
    await background.ensureLoaded(settings);
    expect(launchd.verbs()).toEqual(["bootstrap"]);
  });

  test("reloads the agent when the settings changed the command", async () => {
    const { launchd, agent, background } = setup();
    await background.ensureLoaded(settings);
    await background.ensureLoaded({ ...settings, bun: "/other/bun" });
    expect(launchd.verbs()).toEqual(["bootstrap", "bootout", "bootstrap"]);
    expect(readFileSync(agent.plistPath, "utf8")).toContain("<string>/other/bun</string>");
  });

  test("restarts through kickstart and removal unloads and deletes", async () => {
    const { launchd, agent, background } = setup();
    await background.ensureLoaded(settings);
    await background.restart();
    await background.remove();
    expect(launchd.verbs()).toEqual(["bootstrap", "kickstart", "bootout"]);
    expect(existsSync(agent.plistPath)).toBe(false);
  });
});

describe("open at login", () => {
  function setup(appPath: string | null) {
    const launchd = new FakeLaunchctl();
    const agent = new LaunchAgent("x.login.4600", join(scratchDirectory(), "x.login.4600.plist"), 501, launchd.run);
    return { launchd, agent, login: new OpenAtLogin(agent, appPath, {}) };
  }

  test("writes the plist without loading it, since launchd reads it at the next login", () => {
    const { launchd, agent, login } = setup("/A.app");
    login.enable();
    expect(login.isEnabled()).toBe(true);
    expect(readFileSync(agent.plistPath, "utf8")).toContain("<string>/A.app</string>");
    expect(launchd.calls).toEqual([]);
  });

  test("disabling removes the plist", async () => {
    const { agent, login } = setup("/A.app");
    login.enable();
    await login.disable();
    expect(login.isEnabled()).toBe(false);
    expect(existsSync(agent.plistPath)).toBe(false);
  });

  test("cannot be enabled outside an app bundle", () => {
    const { login } = setup(null);
    expect(login.available).toBe(false);
    expect(() => login.enable()).toThrow("not running from an app bundle");
  });
});

/** Reports what macOS 27 does: an app removed in System Settings is as unknown as one never registered, and one switched off there stays off. */
class FakeMainApp implements MainAppService {
  current: MainAppStatus = MainAppStatus.notFound;
  agentStatus: MainAppStatus = MainAppStatus.enabled;
  calls: string[] = [];
  refuses = false;
  private switchedOff = false;
  status = () => this.current;
  statusOfAgent = () => this.agentStatus;
  register = () => {
    this.calls.push("register");
    if (this.refuses) throw new Error("Operation not permitted");
    this.current = this.switchedOff ? MainAppStatus.requiresApproval : MainAppStatus.enabled;
  };
  unregister = () => {
    this.calls.push("unregister");
    this.current = MainAppStatus.notRegistered;
  };
  removeInSystemSettings = () => (this.current = MainAppStatus.notFound);
  addInSystemSettings = () => (this.current = MainAppStatus.enabled);
  switchInSystemSettings = (on: boolean) => {
    this.switchedOff = !on;
    this.current = on ? MainAppStatus.enabled : MainAppStatus.requiresApproval;
  };
}

describe("the app as its own login item", () => {
  function setup() {
    const directory = scratchDirectory();
    const launchd = new FakeLaunchctl();
    const service = new FakeMainApp();
    const earlierAgent = new LaunchAgent("x.login.4600", join(directory, "x.login.4600.plist"), 501, launchd.run);
    let login = new MainAppLoginItem(service, earlierAgent, "/Users/me/Downloads/Mirador.app");
    const openSettings = () => new SettingsStore(join(directory, "desktop.json"), { hostDirectory: null, bun: null }, { hostDirectory: "/app", bun: "/bun" });
    const launch = () => applyOpenAtLoginAtLaunch(login, openSettings());
    const toggleInTray = (on: boolean) => setOpenAtLogin(on, login, openSettings());
    const opensAtLogin = () => ({ tray: openSettings().current().openAtLogin, app: login.registeredAt() !== null, earlierAgent: existsSync(earlierAgent.plistPath) });
    const launchEarlierVersion = () => {
      openSettings();
      earlierAgent.writePlist("<plist/>");
    };
    const moveTo = (path: string, statusThere: MainAppStatus) => {
      login = new MainAppLoginItem(service, earlierAgent, path);
      service.current = statusThere;
    };
    return { launchd, service, earlierAgent, launch, toggleInTray, opensAtLogin, launchEarlierVersion, moveTo };
  }

  const ON = { tray: true, app: true, earlierAgent: false };
  const OFF = { tray: false, app: false, earlierAgent: false };

  test("registers the app at the first launch, once", async () => {
    const { service, launch, opensAtLogin } = setup();
    await launch();
    await launch();
    expect(service.calls).toEqual(["register"]);
    expect(opensAtLogin()).toEqual(ON);
  });

  test("the tray turns it off and on again, across launches", async () => {
    const { service, launch, toggleInTray, opensAtLogin } = setup();
    await launch();
    await toggleInTray(false);
    await launch();
    expect(opensAtLogin()).toEqual(OFF);
    await toggleInTray(true);
    await launch();
    expect(opensAtLogin()).toEqual(ON);
    expect(service.calls).toEqual(["register", "unregister", "register"]);
  });

  test("takes the place of an earlier version's LaunchAgent, unloading and deleting it", async () => {
    const { launchd, launch, opensAtLogin, launchEarlierVersion } = setup();
    launchEarlierVersion();
    launchd.loaded = true;
    await launch();
    expect(opensAtLogin()).toEqual(ON);
    expect(launchd.verbs()).toEqual(["bootout"]);
  });

  test("stays on when Homebrew's upgrade deleted the earlier version's LaunchAgent", async () => {
    const { earlierAgent, launch, opensAtLogin, launchEarlierVersion } = setup();
    launchEarlierVersion();
    rmSync(earlierAgent.plistPath);
    await launch();
    expect(opensAtLogin()).toEqual(ON);
  });

  test("keeps the earlier LaunchAgent while macOS refuses to register the app, and tries again at the next launch", async () => {
    const { service, launch, opensAtLogin, launchEarlierVersion } = setup();
    launchEarlierVersion();
    service.refuses = true;
    await expect(launch()).rejects.toThrow("Operation not permitted");
    expect(opensAtLogin()).toEqual({ tray: true, app: false, earlierAgent: true });
    service.refuses = false;
    await launch();
    expect(opensAtLogin()).toEqual(ON);
  });

  test("leaves off an earlier LaunchAgent the user switched off in System Settings, and deletes it", async () => {
    const { service, launch, opensAtLogin, launchEarlierVersion } = setup();
    launchEarlierVersion();
    service.agentStatus = MainAppStatus.requiresApproval;
    await launch();
    await launch();
    expect(opensAtLogin()).toEqual(OFF);
    expect(service.calls).toEqual([]);
  });

  test("follows the user removing it in System Settings, and adding it back", async () => {
    const { service, launch, opensAtLogin } = setup();
    await launch();
    service.removeInSystemSettings();
    await launch();
    await launch();
    expect(opensAtLogin()).toEqual(OFF);
    service.addInSystemSettings();
    await launch();
    await launch();
    expect(opensAtLogin()).toEqual(ON);
    expect(service.calls).toEqual(["register"]);
  });

  test("stays on when the app moves to another folder, whether macOS still knows it there or not", async () => {
    for (const statusThere of [MainAppStatus.notFound, MainAppStatus.enabled]) {
      const { service, launch, opensAtLogin, moveTo } = setup();
      await launch();
      moveTo("/Applications/Mirador.app", statusThere);
      await launch();
      expect(opensAtLogin()).toEqual(ON);
      service.removeInSystemSettings();
      await launch();
      expect(opensAtLogin()).toEqual(OFF);
    }
  });

  test("follows the user switching it off in System Settings, and on again", async () => {
    const { service, launch, opensAtLogin } = setup();
    await launch();
    service.switchInSystemSettings(false);
    await launch();
    await launch();
    expect(opensAtLogin()).toEqual(OFF);
    service.switchInSystemSettings(true);
    await launch();
    expect(opensAtLogin()).toEqual(ON);
    expect(service.calls).toEqual(["register"]);
  });

  test("the tray says so when System Settings has it switched off, as registering can't switch it on", async () => {
    const { service, launch, toggleInTray, opensAtLogin } = setup();
    await launch();
    service.switchInSystemSettings(false);
    await launch();
    await expect(toggleInTray(true)).rejects.toBeInstanceOf(SwitchedOffInSystemSettings);
    expect(opensAtLogin()).toEqual(OFF);
  });
});

describe("open at login elsewhere", () => {
  test("applies the setting, and leaves the app's own registration on macOS as it was", async () => {
    for (const openAtLogin of [true, false]) {
      const calls: string[] = [];
      const item: LoginItem = { available: true, enable: () => void calls.push("enable"), disable: () => void calls.push("disable") };
      const store = new SettingsStore(join(scratchDirectory(), "desktop.json"), { hostDirectory: null, bun: null }, { hostDirectory: "/app", bun: "/bun" });
      store.update({ openAtLogin, loginItemAt: "/Applications/Mirador.app" });
      await applyOpenAtLoginAtLaunch(item, store);
      expect(calls).toEqual([openAtLogin ? "enable" : "disable"]);
      expect(store.current()).toMatchObject({ openAtLogin, loginItemAt: "/Applications/Mirador.app" });
    }
  });
});

describe.skipIf(process.platform === "win32")("which login item macOS gets", () => {
  const context = (overrides: Record<string, string>, appPath: string | null = "/Applications/Mirador.app"): PlatformContext => ({
    platform: "darwin",
    appName: "Mirador",
    port: 4600,
    home: scratchDirectory(),
    configHome: "/c",
    appPath,
    shell: "/bin/zsh",
    overrides,
    hostLog: "/l",
    hostTaskFiles: { taskXml: "/x", taskScript: "/s", pidFile: "/p" },
    mainApp: () => new FakeMainApp(),
  });

  test("the app itself on the default port and data folder", () => {
    expect(platformServices(context({})).openAtLogin).toBeInstanceOf(MainAppLoginItem);
  });

  test("the LaunchAgent where the app needs a port or data folder handed to it, or macOS has no SMAppService", () => {
    expect(platformServices(context({ MIRADOR_PORT: "4790" })).openAtLogin).toBeInstanceOf(OpenAtLogin);
    expect(platformServices({ ...context({}), mainApp: () => null }).openAtLogin).toBeInstanceOf(OpenAtLogin);
    expect(platformServices(context({}, null)).openAtLogin).toBeInstanceOf(OpenAtLogin);
  });
});

describe("other platforms", () => {
  test("never look SMAppService up", () => {
    const base = { appName: "Mirador", port: 4600, home: "/h", configHome: "/c", appPath: "/app/bin/launcher", shell: "/bin/sh", overrides: {}, hostLog: "/l", hostTaskFiles: { taskXml: "/x", taskScript: "/s", pidFile: "/p" } };
    const mainApp = () => {
      throw new Error("looked up SMAppService");
    };
    for (const platform of ["linux", "win32"] as const) {
      const { openAtLogin } = platformServices({ ...base, platform, mainApp });
      expect(openAtLogin).not.toBeInstanceOf(MainAppLoginItem);
      expect(openAtLogin.choiceInSystemSettings).toBeUndefined();
    }
  });
});

describe.skipIf(process.platform !== "darwin")("SMAppService through Bun's FFI", () => {
  test("reads the main app's status without registering anything", () => {
    const service = mainAppService();
    expect(service).not.toBeNull();
    expect(Object.values(MainAppStatus)).toContain(service!.status());
  });

  test("reads a LaunchAgent's status by its plist", () => {
    expect(mainAppService()!.statusOfAgent(join(scratchDirectory(), "no such agent é.plist"))).toBe(MainAppStatus.notRegistered);
  });
});
