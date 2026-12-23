import { useEffect } from "react";
import { isEveryGrantGiven, type ComputerGrants, type ComputerSetupRequest, type ComputerStatus } from "../shared/computer-setup.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { connection } from "./connection.ts";
import { CopyButton } from "./CopyButton.tsx";
import { formatNumber, t } from "./i18n/index.ts";
import { problemText } from "./problem-text.ts";
import { SettingsSection, useSettingRow } from "./SettingsSection.tsx";

const words = t.computer;
const CHECK_AGAIN_MS = 3_000;

const ask = (request: ComputerSetupRequest) => connection.send(request);

const megabytes = (bytes: number) => formatNumber(bytes / 1e6, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

const waitsForGrants = ({ grants }: ComputerStatus) => grants !== null && !isEveryGrantGiven(grants);

function NotSetUp({ status: { driver, downloadBytes } }: { status: ComputerStatus }) {
  return (
    <>
      <div className="computer-row">
        <button type="button" onClick={() => ask({ type: "computer.set-up" })}>
          {driver.state === "failed" ? words.tryAgain : words.setUp(megabytes(downloadBytes))}
        </button>
      </div>
      {driver.state === "failed" && (
        <p className="computer-problem" role="alert">
          {problemText(driver.problem, t.problems)}
        </p>
      )}
      <p className="hint">{words.about}</p>
    </>
  );
}

function Downloading({ done, total }: { done: number; total: number }) {
  return (
    <div className="computer-row">
      <span>{words.downloading(megabytes(done), megabytes(total))}</span>
      <progress aria-label={words.settingUp} value={done} max={total} />
      <button type="button" onClick={() => ask({ type: "computer.cancel" })}>
        {words.cancel}
      </button>
    </div>
  );
}

function Grant({ grant, given, addedByHand }: { grant: keyof ComputerGrants; given: boolean; addedByHand: boolean }) {
  const name = (addedByHand ? words.grantsNewMac : words.grants)[grant];
  return (
    <li data-grant={grant}>
      <div className="computer-grant-header">
        <span className="computer-grant-name">
          {name} <span className="hint">{words.grantsFor[grant]}</span>
        </span>
        <span className="computer-state" data-state={given ? "ready" : "waiting"}>
          {given ? words.given : words.missing}
        </span>
        {!given && (
          <button type="button" aria-label={words.openSystemSettingsFor(name)} onClick={() => ask({ type: "computer.show-grant", grant })}>
            {words.openSystemSettings}
          </button>
        )}
      </div>
      {!given && addedByHand && (
        <ol className="computer-steps">
          {words.grantSteps[grant].map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      )}
    </li>
  );
}

function MissingGrants({ grants, addedByHand, driverAppPath }: { grants: ComputerGrants; addedByHand: boolean; driverAppPath: string | null }) {
  return (
    <>
      <h4>{words.grantsTitle}</h4>
      {addedByHand && (
        <div className="computer-app-helper">
          <p className="hint">{words.addByHand}</p>
          <div className="computer-app-actions">
            {driverAppPath && (
              <>
                <code className="computer-app-path">{driverAppPath}</code>
                <CopyButton text={driverAppPath} label={words.copyPath} />
              </>
            )}
            <button type="button" onClick={() => ask({ type: "computer.show-driver" })}>
              {words.showDriver}
            </button>
          </div>
          <p className="hint">{words.pickDriverHint}</p>
        </div>
      )}
      <ul className="computer-grants">
        <Grant grant="accessibility" given={grants.accessibility} addedByHand={addedByHand} />
        <Grant grant="screenRecording" given={grants.screenRecording} addedByHand={addedByHand} />
      </ul>
      {!addedByHand && (
        <ol className="computer-steps">
          <li>{words.turnOnDriver}</li>
        </ol>
      )}
      <p className="hint">{words.movesOn}</p>
    </>
  );
}

function stateOf({ on, problem, grants, system }: ComputerStatus): keyof typeof words.states {
  if (!on) return "off";
  if (problem) return "problem";
  return system === "macos" && grants === null ? "checking" : "ready";
}

function Installed({ status }: { status: ComputerStatus }) {
  const row = useSettingRow();
  const state = stateOf(status);
  return (
    <>
      <div className="computer-row" {...row(words.allow)}>
        <label>
          <input type="checkbox" checked={status.on} onChange={(event) => ask({ type: "computer.switch", on: event.target.checked })} />
          {words.allow}
        </label>
        <span className="computer-state" data-state={state}>
          {words.states[state]}
        </span>
      </div>
      {status.on && status.problem && (
        <p className="computer-problem" role="alert">
          {problemText(status.problem, t.problems)}
        </p>
      )}
      {state === "ready" && status.system === "macos" && status.grantsAddedByHand && <p className="hint">{words.firstLookPrompt}</p>}
      <p className="hint">{words.caution}</p>
    </>
  );
}

function Remove({ system }: { system: ComputerStatus["system"] }) {
  return (
    <>
      <h4>{words.remove}</h4>
      <ConfirmButton className="danger" label={words.remove} armedText={words.confirmRemove} armedHint={words.confirmRemoveHint} onConfirm={() => ask({ type: "computer.remove" })}>
        {words.remove}
      </ConfirmButton>
      <p className="hint">{system === "macos" ? words.removeHintMac : words.removeHint}</p>
    </>
  );
}

/** Asks when the page opens, as a permission can have been taken back since, and goes on asking while something is missing. */
function useChecked(status: ComputerStatus) {
  const canCheck = status.driver.state === "installed" && status.on;
  const waits = canCheck && (waitsForGrants(status) || status.problem !== null);
  useEffect(() => {
    if (canCheck) ask({ type: "computer.check" });
  }, [canCheck]);
  useEffect(() => {
    if (!waits) return;
    const again = setInterval(() => ask({ type: "computer.check" }), CHECK_AGAIN_MS);
    return () => clearInterval(again);
  }, [waits]);
}

function Setup({ status }: { status: ComputerStatus }) {
  const { driver, on, grants, grantsAddedByHand, driverAppPath, system } = status;
  switch (driver.state) {
    case "unsupported":
      return <p className="hint">{words.unsupported}</p>;
    case "not-installed":
    case "failed":
      return <NotSetUp status={status} />;
    case "installing":
      return <Downloading {...driver} />;
    case "installed":
      return (
        <>
          {on && grants && waitsForGrants(status) ? <MissingGrants grants={grants} addedByHand={grantsAddedByHand} driverAppPath={driverAppPath} /> : <Installed status={status} />}
          <Remove system={system} />
        </>
      );
  }
}

function searchableWords(status: ComputerStatus): string[] {
  if (status.driver.state !== "installed") return [];
  const { on, grants, grantsAddedByHand, system } = status;
  if (on && grants && waitsForGrants(status)) {
    const names = grantsAddedByHand ? words.grantsNewMac : words.grants;
    return [
      words.grantsTitle,
      names.accessibility,
      names.screenRecording,
      words.grantsFor.accessibility,
      words.grantsFor.screenRecording,
      words.showDriver,
      ...(grantsAddedByHand ? [words.copyPath, words.pickDriverHint, ...words.grantSteps.accessibility, ...words.grantSteps.screenRecording] : [words.turnOnDriver]),
    ];
  }
  return stateOf(status) === "ready" && system === "macos" && grantsAddedByHand ? [words.firstLookPrompt] : [];
}

export function ComputerSettings({ status }: { status: ComputerStatus }) {
  useChecked(status);
  return (
    <SettingsSection title={words.title} scope="host" experimental hint={words.intro} foundAlsoBy={searchableWords(status)} className="computer-settings">
      <Setup status={status} />
    </SettingsSection>
  );
}
