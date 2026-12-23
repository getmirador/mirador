import { describe, expect, test } from "bun:test";
import { ComputerControl, ComputerRefused, longestSideFor, type ComputerAnswer } from "../host/computer/computer-control.ts";
import type { DriverResult } from "../host/computer/computer-driver.ts";
import type { ComputerRequest } from "../shared/model.ts";
import { FakeDesktop, listingOf, NEEDS_FOREGROUND, windowOf } from "./fake-desktop.ts";

const NOTES = listingOf("Notes", { pid: 10, bundle_id: "com.apple.Notes" });
const CHROME = listingOf("Google Chrome", { pid: 20, bundle_id: "com.google.Chrome" });
const CALCULATOR = listingOf("Calculator", { bundle_id: "com.apple.calculator" });

const yes = ({ wants }: ComputerRequest): ComputerAnswer => (wants === "control" ? "conversation" : "turn");

function computer({ platform = "darwin", answers = async (request) => yes(request) }: { platform?: NodeJS.Platform; answers?: (request: ComputerRequest) => Promise<ComputerAnswer> } = {}) {
  const desktop = new FakeDesktop();
  desktop.apps = [NOTES, CHROME, CALCULATOR];
  desktop.windows = [windowOf(1, "Notes", "Shopping", { pid: 10 }), windowOf(2, "Google Chrome", "Bank", { pid: 20 }), windowOf(3, "Google Chrome", "Mirador", { pid: 20 })];
  const asked: (ComputerRequest & { conversationId: string })[] = [];
  const allowed = new Map<string, Set<string>>();
  const allowedIn = (conversationId: string) => allowed.get(conversationId) ?? allowed.set(conversationId, new Set()).get(conversationId)!;
  const state = { on: true, refusal: null as string | null, yolo: false };
  const displayEvents: string[] = [];
  const control = new ComputerControl({
    driver: desktop,
    platform,
    newWindowWaitMs: 600,
    isOn: () => state.on,
    holdDisplayAwake: () => {
      displayEvents.push("held");
      return { release: () => displayEvents.push("released") };
    },
    permissions: {
      refusal: () => state.refusal,
      allowsWithoutAsking: (_conversationId, { wants }) => state.yolo && wants === "control",
      ask(conversationId, request) {
        asked.push({ conversationId, ...request });
        return answers(request);
      },
      allowed: (conversationId) => [...allowedIn(conversationId)],
      allow: (conversationId, what) => void allowedIn(conversationId).add(what),
    },
  });
  return { desktop, control, asked, allowedIn, state, displayEvents };
}

const elementIn = (text: string) => `${/s[0-9a-f]{8}/.exec(text)![0]}:1`;

describe("asking the user", () => {
  test("once per app in a conversation, and again in another", async () => {
    const { control, asked } = computer();
    await control.look("a", 1);
    await control.act("a", 1, { action: "press", keys: "return" });
    control.workOver("a");
    await control.look("a", 1);
    expect(asked).toEqual([{ conversationId: "a", app: "Notes", wants: "control" }]);
    await control.look("b", 1);
    expect(asked).toHaveLength(2);
  });

  test("says what a browser gives away", async () => {
    const { control, asked } = computer();
    await control.look("a", 2);
    expect(asked).toEqual([{ conversationId: "a", app: "Google Chrome", wants: "control", reach: "browser" }]);
  });

  test("nothing of a window is read or done before the answer, or after a no", async () => {
    const answer = Promise.withResolvers<ComputerAnswer>();
    const { control, desktop } = computer({ answers: () => answer.promise });
    const tried = Promise.allSettled([control.look("a", 1), control.act("a", 1, { action: "click", x: 1, y: 1 })]);
    await Bun.sleep(5);
    expect(desktop.callsOf("get_window_state", "click")).toEqual([]);
    answer.resolve("denied");
    for (const outcome of await tried) expect(outcome).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("The user said no") } });
    expect(desktop.callsOf("get_window_state", "click")).toEqual([]);
  });

  test("the foreground is asked for apart from control, for that app and turn", async () => {
    const { control, asked, desktop } = computer();
    const scroll = () => control.act("a", 1, { action: "scroll", direction: "down" }, { foreground: true });
    await scroll();
    await scroll();
    expect(asked.map(({ wants }) => wants)).toEqual(["control", "foreground"]);
    expect(desktop.callsOf("scroll")[0]).toMatchObject({ delivery_mode: "foreground", window_id: 1 });
    await control.act("a", 2, { action: "scroll", direction: "down" }, { foreground: true });
    expect(asked.map(({ app, wants }) => `${app} ${wants}`).slice(2)).toEqual(["Google Chrome control", "Google Chrome foreground"]);
    control.workOver("a");
    await scroll();
    expect(asked.map(({ app, wants }) => `${app} ${wants}`).slice(4)).toEqual(["Notes foreground"]);
  });

  test("the foreground can be allowed for one action, or for the whole conversation", async () => {
    let lasts: ComputerAnswer = "once";
    const { control, asked } = computer({ answers: async ({ wants }) => (wants === "control" ? "conversation" : lasts) });
    const click = () => control.act("a", 1, { action: "click", x: 1, y: 1 }, { foreground: true });
    const askedForForeground = () => asked.filter(({ wants }) => wants === "foreground").length;
    await click();
    await click();
    expect(askedForForeground()).toBe(2);
    lasts = "conversation";
    await click();
    control.workOver("a");
    await click();
    expect(askedForForeground()).toBe(3);
    await control.act("a", 2, { action: "click", x: 1, y: 1 }, { foreground: true });
    expect(askedForForeground()).toBe(4);
  });

  test("leave for one action lets one of two through, though both waited for the same answer", async () => {
    const answers = [Promise.withResolvers<ComputerAnswer>(), Promise.withResolvers<ComputerAnswer>()] as const;
    const { control, desktop, asked, allowedIn } = computer({ answers: () => (desktop.callsOf("click").length === 0 && !answered ? answers[0].promise : answers[1].promise) });
    let answered = false;
    allowedIn("a").add("bundle:com.apple.notes");
    const click = () => control.act("a", 1, { action: "click", x: 1, y: 1 }, { foreground: true });
    const both = Promise.allSettled([click(), click()]);
    await Bun.sleep(5);
    answered = true;
    answers[0].resolve("once");
    await Bun.sleep(5);
    expect(desktop.callsOf("click")).toHaveLength(1);
    expect(asked).toHaveLength(3);
    answers[1].resolve("denied");
    expect((await both).map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  test("a no to the foreground leaves the background allowed", async () => {
    const { control, desktop } = computer({ answers: async ({ wants }) => (wants === "foreground" ? "denied" : "conversation") });
    await expect(control.act("a", 1, { action: "click", x: 1, y: 1 }, { foreground: true })).rejects.toThrow("bring Notes to the front");
    expect(desktop.callsOf("click")).toEqual([]);
    await control.act("a", 1, { action: "click", x: 1, y: 1 });
    expect(desktop.callsOf("click")).toHaveLength(1);
  });

  test("the computer's own YOLO lets it work without asking, and leaves nothing allowed for later", async () => {
    const { control, asked, state, allowedIn } = computer();
    state.yolo = true;
    await control.look("a", 1);
    await control.open("a", "Notes");
    expect(asked).toEqual([]);
    expect([...allowedIn("a")]).toEqual([]);
    await control.act("a", 1, { action: "click", x: 1, y: 1 }, { foreground: true });
    expect(asked.map(({ wants }) => wants)).toEqual(["foreground"]);
  });

  test("an agent that gives up waiting hears so, and the user's later answer counts at its next call", async () => {
    const answer = Promise.withResolvers<ComputerAnswer>();
    const { control, asked } = computer({ answers: () => answer.promise });
    await expect(control.look("a", 1, {}, { askWaitMs: 5 })).rejects.toThrow("hasn't said yet");
    answer.resolve("conversation");
    await Bun.sleep(1);
    expect((await control.look("a", 1, {}, { askWaitMs: 5 })).text).toContain("Notes");
    expect(asked).toHaveLength(1);
  });

  test("a window that changed hands while the user decided is left alone", async () => {
    const { control, desktop } = computer({
      answers: async () => {
        desktop.windows = [windowOf(1, "Google Chrome", "Bank", { pid: 20 })];
        return "conversation";
      },
    });
    await expect(control.look("a", 1)).rejects.toThrow("no longer Notes's");
    expect(desktop.callsOf("get_window_state")).toEqual([]);
  });

  test("a browser window that came to show Mirador while the user decided is left alone", async () => {
    const { control, desktop } = computer({
      answers: async () => {
        desktop.windows = [windowOf(2, "Google Chrome", "Mirador", { pid: 20 })];
        return "conversation";
      },
    });
    await expect(control.act("a", 2, { action: "click", x: 1, y: 1 })).rejects.toThrow("shows Mirador");
    expect(desktop.callsOf("click")).toEqual([]);
  });
});

describe("who may not", () => {
  test("anyone while computer control is off, or a conversation that is refused", async () => {
    const { control, desktop, state } = computer();
    const everything = () => [control.apps("a"), control.open("a", "Notes"), control.look("a", 1), control.act("a", 1, { action: "click", x: 1, y: 1 })];
    state.on = false;
    for (const tried of await Promise.allSettled(everything())) expect(tried).toMatchObject({ status: "rejected", reason: new ComputerRefused("Computer control is off in Mirador's settings.") });
    state.on = true;
    state.refusal = "A side chat that only reads can't use the computer.";
    for (const tried of await Promise.allSettled(everything())) expect(tried).toMatchObject({ status: "rejected", reason: new ComputerRefused(state.refusal) });
    expect(desktop.calls).toEqual([]);
  });

  test("Mirador's own windows can't be listed, opened, seen or acted in", async () => {
    const { control, desktop, asked } = computer();
    desktop.apps.push(listingOf("Mirador", { pid: 30, bundle_id: "com.sodre90.mirador" }));
    desktop.windows.push(windowOf(4, "Mirador", "Anything", { pid: 30 }));
    expect((await control.apps("a")).text).not.toContain("Mirador");
    expect((await control.apps("a")).text).toContain("Google Chrome: 1 window,");
    await expect(control.open("a", "Mirador")).rejects.toThrow("own windows");
    for (const window of [3, 4]) {
      await expect(control.look("a", window)).rejects.toThrow("shows Mirador");
      await expect(control.act("a", window, { action: "press", keys: "return" })).rejects.toThrow("shows Mirador");
    }
    expect(asked).toEqual([]);
    expect(desktop.callsOf("launch_app", "get_window_state", "press_key")).toEqual([]);
  });
});

describe("the apps", () => {
  test("show their windows' titles once allowed", async () => {
    const { control } = computer();
    expect((await control.apps("a")).text).toBe("Notes: 1 window, not allowed yet\nGoogle Chrome: 1 window, not allowed yet");
    await control.look("a", 1);
    expect((await control.apps("a")).text).toBe('Notes:\n  window 1: "Shopping", 800×600\nGoogle Chrome: 1 window, not allowed yet');
  });

  test("open by what the system lists for them, after the user allows it", async () => {
    const { control, desktop, asked } = computer();
    desktop.opens["com.apple.calculator"] = () => {
      desktop.apps = [NOTES, CHROME, { ...CALCULATOR, pid: 40 }];
      desktop.windows.push(windowOf(9, "Calculator", "", { pid: 40 }));
    };
    expect((await control.open("a", "calculator")).text).toBe("Calculator:\n  window 9: untitled, 800×600");
    expect(asked.map(({ app }) => app)).toEqual(["Calculator"]);
    expect(desktop.callsOf("launch_app")).toEqual([{ bundle_id: "com.apple.calculator" }]);
    await control.look("a", 9);
    expect(asked).toHaveLength(1);
  });

  test("that run already aren't started again", async () => {
    const { control, desktop } = computer();
    expect((await control.open("a", "Notes")).text).toContain("window 1");
    expect(desktop.callsOf("launch_app")).toEqual([]);
  });

  test("on Linux open by their path, and windows named after the program count as the app's", async () => {
    const { control, desktop, asked } = computer({ platform: "linux" });
    const editor = listingOf("Text Editor", { launch_path: "/usr/share/applications/editor.desktop" });
    desktop.apps = [editor, listingOf("Broken")];
    desktop.opens["/usr/share/applications/editor.desktop"] = () => {
      desktop.apps = [{ ...editor, pid: 50, windows: [{ window_id: 9 }] }];
      desktop.windows.push(windowOf(9, "gnome-text-editor", "Draft"));
    };
    await expect(control.open("a", "Broken")).rejects.toThrow("can't be opened from here");
    expect((await control.open("a", "Text Editor")).text).toContain("window 9");
    expect(desktop.callsOf("launch_app")).toEqual([{ launch_path: "/usr/share/applications/editor.desktop" }]);
    const askedToOpen = asked.length;
    await control.look("a", 9);
    expect(asked).toHaveLength(askedToOpen);
  });

  test("that nobody here has, or several could be meant, are said so without asking", async () => {
    const { control, desktop, asked } = computer();
    desktop.apps = [listingOf("Chrome Canary"), listingOf("Chrome Beta")];
    await expect(control.open("a", "Photoshop")).rejects.toThrow('No app here is called "Photoshop"');
    await expect(control.open("a", "Chrome")).rejects.toThrow("Chrome Canary, Chrome Beta");
    expect(asked).toEqual([]);
  });

  test("that show no window yet are said to have started", async () => {
    const { control } = computer();
    expect((await control.open("a", "Calculator")).text).toContain("no window of it shows yet");
  });
});

describe("elements", () => {
  test("work in the window they were seen in", async () => {
    const { control, desktop } = computer();
    const element = elementIn((await control.look("a", 1)).text);
    await control.act("a", 1, { action: "click", element });
    expect(desktop.callsOf("click")[0]).toEqual({ element_token: element, session: expect.any(String) });
  });

  test("an action that takes none is still bound to the window", async () => {
    const { control, desktop } = computer();
    await control.act("a", 1, { action: "drag", x: 1, y: 2, to_x: 3, to_y: 4 });
    await control.act("a", 1, { action: "menu", menu: ["File", "Save"] });
    for (const tool of ["drag", "invoke_menu"]) expect(desktop.callsOf(tool)).toEqual([expect.objectContaining({ pid: 10, window_id: 1 })]);
  });

  test("of another window, conversation or turn are refused", async () => {
    const { control, desktop } = computer();
    const element = elementIn((await control.look("a", 1)).text);
    await expect(control.act("a", 2, { action: "click", element })).rejects.toThrow("isn't an element of window 2");
    await expect(control.act("b", 1, { action: "click", element })).rejects.toThrow("isn't an element");
    control.workOver("a");
    await expect(control.act("a", 1, { action: "click", element })).rejects.toThrow("isn't an element");
    await expect(control.act("a", 1, { action: "click", element: "sffffffff:1" })).rejects.toThrow("isn't an element");
    expect(desktop.callsOf("click")).toEqual([]);
  });
});

describe("the turn's end", () => {
  test("stops what is under way, ends the driver's session, and starts another for the next turn", async () => {
    const { control, desktop } = computer();
    await control.look("a", 1);
    const { signal } = await new Promise<{ signal: AbortSignal }>((resolve) => {
      const call = desktop.call.bind(desktop);
      desktop.call = (tool, args, options = {}) => {
        if (tool !== "type_text") return call(tool, args, options);
        resolve({ signal: options.signal! });
        return new Promise<DriverResult>((_, reject) => options.signal!.addEventListener("abort", () => reject(options.signal!.reason)));
      };
      void control.act("a", 1, { action: "type", text: "long" }).then(
        () => expect.unreachable(),
        (error: Error) => expect(error.message).toContain("The turn ended"),
      );
    });
    control.workOver("a");
    expect(signal.aborted).toBe(true);
    const [first] = desktop.callsOf("get_window_state").map(({ session }) => session as string);
    expect(desktop.endedSessions).toEqual([first!]);
    await control.look("a", 1);
    expect(desktop.callsOf("get_window_state").at(-1)!.session).not.toBe(first);
  });

  test("lets nothing be done that the user allowed too late", async () => {
    const answer = Promise.withResolvers<ComputerAnswer>();
    const { control, desktop } = computer({ answers: () => answer.promise });
    const act = control.act("a", 1, { action: "click", x: 1, y: 1 });
    await Bun.sleep(5);
    control.workOver("a");
    answer.resolve("conversation");
    await expect(act).rejects.toThrow("The turn ended");
    expect(desktop.callsOf("click")).toEqual([]);
  });

  test("switching computer control off withdraws what waits, and says why", async () => {
    const answer = Promise.withResolvers<ComputerAnswer>();
    const { control, desktop, state, allowedIn } = computer({ answers: () => answer.promise });
    const look = control.look("a", 1);
    await Bun.sleep(0);
    state.on = false;
    control.workOver("a");
    answer.resolve("withdrawn");
    await expect(look).rejects.toThrow("Computer control is off");
    expect([...allowedIn("a")]).toEqual([]);
    expect(desktop.callsOf("get_window_state")).toEqual([]);
  });

  test("of a conversation that did nothing here is nothing to the driver", () => {
    const { control, desktop } = computer();
    control.workOver("a");
    expect(desktop.endedSessions).toEqual([]);
  });
});

describe("keeping the display awake", () => {
  test("is not held before work starts or when computer control is off or refused", async () => {
    const { control, state, displayEvents } = computer();
    expect(displayEvents).toEqual([]);
    state.on = false;
    await expect(control.apps("a")).rejects.toThrow("Computer control is off");
    expect(displayEvents).toEqual([]);
    state.on = true;
    state.refusal = "Read-only side chat.";
    await expect(control.apps("a")).rejects.toThrow("Read-only side chat.");
    expect(displayEvents).toEqual([]);
  });

  test("is held once from the first active conversation until the last one ends", async () => {
    const { control, displayEvents } = computer();
    await control.apps("a");
    expect(displayEvents).toEqual(["held"]);
    await control.apps("b");
    expect(displayEvents).toEqual(["held"]);
    control.workOver("a");
    expect(displayEvents).toEqual(["held"]);
    control.workOver("b");
    expect(displayEvents).toEqual(["held", "released"]);
  });

  test("is released immediately when stopped", async () => {
    const { control, displayEvents } = computer();
    await control.apps("a");
    await control.apps("b");
    control.stop();
    expect(displayEvents).toEqual(["held", "released"]);
  });

  test("lets the display sleep while waiting for the user to answer a permission card, and holds again once answered", async () => {
    const answer = Promise.withResolvers<ComputerAnswer>();
    const { control, displayEvents } = computer({ answers: () => answer.promise });
    const look = control.look("a", 1);
    await Bun.sleep(5);
    expect(displayEvents).toEqual(["held", "released"]);
    answer.resolve("conversation");
    await look;
    expect(displayEvents).toEqual(["held", "released", "held"]);
    control.workOver("a");
    expect(displayEvents).toEqual(["held", "released", "held", "released"]);
  });
});

describe("what the agent hears", () => {
  test("when the background isn't enough, how to ask for more", async () => {
    const { control, desktop, asked } = computer();
    desktop.refuses.scroll = NEEDS_FOREGROUND;
    await expect(control.act("a", 1, { action: "scroll", direction: "down" })).rejects.toThrow("foreground: true");
    expect(asked.map(({ wants }) => wants)).toEqual(["control"]);
    expect((await control.act("a", 1, { action: "scroll", direction: "down" }, { foreground: true })).text).toContain("scroll done.");
  });

  test("that macOS keeps the driver from working, on a failed action and on a look without its screenshot", async () => {
    const { control, desktop } = computer();
    desktop.grants = { accessibility: false, screen_recording: false };
    desktop.refuses.click = { isError: true, text: "AX error -25211", images: [], data: {} };
    await expect(control.act("a", 1, { action: "click", x: 1, y: 1 })).rejects.toThrow("Accessibility and Screen & System Audio Recording isn't allowed");
    desktop.grants.accessibility = true;
    expect((await control.look("a", 1)).text).toContain("Screen & System Audio Recording isn't allowed");
    expect((await control.look("a", 1, { screenshot: false })).text).not.toContain("isn't allowed");
  });

  test("that an unconfirmed action needs another look", async () => {
    const { control } = computer();
    expect((await control.act("a", 1, { action: "press", keys: "return" })).text).toBe("Notes: press_key done. Nothing confirmed it: look at the window before doing it again.");
  });

  test("the screenshot and its size, only what changed, or what it searched for", async () => {
    const { control, desktop } = computer();
    const { text, images } = await control.look("a", 1);
    expect(text.split("\n")[0]).toBe('Notes, window 1 "Shopping", screenshot 800×600');
    expect(images).toHaveLength(1);
    expect((await control.look("a", 1, { screenshot: false, changesOnly: true, query: "Count" })).images).toEqual([]);
    expect(desktop.callsOf("get_window_state")[1]).toMatchObject({ include_screenshot: false, since: "latest", query: "Count" });
  });
});

test("JPEG screenshots are asked for on macOS alone, as the others refuse an argument they don't know", async () => {
  const [mac, linux] = [computer(), computer({ platform: "linux" })];
  await Promise.all([mac.control.look("a", 1), linux.control.look("a", 1)]);
  expect(mac.desktop.callsOf("get_window_state")[0]).toHaveProperty("screenshot_format", "jpeg");
  expect(linux.desktop.callsOf("get_window_state")[0]).not.toHaveProperty("screenshot_format");
});

test.each([
  [800, 600],
  [2_560, 1_440],
  [3_840, 1_080],
  [1_000, 4_000],
  [2_000, 2_000],
])("a %d×%d window's screenshot stays within what agents see unshrunk", (width, height) => {
  const longest = longestSideFor({ width, height });
  const scale = Math.min(1, longest / Math.max(width, height));
  expect(longest).toBeLessThanOrEqual(1_568);
  expect(width * scale * height * scale).toBeLessThanOrEqual(1_150_000);
});
