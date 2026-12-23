import { SETTINGS_SCHEMA_VERSION, type SettingsFile } from "../shared/settings-file.ts";
import {
  SHORTCUT_ACTION_IDS,
  normaliseFileShortcuts,
  normaliseShortcutOverrides,
  sameModifierPrefix,
  sameShortcutBinding,
  type ShortcutActionId,
  type ShortcutOverrides,
  type ShortcutPlatform,
} from "../shared/shortcuts.ts";
import { effectiveBindingOf, effectiveNumberedModifier, isMac } from "./shortcuts.ts";

const platformOf = (mac: boolean): ShortcutPlatform => (mac ? "mac" : "other");
const otherPlatformOf = (mac: boolean): ShortcutPlatform => (mac ? "other" : "mac");

export function exportShortcutsFileText(overrides: ShortcutOverrides, mac = isMac): string {
  const platform = platformOf(mac);
  const file: SettingsFile = {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    shortcuts: { [platform]: normaliseShortcutOverrides(overrides, platform) },
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export type ShortcutsImportParseResult =
  | { ok: true; overrides: ShortcutOverrides; platform: ShortcutPlatform }
  | { ok: false; reason: "not-json" | "not-settings" | "newer-version" | "no-shortcuts" | "other-platform"; otherPlatform?: ShortcutPlatform; version?: number; newest?: number };

export function parseShortcutsFile(text: string, mac = isMac): ShortcutsImportParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { ok: false, reason: "not-json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "not-settings" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.schemaVersion !== "number" || !Number.isInteger(record.schemaVersion) || record.schemaVersion < 1) {
    return { ok: false, reason: "not-settings" };
  }
  if (record.schemaVersion > SETTINGS_SCHEMA_VERSION) {
    return { ok: false, reason: "newer-version", version: record.schemaVersion, newest: SETTINGS_SCHEMA_VERSION };
  }
  const shortcuts = normaliseFileShortcuts(record.shortcuts);
  if (!shortcuts) return { ok: false, reason: "no-shortcuts" };

  const platform = platformOf(mac);
  const otherPlatform = otherPlatformOf(mac);
  const matching = shortcuts[platform];
  if (matching) return { ok: true, overrides: matching, platform };
  if (shortcuts[otherPlatform]) return { ok: false, reason: "other-platform", otherPlatform };
  return { ok: false, reason: "no-shortcuts" };
}

export interface ShortcutsImportPlan {
  state: "new" | "same" | "different";
  differs: (ShortcutActionId | "numbered-conversation")[];
  incoming: ShortcutOverrides;
  otherPlatformOnly?: true;
}

export function planShortcutsImport(text: string, current: ShortcutOverrides, mac = isMac): ShortcutsImportPlan | null {
  const parsed = parseShortcutsFile(text, mac);
  if (!parsed.ok) {
    if (parsed.reason === "other-platform") return { state: "same", differs: [], incoming: {}, otherPlatformOnly: true };
    return null;
  }

  const incoming = parsed.overrides;
  const differs: (ShortcutActionId | "numbered-conversation")[] = [];
  for (const action of SHORTCUT_ACTION_IDS) {
    if (!sameShortcutBinding(effectiveBindingOf(action, incoming, mac), effectiveBindingOf(action, current, mac))) {
      differs.push(action);
    }
  }
  if (!sameModifierPrefix(effectiveNumberedModifier(incoming, mac), effectiveNumberedModifier(current, mac))) {
    differs.push("numbered-conversation");
  }

  if (differs.length === 0) return { state: "same", differs, incoming };
  const overwritesExisting = differs.some((id) =>
    id === "numbered-conversation" ? current.numberedModifier !== undefined : Boolean(current.bindings && Object.hasOwn(current.bindings, id)),
  );
  return { state: overwritesExisting ? "different" : "new", differs, incoming };
}
