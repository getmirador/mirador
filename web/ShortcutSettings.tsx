import { Fragment, useEffect, useRef, useState } from "react";
import { hasCustomShortcuts, type ModifierPrefix, type ShortcutActionId, type ShortcutBinding } from "../shared/shortcuts.ts";
import { downloadFile } from "./download-file.ts";
import { t } from "./i18n/index.ts";
import { exportShortcutsFileText, parseShortcutsFile } from "./shortcut-transfer.ts";
import {
  SHORTCUT_GROUPS,
  actionsInShortcutGroup,
  conflictForBinding,
  conflictForNumberedModifier,
  currentShortcutOverrides,
  effectiveBindingOf,
  effectiveNumberedModifier,
  formatActionShortcut,
  formatModifierPrefix,
  formatShortcutBinding,
  isActionCustomized,
  isMac,
  isNumberedModifierCustomized,
  numberedModifierChoices,
  replaceShortcutOverrides,
  resetAllShortcuts,
  resetNumberedModifier,
  resetShortcut,
  setNumberedModifier,
  setRecordingShortcut,
  setShortcutBinding,
  useShortcutOverrides,
  validateShortcutPress,
  type ShortcutValidationFailure,
} from "./shortcuts.ts";
import { SettingsSection, useSettingRow } from "./SettingsSection.tsx";

const words = t.settings.shortcuts;

type PendingActionConflict = {
  action: ShortcutActionId;
  binding: ShortcutBinding;
  conflict: ShortcutActionId | "numbered-conversation";
};

type PendingNumberedConflict = {
  prefix: ModifierPrefix;
  conflict: ShortcutActionId;
};

type RowError = {
  action: ShortcutActionId;
  reason: Exclude<ShortcutValidationFailure, "modifier-only" | "cancel">;
};

type LayoutMap = ReadonlyMap<string, string>;

const prefixKey = (prefix: ModifierPrefix | null) =>
  prefix ? `${prefix.ctrl ? "c" : ""}${prefix.alt ? "a" : ""}${prefix.meta ? "m" : ""}${prefix.shift ? "s" : ""}` : "off";

const exportFileName = () => `mirador-shortcuts-${new Date().toLocaleDateString("sv")}.json`;

const invalidMessage = (reason: RowError["reason"]) => {
  switch (reason) {
    case "needs-modifier":
      return words.invalid.needsModifier;
    case "altgr":
      return words.invalid.altgr;
    case "reserved":
      return words.invalid.reserved;
  }
};

const conflictTargetName = (target: ShortcutActionId | "numbered-conversation") =>
  target === "numbered-conversation" ? words.numberedLabel : words.actions[target];

export function ShortcutSettings() {
  const overrides = useShortcutOverrides();
  const row = useSettingRow();
  const fileInput = useRef<HTMLInputElement>(null);
  const [layoutMap, setLayoutMap] = useState<LayoutMap | null>(null);
  const [recordingAction, setRecordingAction] = useState<ShortcutActionId | null>(null);
  const [rowError, setRowError] = useState<RowError | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingActionConflict | null>(null);
  const [pendingNumberedConflict, setPendingNumberedConflict] = useState<PendingNumberedConflict | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [importProblem, setImportProblem] = useState<string | null>(null);

  const overridesRef = useRef(overrides);
  overridesRef.current = overrides;
  const layoutMapRef = useRef(layoutMap);
  layoutMapRef.current = layoutMap;

  useEffect(() => {
    let active = true;
    const keyboard = typeof navigator !== "undefined" ? (navigator as Navigator & { keyboard?: { getLayoutMap?: () => Promise<LayoutMap> } }).keyboard : undefined;
    keyboard?.getLayoutMap?.().then(
      (map) => {
        if (active) setLayoutMap(map);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (recordingAction === null) return;
    setRecordingShortcut(true);
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const result = validateShortcutPress(event, layoutMapRef.current);
      if (!result.ok) {
        if (result.reason === "modifier-only") return;
        if (result.reason === "cancel") {
          setRecordingAction(null);
          setRowError(null);
          return;
        }
        setRowError({ action: recordingAction, reason: result.reason });
        return;
      }
      setRowError(null);
      const conflict = conflictForBinding(recordingAction, result.binding, overridesRef.current);
      if (conflict) {
        setRecordingAction(null);
        setPendingConflict({ action: recordingAction, binding: result.binding, conflict });
        return;
      }
      setShortcutBinding(recordingAction, result.binding);
      setRecordingAction(null);
      setPendingConflict(null);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(".shortcut-key-button")) return;
      setRecordingAction(null);
      setRowError(null);
    };
    const onBlur = () => {
      setRecordingAction(null);
      setRowError(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
      setRecordingShortcut(false);
    };
  }, [recordingAction]);

  const stopFeedback = () => {
    setStatus(null);
    setImportProblem(null);
    setRowError(null);
    setPendingConflict(null);
    setPendingNumberedConflict(null);
  };

  const handleExport = () => {
    stopFeedback();
    const name = exportFileName();
    downloadFile(name, new Blob([exportShortcutsFileText(overrides)], { type: "application/json" }));
    setStatus(words.exported(name));
  };

  const handleImport = async (file: File | undefined) => {
    if (!file) return;
    stopFeedback();
    setRecordingAction(null);
    try {
      const parsed = parseShortcutsFile(await file.text());
      if (!parsed.ok) {
        switch (parsed.reason) {
          case "not-json":
            return setImportProblem(words.importProblems.notJson);
          case "not-settings":
            return setImportProblem(words.importProblems.notSettings);
          case "newer-version":
            return setImportProblem(words.importProblems.newerVersion(parsed.version ?? 0, parsed.newest ?? 0));
          case "no-shortcuts":
            return setImportProblem(words.importProblems.noShortcuts);
          case "other-platform":
            return setImportProblem(words.importProblems.otherPlatform(words.platforms[parsed.otherPlatform ?? (isMac ? "other" : "mac")]));
        }
      }
      replaceShortcutOverrides(parsed.overrides);
      const stored = currentShortcutOverrides();
      const count = Object.keys(stored.bindings ?? {}).length + (stored.numberedModifier !== undefined ? 1 : 0);
      setStatus(words.imported(count));
    } catch (error) {
      setImportProblem(error instanceof Error ? error.message : String(error));
    }
  };

  const startOrCancelRecording = (action: ShortcutActionId) => {
    setStatus(null);
    setImportProblem(null);
    setRowError(null);
    setPendingConflict(null);
    setPendingNumberedConflict(null);
    setRecordingAction((current) => (current === action ? null : action));
  };

  const replaceActionConflict = () => {
    if (!pendingConflict) return;
    if (pendingConflict.conflict === "numbered-conversation") setNumberedModifier(null);
    else setShortcutBinding(pendingConflict.conflict, null);
    setShortcutBinding(pendingConflict.action, pendingConflict.binding);
    setPendingConflict(null);
  };

  const replaceNumberedConflict = () => {
    if (!pendingNumberedConflict) return;
    setShortcutBinding(pendingNumberedConflict.conflict, null);
    setNumberedModifier(pendingNumberedConflict.prefix);
    setPendingNumberedConflict(null);
  };

  const activeNumbered = effectiveNumberedModifier(overrides);
  const activeNumberedKey = prefixKey(activeNumbered);
  const choices = numberedModifierChoices();
  const numberedOptions = activeNumbered && !choices.some((choice) => prefixKey(choice) === activeNumberedKey) ? [...choices, activeNumbered] : choices;
  const numberedLabel = words.numberedLabel;
  const numberedChoicesByKey = new Map(numberedOptions.map((choice) => [prefixKey(choice), choice]));

  const onNumberedChange = (selectedKey: string) => {
    setRecordingAction(null);
    setStatus(null);
    setImportProblem(null);
    setRowError(null);
    setPendingConflict(null);
    if (selectedKey === "off") {
      setPendingNumberedConflict(null);
      setNumberedModifier(null);
      return;
    }
    const prefix = numberedChoicesByKey.get(selectedKey);
    if (!prefix) return;
    const conflict = conflictForNumberedModifier(prefix, overrides);
    if (conflict) {
      setPendingNumberedConflict({ prefix, conflict });
      return;
    }
    setPendingNumberedConflict(null);
    setNumberedModifier(prefix);
  };

  const renderNumberedRow = (groupTitle: string) => {
    const formatted = activeNumbered ? `${formatModifierPrefix(activeNumbered)}1 … ${formatModifierPrefix(activeNumbered)}9` : words.off;
    const customized = isNumberedModifierCustomized(overrides);
    return (
      <div key="numbered-conversation" className="shortcut-row" {...row(numberedLabel, undefined, groupTitle, formatted)}>
        <div className="shortcut-row-main">
          <span className="shortcut-row-label">{numberedLabel}</span>
          <select aria-label={numberedLabel} className={`shortcut-select${customized ? " customized" : ""}`} value={activeNumberedKey} onChange={(event) => onNumberedChange(event.target.value)}>
            {numberedOptions.map((choice) => {
              const key = prefixKey(choice);
              const prefix = formatModifierPrefix(choice);
              return (
                <option key={key} value={key}>
                  {prefix}1 … {prefix}9
                </option>
              );
            })}
            <option value="off">{words.off}</option>
          </select>
          <span className="shortcut-row-actions">
            {customized && (
              <button
                type="button"
                className="link"
                aria-label={`${words.reset}: ${numberedLabel}`}
                onClick={() => {
                  stopFeedback();
                  resetNumberedModifier();
                }}
              >
                {words.reset}
              </button>
            )}
          </span>
        </div>
        {pendingNumberedConflict && (
          <div className="shortcut-conflict" role="alert">
            <span>{words.numberedConflict(words.actions[pendingNumberedConflict.conflict])}</span>
            <button type="button" onClick={replaceNumberedConflict}>
              {words.replace}
            </button>
            <button type="button" onClick={() => setPendingNumberedConflict(null)}>
              {words.cancel}
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <SettingsSection className="shortcut-settings" title={words.title} scope="browser" hint={words.hint} foundAlsoBy={[words.export, words.import, words.resetAll]}>
      <div className="shortcut-toolbar">
        <button type="button" disabled={!hasCustomShortcuts(overrides)} onClick={handleExport}>
          {words.export}
        </button>
        <button type="button" onClick={() => fileInput.current?.click()}>
          {words.import}
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          hidden
          aria-label={words.import}
          onClick={(event) => {
            event.currentTarget.value = "";
          }}
          onChange={(event) => {
            void handleImport(event.target.files?.[0]);
          }}
        />
        {hasCustomShortcuts(overrides) && (
          <button
            type="button"
            className="link shortcut-reset-all"
            onClick={() => {
              stopFeedback();
              setRecordingAction(null);
              resetAllShortcuts();
            }}
          >
            {words.resetAll}
          </button>
        )}
      </div>
      {status && (
        <p className="shortcut-feedback" role="status">
          {status}
        </p>
      )}
      {importProblem && (
        <p className="shortcut-feedback shortcut-error" role="alert">
          {importProblem}
        </p>
      )}
      {SHORTCUT_GROUPS.map((group) => {
        const groupTitle = t.shell.shortcuts.groups[group];
        const actions = actionsInShortcutGroup(group);
        return (
          <section key={group} className="shortcut-group" aria-label={groupTitle}>
            <h4 className="shortcut-group-title">{groupTitle}</h4>
            <div className="shortcut-rows">
              {actions.map((action) => {
                const actionLabel = words.actions[action];
                const binding = effectiveBindingOf(action, overrides);
                const formatted = formatActionShortcut(action, overrides);
                const recording = recordingAction === action;
                const customized = isActionCustomized(action, overrides);
                const conflict = pendingConflict?.action === action ? pendingConflict : null;
                const error = rowError?.action === action ? rowError : null;
                const buttonClasses = ["shortcut-key-button", customized && "customized", recording && "recording", !binding && !recording && "unbound"].filter(Boolean).join(" ");
                return (
                  <Fragment key={action}>
                    <div className="shortcut-row" {...row(actionLabel, undefined, groupTitle, formatted)}>
                      <div className="shortcut-row-main">
                        <span className="shortcut-row-label">{actionLabel}</span>
                        <button
                          type="button"
                          className={buttonClasses}
                          aria-pressed={recording}
                          aria-label={`${actionLabel}: ${recording ? words.recording : formatted || words.notSet}`}
                          onClick={() => startOrCancelRecording(action)}
                        >
                          {recording ? <span>{words.recording}</span> : formatted ? <kbd>{formatted}</kbd> : <span>{words.notSet}</span>}
                        </button>
                        <span className="shortcut-row-actions">
                          {binding !== null && (
                            <button
                              type="button"
                              className="link"
                              aria-label={`${words.clear}: ${actionLabel}`}
                              onClick={() => {
                                stopFeedback();
                                setRecordingAction(null);
                                setShortcutBinding(action, null);
                              }}
                            >
                              {words.clear}
                            </button>
                          )}
                          {customized && (
                            <button
                              type="button"
                              className="link"
                              aria-label={`${words.reset}: ${actionLabel}`}
                              onClick={() => {
                                stopFeedback();
                                setRecordingAction(null);
                                resetShortcut(action);
                              }}
                            >
                              {words.reset}
                            </button>
                          )}
                        </span>
                      </div>
                      {error && (
                        <p className="shortcut-row-error" role="alert">
                          {invalidMessage(error.reason)}
                        </p>
                      )}
                      {conflict && (
                        <div className="shortcut-conflict" role="alert">
                          <span>
                            <kbd>{formatShortcutBinding(conflict.binding)}</kbd> — {words.conflict(conflictTargetName(conflict.conflict))}
                          </span>
                          <button type="button" onClick={replaceActionConflict}>
                            {words.replace}
                          </button>
                          <button type="button" onClick={() => setPendingConflict(null)}>
                            {words.cancel}
                          </button>
                        </div>
                      )}
                    </div>
                    {group === "gettingAround" && action === "next-workspace" && renderNumberedRow(groupTitle)}
                  </Fragment>
                );
              })}
            </div>
          </section>
        );
      })}
    </SettingsSection>
  );
}
