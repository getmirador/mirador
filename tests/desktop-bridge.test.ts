import { afterEach, describe, expect, test } from "bun:test";
import {
  askDesktopAppForNonce,
  canStartNativeFileDrag,
  giveDesktopAppToMachine,
  inDesktopApp,
  isRailDesktopAppMessage,
  isRailDesktopAppRequest,
  startNativeFileDrag,
  takeDesktopAppFromTheRail,
} from "../web/desktop-bridge.ts";
import { openWebAddress } from "../web/outside-links.ts";

describe("rail desktop-app messages", () => {
  test("accepts only the exact rail desktop-app message types", () => {
    expect(isRailDesktopAppMessage({ type: "mirador:rail-desktop-app" })).toBe(true);
    expect(isRailDesktopAppRequest({ type: "mirador:rail-desktop-app-request" })).toBe(true);
    for (const bad of [null, undefined, "mirador:rail-desktop-app", {}, { type: "mirador:other" }]) {
      expect(isRailDesktopAppMessage(bad)).toBe(false);
      expect(isRailDesktopAppRequest(bad)).toBe(false);
    }
  });
});

describe("rail desktop-app handshake", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalLocation = globalThis.location;
  let stopRail: (() => void) | null = null;

  afterEach(() => {
    stopRail?.();
    stopRail = null;
    if (originalWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else globalThis.window = originalWindow;
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, "document");
    else globalThis.document = originalDocument;
    if (originalLocation === undefined) Reflect.deleteProperty(globalThis, "location");
    else globalThis.location = originalLocation;
  });

  test("the desktop app's top window answers own machine frames asking whether they run inside it, and ignores other frames", () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const ownPosted: unknown[] = [];
    const someoneElsesPosted: unknown[] = [];
    const ownContentWindow = { postMessage: (data: unknown) => ownPosted.push(data) };
    const someoneElsesContentWindow = { postMessage: (data: unknown) => someoneElsesPosted.push(data) };
    const ownFrame = { contentWindow: ownContentWindow };

    const fakeWindow: Record<string, unknown> = {
      __electrobunSendToHost: () => {},
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => listeners.get(type)?.delete(fn),
    };
    fakeWindow.parent = fakeWindow;
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = {
      querySelectorAll: (selector: string) => (selector === "iframe.machine-frame:not([data-someone-elses])" ? [ownFrame] : []),
    } as unknown as Document;

    stopRail = takeDesktopAppFromTheRail();
    const emit = (event: unknown) => listeners.get("message")?.forEach((fn) => fn(event));

    emit({ source: someoneElsesContentWindow, data: { type: "mirador:rail-desktop-app-request" } });
    emit({ source: ownContentWindow, data: { type: "mirador:other" } });
    expect(ownPosted).toEqual([]);
    expect(someoneElsesPosted).toEqual([]);

    emit({ source: ownContentWindow, data: { type: "mirador:rail-desktop-app-request" } });
    expect(ownPosted).toEqual([{ type: "mirador:rail-desktop-app" }]);

    giveDesktopAppToMachine(ownFrame as unknown as HTMLIFrameElement);
    expect(ownPosted).toEqual([{ type: "mirador:rail-desktop-app" }, { type: "mirador:rail-desktop-app" }]);
  });

  test("a top window in a browser registers no listener and posts nothing to rail frames", () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const posted: unknown[] = [];
    const fakeWindow: Record<string, unknown> = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => listeners.get(type)?.delete(fn),
    };
    fakeWindow.parent = fakeWindow;
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    stopRail = takeDesktopAppFromTheRail();
    expect(listeners.size).toBe(0);
    giveDesktopAppToMachine({ contentWindow: { postMessage: (data: unknown) => posted.push(data) } } as unknown as HTMLIFrameElement);
    expect(posted).toEqual([]);
  });

  test("a rail frame without Electrobun's bridge asks its parent, ignores other messages, and then forwards web links to its parent", () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const parentPosted: unknown[] = [];
    const openedPopups: string[] = [];
    const fakeParent = { postMessage: (data: unknown) => parentPosted.push(data) };
    const fakeWindow: Record<string, unknown> = {
      parent: fakeParent,
      origin: "http://127.0.0.1:20010",
      open: (url: string) => {
        openedPopups.push(url);
        return null;
      },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => listeners.get(type)?.delete(fn),
    };
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.location = { origin: "http://127.0.0.1:20010" } as unknown as Location;

    stopRail = takeDesktopAppFromTheRail();
    expect(parentPosted).toEqual([{ type: "mirador:rail-desktop-app-request" }]);
    expect(inDesktopApp()).toBe(false);

    // Before the parent replies (e.g. in a browser), web links open in a browser tab.
    openWebAddress("https://example.invalid/in-browser");
    expect(openedPopups).toEqual(["https://example.invalid/in-browser"]);
    expect(parentPosted).toEqual([{ type: "mirador:rail-desktop-app-request" }]);

    // Messages from other frames or with another type are ignored.
    const emit = (event: unknown) => listeners.get("message")?.forEach((fn) => fn(event));
    emit({ source: {}, data: { type: "mirador:rail-desktop-app" } });
    emit({ source: fakeParent, data: { type: "mirador:other" } });
    expect(inDesktopApp()).toBe(false);

    // Once the parent replies, the frame knows it is in the desktop app and forwards links to its parent.
    emit({ source: fakeParent, data: { type: "mirador:rail-desktop-app" } });
    expect(inDesktopApp()).toBe(true);

    openWebAddress("https://example.invalid/in-desktop-rail");
    expect(openedPopups).toEqual(["https://example.invalid/in-browser"]);
    expect(parentPosted).toEqual([
      { type: "mirador:rail-desktop-app-request" },
      { type: "mirador:open-link", url: "https://example.invalid/in-desktop-rail" },
    ]);
  });

  test("the rail latch resets after cleanup so later tests start cleanly", () => {
    globalThis.window = {} as unknown as Window & typeof globalThis;
    expect(inDesktopApp()).toBe(false);
    expect(canStartNativeFileDrag()).toBe(false);
  });

  test("native file drag is available only in the desktop app's top window, never in a browser tab or remote rail frame", () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const sent: unknown[] = [];
    const fakeWindow: Record<string, unknown> = {
      __electrobunSendToHost: (message: unknown) => sent.push(message),
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => listeners.get(type)?.delete(fn),
    };
    fakeWindow.parent = fakeWindow;
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    expect(canStartNativeFileDrag()).toBe(true);
    askDesktopAppForNonce();
    listeners.get("mirador:desktop-nonce")?.forEach((fn) => fn({ detail: "drag-nonce-1" }));

    expect(startNativeFileDrag(["/tmp/a.txt", "", "/tmp/a.txt", 9, "/tmp/b.txt"])).toBe(true);
    expect(startNativeFileDrag(["", null])).toBe(false);
    expect(sent).toEqual([
      { type: "desktop-nonce-request" },
      { type: "desktop-start-file-drag", nonce: "drag-nonce-1", paths: ["/tmp/a.txt", "/tmp/b.txt"] },
    ]);

    // Inside a rail frame (even if it knows it sits inside the desktop app), native file drag stays disabled.
    const railWindow: Record<string, unknown> = {
      parent: { postMessage() {} },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => listeners.get(type)?.delete(fn),
    };
    globalThis.window = railWindow as unknown as Window & typeof globalThis;
    expect(canStartNativeFileDrag()).toBe(false);
    expect(startNativeFileDrag(["/tmp/a.txt"])).toBe(false);
  });
});
