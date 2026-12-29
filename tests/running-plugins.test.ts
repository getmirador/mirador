import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pluginAnnouncer } from "../host/apps/announce-plugins.ts";
import { AppDocuments } from "../host/apps/documents.ts";
import { importAnew } from "../host/apps/fresh-import.ts";
import { InstalledPlugins } from "../host/apps/installed-plugins.ts";
import { RunningPlugins } from "../host/apps/running-plugins.ts";
import { CanvasPlugins } from "../host/canvas/plugins.ts";
import { resolvedGit } from "../host/git-environment.ts";
import type { Hub } from "../host/hub.ts";
import { PluginSettingsStore } from "../host/plugin-settings.ts";
import { Store } from "../host/store.ts";
import type { Profile } from "../shared/model.ts";
import type { ServerMessage } from "../shared/protocol.ts";
import { storeWithConversation } from "./canvas-plugin-host.ts";

const REPOSITORY = join(import.meta.dir, "..");
const root = mkdtempSync(join(tmpdir(), "mirador-running-plugins-"));
const openDocuments: AppDocuments[] = [];
const backgroundLog: string[] = [];
(globalThis as { backgroundLog?: string[] }).backgroundLog = backgroundLog;

afterEach(() => {
  for (const documents of openDocuments.splice(0)) documents.stop();
  backgroundLog.length = 0;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const aFolder = () => mkdtempSync(join(root, "folder-"));

function write(folder: string, files: Record<string, string | object>) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, file)), { recursive: true });
    writeFileSync(join(folder, file), typeof content === "string" ? content : JSON.stringify(content));
  }
}

const manifest = (name: string, parts: ("canvas" | "app")[], api = 45) => ({
  name,
  title: name,
  version: "1.0.0",
  api,
  ...(parts.includes("canvas") && { canvas: { host: "canvas-host.ts", view: "view.js" } }),
  ...(parts.includes("app") && { app: { host: "app-host.ts", view: "view.js" } }),
});

const exporting = (value: string) => `export const said = ${JSON.stringify(value)};\n`;

const canvasHost = (tool: string, background = "") => `import { said } from "./words.ts";
export default {
  items: {},
  tools: { ${tool}: { description: said, input: { type: "object", properties: {} }, run: () => said } },
  ${background}
};
`;

const LOGGING_BACKGROUND = `background({ stopped }) {
    globalThis.backgroundLog.push("started " + said);
    stopped.addEventListener("abort", () => globalThis.backgroundLog.push("stopped " + said));
  },`;

/** An npm registry with just that package, at 1.0.0. */
async function registryWith(name: string, files: Record<string, string>) {
  const manifest = { name, version: "1.0.0", main: "index.js" };
  const packed = Object.entries({ ...files, "package.json": JSON.stringify(manifest) }).map(([file, content]) => [`package/${file}`, content]);
  const tarball = await new Bun.Archive(Object.fromEntries(packed), { compress: "gzip" }).bytes();
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: ({ url }) =>
      url.endsWith(".tgz")
        ? new Response(tarball)
        : Response.json({ name, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { ...manifest, dist: { tarball: `${new URL(url).origin}/${name}-1.0.0.tgz` } } } }),
  });
}

const appHost = `import { said } from "./words.ts";
export default {
  parse: (text) => ({ ...JSON.parse(text), parsedBy: said }),
  serialize: (document) => JSON.stringify(document),
  apply: () => {
    throw new Error("Nothing to apply.");
  },
  describe: (document) => "Parsed by " + document.parsedBy + ".",
  create: () => ({}),
  tasks: { wait: { title: "Wait", run: ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("Stopped."))) } },
};
`;

interface Written {
  said?: string;
  api?: number;
  tool?: string;
  background?: string;
}

function canvasPlugin(plugins: string, name: string, { said = "one", api = 45, tool = name, background = "" }: Written = {}) {
  const folder = join(plugins, name);
  write(folder, { "plugin.json": manifest(name, ["canvas"], api), "canvas-host.ts": canvasHost(tool, background), "words.ts": exporting(said), "view.js": "export default {};\n" });
  return folder;
}

function appPlugin(plugins: string, name: string, said: string) {
  const folder = join(plugins, name);
  write(folder, { "plugin.json": manifest(name, ["app"]), "app-host.ts": appHost, "words.ts": exporting(said), "view.js": "export default {};\n" });
  return folder;
}

function storeWithWorkspace() {
  const store = new Store(":memory:");
  const workspaceFolder = aFolder();
  write(workspaceFolder, { "plan.json": "{}" });
  store.insertWorkspace({ id: "w1", name: "p", path: workspaceFolder, defaultLaunch: { harness: "claude", profileId: null }, createdAt: 1 });
  const { position: _, ...conversation } = storeWithConversation().findConversation("c1")!;
  store.insertConversation(conversation);
  return store;
}

/** As Mirador starts it, with the plugins the folder holds then. */
async function runningFrom(plugins: string, hub = {} as Hub) {
  const store = storeWithWorkspace();
  const running = new RunningPlugins(plugins);
  await running.loadAtStart({ revocationOf: () => null });
  const canvasPlugins = new CanvasPlugins(store, hub, running.canvases);
  const documents = new AppDocuments(store, running.apps, { openAppsChanged: () => {}, stateChanged: () => {} });
  openDocuments.push(documents);
  running.runsWith(canvasPlugins, documents);
  const told: string[] = [];
  running.tells((name) => told.push(name));
  canvasPlugins.startBackgroundWork();
  return { store, running, canvasPlugins, documents, told };
}

const toolsOf = ({ canvases }: RunningPlugins) =>
  canvases.flatMap(({ host }) => Object.entries(host.tools).map(([tool, { description }]) => `${tool}: ${description}`));

describe("canvas plugins while Mirador runs", () => {
  test("a new plugin starts live with its tools, its look and its manifest", async () => {
    const plugins = aFolder();
    const { running, canvasPlugins, told } = await runningFrom(plugins);

    expect(await running.start(canvasPlugin(plugins, "greet"))).toBeNull();
    expect(toolsOf(running)).toEqual(["greet: one"]);
    expect(canvasPlugins.toolTitles()).toHaveProperty("greet");
    expect(running.manifests().map(({ name }) => name)).toEqual(["greet"]);
    expect(running.isLoaded("greet")).toBe(true);
    expect(told).toEqual(["greet"]);
  });

  test("a replace runs the new code of a file the host file imports through another, in the object that ran before", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    write(folder, { "words.ts": `export { said } from "./deeper.ts";\n`, "deeper.ts": exporting("one") });
    const { running } = await runningFrom(plugins);
    const [before] = running.canvases;
    const hostBefore = before!.host;

    write(folder, { "deeper.ts": exporting("two") });
    expect(await running.start(folder)).toBeNull();
    expect(running.canvases).toHaveLength(1);
    expect(running.canvases[0]).toBe(before!);
    expect(toolsOf(running)).toEqual(["greet: two"]);
    expect(hostBefore.tools.greet!.description).toBe("one");
  });

  test.each([
    ["throws while loading", `console.log("loading");\nconsole.error("noise");\nthrow new Error("words broke");\nexport const said = "x";\n`, "words broke"],
    ["has a syntax error", "export const said = ;\n", "words.ts:1"],
    ["misses an export", "export const other = 1;\n", "said"],
  ])("a version that %s leaves the old one running, and loads once fixed", async (_, broken, message) => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    const { running, told } = await runningFrom(plugins);

    write(folder, { "words.ts": broken });
    await expect(running.start(folder)).rejects.toThrow();
    expect(running.problems).toMatchObject([{ folder }]);
    expect(running.problems[0]!.message).toContain(message);
    expect(toolsOf(running)).toEqual(["greet: one"]);
    expect(told).toEqual([]);

    write(folder, { "words.ts": exporting("two") });
    expect(await running.start(folder)).toBeNull();
    expect(toolsOf(running)).toEqual(["greet: two"]);
    expect(running.problems).toEqual([]);
  });

  test("a plugin that didn't load as Mirador started loads once fixed", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    write(folder, { "words.ts": `throw new Error("words broke");\nexport const said = "x";\n` });
    const { running } = await runningFrom(plugins);
    expect(running.problems).toMatchObject([{ folder, message: "words broke" }]);

    write(folder, { "words.ts": exporting("two") });
    expect(await running.start(folder)).toBeNull();
    expect(toolsOf(running)).toEqual(["greet: two"]);
    expect(running.problems).toEqual([]);
  });

  test("a removed plugin stops, and installed again on the same path it runs the new code", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    const { running, told } = await runningFrom(plugins);

    rmSync(folder, { recursive: true });
    expect(await running.stop(folder)).toBeNull();
    expect(running.canvases).toEqual([]);
    expect(running.isLoaded("greet")).toBe(false);
    expect(running.looks).toEqual({});

    canvasPlugin(plugins, "greet", { said: "two" });
    expect(await running.start(folder)).toBeNull();
    expect(toolsOf(running)).toEqual(["greet: two"]);
    expect(told).toEqual(["greet", "greet"]);
  });

  test("a tool name another plugin has, a plugin name another folder has, and a changed name are refused; the old code stays", async () => {
    const plugins = aFolder();
    canvasPlugin(plugins, "greet");
    const folder = canvasPlugin(plugins, "wave");
    const { running } = await runningFrom(plugins);
    const refused = async (code: string) => {
      await expect(running.start(folder)).rejects.toMatchObject({ problem: { code } });
      expect(toolsOf(running)).toEqual(["greet: one", "wave: one"]);
    };

    canvasPlugin(plugins, "wave", { said: "two", tool: "greet" });
    await refused("plugin-tool-name-taken");
    canvasPlugin(plugins, "wave", { said: "two" });
    write(folder, { "plugin.json": manifest("salute", ["canvas"]) });
    await refused("plugin-name-changed");

    const copy = join(plugins, "copy");
    write(copy, { "plugin.json": manifest("greet", ["canvas"]), "canvas-host.ts": canvasHost("other"), "words.ts": exporting("x"), "view.js": "" });
    await expect(running.start(copy)).rejects.toMatchObject({ problem: { code: "plugin-name-already-used" } });
  });

  test("an update can add the app part and drop the canvas part", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    const { running } = await runningFrom(plugins);
    const parts = () => [running.canvases.length, running.apps.length];

    write(folder, { "plugin.json": manifest("greet", ["canvas", "app"]), "app-host.ts": appHost });
    expect(await running.start(folder)).toBeNull();
    expect(parts()).toEqual([1, 1]);

    write(folder, { "plugin.json": manifest("greet", ["app"]) });
    expect(await running.start(folder)).toBeNull();
    expect(parts()).toEqual([0, 1]);
  });

  test("a change of where a dependency starts, which this process can't see, waits for a restart with the old code running", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    write(folder, {
      "words.ts": `export { said } from "dep";\n`,
      "node_modules/dep/package.json": { name: "dep", main: "a.js" },
      "node_modules/dep/a.js": exporting("a"),
    });
    const { running } = await runningFrom(plugins);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      write(folder, { "node_modules/dep/package.json": { name: "dep", main: "b.js" }, "node_modules/dep/b.js": exporting("b") });
      expect(await running.start(folder)).toBe("dependencies");
      expect(toolsOf(running)).toEqual(["greet: a"]);
      expect(running.problems).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a plugin without node_modules gets its packages from Bun, as when Mirador starts", async () => {
    const folder = aFolder();
    const hostFile = join(folder, "host.ts");
    write(folder, {
      "package.json": { name: "greet", dependencies: { "greet-words": "1.0.0" } },
      "host.ts": 'export { said } from "greet-words";\n',
    });
    const miradorsOwnProcess = join(aFolder(), "mirador.ts");
    writeFileSync(
      miradorsOwnProcess,
      `import { importAnew } from ${JSON.stringify(join(REPOSITORY, "host/apps/fresh-import.ts"))};
await importAnew(${JSON.stringify(folder)}, [${JSON.stringify(hostFile)}]);
console.log((await import(${JSON.stringify(hostFile)})).said);
`,
    );
    const registry = await registryWith("greet-words", { "index.js": exporting("a") });
    try {
      const mirador = Bun.spawn([process.execPath, miradorsOwnProcess], {
        env: { ...process.env, BUN_CONFIG_REGISTRY: registry.url.href, BUN_INSTALL_CACHE_DIR: aFolder() },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect([await new Response(mirador.stdout).text(), await new Response(mirador.stderr).text()]).toEqual(["a\n", ""]);
    } finally {
      await registry.stop(true);
    }
  });

  test("loading that never ends is given up", async () => {
    const folder = aFolder();
    write(folder, { "host.ts": "await Bun.sleep(60_000);\n" });
    await expect(importAnew(folder, [join(folder, "host.ts")], 1000)).rejects.toMatchObject({ problem: { code: "plugin-load-timed-out", seconds: 1 } });
  });

  test("code that starts something it doesn't await, which fails, is refused before it could end Mirador", async () => {
    const folder = aFolder();
    write(folder, { "host.ts": 'const connect = async () => { throw new Error("nobody waits for me"); };\nvoid connect();\nexport default {};\n' });
    await expect(importAnew(folder, [join(folder, "host.ts")])).rejects.toThrow("nobody waits for me");
  });
});

describe("background work while Mirador runs", () => {
  test("from API 45 a replace aborts the old work once and starts the new once, and a stop aborts it", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet", { background: LOGGING_BACKGROUND });
    const { running } = await runningFrom(plugins);
    expect(backgroundLog).toEqual(["started one"]);
    expect(running.waitsToReplace(folder)).toBe(false);

    canvasPlugin(plugins, "greet", { said: "two", background: LOGGING_BACKGROUND });
    expect(await running.start(folder)).toBeNull();
    expect(backgroundLog).toEqual(["started one", "stopped one", "started two"]);

    expect(await running.stop(folder)).toBeNull();
    expect(backgroundLog).toEqual(["started one", "stopped one", "started two", "stopped two"]);
  });

  test("below API 45 a replace or a removal waits for a restart and touches nothing", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet", { api: 44, background: LOGGING_BACKGROUND });
    const { running, told } = await runningFrom(plugins);
    expect(running.waitsToReplace(folder)).toBe(true);

    canvasPlugin(plugins, "greet", { said: "two", background: LOGGING_BACKGROUND });
    expect(await running.start(folder)).toBe("background");
    expect(await running.stop(folder)).toBe("background");
    expect(toolsOf(running)).toEqual(["greet: one"]);
    expect(backgroundLog).toEqual(["started one"]);
    expect(told).toEqual([]);
  });

  test("below API 45 a first install starts live", async () => {
    const plugins = aFolder();
    const { running } = await runningFrom(plugins);
    expect(await running.start(canvasPlugin(plugins, "greet", { api: 44, background: LOGGING_BACKGROUND }))).toBeNull();
    expect(backgroundLog).toEqual(["started one"]);
  });

  test("a listener that throws on abort, or rejects later, is logged and stops nothing, and one taken off isn't heard", async () => {
    const script = join(aFolder(), "abort.ts");
    const imported = (file: string) => JSON.stringify(join(REPOSITORY, "host", file));
    writeFileSync(
      script,
      `import { CanvasPlugins } from ${imported("canvas/plugins.ts")};
import { Store } from ${imported("store.ts")};
const takenOff = () => console.log("heard all the same");
const background = ({ stopped }) => {
  stopped.addEventListener("abort", () => { throw new Error("listener broke"); });
  stopped.addEventListener("abort", async () => { await Bun.sleep(1); throw new Error("listener rejected"); });
  stopped.addEventListener("abort", { handleEvent: (event) => console.log(event.type, "heard") });
  stopped.addEventListener("abort", takenOff);
  stopped.removeEventListener("abort", takenOff);
};
const host = { items: {}, tools: {}, background };
const plugin = { manifest: { name: "thrower", title: "Thrower", api: 45 }, folder: "thrower", host };
const canvasPlugins = new CanvasPlugins(new Store(":memory:"), {}, [plugin]);
canvasPlugins.startBackgroundWork();
canvasPlugins.stopBackgroundOf(plugin);
await Bun.sleep(50);
console.log("went on");
`,
    );
    const child = Bun.spawn([process.execPath, "--no-install", script], { cwd: REPOSITORY, stdout: "pipe", stderr: "pipe" });
    const [output, errors, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ output, exitCode }).toEqual({ output: "abort heard\nwent on\n", exitCode: 0 });
    expect(errors).toContain("listener broke");
    expect(errors).toContain("listener rejected");
  });
});

describe("apps while Mirador runs", () => {
  test("a replace reopens what was open, parsed by the new code, and waits while a task runs", async () => {
    const plugins = aFolder();
    const folder = appPlugin(plugins, "notes", "one");
    const { running, documents } = await runningFrom(plugins);
    await documents.open("c1", "notes", "plan.json");
    const [open] = documents.openApps();
    const described = () => documents.describe("c1", undefined);
    expect(described()).toContain("Parsed by one.");

    const task = documents.startTask("c1", undefined, "wait", { kind: "you" });
    appPlugin(plugins, "notes", "two");
    expect(await running.start(folder)).toBe("task");
    expect(described()).toContain("Parsed by one.");
    documents.stopTask(open!.documentId);
    await expect(task.ended).rejects.toThrow("Wait was stopped");

    expect(await running.start(folder)).toBeNull();
    expect(described()).toContain("Parsed by two.");
    expect(documents.openApps()).toEqual([open!]);
  });

  test("a removed app's documents close and are forgotten, and it can be installed again", async () => {
    const plugins = aFolder();
    const folder = appPlugin(plugins, "notes", "one");
    const { store, running, documents } = await runningFrom(plugins);
    await documents.open("c1", "notes", "plan.json");

    expect(await running.stop(folder)).toBeNull();
    expect(documents.openApps()).toEqual([]);
    expect(store.listOpenApps()).toEqual([]);
    expect(running.apps).toEqual([]);

    appPlugin(plugins, "notes", "two");
    expect(await running.start(folder)).toBeNull();
    await documents.open("c1", "notes", "plan.json");
    expect(documents.describe("c1", undefined)).toContain("Parsed by two.");
  });

  test("what the user has selected in the app is still told to the agent after a replace", async () => {
    const plugins = aFolder();
    const folder = appPlugin(plugins, "notes", "one");
    const { running, documents } = await runningFrom(plugins);
    const { documentId } = await documents.open("c1", "notes", "plan.json");
    documents.selectFromView("c1", "notes", documentId, "the second line");

    write(folder, { "words.ts": exporting("two") });
    expect(await running.start(folder)).toBeNull();
    expect(documents.describe("c1", undefined)).toContain("the second line");
  });

  test("a document the new code can't read closes, and opens again once the code can", async () => {
    const plugins = aFolder();
    const folder = appPlugin(plugins, "notes", "one");
    const { store, running, documents } = await runningFrom(plugins);
    await documents.open("c1", "notes", "plan.json");

    write(folder, {
      "app-host.ts": appHost.replace('({ ...JSON.parse(text), parsedBy: said })', '{ throw new Error("an old format"); }'),
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await running.start(folder)).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("an old format"));
    } finally {
      warn.mockRestore();
    }
    expect(documents.openApps()).toEqual([]);
    expect(store.listOpenApps()).toMatchObject([{ conversationId: "c1", app: "notes", file: "plan.json" }]);

    write(folder, { "app-host.ts": appHost });
    expect(await running.start(folder)).toBeNull();
    expect(documents.describe("c1", undefined)).toContain("Parsed by one.");
  });
});

function git(folder: string, ...args: string[]) {
  const done = Bun.spawnSync([resolvedGit(), "-C", folder, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}

function commitTo(repository: string, files: Record<string, string>) {
  write(repository, files);
  git(repository, "add", ".");
  git(repository, "commit", "--quiet", "-m", "Change");
}

function repositoryOf(name: string) {
  const repository = canvasPlugin(aFolder(), name);
  git(repository, "init", "--quiet", "-b", "main");
  commitTo(repository, {});
  return repository;
}

describe("installing, updating and removing while Mirador runs", () => {
  async function installedIn(plugins: string) {
    const all = await runningFrom(plugins);
    const installed = new InstalledPlugins(plugins, all.running.problems, all.running.canvases);
    installed.runsPluginsIn(all.running);
    return { ...all, installed };
  }

  test("an update whose code doesn't load keeps the old tools running and says why, until a reload of fixed code", async () => {
    const plugins = aFolder();
    const repository = repositoryOf("greet");
    const { running, installed } = await installedIn(plugins);
    await installed.add(repository, "main");
    expect(toolsOf(running)).toEqual(["greet: one"]);
    expect(installed.restartNeeded).toBe(false);

    commitTo(repository, { "words.ts": `throw new Error("words broke");\nexport const said = "x";\n` });
    await installed.update("greet");
    expect(toolsOf(running)).toEqual(["greet: one"]);
    expect(readFileSync(join(plugins, "greet", "words.ts"), "utf8")).toContain("words broke");
    expect(await installed.list()).toMatchObject([{ folder: "greet", problem: "words broke", waitsForRestart: false, waitsBecause: null, earlierCodeRuns: true, tools: [{ name: "greet", description: "one" }] }]);
    expect(installed.restartNeeded).toBe(false);
    expect(() => installed.refuseUnlessLoaded("greet")).toThrow(expect.objectContaining({ problem: { code: "plugin-didnt-load", cause: "words broke" } }));
    await expect(installed.reload("greet")).rejects.toMatchObject({ problem: { code: "plugin-didnt-load", cause: "words broke" } });

    write(join(plugins, "greet"), { "words.ts": exporting("two") });
    await installed.reload("greet");
    expect(toolsOf(running)).toEqual(["greet: two"]);
    expect(await installed.list()).toMatchObject([{ folder: "greet", problem: null, waitsForRestart: false }]);
  });

  test("a removed plugin added again runs what it comes with then, and one put back runs the version restored", async () => {
    const plugins = aFolder();
    const repository = repositoryOf("greet");
    const { running, installed } = await installedIn(plugins);
    await installed.add(repository, "main");

    expect(await installed.remove("greet")).toBe("greet");
    expect(toolsOf(running)).toEqual([]);
    expect(installed.restartNeeded).toBe(false);

    commitTo(repository, { "words.ts": exporting("two") });
    await installed.add(repository, "main");
    expect(toolsOf(running)).toEqual(["greet: two"]);

    await installed.putBack("greet", canvasPlugin(aFolder(), "greet", { said: "before" }), "1.0.0");
    expect(toolsOf(running)).toEqual(["greet: before"]);
    expect(installed.restartNeeded).toBe(false);
  });

  test("reloading a linked plugin runs what its checkout holds now", async () => {
    const checkout = canvasPlugin(aFolder(), "greet");
    const plugins = aFolder();
    symlinkSync(checkout, join(plugins, "greet"), "junction");
    const { running, installed } = await installedIn(plugins);

    write(checkout, { "words.ts": exporting("two") });
    await installed.reload("greet");
    expect(toolsOf(running)).toEqual(["greet: two"]);
  });
});

const profile: Profile = {
  id: "p1",
  name: "Builder",
  harness: "claude",
  environment: "",
  prelaunch: "",
  model: null,
  mode: null,
  effort: null,
  bypassPermissions: false,
  askMode: "wait",
  color: null,
  pluginsOff: [],
  createdAt: 1,
};

const hostGuiding = (directTools: string[]) => `import { said } from "./words.ts";
export default {
  items: {},
  guidance: { summary: "Greets.", instructions: "Greet." },
  guidanceFor: () => ({ directTools: ${JSON.stringify(directTools)} }),
  tools: { greet: { description: "Greets.", input: { type: "object", properties: {} }, run: () => said } },
};
`;

const tabbedHost = (description: string) => `import { said } from "./words.ts";
export default {
  items: {},
  tools: { greet: { description: ${JSON.stringify(description)}, input: { type: "object", properties: {} }, run: () => said } },
  workspaceTab: { state: () => ({ said }), action: () => null },
};
`;

describe("what pages and agents hear of a change", () => {
  async function announcing(plugins: string) {
    const sent: ServerMessage[] = [];
    const tabs: ServerMessage[] = [];
    const hub = {
      broadcast: (message: ServerMessage) => void sent.push(message),
      publishToPluginTabs: (_workspaceId: string, message: ServerMessage) => void tabs.push(message),
    } as unknown as Hub;
    const all = await runningFrom(plugins, hub);
    const { store, running, canvasPlugins, documents } = all;
    const pluginSettings = new PluginSettingsStore(store, () => running.manifests(), () => new Set());
    const heard = { profileSettings: 0, toolLists: 0 };
    running.tells(
      pluginAnnouncer({
        store,
        hub,
        running,
        canvasPlugins,
        apps: documents,
        pluginSettings,
        shownProfileSettingsChanged: () => void heard.profileSettings++,
        agentToolsChanged: () => void heard.toolLists++,
      }),
    );
    const latest = <Type extends ServerMessage["type"]>(type: Type) => sent.findLast((message): message is Extract<ServerMessage, { type: Type }> => message.type === type)!;
    return { ...all, sent, tabs, heard, latest, pluginSettings };
  }

  test("a change of what a tool does leaves the agents' tool lists alone, one of its description doesn't", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    write(folder, { "canvas-host.ts": tabbedHost("Greets.") });
    const { running, heard, latest, tabs } = await announcing(plugins);

    write(folder, { "words.ts": exporting("two") });
    await running.start(folder);
    const deadline = Date.now() + 5_000;
    while (tabs.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(heard).toEqual({ profileSettings: 0, toolLists: 0 });
    expect(latest("plugins.views")).toMatchObject({ pluginTitles: { greet: "greet" }, workspaceTabs: { greet: "greet" } });
    expect(tabs).toMatchObject([{ state: { said: "two" } }]);

    write(folder, { "canvas-host.ts": tabbedHost("Greets warmly.") });
    await running.start(folder);
    expect(heard.toolLists).toBe(1);
  });

  test("the agents get their tool lists again when the plugin's place among them changes: its scope, or the tools it puts forward for a profile", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    write(folder, { "canvas-host.ts": hostGuiding([]) });
    const { store, running, heard } = await announcing(plugins);
    store.saveProfile(profile);

    await running.start(folder);
    const before = heard.toolLists;
    write(folder, { "canvas-host.ts": hostGuiding(["greet"]) });
    await running.start(folder);
    expect(heard.toolLists).toBe(before + 1);
    write(folder, { "canvas-host.ts": hostGuiding(["greet"]).replace("items: {},", "items: {}, workspaceTab: { state: () => ({}), action: () => null },") });
    await running.start(folder);
    expect(heard.toolLists).toBe(before + 2);
  });

  test("a setting turned secret is no longer shown to pages, which get the profiles again", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    const withSetting = (kind: string) => ({ "plugin.json": { ...manifest("greet", ["canvas"]), profileSettings: [{ id: "url", label: "URL", kind }] } });
    write(folder, withSetting("text"));
    const { running, heard, latest, pluginSettings } = await announcing(plugins);
    expect(pluginSettings.shownProfileSettings()).toEqual({ greet: ["url"] });

    write(folder, withSetting("secret"));
    await running.start(folder);
    expect(heard).toEqual({ profileSettings: 1, toolLists: 0 });
    expect(pluginSettings.shownProfileSettings()).toEqual({ greet: [] });
    expect(latest("plugins.settings").pluginSettings).toMatchObject([{ plugin: "greet", profileSettings: [{ kind: "secret" }] }]);
  });

  test("a removal takes the plugin's titles, tabs and look from the pages", async () => {
    const plugins = aFolder();
    const folder = canvasPlugin(plugins, "greet");
    write(folder, { "canvas-host.ts": tabbedHost("Greets.") });
    const { running, heard, latest, sent } = await announcing(plugins);

    rmSync(folder, { recursive: true });
    await running.stop(folder);
    const views = latest("plugins.views");
    expect([views.pluginTitles, views.pluginToolTitles, views.workspaceTabs, views.pluginLooks, views.canvasViews]).toEqual([{}, {}, {}, {}, {}]);
    expect(sent.map(({ type }) => type)).toEqual(["plugins.views", "plugins.settings", "plugins.workspace-defaults", "plugins.revoked-running"]);
    expect(heard.toolLists).toBe(1);
  });
});
