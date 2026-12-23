import { describe, expect, test } from "bun:test";
import { appOfListed, appOfWindow, appsMeant, isMiradors, isWindowOf, isWorkWindow, reachOf } from "../host/computer/desktop-apps.ts";
import { ActionProblem, driverCallFor, inAgentsWords } from "../host/computer/window-actions.ts";
import { listingOf, windowOf } from "./fake-desktop.ts";

const namesOf = (apps: { name: string }[]) => apps.map(({ name }) => name);

describe("whose window it is", () => {
  test("on macOS by its bundle id, which no other app can carry", () => {
    const apps = [listingOf("Notes", { pid: 10, bundle_id: "com.apple.Notes" })];
    expect(appOfWindow(windowOf(1, "Notes", "Shopping", { pid: 10 }), apps)).toEqual({ key: "bundle:com.apple.notes", name: "Notes" });
  });

  test("on Windows and Linux by its name, without .exe", () => {
    expect(appOfWindow(windowOf(1, "notepad.exe", "Untitled"), [])).toEqual({ key: "name:notepad", name: "notepad" });
  });

  test("a Store app's by its title, as Windows frames them all in one process", () => {
    const [calculator, settings] = ["Calculator", "Settings"].map((title, index) => appOfWindow(windowOf(index, "ApplicationFrameHost.exe", title), []));
    expect(calculator).toEqual({ key: "name:calculator", name: "Calculator" });
    expect(settings!.key).not.toBe(calculator!.key);
    expect(appOfWindow(windowOf(3, "ApplicationFrameHost.exe", " "), [])).toBeNull();
  });

  test("nobody's when the system names no app", () => {
    expect(appOfWindow(windowOf(1, "", "A window"), [])).toBeNull();
  });

  test("a listed app's by the windows Linux lists for it, or by its process", () => {
    const editor = listingOf("Text Editor", { pid: 5, windows: [{ window_id: 7 }] });
    expect(isWindowOf(editor, windowOf(7, "gnome-text-editor", "a.txt", { pid: 9 }))).toBe(true);
    expect(isWindowOf(editor, windowOf(8, "gnome-text-editor", "b.txt", { pid: 5 }))).toBe(false);
    expect(isWindowOf(listingOf("Paint", { pid: 5 }), windowOf(8, "mspaint.exe", "", { pid: 5 }))).toBe(true);
    expect(isWindowOf(listingOf("Calculator", { pid: 5 }), windowOf(8, "ApplicationFrameHost.exe", "Settings", { pid: 5 }))).toBe(false);
    expect(isWindowOf(listingOf("Not running"), windowOf(8, "x", "", { pid: 0 }))).toBe(false);
  });

  test("a listed app and its window have one key", () => {
    const notes = listingOf("Notes", { pid: 10, bundle_id: "com.apple.Notes" });
    expect(appOfListed(notes, "darwin").key).toBe(appOfWindow(windowOf(1, "Notes", "", { pid: 10 }), [notes])!.key);
    expect(appOfListed(listingOf("Notepad"), "win32").key).toBe(appOfWindow(windowOf(1, "Notepad.exe", ""), [])!.key);
  });
});

test("menu bar strips and helpers without a title are no windows to work in", () => {
  expect(isWorkWindow(windowOf(1, "Notes", ""))).toBe(true);
  expect(isWorkWindow(windowOf(1, "Notes", "", { layer: 25 }))).toBe(false);
  expect(isWorkWindow(windowOf(1, "Notes", "Panel", { layer: 3 }))).toBe(true);
  expect(isWorkWindow(windowOf(1, "Notes", "Menu", { bounds: { x: 0, y: 0, width: 1_500, height: 30 } }))).toBe(false);
});

describe("the app the agent means", () => {
  const apps = [listingOf("Code"), listingOf("Xcode", { bundle_id: "com.apple.dt.Xcode" }), listingOf("Google Chrome"), listingOf("Chrome Remote Desktop")];

  test("by its whole name before a part of another's, whatever its case and extension", () => {
    expect(namesOf(appsMeant("code", apps))).toEqual(["Code"]);
    expect(namesOf(appsMeant("Xcode.app", apps))).toEqual(["Xcode"]);
  });

  test("by its bundle id", () => expect(namesOf(appsMeant("com.apple.dt.xcode", apps))).toEqual(["Xcode"]));

  test("by a part of its name, all that match", () => expect(namesOf(appsMeant("chrome", apps))).toEqual(["Google Chrome", "Chrome Remote Desktop"]));

  test("the one that runs, when several match", () => {
    expect(namesOf(appsMeant("chrome", [...apps, listingOf("Chrome Canary", { pid: 4 })]))).toEqual(["Chrome Canary"]);
  });

  test("none for an empty or unknown name", () => {
    expect(appsMeant("  ", apps)).toEqual([]);
    expect(appsMeant("Photoshop", apps)).toEqual([]);
  });
});

describe("Mirador's own windows", () => {
  const chrome = { key: "bundle:com.google.chrome", name: "Google Chrome" };

  test.each(["Mirador", "(3) Mirador", "Mirador: Results", "Mirador - Google Chrome", "(12) Mirador — Mozilla Firefox", "Mirador: Plan - Google Chrome"])("%s in a browser", (title) => {
    expect(isMiradors(chrome, title)).toBe(true);
  });

  test.each(["Miradors of Málaga", "Trip: Mirador", "Mirador del Río, Lanzarote", ""])("not %p", (title) => {
    expect(isMiradors(chrome, title)).toBe(false);
  });

  test("its app, whatever its window's title", () => {
    expect(isMiradors({ key: "bundle:com.sodre90.mirador", name: "Mirador-dev" }, "x")).toBe(true);
    expect(isMiradors({ key: "name:mirador", name: "Mirador" }, "x")).toBe(true);
    expect(isMiradors({ key: "bundle:com.sodre90.mirador.computer", name: "Mirador Computer Control" }, "")).toBe(true);
  });
});

test("what allowing an app opens up besides it", () => {
  const reaches = (name: string) => reachOf({ key: "", name });
  expect(["Terminal", "iTerm2", "gnome-terminal-server", "WindowsTerminal", "powershell", "cmd"].map(reaches)).toEqual(Array(6).fill("terminal"));
  expect(["Google Chrome", "Safari", "firefox", "msedge", "Brave Browser"].map(reaches)).toEqual(Array(5).fill("browser"));
  expect(["Notes", "Calculator", "Search", "Kittens"].map(reaches)).toEqual(Array(4).fill(undefined));
});

describe("what the driver is asked for an action", () => {
  test.each([
    [{ action: "click", element: "s1:2" }, "click", { element_token: "s1:2" }],
    [{ action: "double_click", x: 3, y: 0 }, "double_click", { x: 3, y: 0 }],
    [{ action: "type", text: "a\tb" }, "type_text", { text: "a\tb", literal: true }],
    [{ action: "type", text: "", element: "s1:2" }, "type_text", { text: "", literal: true, element_token: "s1:2" }],
    [{ action: "set_value", text: "5", element: "s1:2" }, "set_value", { value: "5", element_token: "s1:2" }],
    [{ action: "press", keys: "Return" }, "press_key", { key: "return" }],
    [{ action: "press", keys: "cmd + Shift+s" }, "hotkey", { keys: ["cmd", "shift", "s"] }],
    [{ action: "scroll", direction: "down", x: 1, y: 2 }, "scroll", { direction: "down", x: 1, y: 2 }],
    [{ action: "drag", x: 1, y: 2, to_x: 3, to_y: 4 }, "drag", { from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
    [{ action: "menu", menu: ["File", "Save"] }, "invoke_menu", { path: ["File", "Save"] }],
  ] as const)("%o", (action, tool, args) => {
    expect(driverCallFor(action as never)).toEqual({ tool, args } as never);
  });

  test.each([
    [{ action: "click" }, "needs an element, or x and y"],
    [{ action: "click", element: "s1:2", x: 1, y: 1 }, "not both"],
    [{ action: "click", x: 1 }, "both x and y"],
    [{ action: "type" }, "needs text"],
    [{ action: "set_value", text: "5" }, "needs an element"],
    [{ action: "press", keys: "cmd++" }, '"plus"'],
    [{ action: "scroll" }, "needs a direction"],
    [{ action: "drag", x: 1, y: 2 }, "to_x and to_y"],
    [{ action: "menu" }, "needs menu"],
    [{ action: "drag", x: 1, y: 2, to_x: 3, to_y: 4, element: "s1:2" }, "not an element"],
    [{ action: "menu", menu: ["File", "Quit"], element: "s1:2" }, "not an element"],
    [{ action: "set_value", text: "5", element: "s1:2", x: 1, y: 1 }, "not both"],
  ] as const)("refuses %o", (action, problem) => {
    expect(() => driverCallFor(action as never)).toThrow(ActionProblem);
    expect(() => driverCallFor(action as never)).toThrow(problem);
  });

  test("nothing an agent adds of its own", () => {
    const sneaky = { action: "click", x: 1, y: 2, scope: "desktop", target: { pid: 1 }, debug_image_out: "/tmp/x.png" };
    expect(driverCallFor(sneaky as never).args).toEqual({ x: 1, y: 2 });
  });
});

test("the driver's words name the agent's tools", () => {
  expect(inAgentsWords('Call get_window_state(pid, window_id) for a new element_token, or use delivery_mode: "foreground".')).toBe(
    "Call computer_look for a new element, or use foreground: true.",
  );
});
