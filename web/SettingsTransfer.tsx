import { useState, type FormEvent } from "react";
import { startsOnceInstalled, type PluginOffer } from "../shared/apps.ts";
import type { HostProblem } from "../shared/host-problems.ts";
import { itemNeedsOptIn, settingsItemKinds, type ConfigFileStatus, type PluginToInstall, type SettingsCaution, type SettingsImportReport, type SettingsItem, type SettingsPlan } from "../shared/settings-file.ts";
import { AlreadyThere } from "./canvas-export.ts";
import { connection } from "./connection.ts";
import { inDesktopApp } from "./desktop-bridge.ts";
import { downloadFile } from "./download-file.ts";
import { replyProblemText } from "./host-error.ts";
import { t } from "./i18n/index.ts";
import { offerPlugin, PluginConsent, type Settled } from "./Plugins.tsx";
import { problemText } from "./problem-text.ts";
import { SettingsSection } from "./SettingsSection.tsx";
import { planShortcutsImport, type ShortcutsImportPlan } from "./shortcut-transfer.ts";
import { currentShortcutOverrides, exportableFileShortcuts, isMac, replaceShortcutOverrides } from "./shortcuts.ts";
import { useTypingAidAttributes } from "./typing-aids.ts";

const words = t.settings.transfer;

const preferenceNames: Record<string, string> = {
  canvasUse: t.settings.canvas.use,
  keepDeletedCanvas: t.settings.canvas.keepDeleted,
  keepAwake: t.settings.sleep.keepAwake,
  reminderMorning: t.reminders.morning,
  olderAfter: t.settings.olderConversations.after,
  shareLasting: t.settings.shares.lasting,
  conversationsShown: t.settings.conversationsShown.atMost,
  sideChatAccess: t.settings.sideChats.access,
  roomInvitesConnect: t.devices.roomInvites.title,
  browserLinksConnect: t.devices.browserLinks.title,
  conversationOrder: t.shell.sidebar.conversationOrder,
  pluginUpdateMode: t.plugins.updateMode,
  agentsWithoutUpdateNotices: t.settings.agents.withoutUpdateNotices,
  pluginWorkspaceDefaults: t.plugins.workspaceDefaults,
  sandboxBaseImage: t.settings.sandboxes.defaultBaseImage,
  voice: t.labels.settingsPage.voice,
  mediaGen: t.media.settings.transferLabel,
};

const fieldNames: Record<string, string> = {
  model: t.profiles.model,
  mode: t.profiles.mode,
  effort: t.profiles.effort,
  bypassPermissions: t.profiles.yolo,
  askMode: t.profiles.questions,
  idleCompaction: t.profiles.idleCompaction,
  keepCacheWarm: t.profiles.keepCacheWarm,
  freeModel: t.profiles.freeModel,
  usageLimitFallback: t.profiles.fallbackProfileLabel,
  color: t.profiles.colour,
  prelaunch: t.profiles.prelaunch,
  environment: t.profiles.environment,
  pluginSettings: words.kinds["plugin-settings"],
  pluginsOff: t.profiles.tabs.plugins,
  text: t.chat.templates.text,
  profile: t.chat.header.profile,
  newConversationsIn: t.shell.worktrees.startIn,
  worktreeSetup: t.shell.worktrees.setup,
  sideChatAccess: t.shell.worktrees.sideChats,
  sandbox: t.shell.workspaceSandbox.open,
  group: words.group,
  updatesByItself: t.plugins.updatesByItself,
};

const fieldList = (fields: string[]) => fields.map((field) => fieldNames[field] ?? field).join(", ");

const nameOf = ({ kind, name }: SettingsItem) => (kind === "preference" ? (preferenceNames[name] ?? name) : kind === "sidebar-order" ? words.sidebarOrder : name);

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What the host answered, unless it could not. */
function answered<Answer>(answer: Answer | null, reply: { problem: string | null; problemAbout?: HostProblem }): Answer {
  if (answer === null) throw new Error(replyProblemText(reply) ?? "");
  return answer;
}

const exportedSettings = (includeSecrets: boolean) => {
  const shortcuts = exportableFileShortcuts();
  return connection.sendAndAwait(
    (requestId) => ({ type: "settings.export", requestId, includeSecrets, ...(shortcuts && { shortcuts }) }),
    (message, requestId) => (message.type === "settings.exported" && message.requestId === requestId ? answered(message.text, message) : undefined),
  );
};

const savedExport = (includeSecrets: boolean, path: string, replace: boolean) => {
  const shortcuts = exportableFileShortcuts();
  return connection.sendAndAwait(
    (requestId) => ({ type: "settings.save-export", requestId, includeSecrets, path, replace, ...(shortcuts && { shortcuts }) }),
    (message, requestId) => {
      if (message.type !== "settings.export-saved" || message.requestId !== requestId) return undefined;
      if (message.path !== null) return message.path;
      const text = replyProblemText(message) ?? "";
      throw message.alreadyThere ? new AlreadyThere(text) : new Error(text);
    },
  );
};

const plannedImport = (text: string) =>
  connection.sendAndAwait(
    (requestId) => ({ type: "settings.plan-import", requestId, text }),
    (message, requestId) => (message.type === "settings.import-planned" && message.requestId === requestId ? answered(message.plan, message) : undefined),
  );

const importedSettings = (text: string, items: string[]) =>
  connection.sendAndAwait(
    (requestId) => ({ type: "settings.import", requestId, text, items }),
    (message, requestId) => (message.type === "settings.imported" && message.requestId === requestId ? answered(message.report, message) : undefined),
  );

const exportFileName = () => `mirador-settings-${new Date().toLocaleDateString("sv")}.json`;
/** The desktop app's webview puts downloads in ~/Downloads without a word, so its own host writes to a chosen path instead. */
const savesExportOnHost = () => inDesktopApp() && window.parent === window;

export function SettingsTransfer({ configFile, defaultBaseImageStartsAfresh }: { configFile: ConfigFileStatus | null | undefined; defaultBaseImageStartsAfresh: number }) {
  if (configFile === undefined) return <p className="hint">{words.needsNewerHost}</p>;
  return (
    <>
      <SettingsExport />
      <SettingsImport defaultBaseImageStartsAfresh={defaultBaseImageStartsAfresh} />
      <ConfigFile status={configFile} />
    </>
  );
}

function SettingsExport() {
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [choosingPath, setChoosingPath] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const exportNow = async () => {
    setProblem(null);
    setStatus(null);
    if (savesExportOnHost()) return setChoosingPath(true);
    setExporting(true);
    try {
      const name = exportFileName();
      downloadFile(name, new Blob([await exportedSettings(includeSecrets)], { type: "application/json" }));
      setStatus(words.downloaded(name));
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setExporting(false);
    }
  };
  return (
    <SettingsSection title={words.exportTitle} scope="host" hint={words.exportHint} foundAlsoBy={[words.includeSecrets, words.export, words.secretsLeftOut.before, words.secretsLeftOut.after]}>
      <div className="sending-settings">
        <label>
          <input
            type="checkbox"
            checked={includeSecrets}
            onChange={(event) => {
              setIncludeSecrets(event.target.checked);
              setStatus(null);
            }}
          />
          {words.includeSecrets}
        </label>
        <button type="button" disabled={exporting || choosingPath} onClick={() => void exportNow()}>
          {exporting ? words.exporting : words.export}
        </button>
      </div>
      <p className={includeSecrets ? "hint transfer-warning" : "hint"}>
        {includeSecrets ? (
          words.secretsIncluded
        ) : (
          <>
            {words.secretsLeftOut.before}
            <code>KEY=$(command)</code>
            {words.secretsLeftOut.after}
          </>
        )}
      </p>
      {choosingPath && (
        <SaveExportForm
          includeSecrets={includeSecrets}
          onSaved={(path) => {
            setChoosingPath(false);
            setStatus(words.savedTo(path));
          }}
          onCancel={() => setChoosingPath(false)}
        />
      )}
      {status && (
        <p className="transfer-saved" role="status">
          {status}
        </p>
      )}
      <Problem text={problem} />
    </SettingsSection>
  );
}

function SaveExportForm({ includeSecrets, onSaved, onCancel }: { includeSecrets: boolean; onSaved: (path: string) => void; onCancel: () => void }) {
  const [path, setPath] = useState(() => `~/Downloads/${exportFileName()}`);
  const [alreadyThere, setAlreadyThere] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const typingAidAttributes = useTypingAidAttributes();

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setProblem(null);
    try {
      onSaved(await savedExport(includeSecrets, path, alreadyThere));
    } catch (error) {
      setAlreadyThere(error instanceof AlreadyThere);
      setProblem(messageOf(error));
      setSaving(false);
    }
  };

  return (
    <form className="transfer-save" onSubmit={(event) => void save(event)}>
      <label>
        {words.saveAs}
        <input
          autoFocus
          spellCheck={false}
          {...typingAidAttributes}
          value={path}
          disabled={saving}
          onChange={(event) => {
            setPath(event.target.value);
            setAlreadyThere(false);
            setProblem(null);
          }}
        />
      </label>
      {problem && (
        <p className="transfer-problem" role="alert">
          {problem}
          {alreadyThere && words.replaceIt}
        </p>
      )}
      <div className="form-actions">
        <button type="submit" className="primary" disabled={saving || !path.trim()}>
          {saving ? words.saving : alreadyThere ? words.replace : words.save}
        </button>
        <button type="button" disabled={saving} onClick={onCancel}>
          {words.cancel}
        </button>
      </div>
    </form>
  );
}

interface ChosenFile {
  text: string;
  plan: SettingsPlan;
  shortcutsPlan: ShortcutsImportPlan | null;
}

const shortcutDiffLabels = (differs: ShortcutsImportPlan["differs"]) =>
  differs.map((id) => (id === "numbered-conversation" ? t.settings.shortcuts.numberedLabel : t.settings.shortcuts.actions[id])).join(", ");

function SettingsImport({ defaultBaseImageStartsAfresh }: { defaultBaseImageStartsAfresh: number }) {
  const [reading, setReading] = useState(false);
  const [file, setFile] = useState<ChosenFile | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const choose = async (chosen: File | undefined) => {
    if (!chosen) return;
    setReading(true);
    setFile(null);
    setProblem(null);
    try {
      const text = await chosen.text();
      const [plan, shortcutsPlan] = [await plannedImport(text), planShortcutsImport(text, currentShortcutOverrides())];
      setFile({ text, plan, shortcutsPlan });
    } catch (error) {
      setProblem(messageOf(error));
    }
    setReading(false);
  };
  return (
    <SettingsSection title={words.importTitle} scope="host" hint={words.importHint} foundAlsoBy={[words.file, words.import]}>
      <div className="transfer-file">
        <input
          type="file"
          accept=".json,application/json"
          aria-label={words.file}
          disabled={reading}
          onClick={(event) => (event.currentTarget.value = "")}
          onChange={(event) => void choose(event.target.files?.[0])}
        />
        {reading && <span className="hint">{words.reading}</span>}
      </div>
      <Problem text={problem} />
      {file && <PlannedImport key={file.text} file={file} defaultBaseImageStartsAfresh={defaultBaseImageStartsAfresh} onClose={() => setFile(null)} />}
    </SettingsSection>
  );
}

function PlannedImport({ file: { text, plan, shortcutsPlan }, defaultBaseImageStartsAfresh, onClose }: { file: ChosenFile; defaultBaseImageStartsAfresh: number; onClose: () => void }) {
  const [report, setReport] = useState<{ report: SettingsImportReport; shortcutsImported: "new" | "different" | null } | null>(null);
  return (
    <>
      {report ? (
        <ImportReport report={report.report} shortcutsImported={report.shortcutsImported} />
      ) : (
        <ImportChoices
          text={text}
          plan={plan}
          shortcutsPlan={shortcutsPlan}
          defaultBaseImageStartsAfresh={defaultBaseImageStartsAfresh}
          onImported={(imported, shortcutsImported) => setReport({ report: imported, shortcutsImported })}
          onClose={onClose}
        />
      )}
      {plan.plugins.length > 0 && (
        <>
          <h4>{words.pluginsTitle}</h4>
          <ul className="transfer-plugins">
            {plan.plugins.map((plugin) => (
              <MissingPlugin key={plugin.name} plugin={plugin} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** What is new and carries no commands or safety changes is ticked from the start; everything else is for the user to opt into. */
function ImportChoices({
  text,
  plan,
  shortcutsPlan,
  defaultBaseImageStartsAfresh,
  onImported,
  onClose,
}: {
  text: string;
  plan: SettingsPlan;
  shortcutsPlan: ShortcutsImportPlan | null;
  defaultBaseImageStartsAfresh: number;
  onImported: (report: SettingsImportReport, shortcutsImported: "new" | "different" | null) => void;
  onClose: () => void;
}) {
  const choices = plan.items.filter(({ state }) => state !== "same");
  const hasShortcutsChoice = shortcutsPlan !== null && !shortcutsPlan.otherPlatformOnly && shortcutsPlan.state !== "same";
  const sameShortcuts = shortcutsPlan !== null && !shortcutsPlan.otherPlatformOnly && shortcutsPlan.state === "same" ? 1 : 0;
  const sameCount = plan.items.length - choices.length + sameShortcuts;
  const totalChoices = choices.length + (hasShortcutsChoice ? 1 : 0);
  const [chosen, setChosen] = useState(() => choices.filter((item) => !itemNeedsOptIn(item)).map(({ id }) => id));
  const [includeShortcuts, setIncludeShortcuts] = useState(() => hasShortcutsChoice && shortcutsPlan.state === "new");
  const [importing, setImporting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const toggle = (id: string) => setChosen((current) => (current.includes(id) ? current.filter((other) => other !== id) : [...current, id]));
  const anythingSelected = chosen.length > 0 || (hasShortcutsChoice && includeShortcuts);
  const bringIn = async () => {
    setImporting(true);
    setProblem(null);
    const applyShortcuts = hasShortcutsChoice && includeShortcuts && shortcutsPlan !== null;
    try {
      const report: SettingsImportReport = chosen.length > 0 ? await importedSettings(text, chosen) : { added: [], overwritten: [], same: [], problems: [] };
      if (applyShortcuts) replaceShortcutOverrides(shortcutsPlan.incoming);
      onImported(report, applyShortcuts ? (shortcutsPlan.state === "different" ? "different" : "new") : null);
    } catch (error) {
      setProblem(messageOf(error));
      setImporting(false);
    }
  };
  const whyNothingToChoose = plan.items.length + sameShortcuts > 0 ? words.allHereAlready : plan.plugins.length === 0 && !shortcutsPlan?.otherPlatformOnly ? words.nothingInFile : null;
  const note = totalChoices === 0 ? whyNothingToChoose : sameCount > 0 ? words.sameHere(sameCount) : null;
  const startsAfresh = choices.some(({ id, kind, name }) => kind === "preference" && name === "sandboxBaseImage" && chosen.includes(id)) ? defaultBaseImageStartsAfresh : 0;
  const otherPlatform = t.settings.shortcuts.platforms[isMac ? "other" : "mac"];
  return (
    <div className="transfer-plan">
      {settingsItemKinds.map((kind) => (
        <ItemChoices key={kind} title={words.kinds[kind]} items={choices.filter((item) => item.kind === kind)} chosen={chosen} disabled={importing} onToggle={toggle} />
      ))}
      {hasShortcutsChoice && (
        <fieldset disabled={importing}>
          <legend>{t.settings.scope.browser}</legend>
          <label>
            <input type="checkbox" checked={includeShortcuts} onChange={(event) => setIncludeShortcuts(event.target.checked)} />
            <span>
              <span className="transfer-item">{words.shortcutsItem}</span>
              {shortcutsPlan.state === "different" ? (
                <span className="transfer-overwrites">{words.overwritesFields(shortcutDiffLabels(shortcutsPlan.differs))}</span>
              ) : (
                shortcutsPlan.differs.length > 0 && <span className="transfer-repository">{shortcutDiffLabels(shortcutsPlan.differs)}</span>
              )}
            </span>
          </label>
        </fieldset>
      )}
      {shortcutsPlan?.otherPlatformOnly && <p className="hint">{words.shortcutsOtherPlatform(otherPlatform)}</p>}
      <Problems problems={plan.problems} />
      {startsAfresh > 0 && <p className="hint transfer-starts-afresh">{t.settings.sandboxes.defaultBaseImageStartsAfresh(startsAfresh)}</p>}
      {note && <p className="hint">{note}</p>}
      <Problem text={problem} />
      <div className="form-actions">
        {totalChoices > 0 && (
          <button type="button" className="primary" disabled={importing || !anythingSelected} onClick={bringIn}>
            {importing ? words.importing : words.import}
          </button>
        )}
        <button type="button" disabled={importing} onClick={onClose}>
          {totalChoices > 0 ? words.dontImport : t.settings.close}
        </button>
      </div>
    </div>
  );
}

function ItemChoices({ title, items, chosen, disabled, onToggle }: { title: string; items: SettingsItem[]; chosen: string[]; disabled: boolean; onToggle: (id: string) => void }) {
  if (items.length === 0) return null;
  return (
    <fieldset disabled={disabled}>
      <legend>{title}</legend>
      {items.map((item) => (
        <label key={item.id}>
          <input type="checkbox" checked={chosen.includes(item.id)} onChange={() => onToggle(item.id)} />
          <span>
            <span className="transfer-item">{nameOf(item)}</span>
            {item.state === "different" && (
              <span className="transfer-overwrites">
                {item.differs.length > 0 ? words.overwritesFields(item.kind === "plugin-data" ? item.differs.join(", ") : fieldList(item.differs)) : words.overwrites}
              </span>
            )}
            {item.cautions?.map((caution, index) => (
              <CautionLine key={index} caution={caution} />
            ))}
            {item.needs.length > 0 && <span className="transfer-needs">{words.needsValue(item.needs.join(", "))}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function CautionLine({ caution }: { caution: SettingsCaution }) {
  switch (caution.kind) {
    case "prelaunch":
      return (
        <span className="transfer-caution">
          {words.cautions.prelaunch} <code>{caution.command}</code>
        </span>
      );
    case "env-command":
      return (
        <span className="transfer-caution">
          {words.cautions.envCommand(caution.variable)} <code>{caution.command}</code>
        </span>
      );
    case "worktree-setup":
      return (
        <span className="transfer-caution">
          {words.cautions.worktreeSetup} <code>{caution.command}</code>
        </span>
      );
    case "sandbox-setup":
      return (
        <span className="transfer-caution">
          {words.cautions.sandboxSetup} <code>{caution.commands.join("\n")}</code>
        </span>
      );
    case "bypass-permissions":
      return <span className="transfer-caution">{words.cautions.bypassPermissions}</span>;
    case "sandbox-off":
      return <span className="transfer-caution">{words.cautions.sandboxOff}</span>;
    case "sandbox-work-freely":
      return <span className="transfer-caution">{words.cautions.sandboxWorkFreely}</span>;
    case "sandbox-base-image":
      return (
        <span className="transfer-caution">
          {words.cautions.sandboxBaseImage} <code>{caution.image}</code>
        </span>
      );
    case "sandbox-starts-afresh":
      return (
        <span className="transfer-caution">
          {caution.stopsTurn ? t.shell.workspaceSandbox.stopsAndStartsAfresh(caution.count) : t.shell.workspaceSandbox.startsAfresh(caution.count)}
        </span>
      );
    case "plugin-auto-update":
      return <span className="transfer-caution">{words.cautions.pluginAutoUpdate}</span>;
    case "plugin-updates-by-itself":
      return <span className="transfer-caution">{words.cautions.pluginUpdatesByItself}</span>;
    case "plugin-data":
      return <span className="transfer-caution">{caution.text}</span>;
  }
}

function ImportReport({ report: { added, overwritten, problems }, shortcutsImported }: { report: SettingsImportReport; shortcutsImported: "new" | "different" | null }) {
  const broughtIn = [...added, ...overwritten];
  const addedCount = added.length + (shortcutsImported === "new" ? 1 : 0);
  const overwrittenCount = overwritten.length + (shortcutsImported === "different" ? 1 : 0);
  const counts = [...(addedCount > 0 ? [words.added(addedCount)] : []), ...(overwrittenCount > 0 ? [words.overwritten(overwrittenCount)] : [])];
  return (
    <div className="transfer-plan" role="status">
      <p>{counts.length > 0 ? counts.join(", ") : words.nothingImported}</p>
      {broughtIn
        .filter(({ needs }) => needs.length > 0)
        .map((item) => (
          <p key={item.id} className="transfer-needs">
            {nameOf(item)}: {words.needsValue(item.needs.join(", "))}
          </p>
        ))}
      <Problems problems={problems} />
    </div>
  );
}

function MissingPlugin({ plugin: { name, repository, branch, commit } }: { plugin: PluginToInstall }) {
  const [step, setStep] = useState<"idle" | "cloning" | "installed" | "waits-for-restart" | PluginOffer>("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const offer = async () => {
    setStep("cloning");
    setProblem(null);
    const offered = await offerPlugin((requestId) => ({ type: "plugins.offer", requestId, url: repository, branch }));
    setStep(offered.offer ?? "idle");
    setProblem(offered.problem);
  };
  const settled = (outcome: Settled) => {
    const installed = typeof step === "object" && startsOnceInstalled(step) ? "installed" : "waits-for-restart";
    setStep(outcome.agreed && !outcome.problem ? installed : "idle");
    setProblem(outcome.problem);
  };
  return (
    <li>
      <span className="transfer-item">{name}</span>
      <span className="transfer-repository">{repository}</span>
      {step === "installed" || step === "waits-for-restart" ? (
        <span className="plugin-status">{step === "installed" ? words.pluginInstalled : words.pluginInstalledForNextStart}</span>
      ) : (
        typeof step !== "object" && (
          <button type="button" aria-label={`${t.plugins.install}: ${name}`} disabled={step === "cloning"} onClick={offer}>
            {step === "cloning" ? t.plugins.cloning : t.plugins.install}
          </button>
        )
      )}
      {typeof step === "object" && (
        <>
          {commit && !step.commit.startsWith(commit) && <p className="hint transfer-warning">{words.otherCommit(commit)}</p>}
          <PluginConsent question={t.plugins.installQuestion(step.title)} offers={[step]} agree={t.plugins.install} decline={t.plugins.dontInstall} onSettled={settled} />
        </>
      )}
      {problem && <pre className="plugin-output">{problem}</pre>}
    </li>
  );
}

function ConfigFile({ status }: { status: ConfigFileStatus | null }) {
  return (
    <SettingsSection title={words.configTitle} scope="host" hint={words.configHint} aria-label={words.configTitle}>
      {status === null ? (
        <p>{words.configOff}</p>
      ) : (
        <>
          <p>
            <code>{status.path}</code>
          </p>
          <p>{status.found ? words.configRead(status.added.length, status.overwritten.length, status.same.length) : words.configNotFound}</p>
          <Problems problems={status.problems} />
        </>
      )}
    </SettingsSection>
  );
}

function Problems({ problems }: { problems: HostProblem[] }) {
  if (problems.length === 0) return null;
  return (
    <ul className="form-errors">
      {problems.map((problem) => problemText(problem, t.problems)).map((text) => (
        <li key={text}>{text}</li>
      ))}
    </ul>
  );
}

const Problem = ({ text }: { text: string | null }) =>
  text === null ? null : (
    <p className="transfer-problem" role="alert">
      {text}
    </p>
  );
