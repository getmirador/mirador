export const SHORTCUT_ACTION_IDS = [
  // Getting around (12)
  "palette",
  "next-waiting",
  "prev-conversation",
  "next-conversation",
  "prev-workspace",
  "next-workspace",
  "new-conversation",
  "new-workspace",
  "search",
  "focus-chat",
  "focus-canvas",
  "focus-terminals",
  // In a conversation (6)
  "prev-own-message",
  "next-own-message",
  "find",
  "side-chat",
  "mark-unread",
  "remind",
  // In the message box (6)
  "templates",
  "dictate",
  "bold",
  "italic",
  "strikethrough",
  "code",
  // Window (9)
  "toggle-sidebar",
  "toggle-canvas",
  "toggle-terminal",
  "bigger-font",
  "smaller-font",
  "reset-font",
  "reload-page",
  "restart-host",
  "help",
] as const;

export type ShortcutActionId = (typeof SHORTCUT_ACTION_IDS)[number];

export interface ShortcutBinding {
  code: string;
  label?: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export interface ModifierPrefix {
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export type ShortcutOverride = ShortcutBinding | null;

export interface ShortcutOverrides {
  bindings?: Partial<Record<ShortcutActionId, ShortcutOverride>>;
  numberedModifier?: ModifierPrefix | null;
}

export type ShortcutPlatform = "mac" | "other";

export interface FileShortcuts {
  mac?: ShortcutOverrides;
  other?: ShortcutOverrides;
}

export interface CanvasCancelBinding {
  code: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  allowShift?: boolean;
}

export interface CanvasShortcutCancelList {
  find: CanvasCancelBinding[];
  zoom: CanvasCancelBinding[];
}

const ACTION_ID_SET: ReadonlySet<string> = new Set(SHORTCUT_ACTION_IDS);
const MAX_LABEL_LENGTH = 16;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function isShortcutActionId(value: unknown): value is ShortcutActionId {
  return typeof value === "string" && ACTION_ID_SET.has(value);
}

export const SHORTCUT_MODIFIER_CODES: ReadonlySet<string> = new Set([
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "CapsLock",
  "NumLock",
  "ScrollLock",
]);

export const MAC_RESERVED_META_CODES: ReadonlySet<string> = new Set(["KeyH", "KeyQ", "KeyM", "Comma", "KeyW", "KeyC", "KeyV", "KeyX", "KeyA", "KeyZ"]);
export const OTHER_RESERVED_CTRL_CODES: ReadonlySet<string> = new Set(["KeyC", "KeyV", "KeyX", "KeyA", "KeyZ"]);

export const isFunctionKeyCode = (code: string) => /^F([1-9]|1[0-2])$/.test(code);

export function isAllowedShortcutBinding(binding: ShortcutBinding, platform?: ShortcutPlatform): boolean {
  const code = binding.code;
  if (!code || code === "Unidentified" || code === "Escape") return false;
  if (SHORTCUT_MODIFIER_CODES.has(code)) return false;

  const meta = binding.meta === true;
  const ctrl = binding.ctrl === true;
  const alt = binding.alt === true;
  const shift = binding.shift === true;

  if (!meta && !ctrl && !alt && (code === "Enter" || code === "Tab")) return false;
  if (alt && !meta && !ctrl && !shift && code === "Enter") return false;
  if (!isFunctionKeyCode(code) && !meta && !ctrl && !alt) return false;

  if (platform === "other") {
    if (ctrl && alt) return false;
    if (ctrl && !meta && !alt && !shift && OTHER_RESERVED_CTRL_CODES.has(code)) return false;
  } else if (platform === "mac") {
    if (meta && !ctrl && !alt && !shift && MAC_RESERVED_META_CODES.has(code)) return false;
    if (meta && !ctrl && !alt && shift && code === "KeyZ") return false;
  }
  return true;
}

export function normaliseShortcutBinding(value: unknown, platform?: ShortcutPlatform): ShortcutBinding | null {
  if (!isPlainObject(value) || typeof value.code !== "string") return null;
  const code = value.code.trim();
  if (!code) return null;
  const binding: ShortcutBinding = { code };
  if (typeof value.label === "string") {
    const label = value.label.trim();
    if (label) binding.label = label.slice(0, MAX_LABEL_LENGTH);
  }
  if (value.meta === true) binding.meta = true;
  if (value.ctrl === true) binding.ctrl = true;
  if (value.alt === true) binding.alt = true;
  if (value.shift === true) binding.shift = true;
  return isAllowedShortcutBinding(binding, platform) ? binding : null;
}

export function normaliseModifierPrefix(value: unknown, platform?: ShortcutPlatform): ModifierPrefix | null {
  if (!isPlainObject(value)) return null;
  const meta = value.meta === true;
  const ctrl = value.ctrl === true;
  const alt = value.alt === true;
  if (!meta && !ctrl && !alt) return null;
  if (platform === "other" && ctrl && alt) return null;
  const prefix: ModifierPrefix = {};
  if (meta) prefix.meta = true;
  if (ctrl) prefix.ctrl = true;
  if (alt) prefix.alt = true;
  if (value.shift === true) prefix.shift = true;
  return prefix;
}

export function normaliseShortcutOverrides(value: unknown, platform?: ShortcutPlatform): ShortcutOverrides {
  if (!isPlainObject(value)) return {};
  const result: ShortcutOverrides = {};
  if (isPlainObject(value.bindings)) {
    const bindings: Partial<Record<ShortcutActionId, ShortcutOverride>> = {};
    for (const [id, entry] of Object.entries(value.bindings)) {
      if (!isShortcutActionId(id)) continue;
      if (entry === null) {
        bindings[id] = null;
      } else {
        const normalised = normaliseShortcutBinding(entry, platform);
        if (normalised) bindings[id] = normalised;
      }
    }
    if (Object.keys(bindings).length > 0) result.bindings = bindings;
  }
  if (value.numberedModifier === null) {
    result.numberedModifier = null;
  } else if (value.numberedModifier !== undefined) {
    const prefix = normaliseModifierPrefix(value.numberedModifier, platform);
    if (prefix) result.numberedModifier = prefix;
  }
  return result;
}

export function hasCustomShortcuts(overrides: ShortcutOverrides): boolean {
  return Boolean((overrides.bindings && Object.keys(overrides.bindings).length > 0) || overrides.numberedModifier !== undefined);
}

export function normaliseFileShortcuts(value: unknown): FileShortcuts | undefined {
  if (!isPlainObject(value)) return undefined;
  const result: FileShortcuts = {};
  if (value.mac !== undefined) {
    const mac = normaliseShortcutOverrides(value.mac, "mac");
    if (hasCustomShortcuts(mac)) result.mac = mac;
  }
  if (value.other !== undefined) {
    const other = normaliseShortcutOverrides(value.other, "other");
    if (hasCustomShortcuts(other)) result.other = other;
  }
  return result.mac || result.other ? result : undefined;
}

export function sameShortcutBinding(a: ShortcutBinding | null | undefined, b: ShortcutBinding | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.code === b.code &&
    (a.label ?? "") === (b.label ?? "") &&
    Boolean(a.meta) === Boolean(b.meta) &&
    Boolean(a.ctrl) === Boolean(b.ctrl) &&
    Boolean(a.alt) === Boolean(b.alt) &&
    Boolean(a.shift) === Boolean(b.shift)
  );
}

export function sameModifierPrefix(a: ModifierPrefix | null | undefined, b: ModifierPrefix | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return Boolean(a.meta) === Boolean(b.meta) && Boolean(a.ctrl) === Boolean(b.ctrl) && Boolean(a.alt) === Boolean(b.alt) && Boolean(a.shift) === Boolean(b.shift);
}

export function sameShortcutOverrides(a: ShortcutOverrides, b: ShortcutOverrides): boolean {
  if (a.numberedModifier === undefined || b.numberedModifier === undefined) {
    if (a.numberedModifier !== b.numberedModifier) return false;
  } else if (!sameModifierPrefix(a.numberedModifier, b.numberedModifier)) {
    return false;
  }
  const aBindings = a.bindings ?? {};
  const bBindings = b.bindings ?? {};
  const keys = new Set([...Object.keys(aBindings), ...Object.keys(bBindings)]);
  for (const key of keys) {
    const id = key as ShortcutActionId;
    const hasA = Object.hasOwn(aBindings, id);
    const hasB = Object.hasOwn(bBindings, id);
    if (hasA !== hasB) return false;
    if (!sameShortcutBinding(aBindings[id], bBindings[id])) return false;
  }
  return true;
}
