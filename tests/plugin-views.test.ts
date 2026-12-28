import { afterAll, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appViewPath, canvasViewPath, loadPluginLive, loadPlugins, watchViews } from "../host/apps/plugins.ts";

const COUNTER = join(import.meta.dir, "fixtures", "apps", "counter");
const BOARD = join(import.meta.dir, "fixtures", "canvas-plugins", "board");
const root = mkdtempSync(join(tmpdir(), "mirador-plugin-views-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const changes = () => {
  let heard = 0;
  return { heard: () => heard, onChange: () => void heard++ };
};

/** GitHub's macOS runners can miss an edit made just after a watch starts, which a build never is, so it is made again until heard. */
const EDIT_AGAIN_MS = 500;

async function heardAfterEditing(heard: () => number, edit: () => void, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let editAgainAt = 0;
  while (heard() === 0 && Date.now() < deadline) {
    if (Date.now() >= editAgainAt) {
      edit();
      editAgainAt = Date.now() + EDIT_AGAIN_MS;
    }
    await Bun.sleep(50);
  }
}

test("a view built again is served under its new hash and the pages hear of it; a write that leaves it the same is not news", async () => {
  const plugins = join(root, "installed");
  cpSync(COUNTER, join(plugins, "counter"), { recursive: true });
  const loaded = await loadPlugins(plugins);
  const [counter] = loaded.apps;
  const pathBefore = appViewPath(counter!);
  const { heard, onChange } = changes();
  const { stop } = watchViews(loaded, onChange);
  try {
    writeFileSync(join(plugins, "counter", "view.js"), readFileSync(join(plugins, "counter", "view.js")));
    await Bun.sleep(400);
    expect(heard()).toBe(0);
    await heardAfterEditing(heard, () => appendFileSync(join(plugins, "counter", "view.js"), "\n// built again\n"));
    expect(heard()).toBe(1);
    expect(appViewPath(counter!)).not.toBe(pathBefore);
    expect(new TextDecoder().decode(counter!.view.code)).toEndWith("// built again\n");
  } finally {
    stop();
  }
});

test("a plugin loaded while Mirador runs has its views followed, in place of those its folder had before", async () => {
  const plugins = join(root, "installed-later");
  for (const [plugin, folder] of [[COUNTER, "counter"], [BOARD, "board"]] as const) cpSync(plugin, join(plugins, folder), { recursive: true });
  const none = { apps: [], canvases: [] };
  const loadedLater = (folder: string) => loadPluginLive(join(plugins, folder), { others: none, revokedBecause: null, runningName: null });
  const [counter, board] = [await loadedLater("counter"), await loadedLater("board")];
  expect([counter.app?.manifest.name, board.canvas?.manifest.name]).toEqual(["counter", "board"]);

  const { heard, onChange } = changes();
  const watching = watchViews(none, onChange);
  try {
    watching.follow(join(plugins, "counter"), counter);
    watching.follow(join(plugins, "board"), board);
    await heardAfterEditing(heard, () => appendFileSync(join(plugins, "counter", "view.js"), "\n// built again\n"));
    expect(heard()).toBe(1);
    await heardAfterEditing(
      () => heard() - 1,
      () => appendFileSync(join(plugins, "board", "canvas.js"), "\n// built again\n"),
    );
    expect(heard()).toBe(2);

    watching.follow(join(plugins, "counter"), { app: null, canvas: null });
    appendFileSync(join(plugins, "counter", "view.js"), "\n// built after it went\n");
    await Bun.sleep(400);
    expect(heard()).toBe(2);
    renameSync(join(plugins, "counter"), join(plugins, "moved"));
  } finally {
    watching.stop();
  }
});

test("a view gone while a build replaces it is followed all the same, and shows once it is back", async () => {
  const plugins = join(root, "being-built");
  const viewFile = join(plugins, "counter", "view.js");
  cpSync(COUNTER, join(plugins, "counter"), { recursive: true });
  const { app } = await loadPluginLive(join(plugins, "counter"), { others: { apps: [], canvases: [] }, revokedBecause: null, runningName: null });
  const { heard, onChange } = changes();
  const watching = watchViews({ apps: [], canvases: [] }, onChange);
  try {
    rmSync(viewFile);
    watching.follow(join(plugins, "counter"), { app, canvas: null });
    await heardAfterEditing(heard, () => writeFileSync(viewFile, "// built again\n"));
    expect(heard()).toBe(1);
  } finally {
    watching.stop();
  }
});

test("once stopped, a change of the view goes unheard", async () => {
  const plugins = join(root, "stopped");
  cpSync(COUNTER, join(plugins, "counter"), { recursive: true });
  const loaded = await loadPlugins(plugins);
  const { heard, onChange } = changes();
  watchViews(loaded, onChange).stop();
  appendFileSync(join(plugins, "counter", "view.js"), "\n// built again\n");
  await Bun.sleep(400);
  expect(heard()).toBe(0);
});

test("letting go of a plugin's folder stops following its views alone and lets the folder move, as Windows refuses while a watch is open in it; taking it back up follows them again", async () => {
  const plugins = join(root, "letting-go");
  const counter = join(plugins, "counter");
  cpSync(COUNTER, counter, { recursive: true });
  mkdirSync(join(counter, "dist"));
  renameSync(join(counter, "view.js"), join(counter, "dist", "view.js"));
  writeFileSync(join(counter, "plugin.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(COUNTER, "plugin.json"), "utf8")), app: { host: "host.ts", view: "dist/view.js" } }));
  cpSync(BOARD, join(plugins, "board"), { recursive: true });
  const loaded = await loadPlugins(plugins);
  expect(loaded.problems).toEqual([]);
  const [counterApp, board] = [loaded.apps[0]!, loaded.canvases[0]!];
  const [counterPathBefore, boardPathBefore] = [appViewPath(counterApp), canvasViewPath(board)];
  const { heard, onChange } = changes();
  const watching = watchViews(loaded, onChange);
  try {
    const takeBackUp = watching.letGoOf(counter);
    renameSync(counter, join(plugins, "counter-moved"));
    renameSync(join(plugins, "counter-moved"), counter);

    appendFileSync(join(counter, "dist", "view.js"), "\n// built while let go of\n");
    await heardAfterEditing(heard, () => appendFileSync(join(plugins, "board", "canvas.js"), "\n// built again\n"));
    expect(canvasViewPath(board)).not.toBe(boardPathBefore);
    expect(appViewPath(counterApp), "the counter's view isn't followed while let go of").toBe(counterPathBefore);

    takeBackUp();
    const counterBuiltAgain = () => (appViewPath(counterApp) === counterPathBefore ? 0 : 1);
    await heardAfterEditing(counterBuiltAgain, () => appendFileSync(join(counter, "dist", "view.js"), "\n// built again\n"));
    expect(new TextDecoder().decode(counterApp.view.code)).toEndWith("// built again\n");
  } finally {
    watching.stop();
  }
});

test("a plugin linked into the plugins folder, as one being worked on is, is followed through the link", async () => {
  const checkout = join(root, "checkout", "counter");
  cpSync(COUNTER, checkout, { recursive: true });
  const plugins = join(root, "linking");
  mkdirSync(plugins, { recursive: true });
  symlinkSync(checkout, join(plugins, "counter"));
  const loaded = await loadPlugins(plugins);
  const pathBefore = appViewPath(loaded.apps[0]!);
  const { heard, onChange } = changes();
  const { stop } = watchViews(loaded, onChange);
  try {
    await heardAfterEditing(heard, () => appendFileSync(join(checkout, "view.js"), "\n// built again\n"));
    expect(heard()).toBe(1);
    expect(appViewPath(loaded.apps[0]!)).not.toBe(pathBefore);
  } finally {
    stop();
  }
});

test("a canvas plugin's view built again is served under its new hash too", async () => {
  const plugins = join(root, "canvases");
  cpSync(BOARD, join(plugins, "board"), { recursive: true });
  const loaded = await loadPlugins(plugins);
  const pathBefore = canvasViewPath(loaded.canvases[0]!);
  const { heard, onChange } = changes();
  const { stop } = watchViews(loaded, onChange);
  try {
    await heardAfterEditing(heard, () => appendFileSync(join(plugins, "board", "canvas.js"), "\n// built again\n"));
    expect(heard()).toBe(1);
    expect(canvasViewPath(loaded.canvases[0]!)).not.toBe(pathBefore);
  } finally {
    stop();
  }
});
