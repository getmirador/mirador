import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declarationsIn, PLUGIN_API_FILE, pluginApi, readWithUnixLineEnds, SOURCES } from "../scripts/plugin-api.ts";
import { APP_PLUGIN_API } from "../shared/apps.ts";
import { appViewPage, pluginItemPage, pluginWindowPage, roomTabPage, workspaceTabPage, type AppViewBridge, type PluginViewBridge } from "../shared/canvas-document.ts";

const ROOT = join(import.meta.dir, "..");

test("the plugin API's types that plugins copy are Mirador's own, as they are now", async () => {
  const published = await readWithUnixLineEnds(join(ROOT, PLUGIN_API_FILE));
  expect(published, `${PLUGIN_API_FILE}: run bun scripts/plugin-api.ts`).toBe(await pluginApi(ROOT));
  expect(published).toContain(`Mirador's plugin API, version ${APP_PLUGIN_API}:`);
  expect(published).not.toMatch(/^import /m);
  expect(new Bun.Transpiler({ loader: "ts" }).transformSync(published).trim(), "types only: nothing of it reaches a plugin's build").toBe("");
});

test("sources checked out with Windows line ends give the same types", async () => {
  const windowsCheckout = mkdtempSync(join(tmpdir(), "mirador-plugin-api-"));
  try {
    for (const path of SOURCES) await Bun.write(join(windowsCheckout, path), (await readWithUnixLineEnds(join(ROOT, path))).replaceAll("\n", "\r\n"));
    expect(await pluginApi(windowsCheckout)).toBe(await pluginApi(ROOT));
  } finally {
    rmSync(windowsCheckout, { recursive: true, force: true });
  }
});

test("a declaration is read whole, and one whose end can't be told is refused rather than left out with what follows it", () => {
  const namesIn = (source: string) => declarationsIn(source).map(({ name }) => name);
  const joined = "export type Event = {\n  id: string;\n}\n  & { extra: number };\n";
  expect(declarationsIn(joined)[0]!.text).toContain("& { extra: number };");
  expect(namesIn(`import { type Other } from "./other.ts";\n${joined}\ninterface Local {\n  a: string;\n}\ntype Short = "a" | "b";\n`)).toEqual(["Event", "Local", "Short"]);
  const host = "\nexport interface AppHost {\n  parse(text: string): unknown;\n}\n";
  for (const unclear of ["export interface Marker {}", 'type Kind = "a"; // note', 'type Kind = "a" | "b"']) expect(() => declarationsIn(`${unclear}\n${host}`), unclear).toThrow("Can't tell where");
});

/** `window.mirador` as a page's first script makes it, in a stand-in window. */
function bridgeOf(page: string): object {
  const script = /^<script>([\s\S]*?)<\/script>/.exec(page)![1]!;
  const frameWindow = {} as { mirador: object };
  const document = { createElement: () => ({}), head: { append() {} } };
  new Function("window", "parent", "document", "addEventListener", script)(frameWindow, { postMessage() {} }, document, () => {});
  return frameWindow.mirador;
}

describe("window.mirador holds what its type says", () => {
  test("in an app's view", () => {
    const typed: Record<keyof AppViewBridge, true> = {
      onState: true,
      onFiles: true,
      onGitChange: true,
      apply: true,
      prompt: true,
      storage: true,
      readFile: true,
      mediaUrl: true,
      listFiles: true,
      gitRefs: true,
      readFileAt: true,
      changedSince: true,
      open: true,
      select: true,
      run: true,
      stopTask: true,
    };
    expect(Object.keys(bridgeOf(appViewPage("view.js", "app:w1/counter"))).sort()).toEqual(Object.keys(typed).sort());
  });

  test("in a plugin's canvas view, wherever it draws", () => {
    const typed: Record<keyof PluginViewBridge, "everywhere" | "somewhere"> = {
      place: "everywhere",
      readOnly: "somewhere",
      onItem: "everywhere",
      onState: "everywhere",
      send: "everywhere",
      prompt: "everywhere",
      startConversation: "everywhere",
      addToComposer: "everywhere",
      openLink: "everywhere",
      setFullscreen: "everywhere",
      openFile: "somewhere",
      openConversation: "somewhere",
      openRoomMessage: "somewhere",
      openWorkspace: "somewhere",
      startFileDrag: "somewhere",
    };
    const pages = [
      pluginItemPage("view.js", "item-1", { opensFiles: true, opensConversations: true }),
      workspaceTabPage("view.js", "tab-1", { opensConversations: true, dragsFiles: true }),
      roomTabPage("view.js", "room-tab-1"),
      pluginWindowPage("view.js", "window-1", { dragsFiles: true }),
    ].map((page) => Object.keys(bridgeOf(page)));
    expect([...new Set(pages.flat())].sort()).toEqual(Object.keys(typed).sort());
    const everywhere = Object.entries(typed).flatMap(([member, where]) => (where === "everywhere" ? [member] : []));
    for (const members of pages) expect(members).toEqual(expect.arrayContaining(everywhere));
  });
});
