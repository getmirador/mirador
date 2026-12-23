import { useSyncExternalStore } from "react";
import {
  MAC_RESERVED_META_CODES,
  OTHER_RESERVED_CTRL_CODES,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_MODIFIER_CODES,
  hasCustomShortcuts,
  isFunctionKeyCode,
  normaliseModifierPrefix,
  normaliseShortcutBinding,
  normaliseShortcutOverrides,
  sameModifierPrefix,
  sameShortcutBinding,
  sameShortcutOverrides,
  type CanvasCancelBinding,
  type CanvasShortcutCancelList,
  type FileShortcuts,
  type ModifierPrefix,
  type ShortcutActionId,
  type ShortcutBinding,
  type ShortcutOverrides,
} from "../shared/shortcuts.ts";
import { t } from "./i18n/index.ts";
import { terminalKeyAction } from "./terminal-keys.ts";

export type ShortcutCommand =
  | { type: "palette" }
  | { type: "help" }
  | { type: "adjacent-conversation"; step: 1 | -1 }
  | { type: "adjacent-workspace"; step: 1 | -1 }
  | { type: "numbered-conversation"; number: number }
  | { type: "new-conversation" }
  | { type: "new-workspace" }
  | { type: "toggle-sidebar" }
  | { type: "toggle-canvas" }
  | { type: "toggle-terminal" }
  | { type: "find" }
  | { type: "search" }
  | { type: "mark-unread" }
  | { type: "next-waiting" }
  | { type: "own-message"; step: 1 | -1 }
  | { type: "remind" }
  | { type: "side-chat" }
  | { type: "focus"; pane: "chat" | "canvas" | "terminals" }
  | { type: "bigger-font" }
  | { type: "smaller-font" }
  | { type: "reset-font" }
  | { type: "reload-page" }
  | { type: "restart-host" };

const COMMANDS_THAT_REPEAT_WHEN_HELD: ReadonlySet<ShortcutCommand["type"]> = new Set([
  "adjacent-conversation",
  "adjacent-workspace",
  "own-message",
  "bigger-font",
  "smaller-font",
]);

/** Whether the command runs again for each repeat of a key held down: stepping does, anything that creates, opens, toggles or restarts runs once per press. */
export const repeatsWhenHeld = (command: ShortcutCommand) => COMMANDS_THAT_REPEAT_WHEN_HELD.has(command.type);

export interface KeyPress {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Where the keyboard focus is: text-editing keys must keep working while the user types, and on macOS a terminal keeps ⌘K to clear itself. */
export type TypingState = "not-typing" | "empty-field" | "typing" | "terminal";

export const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");

/** ⌘ on macOS, Ctrl elsewhere, without the other one. */
const holdsPrimary = (press: KeyPress, mac: boolean) => (mac ? press.metaKey && !press.ctrlKey : press.ctrlKey && !press.metaKey);

const primaryBinding = (code: string, extra: Partial<ShortcutBinding> = {}) => (mac: boolean): ShortcutBinding => ({
  code,
  ...(mac ? { meta: true } : { ctrl: true }),
  ...extra,
});

const fixedBinding = (binding: ShortcutBinding) => (): ShortcutBinding => binding;

export type ShortcutRegistryGroup = "gettingAround" | "conversation" | "messageBox" | "window";

export const SHORTCUT_GROUPS: readonly ShortcutRegistryGroup[] = ["gettingAround", "conversation", "messageBox", "window"];

export function actionsInShortcutGroup(group: ShortcutRegistryGroup): ShortcutActionId[] {
  return SHORTCUT_ACTION_IDS.filter((action) => SHORTCUT_REGISTRY[action].group === group);
}

interface ShortcutRegistryEntry {
  group: ShortcutRegistryGroup;
  defaultBinding: (mac: boolean) => ShortcutBinding;
  command?: ShortcutCommand;
  defaultMatches?: (press: KeyPress, mac: boolean) => boolean;
  defaultDisplay?: (mac: boolean) => string;
}

const DEFAULT_NUMBERED_MODIFIER: ModifierPrefix = { alt: true };

const SHORTCUT_REGISTRY: Record<ShortcutActionId, ShortcutRegistryEntry> = {
  // Getting around (12)
  palette: { group: "gettingAround", defaultBinding: primaryBinding("KeyK"), command: { type: "palette" } },
  "next-waiting": { group: "gettingAround", defaultBinding: primaryBinding("KeyY", { shift: true }), command: { type: "next-waiting" } },
  "prev-conversation": { group: "gettingAround", defaultBinding: fixedBinding({ code: "ArrowUp", alt: true }), command: { type: "adjacent-conversation", step: -1 } },
  "next-conversation": { group: "gettingAround", defaultBinding: fixedBinding({ code: "ArrowDown", alt: true }), command: { type: "adjacent-conversation", step: 1 } },
  "prev-workspace": { group: "gettingAround", defaultBinding: fixedBinding({ code: "ArrowUp", alt: true, shift: true }), command: { type: "adjacent-workspace", step: -1 } },
  "next-workspace": { group: "gettingAround", defaultBinding: fixedBinding({ code: "ArrowDown", alt: true, shift: true }), command: { type: "adjacent-workspace", step: 1 } },
  "new-conversation": { group: "gettingAround", defaultBinding: fixedBinding({ code: "KeyT", alt: true }), command: { type: "new-conversation" } },
  "new-workspace": { group: "gettingAround", defaultBinding: fixedBinding({ code: "KeyT", alt: true, shift: true }), command: { type: "new-workspace" } },
  search: { group: "gettingAround", defaultBinding: primaryBinding("KeyF", { shift: true }), command: { type: "search" } },
  "focus-chat": { group: "gettingAround", defaultBinding: primaryBinding("ArrowLeft", { shift: true }), command: { type: "focus", pane: "chat" } },
  "focus-canvas": { group: "gettingAround", defaultBinding: primaryBinding("ArrowRight", { shift: true }), command: { type: "focus", pane: "canvas" } },
  "focus-terminals": { group: "gettingAround", defaultBinding: primaryBinding("ArrowDown", { shift: true }), command: { type: "focus", pane: "terminals" } },

  // In a conversation (6)
  "prev-own-message": { group: "conversation", defaultBinding: primaryBinding("ArrowUp"), command: { type: "own-message", step: -1 } },
  "next-own-message": { group: "conversation", defaultBinding: primaryBinding("ArrowDown"), command: { type: "own-message", step: 1 } },
  find: { group: "conversation", defaultBinding: primaryBinding("KeyF"), command: { type: "find" } },
  "side-chat": { group: "conversation", defaultBinding: fixedBinding({ code: "KeyB", alt: true }), command: { type: "side-chat" } },
  "mark-unread": { group: "conversation", defaultBinding: primaryBinding("KeyU", { shift: true }), command: { type: "mark-unread" } },
  remind: { group: "conversation", defaultBinding: primaryBinding("KeyL", { shift: true }), command: { type: "remind" } },

  // In the message box (6)
  templates: { group: "messageBox", defaultBinding: primaryBinding("KeyJ") },
  dictate: { group: "messageBox", defaultBinding: primaryBinding("Space", { shift: true }) },
  bold: { group: "messageBox", defaultBinding: primaryBinding("KeyB") },
  italic: { group: "messageBox", defaultBinding: primaryBinding("KeyI") },
  strikethrough: { group: "messageBox", defaultBinding: primaryBinding("KeyX", { shift: true }) },
  code: { group: "messageBox", defaultBinding: primaryBinding("KeyE") },

  // Window (9)
  "toggle-sidebar": { group: "window", defaultBinding: primaryBinding("KeyS", { shift: true }), command: { type: "toggle-sidebar" } },
  "toggle-canvas": {
    group: "window",
    defaultBinding: primaryBinding("Backslash"),
    command: { type: "toggle-canvas" },
    defaultMatches: (press, mac) => holdsPrimary(press, mac) && !press.altKey && !press.shiftKey && (press.code === "Backslash" || press.key === "\\"),
  },
  "toggle-terminal": { group: "window", defaultBinding: fixedBinding({ code: "Backquote", ctrl: true }), command: { type: "toggle-terminal" } },
  "bigger-font": {
    group: "window",
    defaultBinding: primaryBinding("Equal"),
    command: { type: "bigger-font" },
    defaultMatches: (press, mac) => holdsPrimary(press, mac) && !press.altKey && (press.code === "Equal" || press.code === "NumpadAdd"),
    defaultDisplay: (mac) => `${keyLabels(mac).primary}+`,
  },
  "smaller-font": {
    group: "window",
    defaultBinding: primaryBinding("Minus"),
    command: { type: "smaller-font" },
    defaultMatches: (press, mac) => holdsPrimary(press, mac) && !press.altKey && !press.shiftKey && (press.code === "Minus" || press.code === "NumpadSubtract"),
    defaultDisplay: (mac) => `${keyLabels(mac).primary}−`,
  },
  "reset-font": {
    group: "window",
    defaultBinding: primaryBinding("Digit0"),
    command: { type: "reset-font" },
    defaultMatches: (press, mac) => holdsPrimary(press, mac) && !press.altKey && !press.shiftKey && (press.code === "Digit0" || press.code === "Numpad0"),
  },
  "reload-page": { group: "window", defaultBinding: primaryBinding("KeyR"), command: { type: "reload-page" } },
  "restart-host": { group: "window", defaultBinding: primaryBinding("KeyR", { shift: true }), command: { type: "restart-host" } },
  help: {
    group: "window",
    defaultBinding: fixedBinding({ code: "Slash", shift: true }),
    command: { type: "help" },
    defaultMatches: (press) => press.key === "?" && !press.metaKey && !press.ctrlKey && !press.altKey,
    defaultDisplay: () => "?",
  },
};

/**
 * Matching order for `commandFor`: `toggle-terminal` precedes `toggle-canvas` so Italian/Portuguese
 * `Ctrl+Backquote` (which types `\`) toggles the terminal rather than the canvas (#160).
 */
const COMMAND_MATCH_ORDER: ShortcutActionId[] = [
  "palette",
  "reload-page",
  "restart-host",
  "toggle-sidebar",
  "toggle-terminal",
  "toggle-canvas",
  "find",
  "search",
  "mark-unread",
  "next-waiting",
  "remind",
  "focus-chat",
  "focus-canvas",
  "focus-terminals",
  "prev-own-message",
  "next-own-message",
  "prev-conversation",
  "next-conversation",
  "prev-workspace",
  "next-workspace",
  "new-conversation",
  "new-workspace",
  "side-chat",
  "help",
  "bigger-font",
  "smaller-font",
  "reset-font",
];

const FOCUS_ACTIONS: ReadonlySet<ShortcutActionId> = new Set(["focus-chat", "focus-canvas", "focus-terminals"]);
const OWN_MESSAGE_ACTIONS: ReadonlySet<ShortcutActionId> = new Set(["prev-own-message", "next-own-message"]);
const FORMAT_ACTIONS = ["bold", "italic", "strikethrough", "code"] as const;
export type FormatShortcutAction = (typeof FORMAT_ACTIONS)[number];

const STORAGE_KEY = "mirador-shortcuts";

let recordingShortcut = false;
let cachedOverrides: ShortcutOverrides | null = null;
const listeners = new Set<() => void>();

type PlatformCache<T> = Record<"mac" | "other", { overrides: ShortcutOverrides; value: T } | null>;
const keysCache: PlatformCache<ReturnType<typeof shortcutKeys>> = { mac: null, other: null };
const helpCache: PlatformCache<ShortcutGroup[]> = { mac: null, other: null };
const cancelCache: PlatformCache<CanvasShortcutCancelList> = { mac: null, other: null };

function readStoredOverrides(): ShortcutOverrides {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return normaliseShortcutOverrides(JSON.parse(raw), isMac ? "mac" : "other");
  } catch {
    return {};
  }
}

function writeStoredOverrides(overrides: ShortcutOverrides) {
  try {
    if (typeof localStorage === "undefined") return;
    if (hasCustomShortcuts(overrides)) localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Opaque or sandboxed frames refuse localStorage access.
  }
}

function clearDerivedCaches() {
  keysCache.mac = null;
  keysCache.other = null;
  helpCache.mac = null;
  helpCache.other = null;
  cancelCache.mac = null;
  cancelCache.other = null;
}

function notifyListeners() {
  for (const listener of listeners) listener();
}

function setCachedOverrides(next: ShortcutOverrides, persist: boolean) {
  const current = currentShortcutOverrides();
  if (sameShortcutOverrides(current, next)) return;
  cachedOverrides = next;
  clearDerivedCaches();
  if (persist) writeStoredOverrides(next);
  notifyListeners();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    setCachedOverrides(readStoredOverrides(), false);
  });
}

export function setRecordingShortcut(active: boolean) {
  recordingShortcut = active;
}

export function isRecordingShortcut() {
  return recordingShortcut;
}

export function currentShortcutOverrides(): ShortcutOverrides {
  if (cachedOverrides === null) cachedOverrides = readStoredOverrides();
  return cachedOverrides;
}

function stripDefaults(overrides: ShortcutOverrides, mac: boolean): ShortcutOverrides {
  const result: ShortcutOverrides = {};
  if (overrides.bindings) {
    const bindings: Partial<Record<ShortcutActionId, ShortcutBinding | null>> = {};
    for (const [key, entry] of Object.entries(overrides.bindings)) {
      const action = key as ShortcutActionId;
      if (entry === null) {
        bindings[action] = null;
      } else if (entry && !sameShortcutBinding(entry, defaultBindingOf(action, mac))) {
        bindings[action] = entry;
      }
    }
    if (Object.keys(bindings).length > 0) result.bindings = bindings;
  }
  if (overrides.numberedModifier === null) {
    result.numberedModifier = null;
  } else if (overrides.numberedModifier && !sameModifierPrefix(overrides.numberedModifier, DEFAULT_NUMBERED_MODIFIER)) {
    result.numberedModifier = overrides.numberedModifier;
  }
  return result;
}

export function setShortcutBinding(action: ShortcutActionId, binding: ShortcutBinding | null, mac = isMac): void {
  const current = currentShortcutOverrides();
  const nextBindings: Partial<Record<ShortcutActionId, ShortcutBinding | null>> = { ...current.bindings };
  if (binding === null) {
    nextBindings[action] = null;
  } else {
    const normalised = normaliseShortcutBinding(binding, mac ? "mac" : "other");
    if (!normalised) return;
    if (sameShortcutBinding(normalised, defaultBindingOf(action, mac))) delete nextBindings[action];
    else nextBindings[action] = normalised;
  }
  const next: ShortcutOverrides = {
    ...(Object.keys(nextBindings).length > 0 && { bindings: nextBindings }),
    ...(current.numberedModifier !== undefined && { numberedModifier: current.numberedModifier }),
  };
  setCachedOverrides(next, true);
}

export function setNumberedModifier(prefix: ModifierPrefix | null, mac = isMac): void {
  const current = currentShortcutOverrides();
  let nextModifier: ModifierPrefix | null | undefined;
  if (prefix === null) {
    nextModifier = null;
  } else {
    const normalised = normaliseModifierPrefix(prefix, mac ? "mac" : "other");
    if (!normalised) return;
    nextModifier = sameModifierPrefix(normalised, DEFAULT_NUMBERED_MODIFIER) ? undefined : normalised;
  }
  const next: ShortcutOverrides = {
    ...(current.bindings && Object.keys(current.bindings).length > 0 && { bindings: current.bindings }),
    ...(nextModifier !== undefined && { numberedModifier: nextModifier }),
  };
  setCachedOverrides(next, true);
}

export function resetShortcut(action: ShortcutActionId): void {
  const current = currentShortcutOverrides();
  if (!current.bindings || !Object.hasOwn(current.bindings, action)) return;
  const nextBindings = { ...current.bindings };
  delete nextBindings[action];
  const next: ShortcutOverrides = {
    ...(Object.keys(nextBindings).length > 0 && { bindings: nextBindings }),
    ...(current.numberedModifier !== undefined && { numberedModifier: current.numberedModifier }),
  };
  setCachedOverrides(next, true);
}

export function resetNumberedModifier(): void {
  const current = currentShortcutOverrides();
  if (current.numberedModifier === undefined) return;
  const next: ShortcutOverrides = current.bindings && Object.keys(current.bindings).length > 0 ? { bindings: current.bindings } : {};
  setCachedOverrides(next, true);
}

export function resetAllShortcuts(): void {
  setCachedOverrides({}, true);
}

export function replaceShortcutOverrides(overrides: ShortcutOverrides, mac = isMac): void {
  setCachedOverrides(stripDefaults(normaliseShortcutOverrides(overrides, mac ? "mac" : "other"), mac), true);
}

export function exportableFileShortcuts(mac = isMac): FileShortcuts | undefined {
  const overrides = currentShortcutOverrides();
  if (!hasCustomShortcuts(overrides)) return undefined;
  return mac ? { mac: overrides } : { other: overrides };
}

export function useShortcutOverrides(): ShortcutOverrides {
  return useSyncExternalStore(subscribe, currentShortcutOverrides, currentShortcutOverrides);
}

export function useShortcutKeys(): ReturnType<typeof shortcutKeys> {
  const platform = isMac ? "mac" : "other";
  const snapshot = () => {
    const overrides = currentShortcutOverrides();
    const cached = keysCache[platform];
    if (cached && cached.overrides === overrides) return cached.value;
    const value = shortcutKeys(isMac, overrides);
    keysCache[platform] = { overrides, value };
    return value;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useShortcutHelp(): ShortcutGroup[] {
  const platform = isMac ? "mac" : "other";
  const snapshot = () => {
    const overrides = currentShortcutOverrides();
    const cached = helpCache[platform];
    if (cached && cached.overrides === overrides) return cached.value;
    const value = shortcutHelp(isMac, overrides);
    helpCache[platform] = { overrides, value };
    return value;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useCanvasShortcutCancelList(): CanvasShortcutCancelList {
  const platform = isMac ? "mac" : "other";
  const snapshot = () => {
    const overrides = currentShortcutOverrides();
    const cached = cancelCache[platform];
    if (cached && cached.overrides === overrides) return cached.value;
    const value = canvasCancelBindings(isMac, overrides);
    cancelCache[platform] = { overrides, value };
    return value;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function defaultBindingOf(action: ShortcutActionId, mac = isMac): ShortcutBinding {
  return SHORTCUT_REGISTRY[action].defaultBinding(mac);
}

const hasBindingOverride = (action: ShortcutActionId, overrides: ShortcutOverrides) => Boolean(overrides.bindings && Object.hasOwn(overrides.bindings, action));

export function effectiveBindingOf(action: ShortcutActionId, overrides: ShortcutOverrides = currentShortcutOverrides(), mac = isMac): ShortcutBinding | null {
  if (hasBindingOverride(action, overrides)) return overrides.bindings![action] ?? null;
  return defaultBindingOf(action, mac);
}

export function effectiveNumberedModifier(overrides: ShortcutOverrides = currentShortcutOverrides(), _mac = isMac): ModifierPrefix | null {
  if (overrides.numberedModifier === null) return null;
  return overrides.numberedModifier ?? DEFAULT_NUMBERED_MODIFIER;
}

export function isActionCustomized(action: ShortcutActionId, overrides: ShortcutOverrides = currentShortcutOverrides(), mac = isMac): boolean {
  if (!hasBindingOverride(action, overrides)) return false;
  const entry = overrides.bindings![action];
  return entry === null || !sameShortcutBinding(entry, defaultBindingOf(action, mac));
}

export function isNumberedModifierCustomized(overrides: ShortcutOverrides = currentShortcutOverrides(), _mac = isMac): boolean {
  if (overrides.numberedModifier === undefined) return false;
  return overrides.numberedModifier === null || !sameModifierPrefix(overrides.numberedModifier, DEFAULT_NUMBERED_MODIFIER);
}

export function numberedModifierChoices(mac = isMac): ModifierPrefix[] {
  if (mac) {
    return [
      { alt: true },
      { alt: true, shift: true },
      { ctrl: true },
      { ctrl: true, shift: true },
      { meta: true, alt: true },
      { meta: true, shift: true },
    ];
  }
  return [
    { alt: true },
    { alt: true, shift: true },
    { ctrl: true, shift: true },
    { meta: true },
    { meta: true, shift: true },
  ];
}

export type ShortcutValidationFailure = "modifier-only" | "cancel" | "needs-modifier" | "altgr" | "reserved";

const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock", "ScrollLock"]);

const NO_LABEL_CODES: ReadonlySet<string> = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Space",
  "Backspace",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Enter",
  "Tab",
  "Escape",
]);

const US_CODE_LABELS: Readonly<Record<string, string>> = {
  Backquote: "`",
  Backslash: "\\",
  Slash: "/",
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Equal: "=",
  Minus: "-",
};

function defaultCodeLabel(code: string): string {
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  return US_CODE_LABELS[code] ?? "";
}

function captureKeyLabel(press: KeyPress, layoutMap?: ReadonlyMap<string, string> | null): string | undefined {
  if (NO_LABEL_CODES.has(press.code) || isFunctionKeyCode(press.code) || press.code.startsWith("Numpad")) return undefined;
  let candidate: string | undefined;
  const mapped = layoutMap?.get(press.code);
  if (typeof mapped === "string" && mapped.length === 1 && mapped !== " ") {
    candidate = mapped.toUpperCase();
  } else if (!press.altKey && press.key.length === 1 && press.key !== " " && (!press.shiftKey || /\p{L}/u.test(press.key))) {
    candidate = press.key.toUpperCase();
  }
  if (!candidate || candidate === defaultCodeLabel(press.code)) return undefined;
  return candidate.slice(0, 16);
}

function isReservedShortcut(press: KeyPress, mac: boolean): boolean {
  const { code, metaKey: meta, ctrlKey: ctrl, altKey: alt, shiftKey: shift } = press;
  if (!meta && !ctrl && !alt && (code === "Enter" || code === "Tab")) return true;
  if (alt && !meta && !ctrl && !shift && code === "Enter") return true;
  if (mac) {
    if (meta && !ctrl && !alt && !shift && MAC_RESERVED_META_CODES.has(code)) return true;
    if (meta && !ctrl && !alt && shift && code === "KeyZ") return true;
  } else {
    if (ctrl && !meta && !alt && !shift && OTHER_RESERVED_CTRL_CODES.has(code)) return true;
  }
  return false;
}

export function validateShortcutPress(
  press: KeyPress,
  layoutMap?: ReadonlyMap<string, string> | null,
  mac = isMac,
): { ok: true; binding: ShortcutBinding } | { ok: false; reason: ShortcutValidationFailure } {
  if (press.code === "Escape" || press.key === "Escape") return { ok: false, reason: "cancel" };
  if (SHORTCUT_MODIFIER_CODES.has(press.code) || MODIFIER_KEYS.has(press.key)) return { ok: false, reason: "modifier-only" };
  if (!press.code || press.code === "Unidentified") return { ok: false, reason: "needs-modifier" };
  if (!mac && press.ctrlKey && press.altKey) return { ok: false, reason: "altgr" };
  if (isReservedShortcut(press, mac)) return { ok: false, reason: "reserved" };
  if (!isFunctionKeyCode(press.code) && !press.metaKey && !press.ctrlKey && !press.altKey) return { ok: false, reason: "needs-modifier" };

  const label = captureKeyLabel(press, layoutMap);
  const binding: ShortcutBinding = {
    code: press.code,
    ...(label && { label }),
    ...(press.metaKey && { meta: true }),
    ...(press.ctrlKey && { ctrl: true }),
    ...(press.altKey && { alt: true }),
    ...(press.shiftKey && { shift: true }),
  };
  return { ok: true, binding };
}

const KEY_CODE_DISPLAY: Readonly<Record<string, string>> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Space: "Space",
  Enter: "Enter",
  Tab: "Tab",
  Escape: "Esc",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  IntlBackslash: "\\",
  NumpadAdd: "Numpad +",
  NumpadSubtract: "Numpad −",
  NumpadMultiply: "Numpad *",
  NumpadDivide: "Numpad /",
  NumpadDecimal: "Numpad .",
  NumpadEnter: "Numpad Enter",
  ...US_CODE_LABELS,
};

function formatCode(code: string): string {
  if (KEY_CODE_DISPLAY[code]) return KEY_CODE_DISPLAY[code];
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (/^Numpad([0-9])$/.test(code)) return `Numpad ${code.slice(6)}`;
  return code;
}

export function formatModifierPrefix(prefix: ModifierPrefix, mac = isMac): string {
  if (mac) {
    return `${prefix.ctrl ? "⌃" : ""}${prefix.alt ? "⌥" : ""}${prefix.meta ? "⌘" : ""}${prefix.shift ? "⇧" : ""}`;
  }
  return `${prefix.ctrl ? "Ctrl+" : ""}${prefix.alt ? "Alt+" : ""}${prefix.shift ? "Shift+" : ""}${prefix.meta ? "Meta+" : ""}`;
}

export function formatShortcutBinding(binding: ShortcutBinding, mac = isMac): string {
  return `${formatModifierPrefix(binding, mac)}${binding.label || formatCode(binding.code)}`;
}

export function formatActionShortcut(action: ShortcutActionId, overrides: ShortcutOverrides = currentShortcutOverrides(), mac = isMac): string {
  if (!hasBindingOverride(action, overrides)) {
    const entry = SHORTCUT_REGISTRY[action];
    if (entry.defaultDisplay) return entry.defaultDisplay(mac);
    return formatShortcutBinding(entry.defaultBinding(mac), mac);
  }
  const binding = overrides.bindings![action];
  return binding ? formatShortcutBinding(binding, mac) : "";
}

const sameModifiers = (a: ModifierPrefix, b: ModifierPrefix) =>
  Boolean(a.meta) === Boolean(b.meta) && Boolean(a.ctrl) === Boolean(b.ctrl) && Boolean(a.alt) === Boolean(b.alt) && Boolean(a.shift) === Boolean(b.shift);

const sameKeyCombo = (a: ShortcutBinding, b: ShortcutBinding) => a.code === b.code && sameModifiers(a, b);

const extraDefaultBindings = (action: ShortcutActionId, mac: boolean): ShortcutBinding[] => {
  const mod = mac ? { meta: true } : { ctrl: true };
  if (action === "bigger-font") return [{ code: "Equal", ...mod, shift: true }, { code: "NumpadAdd", ...mod }, { code: "NumpadAdd", ...mod, shift: true }];
  if (action === "smaller-font") return [{ code: "NumpadSubtract", ...mod }];
  if (action === "reset-font") return [{ code: "Numpad0", ...mod }];
  return [];
};

export function conflictForBinding(
  action: ShortcutActionId,
  binding: ShortcutBinding,
  overrides: ShortcutOverrides = currentShortcutOverrides(),
  mac = isMac,
): ShortcutActionId | "numbered-conversation" | null {
  for (const other of SHORTCUT_ACTION_IDS) {
    if (other === action) continue;
    const effective = effectiveBindingOf(other, overrides, mac);
    if (!effective) continue;
    if (sameKeyCombo(binding, effective)) return other;
    if (!hasBindingOverride(other, overrides) && extraDefaultBindings(other, mac).some((extra) => sameKeyCombo(binding, extra))) return other;
  }
  const numbered = effectiveNumberedModifier(overrides, mac);
  if (numbered && /^Digit[1-9]$/.test(binding.code) && sameModifiers(binding, numbered)) return "numbered-conversation";
  return null;
}

export function conflictForNumberedModifier(
  prefix: ModifierPrefix | null,
  overrides: ShortcutOverrides = currentShortcutOverrides(),
  mac = isMac,
): ShortcutActionId | null {
  if (!prefix) return null;
  for (const action of SHORTCUT_ACTION_IDS) {
    const effective = effectiveBindingOf(action, overrides, mac);
    if (effective && /^Digit[1-9]$/.test(effective.code) && sameModifiers(effective, prefix)) return action;
  }
  return null;
}

const matchesExactBinding = (press: KeyPress, binding: ShortcutBinding) =>
  press.code === binding.code &&
  press.metaKey === Boolean(binding.meta) &&
  press.ctrlKey === Boolean(binding.ctrl) &&
  press.altKey === Boolean(binding.alt) &&
  press.shiftKey === Boolean(binding.shift);

const matchesExactModifiers = (press: KeyPress, prefix: ModifierPrefix) =>
  press.metaKey === Boolean(prefix.meta) &&
  press.ctrlKey === Boolean(prefix.ctrl) &&
  press.altKey === Boolean(prefix.alt) &&
  press.shiftKey === Boolean(prefix.shift);

function matchesAction(action: ShortcutActionId, press: KeyPress, mac: boolean, overrides: ShortcutOverrides): boolean {
  if (hasBindingOverride(action, overrides)) {
    const binding = overrides.bindings![action];
    return binding ? matchesExactBinding(press, binding) : false;
  }
  const entry = SHORTCUT_REGISTRY[action];
  if (entry.defaultMatches) return entry.defaultMatches(press, mac);
  return matchesExactBinding(press, entry.defaultBinding(mac));
}

const MAC_TERMINAL_CTRL_CODES: ReadonlySet<string> = new Set(["KeyC", "KeyD", "KeyZ", "KeyR", "KeyL", "KeyU", "KeyW", "KeyA", "KeyE", "KeyK"]);

export function terminalKeepsKey(press: KeyPress, mac = isMac): boolean {
  if (terminalKeyAction(press, mac) !== null) return true;
  if (press.altKey && !press.metaKey && !press.ctrlKey && !press.shiftKey && press.code === "KeyB") return true;
  if (mac && press.ctrlKey && !press.metaKey && !press.altKey && !press.shiftKey && MAC_TERMINAL_CTRL_CODES.has(press.code)) return true;
  if (
    !mac &&
    press.ctrlKey &&
    !press.metaKey &&
    !press.altKey &&
    (press.code === "KeyR" || (press.code === "KeyF" && !press.shiftKey) || (press.shiftKey && (press.code === "KeyU" || press.code === "KeyL")))
  ) {
    return true;
  }
  return false;
}

function matchCommandAction(action: ShortcutActionId, press: KeyPress, typing: TypingState, mac: boolean, overrides: ShortcutOverrides): ShortcutCommand | null {
  if (!matchesAction(action, press, mac, overrides)) return null;
  const active = effectiveBindingOf(action, overrides, mac);
  if (action === "find" && typing === "terminal") return null;
  if (OWN_MESSAGE_ACTIONS.has(action) && (typing === "terminal" || (typing === "typing" && active?.code.startsWith("Arrow")))) return null;
  if (FOCUS_ACTIONS.has(action) && typing === "typing" && active?.code.startsWith("Arrow")) return null;
  if (action === "help" && !hasBindingOverride(action, overrides) && typing !== "not-typing") return null;
  return SHORTCUT_REGISTRY[action].command!;
}

/**
 * Bindings chosen so that neither Chrome nor cmux (when the app runs in a cmux browser pane)
 * takes them first. Option+letter bindings avoid macOS dead keys (Option+E/I/N/U/`).
 */
export function commandFor(
  press: KeyPress,
  typing: TypingState,
  mac = isMac,
  overrides: ShortcutOverrides = currentShortcutOverrides(),
): ShortcutCommand | null {
  if (typing === "terminal" && terminalKeepsKey(press, mac)) return null;

  for (const action of COMMAND_MATCH_ORDER) {
    if (!hasBindingOverride(action, overrides)) continue;
    const command = matchCommandAction(action, press, typing, mac, overrides);
    if (command) return command;
  }
  for (const action of COMMAND_MATCH_ORDER) {
    if (hasBindingOverride(action, overrides)) continue;
    const command = matchCommandAction(action, press, typing, mac, overrides);
    if (command) return command;
  }

  const numbered = effectiveNumberedModifier(overrides, mac);
  if (numbered && matchesExactModifiers(press, numbered)) {
    const digit = press.code.match(/^Digit([1-9])$/)?.[1];
    if (digit) return { type: "numbered-conversation", number: Number(digit) };
  }

  return null;
}

/**
 * Where ⌘F finds text: on the canvas when the keys came from a canvas frame, or the canvas panel showing a page or a
 * question has focus; in the conversation everywhere else. A key from a frame while the canvas shows neither finds
 * nothing: the panel has nothing to find in.
 */
export const findsInCanvasPage = (fromCanvas: boolean, canvasPageFocused: boolean) => fromCanvas || canvasPageFocused;

/** What ⌘+, ⌘− and ⌘0 size: a focused terminal its font, the focused canvas its text, and everywhere else the app's text. */
export const textSizeTarget = (typing: TypingState, canvasTextFocused: boolean): "terminal" | "canvas" | "app" =>
  typing === "terminal" ? "terminal" : canvasTextFocused ? "canvas" : "app";

/** In the message box: find a prompt template to put in at the caret. */
export const findsTemplate = (press: KeyPress, mac = isMac, overrides: ShortcutOverrides = currentShortcutOverrides()) =>
  matchesAction("templates", press, mac, overrides);

/** Anywhere in the window, the canvas included: dictate into the message box. */
export const dictates = (press: KeyPress, mac = isMac, overrides: ShortcutOverrides = currentShortcutOverrides()) =>
  matchesAction("dictate", press, mac, overrides);

/** Whether releasing this key ends a held-down dictation shortcut. */
export function releasesDictation(press: Pick<KeyPress, "code" | "key">, mac = isMac, overrides: ShortcutOverrides = currentShortcutOverrides()): boolean {
  const binding = effectiveBindingOf("dictate", overrides, mac);
  if (!binding) return false;
  if (press.code === binding.code) return true;
  if (binding.meta && press.key === "Meta") return true;
  if (binding.ctrl && press.key === "Control") return true;
  if (binding.alt && press.key === "Alt") return true;
  if (binding.shift && press.key === "Shift") return true;
  return false;
}

/** Which inline formatting shortcut this key press matches in the formatted message box. */
export function formatActionFor(press: KeyPress, mac = isMac, overrides: ShortcutOverrides = currentShortcutOverrides()): FormatShortcutAction | null {
  for (const action of FORMAT_ACTIONS) {
    if (hasBindingOverride(action, overrides)) {
      const binding = overrides.bindings![action];
      if (binding && matchesExactBinding(press, binding)) return action;
    } else {
      const def = defaultBindingOf(action, mac);
      if (press.metaKey !== press.ctrlKey && !press.altKey && press.code === def.code && press.shiftKey === Boolean(def.shift)) return action;
    }
  }
  return null;
}

function toCancelBinding(binding: ShortcutBinding): CanvasCancelBinding {
  return {
    code: binding.code,
    ...(binding.meta && { meta: true }),
    ...(binding.ctrl && { ctrl: true }),
    ...(binding.alt && { alt: true }),
    ...(binding.shift && { shift: true }),
  };
}

/** The key combinations that a canvas frame should preventDefault so the panel's find and zoom win over the browser's. */
export function canvasCancelBindings(mac = isMac, overrides: ShortcutOverrides = currentShortcutOverrides()): CanvasShortcutCancelList {
  const mod = mac ? { meta: true } : { ctrl: true };
  const find: CanvasCancelBinding[] = hasBindingOverride("find", overrides)
    ? overrides.bindings!.find
      ? [toCancelBinding(overrides.bindings!.find)]
      : []
    : [{ code: "KeyF", ...mod }];

  const zoom: CanvasCancelBinding[] = [];
  const pushZoom = (action: "bigger-font" | "smaller-font" | "reset-font", defaults: CanvasCancelBinding[]) => {
    if (hasBindingOverride(action, overrides)) {
      const binding = overrides.bindings![action];
      if (binding) zoom.push(toCancelBinding(binding));
    } else {
      zoom.push(...defaults);
    }
  };
  pushZoom("bigger-font", [
    { code: "Equal", ...mod, allowShift: true },
    { code: "NumpadAdd", ...mod, allowShift: true },
  ]);
  pushZoom("smaller-font", [
    { code: "Minus", ...mod },
    { code: "NumpadSubtract", ...mod },
  ]);
  pushZoom("reset-font", [
    { code: "Digit0", ...mod },
    { code: "Numpad0", ...mod },
  ]);

  return { find, zoom };
}

export function typingStateOf(element: Element | null): TypingState {
  if (element?.closest(".xterm")) return "terminal";
  if (element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && element.type !== "checkbox")) {
    return element.value === "" ? "empty-field" : "typing";
  }
  if (element instanceof HTMLElement && element.isContentEditable) return "typing";
  return "not-typing";
}

export const keyLabels = (mac = isMac) => ({
  primary: mac ? "⌘" : "Ctrl+",
  option: mac ? "⌥" : "Alt+",
  shift: mac ? "⇧" : "Shift+",
});

/** The keys of commands that a button does too; the button's hint shows them. */
export function shortcutKeys(mac = isMac, overrides: ShortcutOverrides = currentShortcutOverrides()) {
  const { option } = keyLabels(mac);
  const key = (action: ShortcutActionId) => formatActionShortcut(action, overrides, mac);
  return {
    palette: key("palette"),
    help: key("help"),
    newConversation: key("new-conversation"),
    newWorkspace: key("new-workspace"),
    toggleSidebar: key("toggle-sidebar"),
    toggleCanvas: key("toggle-canvas"),
    toggleTerminal: key("toggle-terminal"),
    focusTerminal: key("focus-terminals"),
    find: key("find"),
    search: key("search"),
    restartHost: key("restart-host"),
    markUnread: key("mark-unread"),
    nextWaiting: key("next-waiting"),
    remind: key("remind"),
    sideChat: key("side-chat"),
    templates: key("templates"),
    bold: key("bold"),
    italic: key("italic"),
    strikethrough: key("strikethrough"),
    code: key("code"),
    dictate: key("dictate"),
    send: "Enter",
    sendTheOtherWay: `${option}Enter`,
    stop: "Esc",
  };
}

/** The keys cmux and iTerm2 share, which a focused terminal takes on macOS; Linux terminals have no such convention. */
export const terminalShortcutKeys = (mac = isMac) => (mac ? { splitRight: "⌘D", splitDown: "⌘⇧D", newTab: "⌘T", close: "⌘W", zoom: "⌘⇧↩" } : null);

const actions = t.shell.shortcuts.help;
const groupTitles = t.shell.shortcuts.groups;

export interface ShortcutGroup {
  title: string;
  shortcuts: { keys: string; action: string }[];
}

const terminalHelp = (keys: NonNullable<ReturnType<typeof terminalShortcutKeys>>) => [
  { keys: `${keys.splitRight} / ${keys.splitDown}`, action: actions.terminalSplit },
  { keys: "⌥⌘← ⌥⌘→ ⌥⌘↑ ⌥⌘↓ · ⌘[ / ⌘]", action: actions.terminalGoToSplit },
  { keys: "⌘⇧[ / ⌘⇧] · ⌘1 … ⌘9, ⌃1 … ⌃9", action: actions.terminalTabs },
  { keys: `${keys.newTab} / ${keys.close}`, action: actions.terminalNewTabOrClose },
  { keys: keys.zoom, action: actions.terminalZoom },
];

const joinKeys = (...values: string[]) => (values.some(Boolean) ? values.map((value) => value || "—").join(" / ") : "—");

export function shortcutHelp(mac = isMac, overrides: ShortcutOverrides = currentShortcutOverrides()): ShortcutGroup[] {
  const { primary } = keyLabels(mac);
  const keys = shortcutKeys(mac, overrides);
  const key = (action: ShortcutActionId) => formatActionShortcut(action, overrides, mac);
  const numbered = effectiveNumberedModifier(overrides, mac);
  const numberedPrefix = numbered ? formatModifierPrefix(numbered, mac) : "";
  const numberedKeys = numbered ? `${numberedPrefix}1 … ${numberedPrefix}9` : "—";
  return [
    {
      title: groupTitles.gettingAround,
      shortcuts: [
        { keys: joinKeys(keys.palette), action: actions.palette },
        { keys: joinKeys(keys.nextWaiting), action: actions.nextWaiting },
        { keys: joinKeys(key("prev-conversation"), key("next-conversation")), action: actions.conversations },
        { keys: joinKeys(key("prev-workspace"), key("next-workspace")), action: actions.workspaces },
        { keys: numberedKeys, action: actions.conversationByNumber },
        { keys: joinKeys(keys.newConversation), action: actions.newConversation },
        { keys: joinKeys(keys.newWorkspace), action: actions.newWorkspace },
        { keys: joinKeys(keys.search), action: actions.search },
        { keys: joinKeys(key("focus-chat"), key("focus-canvas"), keys.focusTerminal), action: actions.focus },
      ],
    },
    {
      title: groupTitles.conversation,
      shortcuts: [
        { keys: joinKeys(key("prev-own-message"), key("next-own-message")), action: actions.ownMessages },
        { keys: joinKeys(keys.find), action: actions.find },
        { keys: `${primary}F`, action: actions.findInReview },
        { keys: joinKeys(keys.find), action: actions.findInCanvas },
        { keys: joinKeys(keys.sideChat), action: actions.sideChat },
        { keys: joinKeys(keys.markUnread), action: actions.markUnread },
        { keys: joinKeys(keys.remind), action: t.reminders.shortcut },
      ],
    },
    {
      title: groupTitles.messageBox,
      shortcuts: [
        { keys: `${keys.send} / ${keys.sendTheOtherWay}`, action: actions.sendWhileBusy },
        { keys: "Esc", action: actions.escape },
        { keys: `${primary}V`, action: actions.pasteImage },
        { keys: joinKeys(keys.templates), action: actions.templates },
        { keys: joinKeys(keys.bold, keys.italic, keys.strikethrough, keys.code), action: actions.format },
        { keys: joinKeys(keys.dictate), action: actions.dictate },
      ],
    },
    {
      title: groupTitles.window,
      shortcuts: [
        { keys: joinKeys(keys.toggleSidebar), action: actions.toggleSidebar },
        { keys: joinKeys(keys.toggleCanvas), action: actions.toggleCanvas },
        { keys: joinKeys(keys.toggleTerminal), action: actions.toggleTerminal },
        { keys: joinKeys(key("bigger-font"), key("smaller-font")), action: actions.zoom },
        { keys: joinKeys(key("reset-font")), action: actions.resetZoom },
        { keys: joinKeys(key("reload-page")), action: actions.reload },
        { keys: joinKeys(keys.restartHost), action: actions.restartHost },
        { keys: joinKeys(keys.help), action: actions.help },
      ],
    },
    {
      title: groupTitles.terminal,
      shortcuts: [{ keys: mac ? "⌘F" : "Ctrl+Shift+F", action: actions.findInTerminal }, ...(mac ? terminalHelp(terminalShortcutKeys(mac)!) : [])],
    },
  ];
}
