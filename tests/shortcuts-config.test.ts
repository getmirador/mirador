import { afterEach, describe, expect, test } from "bun:test";
import { canvasShortcutsMessage, buildCanvasDocument } from "../shared/canvas-document.ts";
import {
  SHORTCUT_ACTION_IDS,
  hasCustomShortcuts,
  isShortcutActionId,
  normaliseFileShortcuts,
  normaliseModifierPrefix,
  normaliseShortcutBinding,
  normaliseShortcutOverrides,
  sameModifierPrefix,
  sameShortcutBinding,
  sameShortcutOverrides,
  type ShortcutOverrides,
} from "../shared/shortcuts.ts";
import {
  canvasCancelBindings,
  commandFor,
  conflictForBinding,
  conflictForNumberedModifier,
  currentShortcutOverrides,
  defaultBindingOf,
  dictates,
  effectiveBindingOf,
  effectiveNumberedModifier,
  exportableFileShortcuts,
  findsTemplate,
  formatActionFor,
  formatActionShortcut,
  formatModifierPrefix,
  formatShortcutBinding,
  isActionCustomized,
  isNumberedModifierCustomized,
  isRecordingShortcut,
  numberedModifierChoices,
  releasesDictation,
  replaceShortcutOverrides,
  resetAllShortcuts,
  resetNumberedModifier,
  resetShortcut,
  setNumberedModifier,
  setRecordingShortcut,
  setShortcutBinding,
  shortcutHelp,
  shortcutKeys,
  terminalKeepsKey,
  validateShortcutPress,
  type KeyPress,
} from "../web/shortcuts.ts";
import { exportShortcutsFileText, parseShortcutsFile, planShortcutsImport } from "../web/shortcut-transfer.ts";
import { exportedSettings } from "../host/settings-file/export-settings.ts";
import { aStore } from "./settings-move.ts";

const press = (code: string, modifiers: Partial<KeyPress> = {}, key = ""): KeyPress => ({
  key,
  code,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...modifiers,
});

afterEach(() => {
  resetAllShortcuts();
  setRecordingShortcut(false);
});

describe("shared/shortcuts", () => {
  test("defines 33 unique single-binding action IDs", () => {
    expect(SHORTCUT_ACTION_IDS.length).toBe(33);
    expect(new Set(SHORTCUT_ACTION_IDS).size).toBe(33);
    expect(isShortcutActionId("palette")).toBe(true);
    expect(isShortcutActionId("help")).toBe(true);
    expect(isShortcutActionId("numbered-conversation")).toBe(false);
    expect(isShortcutActionId("nope")).toBe(false);
    expect(isShortcutActionId(42)).toBe(false);
  });

  test("normaliseShortcutBinding validates code, strips false flags and invalid labels, and caps label length", () => {
    expect(normaliseShortcutBinding(null)).toBeNull();
    expect(normaliseShortcutBinding([])).toBeNull();
    expect(normaliseShortcutBinding({ code: "" })).toBeNull();
    expect(normaliseShortcutBinding({ code: "   " })).toBeNull();
    expect(normaliseShortcutBinding({ code: 123 })).toBeNull();

    expect(
      normaliseShortcutBinding({
        code: "KeyK",
        label: "  ",
        meta: true,
        ctrl: false,
        alt: 1,
        shift: false,
      }),
    ).toEqual({ code: "KeyK", meta: true });

    expect(normaliseShortcutBinding({ code: "BracketLeft", label: "Ő", ctrl: true })).toEqual({
      code: "BracketLeft",
      label: "Ő",
      ctrl: true,
    });

    expect(normaliseShortcutBinding({ code: "KeyA", ctrl: true, label: 99 })).toEqual({ code: "KeyA", ctrl: true });

    const longLabel = normaliseShortcutBinding({ code: "KeyA", ctrl: true, label: "ABCDEFGHIJKLMNOPQRST" });
    expect(longLabel?.label?.length).toBe(16);
    expect(longLabel?.label).toBe("ABCDEFGHIJKLMNOP");
  });

  test("normaliseShortcutBinding, normaliseShortcutOverrides, normaliseFileShortcuts, and parseShortcutsFile reject disallowed bindings", () => {
    // Bare keys, Escape, modifier-only, empty/Unidentified
    expect(normaliseShortcutBinding({ code: "KeyA" })).toBeNull();
    expect(normaliseShortcutBinding({ code: "KeyA", shift: true })).toBeNull();
    expect(normaliseShortcutBinding({ code: "Escape", ctrl: true })).toBeNull();
    expect(normaliseShortcutBinding({ code: "ShiftLeft", ctrl: true })).toBeNull();
    expect(normaliseShortcutBinding({ code: "ControlRight", alt: true })).toBeNull();
    expect(normaliseShortcutBinding({ code: "CapsLock", meta: true })).toBeNull();
    expect(normaliseShortcutBinding({ code: "Unidentified", ctrl: true })).toBeNull();
    expect(normaliseShortcutBinding({ code: "Enter" })).toBeNull();
    expect(normaliseShortcutBinding({ code: "Tab" })).toBeNull();
    expect(normaliseShortcutBinding({ code: "Enter", alt: true })).toBeNull();
    expect(normaliseShortcutBinding({ code: "F1" })).toEqual({ code: "F1" });

    // Platform-specific AltGr and reserved OS/clipboard combos
    expect(normaliseShortcutBinding({ code: "KeyQ", ctrl: true, alt: true }, "other")).toBeNull();
    expect(normaliseShortcutBinding({ code: "KeyQ", ctrl: true, alt: true }, "mac")).toEqual({ code: "KeyQ", ctrl: true, alt: true });
    expect(normaliseShortcutBinding({ code: "KeyC", ctrl: true }, "other")).toBeNull();
    expect(normaliseShortcutBinding({ code: "KeyZ", ctrl: true, shift: true }, "other")).toEqual({ code: "KeyZ", ctrl: true, shift: true });
    expect(normaliseShortcutBinding({ code: "KeyQ", meta: true }, "mac")).toBeNull();
    expect(normaliseShortcutBinding({ code: "KeyZ", meta: true, shift: true }, "mac")).toBeNull();
    expect(normaliseShortcutBinding({ code: "KeyQ", ctrl: true }, "other")).toEqual({ code: "KeyQ", ctrl: true });

    // AltGr numberedModifier rejected on other, allowed on mac
    expect(normaliseShortcutOverrides({ numberedModifier: { ctrl: true, alt: true } }, "other")).toEqual({});
    expect(normaliseShortcutOverrides({ numberedModifier: { ctrl: true, alt: true } }, "mac")).toEqual({ numberedModifier: { ctrl: true, alt: true } });

    // normaliseFileShortcuts validates mac and other separately
    expect(
      normaliseFileShortcuts({
        mac: { bindings: { palette: { code: "KeyQ", meta: true }, find: { code: "KeyA" } } },
        other: { bindings: { palette: { code: "KeyQ", ctrl: true, alt: true }, find: { code: "KeyC", ctrl: true } }, numberedModifier: { ctrl: true, alt: true } },
      }),
    ).toBeUndefined();

    // parseShortcutsFile strips disallowed bindings and rejects file if nothing valid remains
    const badFile = JSON.stringify({
      schemaVersion: 1,
      shortcuts: {
        other: {
          bindings: { palette: { code: "KeyA" }, find: { code: "KeyC", ctrl: true }, help: { code: "Escape" } },
          numberedModifier: { ctrl: true, alt: true },
        },
      },
    });
    expect(parseShortcutsFile(badFile, false)).toEqual({ ok: false, reason: "no-shortcuts" });

    // validateShortcutPress rejects empty and Unidentified codes
    expect(validateShortcutPress(press("", { ctrlKey: true }), null, false)).toEqual({ ok: false, reason: "needs-modifier" });
    expect(validateShortcutPress(press("Unidentified", { ctrlKey: true }), null, false)).toEqual({ ok: false, reason: "needs-modifier" });
  });

  test("normaliseModifierPrefix requires at least one of meta/ctrl/alt and strips false flags", () => {
    expect(normaliseModifierPrefix(null)).toBeNull();
    expect(normaliseModifierPrefix({})).toBeNull();
    expect(normaliseModifierPrefix({ shift: true })).toBeNull();
    expect(normaliseModifierPrefix({ alt: true, meta: false, ctrl: false, shift: true })).toEqual({ alt: true, shift: true });
    expect(normaliseModifierPrefix({ ctrl: true })).toEqual({ ctrl: true });
  });

  test("normaliseShortcutOverrides preserves null for unbound/disabled and drops unknown or invalid entries", () => {
    const normalised = normaliseShortcutOverrides({
      bindings: {
        palette: { code: "KeyP", meta: true, shift: true },
        find: null,
        unknown: { code: "KeyZ", meta: true },
        help: { code: "" },
      },
      numberedModifier: null,
    });
    expect(normalised).toEqual({
      bindings: {
        palette: { code: "KeyP", meta: true, shift: true },
        find: null,
      },
      numberedModifier: null,
    });
    expect(hasCustomShortcuts(normalised)).toBe(true);

    expect(normaliseShortcutOverrides({ bindings: { unknown: { code: "KeyA" } }, numberedModifier: { shift: true } })).toEqual({});
    expect(hasCustomShortcuts({})).toBe(false);
    expect(normaliseShortcutOverrides("bad")).toEqual({});
  });

  test("normaliseFileShortcuts prunes empty platforms and returns undefined when empty", () => {
    expect(normaliseFileShortcuts(null)).toBeUndefined();
    expect(normaliseFileShortcuts({})).toBeUndefined();
    expect(normaliseFileShortcuts({ mac: {}, other: { bindings: { nope: { code: "KeyA" } } } })).toBeUndefined();

    expect(
      normaliseFileShortcuts({
        mac: { bindings: { palette: { code: "KeyP", meta: true, shift: false } } },
        other: {},
      }),
    ).toEqual({
      mac: { bindings: { palette: { code: "KeyP", meta: true } } },
    });
  });

  test("equality helpers compare bindings, modifier prefixes, and overrides", () => {
    expect(sameShortcutBinding({ code: "KeyK", meta: true }, { code: "KeyK", meta: true, ctrl: false })).toBe(true);
    expect(sameShortcutBinding({ code: "KeyK", meta: true }, { code: "KeyK", ctrl: true })).toBe(false);
    expect(sameShortcutBinding({ code: "KeyK", label: "K" }, { code: "KeyK" })).toBe(false);
    expect(sameShortcutBinding(null, undefined)).toBe(true);
    expect(sameShortcutBinding(null, { code: "KeyK" })).toBe(false);

    expect(sameModifierPrefix({ alt: true }, { alt: true, shift: false })).toBe(true);
    expect(sameModifierPrefix({ alt: true }, { ctrl: true })).toBe(false);
    expect(sameModifierPrefix(null, null)).toBe(true);
    expect(sameModifierPrefix(null, { alt: true })).toBe(false);

    const a: ShortcutOverrides = { bindings: { find: null, palette: { code: "KeyP", meta: true } }, numberedModifier: { ctrl: true } };
    const b: ShortcutOverrides = { bindings: { palette: { code: "KeyP", meta: true }, find: null }, numberedModifier: { ctrl: true, shift: false } };
    expect(sameShortcutOverrides(a, b)).toBe(true);
    expect(sameShortcutOverrides(a, { ...a, numberedModifier: undefined })).toBe(false);
    expect(sameShortcutOverrides({ bindings: { find: null } }, {})).toBe(false);
  });
});

describe("validateShortcutPress and label capture", () => {
  test("rejects Escape cancel, modifier-only keys, AltGr on non-Mac, missing modifiers, and reserved combos", () => {
    expect(validateShortcutPress(press("Escape", {}, "Escape"), null, true)).toEqual({ ok: false, reason: "cancel" });
    expect(validateShortcutPress(press("ShiftLeft", { shiftKey: true }, "Shift"), null, true)).toEqual({ ok: false, reason: "modifier-only" });
    expect(validateShortcutPress(press("MetaLeft", { metaKey: true }, "Meta"), null, true)).toEqual({ ok: false, reason: "modifier-only" });
    expect(validateShortcutPress(press("CapsLock", {}, "CapsLock"), null, false)).toEqual({ ok: false, reason: "modifier-only" });
    expect(validateShortcutPress(press("AltRight", { altKey: true, ctrlKey: true }, "AltGraph"), null, false)).toEqual({ ok: false, reason: "modifier-only" });

    expect(validateShortcutPress(press("KeyQ", { ctrlKey: true, altKey: true }, "q"), null, false)).toEqual({ ok: false, reason: "altgr" });
    expect(validateShortcutPress(press("KeyQ", { ctrlKey: true, altKey: true }, "œ"), null, true).ok).toBe(true);

    expect(validateShortcutPress(press("KeyK", {}, "k"), null, true)).toEqual({ ok: false, reason: "needs-modifier" });
    expect(validateShortcutPress(press("KeyK", { shiftKey: true }, "K"), null, true)).toEqual({ ok: false, reason: "needs-modifier" });
    expect(validateShortcutPress(press("F1", {}, "F1"), null, true)).toEqual({ ok: true, binding: { code: "F1" } });
    expect(validateShortcutPress(press("F12", { shiftKey: true }, "F12"), null, false)).toEqual({ ok: true, binding: { code: "F12", shift: true } });

    expect(validateShortcutPress(press("Enter", {}, "Enter"), null, true)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutPress(press("Tab", {}, "Tab"), null, false)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutPress(press("Enter", { altKey: true }, "Enter"), null, true)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutPress(press("Enter", { altKey: true }, "Enter"), null, false)).toEqual({ ok: false, reason: "reserved" });

    for (const code of ["KeyH", "KeyQ", "KeyM", "Comma", "KeyW", "KeyC", "KeyV", "KeyX", "KeyA", "KeyZ"]) {
      expect(validateShortcutPress(press(code, { metaKey: true }), null, true)).toEqual({ ok: false, reason: "reserved" });
    }
    expect(validateShortcutPress(press("KeyZ", { metaKey: true, shiftKey: true }), null, true)).toEqual({ ok: false, reason: "reserved" });
    expect(validateShortcutPress(press("KeyQ", { ctrlKey: true }), null, false).ok).toBe(true);

    for (const code of ["KeyC", "KeyV", "KeyX", "KeyA", "KeyZ"]) {
      expect(validateShortcutPress(press(code, { ctrlKey: true }), null, false)).toEqual({ ok: false, reason: "reserved" });
    }
    expect(validateShortcutPress(press("KeyZ", { ctrlKey: true, shiftKey: true }), null, false).ok).toBe(true);
  });

  test("captures layout-aware keycap labels without polluting standard keys or Option characters", () => {
    const uk = validateShortcutPress(press("IntlBackslash", { ctrlKey: true }, "\\"), null, false);
    expect(uk).toEqual({ ok: true, binding: { code: "IntlBackslash", label: "\\", ctrl: true } });
    if (uk.ok) expect(formatShortcutBinding(uk.binding, false)).toBe("Ctrl+\\");

    const hu = validateShortcutPress(press("BracketLeft", { ctrlKey: true }, "ő"), null, false);
    expect(hu).toEqual({ ok: true, binding: { code: "BracketLeft", label: "Ő", ctrl: true } });
    if (hu.ok) expect(formatShortcutBinding(hu.binding, false)).toBe("Ctrl+Ő");

    const macOpt = validateShortcutPress(press("KeyT", { altKey: true }, "†"), null, true);
    expect(macOpt).toEqual({ ok: true, binding: { code: "KeyT", alt: true } });
    if (macOpt.ok) expect(formatShortcutBinding(macOpt.binding, true)).toBe("⌥T");

    const deMap = new Map([["KeyZ", "y"]]);
    const de = validateShortcutPress(press("KeyZ", { ctrlKey: true, shiftKey: true }, "z"), deMap, false);
    expect(de).toEqual({ ok: true, binding: { code: "KeyZ", label: "Y", ctrl: true, shift: true } });
    if (de.ok) expect(formatShortcutBinding(de.binding, false)).toBe("Ctrl+Shift+Y");

    const shiftedPunct = validateShortcutPress(press("Digit1", { ctrlKey: true, shiftKey: true }, "!"), null, false);
    expect(shiftedPunct).toEqual({ ok: true, binding: { code: "Digit1", ctrl: true, shift: true } });
    if (shiftedPunct.ok) expect(formatShortcutBinding(shiftedPunct.binding, false)).toBe("Ctrl+Shift+1");

    const usDefault = validateShortcutPress(press("KeyK", { metaKey: true }, "k"), null, true);
    expect(usDefault).toEqual({ ok: true, binding: { code: "KeyK", meta: true } });
    expect(sameShortcutBinding(usDefault.ok ? usDefault.binding : null, defaultBindingOf("palette", true))).toBe(true);
  });
});

describe("store API and runtime matching", () => {
  test("rebinds, unbinds, strips defaults, resets single/all, and reports customization", () => {
    expect(isActionCustomized("palette", undefined, true)).toBe(false);
    expect(isNumberedModifierCustomized(undefined, true)).toBe(false);
    expect(exportableFileShortcuts(true)).toBeUndefined();

    setShortcutBinding("palette", { code: "KeyP", meta: true, shift: true }, true);
    expect(isActionCustomized("palette", undefined, true)).toBe(true);
    expect(commandFor(press("KeyP", { metaKey: true, shiftKey: true }), "typing", true)).toEqual({ type: "palette" });
    expect(commandFor(press("KeyK", { metaKey: true }), "typing", true)).toBeNull();
    expect(exportableFileShortcuts(true)).toEqual({ mac: { bindings: { palette: { code: "KeyP", meta: true, shift: true } } } });

    setShortcutBinding("palette", defaultBindingOf("palette", true), true);
    expect(currentShortcutOverrides()).toEqual({});
    expect(isActionCustomized("palette", undefined, true)).toBe(false);

    setShortcutBinding("find", null, true);
    expect(effectiveBindingOf("find", undefined, true)).toBeNull();
    expect(formatActionShortcut("find", undefined, true)).toBe("");
    expect(commandFor(press("KeyF", { metaKey: true }), "not-typing", true)).toBeNull();
    resetShortcut("find");
    expect(effectiveBindingOf("find", undefined, true)).toEqual({ code: "KeyF", meta: true });

    setNumberedModifier({ ctrl: true, shift: true }, false);
    expect(isNumberedModifierCustomized(undefined, false)).toBe(true);
    expect(effectiveNumberedModifier(undefined, false)).toEqual({ ctrl: true, shift: true });
    expect(commandFor(press("Digit3", { ctrlKey: true, shiftKey: true }), "not-typing", false)).toEqual({ type: "numbered-conversation", number: 3 });
    expect(commandFor(press("Digit3", { altKey: true }), "not-typing", false)).toBeNull();

    setNumberedModifier(null, false);
    expect(effectiveNumberedModifier(undefined, false)).toBeNull();
    expect(commandFor(press("Digit3", { altKey: true }), "not-typing", false)).toBeNull();

    setNumberedModifier({ alt: true }, false);
    expect(isNumberedModifierCustomized(undefined, false)).toBe(false);
    expect(currentShortcutOverrides()).toEqual({});

    setShortcutBinding("help", { code: "F1" }, true);
    setNumberedModifier({ ctrl: true }, true);
    resetNumberedModifier();
    expect(isNumberedModifierCustomized(undefined, true)).toBe(false);
    expect(isActionCustomized("help", undefined, true)).toBe(true);
    resetAllShortcuts();
    expect(currentShortcutOverrides()).toEqual({});

    replaceShortcutOverrides({ bindings: { palette: { code: "KeyK", meta: true }, find: { code: "KeyG", meta: true } }, numberedModifier: { alt: true } }, true);
    expect(currentShortcutOverrides()).toEqual({ bindings: { find: { code: "KeyG", meta: true } } });

    expect(isRecordingShortcut()).toBe(false);
    setRecordingShortcut(true);
    expect(isRecordingShortcut()).toBe(true);
    expect(numberedModifierChoices(true).length).toBeGreaterThan(0);
    expect(numberedModifierChoices(false).every((prefix) => !(prefix.ctrl && prefix.alt))).toBe(true);
    expect(formatModifierPrefix({ ctrl: true, shift: true }, false)).toBe("Ctrl+Shift+");
    expect(formatModifierPrefix({ alt: true, meta: true }, true)).toBe("⌥⌘");
  });

  test("key-based terminal safety guards follow the key, not the command name", () => {
    const overrides: ShortcutOverrides = {
      bindings: {
        "toggle-sidebar": { code: "KeyK", meta: true },
        palette: { code: "KeyP", meta: true, shift: true },
        "next-waiting": { code: "KeyK", ctrl: true },
        "toggle-canvas": { code: "KeyR", ctrl: true },
        search: { code: "KeyB", alt: true },
      },
    };
    // On macOS, Cmd+K still yields to the terminal even when rebound to toggle-sidebar
    expect(commandFor(press("KeyK", { metaKey: true }), "terminal", true, overrides)).toBeNull();
    expect(commandFor(press("KeyK", { metaKey: true }), "not-typing", true, overrides)).toEqual({ type: "toggle-sidebar" });
    // Rebound palette works inside macOS terminal
    expect(commandFor(press("KeyP", { metaKey: true, shiftKey: true }), "terminal", true, overrides)).toEqual({ type: "palette" });
    // On Linux/Windows, Ctrl+K works in terminal, while Ctrl+R and Alt+B yield
    expect(commandFor(press("KeyK", { ctrlKey: true }), "terminal", false, overrides)).toEqual({ type: "next-waiting" });
    expect(commandFor(press("KeyR", { ctrlKey: true }), "terminal", false, overrides)).toBeNull();
    expect(commandFor(press("KeyB", { altKey: true }), "terminal", false, overrides)).toBeNull();
    expect(commandFor(press("KeyB", { altKey: true }), "terminal", true, overrides)).toBeNull();
    // On macOS, core POSIX shell control keys yield to the terminal even when rebound
    expect(terminalKeepsKey(press("KeyC", { ctrlKey: true }), true)).toBe(true);
    expect(terminalKeepsKey(press("KeyD", { ctrlKey: true }), true)).toBe(true);
    const macCtrlOverrides: ShortcutOverrides = { bindings: { palette: { code: "KeyC", ctrl: true }, find: { code: "KeyD", ctrl: true } } };
    expect(commandFor(press("KeyC", { ctrlKey: true }), "terminal", true, macCtrlOverrides)).toBeNull();
    expect(commandFor(press("KeyD", { ctrlKey: true }), "terminal", true, macCtrlOverrides)).toBeNull();
    expect(commandFor(press("KeyC", { ctrlKey: true }), "not-typing", true, macCtrlOverrides)).toEqual({ type: "palette" });
  });

  test("custom overrides take precedence over default toggle-canvas backslash fallback", () => {
    const overrides: ShortcutOverrides = {
      bindings: {
        palette: { code: "IntlBackslash", ctrl: true },
      },
    };
    expect(commandFor(press("IntlBackslash", { ctrlKey: true }, "\\"), "not-typing", false, overrides)).toEqual({ type: "palette" });
  });

  test("focus and own-message actions work while typing when rebound off arrow keys, and custom help works in text fields", () => {
    const overrides: ShortcutOverrides = {
      bindings: {
        "focus-canvas": { code: "F8" },
        "prev-own-message": { code: "F6" },
        "next-own-message": { code: "ArrowUp", meta: true, shift: true },
        help: { code: "F1" },
      },
    };
    expect(commandFor(press("F8"), "typing", true, overrides)).toEqual({ type: "focus", pane: "canvas" });
    expect(commandFor(press("F6"), "typing", true, overrides)).toEqual({ type: "own-message", step: -1 });
    expect(commandFor(press("F6"), "terminal", true, overrides)).toBeNull();
    expect(commandFor(press("ArrowUp", { metaKey: true, shiftKey: true }), "typing", true, overrides)).toBeNull();
    expect(commandFor(press("F1"), "typing", true, overrides)).toEqual({ type: "help" });
  });

  test("conflict detection catches action collisions, extra defaults, and numbered-conversation digits", () => {
    expect(conflictForBinding("new-conversation", { code: "KeyK", meta: true }, {}, true)).toBe("palette");
    expect(conflictForBinding("palette", { code: "KeyK", meta: true }, {}, true)).toBeNull();
    expect(conflictForBinding("new-conversation", { code: "NumpadAdd", meta: true }, {}, true)).toBe("bigger-font");
    expect(conflictForBinding("new-conversation", { code: "Digit4", alt: true }, {}, true)).toBe("numbered-conversation");
    expect(conflictForBinding("new-conversation", { code: "Digit4", alt: true }, { numberedModifier: null }, true)).toBeNull();
    expect(conflictForBinding("new-conversation", { code: "KeyK", meta: true }, { bindings: { palette: null } }, true)).toBeNull();

    const withDigitBinding: ShortcutOverrides = { bindings: { palette: { code: "Digit2", ctrl: true, shift: true } } };
    expect(conflictForNumberedModifier({ ctrl: true, shift: true }, withDigitBinding, false)).toBe("palette");
    expect(conflictForNumberedModifier({ ctrl: true }, {}, false)).toBeNull();
    expect(conflictForNumberedModifier(null, withDigitBinding, false)).toBeNull();
  });

  test("findsTemplate, dictates, releasesDictation, formatActionFor, and canvasCancelBindings respect overrides", () => {
    expect(findsTemplate(press("KeyJ", { metaKey: true }), true, {})).toBe(true);
    expect(findsTemplate(press("KeyJ", { metaKey: true }), true, { bindings: { templates: null } })).toBe(false);
    expect(findsTemplate(press("F9"), true, { bindings: { templates: { code: "F9" } } })).toBe(true);

    expect(dictates(press("Space", { metaKey: true, shiftKey: true }), true, {})).toBe(true);
    expect(releasesDictation({ code: "Space", key: " " }, true, {})).toBe(true);
    expect(releasesDictation({ code: "MetaLeft", key: "Meta" }, true, {})).toBe(true);
    expect(releasesDictation({ code: "ShiftLeft", key: "Shift" }, true, {})).toBe(true);
    expect(releasesDictation({ code: "AltLeft", key: "Alt" }, true, {})).toBe(false);

    const customDictate: ShortcutOverrides = { bindings: { dictate: { code: "KeyD", alt: true } } };
    expect(dictates(press("KeyD", { altKey: true }), true, customDictate)).toBe(true);
    expect(releasesDictation({ code: "KeyD", key: "∂" }, true, customDictate)).toBe(true);
    expect(releasesDictation({ code: "AltLeft", key: "Alt" }, true, customDictate)).toBe(true);
    expect(releasesDictation({ code: "Space", key: " " }, true, customDictate)).toBe(false);
    expect(releasesDictation({ code: "KeyD", key: "d" }, true, { bindings: { dictate: null } })).toBe(false);

    // Default format shortcuts accept both Meta and Ctrl on either platform (preserving FormattedBox behavior)
    expect(formatActionFor(press("KeyB", { metaKey: true }), false, {})).toBe("bold");
    expect(formatActionFor(press("KeyB", { ctrlKey: true }), true, {})).toBe("bold");
    expect(formatActionFor(press("KeyX", { metaKey: true, shiftKey: true }), true, {})).toBe("strikethrough");
    expect(formatActionFor(press("KeyI", { ctrlKey: true }), false, {})).toBe("italic");
    expect(formatActionFor(press("KeyE", { ctrlKey: true }), false, {})).toBe("code");

    // Custom format shortcut matches exact modifiers; unbound matches nothing
    const customFormat: ShortcutOverrides = { bindings: { bold: { code: "KeyB", alt: true }, italic: null } };
    expect(formatActionFor(press("KeyB", { altKey: true }), true, customFormat)).toBe("bold");
    expect(formatActionFor(press("KeyB", { metaKey: true }), true, customFormat)).toBeNull();
    expect(formatActionFor(press("KeyI", { metaKey: true }), true, customFormat)).toBeNull();

    const defaultCancel = canvasCancelBindings(true, {});
    expect(defaultCancel.find).toEqual([{ code: "KeyF", meta: true }]);
    expect(defaultCancel.zoom).toEqual([
      { code: "Equal", meta: true, allowShift: true },
      { code: "NumpadAdd", meta: true, allowShift: true },
      { code: "Minus", meta: true },
      { code: "NumpadSubtract", meta: true },
      { code: "Digit0", meta: true },
      { code: "Numpad0", meta: true },
    ]);

    const customCancel = canvasCancelBindings(false, {
      bindings: { find: { code: "KeyG", ctrl: true }, "bigger-font": { code: "F7" }, "smaller-font": null, "reset-font": null },
    });
    expect(customCancel).toEqual({
      find: [{ code: "KeyG", ctrl: true }],
      zoom: [{ code: "F7" }],
    });

    expect(canvasShortcutsMessage(customCancel)).toEqual({ source: "mirador-canvas", kind: "shortcuts", shortcuts: customCancel });
    const doc = buildCanvasDocument("<p>hi</p>", "item-1", "https://assets.local", "light", { panelFinds: true, followsTextSize: true });
    expect(doc).toContain('data.kind === "shortcuts"');
    expect(doc).toContain("/^F([1-9]|1[0-2])$/.test(event.code)");
  });

  test("shortcutKeys and shortcutHelp reflect custom and unbound actions", () => {
    const overrides: ShortcutOverrides = {
      bindings: {
        palette: { code: "KeyP", meta: true, shift: true },
        find: null,
        "prev-conversation": null,
        bold: null,
        italic: null,
        strikethrough: null,
        code: null,
        "bigger-font": { code: "F7" },
      },
      numberedModifier: null,
    };
    const keys = shortcutKeys(true, overrides);
    expect(keys.palette).toBe("⌘⇧P");
    expect(keys.find).toBe("");
    expect(keys.bold).toBe("");

    const allKeys = shortcutHelp(true, overrides).flatMap((group) => group.shortcuts.map((row) => row.keys));
    expect(allKeys).toContain("⌘⇧P");
    expect(allKeys).toContain("— / ⌥↓");
    expect(allKeys).toContain("—");
    expect(allKeys).toContain("F7 / ⌘−");
  });
});

describe("shortcut transfer and SettingsFile integration", () => {
  test("exports and round-trips shortcuts per platform", () => {
    const macOverrides: ShortcutOverrides = {
      bindings: { palette: { code: "KeyP", meta: true, shift: true }, find: null },
      numberedModifier: { ctrl: true },
    };
    const text = exportShortcutsFileText(macOverrides, true);
    expect(text.endsWith("\n")).toBe(true);
    expect(parseShortcutsFile(`\uFEFF${text}`, true)).toEqual({ ok: true, overrides: macOverrides, platform: "mac" });
    expect(parseShortcutsFile(text, false)).toEqual({ ok: false, reason: "other-platform", otherPlatform: "mac" });
  });

  test("parseShortcutsFile rejects bad JSON, non-settings files, newer versions, and files without shortcuts", () => {
    expect(parseShortcutsFile("{bad", true)).toEqual({ ok: false, reason: "not-json" });
    expect(parseShortcutsFile("[]", true)).toEqual({ ok: false, reason: "not-settings" });
    expect(parseShortcutsFile(`{"shortcuts":{}}`, true)).toEqual({ ok: false, reason: "not-settings" });
    expect(parseShortcutsFile(`{"schemaVersion":9}`, true)).toEqual({ ok: false, reason: "newer-version", version: 9, newest: 1 });
    expect(parseShortcutsFile(`{"schemaVersion":1}`, true)).toEqual({ ok: false, reason: "no-shortcuts" });
  });

  test("planShortcutsImport reports new, same, different, and otherPlatformOnly", () => {
    const incoming: ShortcutOverrides = { bindings: { palette: { code: "KeyP", meta: true, shift: true } } };
    const text = exportShortcutsFileText(incoming, true);

    expect(planShortcutsImport(text, {}, true)).toEqual({ state: "new", differs: ["palette"], incoming });
    expect(planShortcutsImport(text, incoming, true)).toEqual({ state: "same", differs: [], incoming });
    expect(planShortcutsImport(text, { bindings: { palette: { code: "KeyO", meta: true } } }, true)).toEqual({
      state: "different",
      differs: ["palette"],
      incoming,
    });
    expect(planShortcutsImport(text, { bindings: { find: { code: "KeyG", meta: true } } }, true)).toEqual({
      state: "different",
      differs: ["palette", "find"],
      incoming,
    });
    expect(planShortcutsImport(text, {}, false)).toEqual({ state: "same", differs: [], incoming: {}, otherPlatformOnly: true });
    expect(planShortcutsImport("not json", {}, true)).toBeNull();
  });

  test("exportedSettings embeds normalised shortcuts only when non-empty", () => {
    const store = aStore();
    expect(exportedSettings(store, [], { includeSecrets: false, shortcuts: { mac: {} } }).shortcuts).toBeUndefined();

    const file = exportedSettings(store, [], {
      includeSecrets: false,
      shortcuts: {
        mac: { bindings: { palette: { code: "KeyP", meta: true, shift: false } } },
        other: {},
      },
    });
    expect(file.shortcuts).toEqual({
      mac: { bindings: { palette: { code: "KeyP", meta: true } } },
    });
  });
});
