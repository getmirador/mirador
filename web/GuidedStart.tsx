import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  hasStarterProfile,
  starterAccounts,
  type AccountState,
  type DownloadProgress,
  type GuidedStart as Run,
  type GuidedStartStep,
  type StarterAccount,
} from "../shared/guided-start.ts";
import type { Profile } from "../shared/model.ts";
import { connection } from "./connection.ts";
import { CopyButton } from "./CopyButton.tsx";
import { t } from "./i18n/index.ts";
import { problemText } from "./problem-text.ts";
import { FirstProfile } from "./Profiles.tsx";
import type { AppState } from "./state.ts";
import { isWindowsPath } from "./workspace-folder.ts";

const words = t.guidedStart;

const officialPrograms: Record<StarterAccount, { program: string; vendor: string }> = {
  chatgpt: { program: "Codex", vendor: "OpenAI" },
  claude: { program: "Claude Code", vendor: "Anthropic" },
  google: { program: "Antigravity", vendor: "Google" },
  copilot: { program: "Copilot", vendor: "GitHub" },
  free: { program: "opencode", vendor: "Anomaly" },
};

/**
 * What the main pane shows the owner with no profile yet: they pick the account they have, or set up by hand. Nothing
 * until the host's snapshot says who the page is, as it may bring profiles.
 */
export function FirstSteps({ state, byHand, onByHand }: { state: AppState; byHand: boolean; onByHand: (byHand: boolean) => void }) {
  if (state.you === null) return null;
  if (byHand) return <FirstProfile installedAgents={state.installedAgents} conversations={state.conversations} onBack={() => onByHand(false)} />;
  return <GuidedStart accounts={state.guidedAccounts} run={state.guidedStart} hostIsWindows={isWindowsPath(state.homeDir)} onByHand={() => onByHand(true)} />;
}

/** The host tells only the pages that asked, so this asks again on each new connection. */
function useGuidedStartFollowed() {
  useEffect(() => {
    const look = () => void connection.send({ type: "guided-start.look" });
    look();
    return connection.onStatus((status) => {
      if (status === "open") look();
    });
  }, []);
}

const begin = (account: StarterAccount, { signInAgain }: { signInAgain?: boolean } = {}) =>
  connection.send({ type: "guided-start.begin", account, ...(signInAgain && { signInAgain: true }) });

const titleOf = (account: StarterAccount) => (account === "free" ? words.tryWithoutAccount : words.settingUp(words.accounts[account].name));

/** "None of these" stays last; above it, what is nearest to ready comes first. */
const distanceFromReady = ({ account, installed, signedIn }: AccountState) => (account === "free" ? 3 : installed && signedIn ? 0 : installed ? 1 : 2);

export function GuidedStart({
  accounts,
  run,
  hostIsWindows,
  onByHand,
  profiles,
  inProfiles = false,
  onReady,
}: {
  accounts: AccountState[];
  run: Run | null;
  hostIsWindows: boolean;
  onByHand?: () => void;
  profiles?: Profile[];
  inProfiles?: boolean;
  onReady?: (profileId: string, account: StarterAccount) => void;
}) {
  useGuidedStartFollowed();
  const [chosen, setChosen] = useState<StarterAccount | null>(null);
  const watchingRun = useRef(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const start = (account: StarterAccount, options: { signInAgain?: boolean } = {}) => begin(account, options);
  useEffect(() => {
    if (!run || run.step.phase === "failed") {
      watchingRun.current = false;
      return;
    }
    if (run.step.phase !== "ready") {
      watchingRun.current = true;
      return;
    }
    if (watchingRun.current) {
      watchingRun.current = false;
      setChosen(null);
      onReadyRef.current?.(run.step.profileId, run.account);
    }
  }, [run]);
  const stateOf = (account: StarterAccount) => accounts.find((state) => state.account === account) ?? { account, installed: false, signedIn: null };
  const chooseAnother = () => {
    setChosen(null);
    connection.send({ type: "guided-start.cancel" });
  };
  const choose = ({ account, installed, signedIn }: AccountState) =>
    !inProfiles && account !== "free" && installed && signedIn ? start(account) : setChosen(account);
  const downloadText = (account: StarterAccount) => {
    const { program, vendor } = officialPrograms[account];
    return (
      <>
        <p>{words.downloads(program, vendor)}</p>
        {account === "copilot" && hostIsWindows && <p>{words.windowsPermission}</p>}
      </>
    );
  };
  const page = () => {
    if (run && run.step.phase !== "ready") {
      return run.step.phase === "failed" ? (
        <Failed account={run.account} step={run.step} onRetry={() => start(run.account, { signInAgain: run.signInAgain })} onChooseAnother={chooseAnother} />
      ) : (
        <Progress account={run.account} step={run.step} downloadText={downloadText(run.account)} onChooseAnother={chooseAnother} />
      );
    }
    if (chosen) {
      return (
        <Plan
          state={stateOf(chosen)}
          profiles={profiles}
          inProfiles={inProfiles}
          downloadText={downloadText(chosen)}
          onBegin={(options) => start(chosen, options)}
          onBack={() => setChosen(null)}
        />
      );
    }
    const nearestFirst = starterAccounts.map(stateOf).sort((a, b) => distanceFromReady(a) - distanceFromReady(b));
    return <Accounts accounts={nearestFirst} profiles={profiles} inProfiles={inProfiles} onChoose={choose} onByHand={onByHand} />;
  };
  return (
    <div className={inProfiles ? "guided in-profiles" : "guided"}>
      <div className="guided-column">{page()}</div>
    </div>
  );
}

function Accounts({
  accounts,
  profiles,
  inProfiles,
  onChoose,
  onByHand,
}: {
  accounts: AccountState[];
  profiles?: Profile[];
  inProfiles: boolean;
  onChoose: (state: AccountState) => void;
  onByHand?: () => void;
}) {
  return (
    <>
      <h2>{inProfiles ? words.addHeading : words.question}</h2>
      <p>{inProfiles ? words.addIntro : words.intro}</p>
      <ul className="guided-accounts">
        {accounts.map((state) => {
          const { account, installed, signedIn } = state;
          const badge = installed && signedIn ? words.signedIn : installed ? words.installed : null;
          const hasProfile = inProfiles && Boolean(profiles && hasStarterProfile(profiles, account));
          return (
            <li key={account}>
              <button type="button" className="guided-account" data-account={account} onClick={() => onChoose(state)}>
                <span className="guided-account-name">{words.accounts[account].name}</span>
                <span className="guided-account-line">{words.accounts[account].line}</span>
                {(badge || hasProfile) && (
                  <span className="guided-badges">
                    {badge && <span className={signedIn ? "guided-badge ready" : "guided-badge"}>{badge}</span>}
                    {hasProfile && <span className="guided-badge ready">{words.profileSetUp}</span>}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {onByHand && (
        <button type="button" className="link" onClick={onByHand}>
          {words.developer}
        </button>
      )}
    </>
  );
}

function Plan({
  state,
  profiles,
  inProfiles,
  downloadText,
  onBegin,
  onBack,
}: {
  state: AccountState;
  profiles?: Profile[];
  inProfiles: boolean;
  downloadText: ReactNode;
  onBegin: (options?: { signInAgain?: boolean }) => void;
  onBack: () => void;
}) {
  const { account, installed, signedIn } = state;
  if (inProfiles) {
    const hasProfile = Boolean(profiles && hasStarterProfile(profiles, account));
    const alreadySignedIn = account !== "free" && installed && signedIn === true;
    const downloadStep = (
      <li>
        <h3>{words.download}</h3>
        {downloadText}
      </li>
    );
    const signInStep = (
      <li>
        <h3>{words.signInStep}</h3>
        <p>{words.signInText}</p>
      </li>
    );
    if (account === "free") {
      const label = !installed ? words.downloadAndAdd : hasProfile ? words.checkAgain : words.addProfile;
      return (
        <>
          <h2>{titleOf(account)}</h2>
          <p>{words.freeNotice}</p>
          <ol className="guided-steps">{!installed && downloadStep}</ol>
          <div className="guided-actions">
            <button type="button" className="primary" autoFocus onClick={() => onBegin()}>
              {label}
            </button>
            <button type="button" onClick={onBack}>
              {words.chooseAnother}
            </button>
          </div>
        </>
      );
    }
    if (alreadySignedIn) {
      if (!hasProfile) {
        return (
          <>
            <h2>{titleOf(account)}</h2>
            <p>{words.alreadySignedInAdd}</p>
            <div className="guided-actions">
              <button type="button" className="primary" autoFocus onClick={() => onBegin()}>
                {words.addProfile}
              </button>
              <button type="button" onClick={() => onBegin({ signInAgain: true })}>
                {words.signInAgain}
              </button>
              <button type="button" onClick={onBack}>
                {words.chooseAnother}
              </button>
            </div>
          </>
        );
      }
      return (
        <>
          <h2>{titleOf(account)}</h2>
          <p>{words.alreadySetUp}</p>
          <ol className="guided-steps">{signInStep}</ol>
          <div className="guided-actions">
            <button type="button" className="primary" autoFocus onClick={() => onBegin({ signInAgain: true })}>
              {words.signInAgain}
            </button>
            <button type="button" onClick={onBack}>
              {words.chooseAnother}
            </button>
          </div>
        </>
      );
    }
    if (!installed) {
      return (
        <>
          <h2>{titleOf(account)}</h2>
          <ol className="guided-steps">
            {downloadStep}
            {signInStep}
          </ol>
          <div className="guided-actions">
            <button type="button" className="primary" autoFocus onClick={() => onBegin()}>
              {words.downloadAndSignIn}
            </button>
            <button type="button" onClick={onBack}>
              {words.chooseAnother}
            </button>
          </div>
        </>
      );
    }
    return (
      <>
        <h2>{titleOf(account)}</h2>
        <ol className="guided-steps">{signInStep}</ol>
        <div className="guided-actions">
          <button type="button" className="primary" autoFocus onClick={() => onBegin({ signInAgain: hasProfile })}>
            {hasProfile && signedIn === null ? words.signInAgain : words.signIn}
          </button>
          <button type="button" onClick={onBack}>
            {words.chooseAnother}
          </button>
        </div>
      </>
    );
  }
  const downloads = !installed;
  const signsIn = account !== "free" && !(installed && signedIn);
  const beginLabel = signsIn ? (downloads ? words.downloadAndSignIn : words.signIn) : downloads ? words.downloadAndStart : words.start;
  return (
    <>
      <h2>{titleOf(account)}</h2>
      {account === "free" && <p>{words.freeNotice}</p>}
      <ol className="guided-steps">
        {downloads && (
          <li>
            <h3>{words.download}</h3>
            {downloadText}
          </li>
        )}
        {signsIn && (
          <li>
            <h3>{words.signInStep}</h3>
            <p>{words.signInText}</p>
          </li>
        )}
      </ol>
      <div className="guided-actions">
        <button type="button" className="primary" autoFocus onClick={() => onBegin()}>
          {beginLabel}
        </button>
        <button type="button" onClick={onBack}>
          {words.chooseAnother}
        </button>
      </div>
    </>
  );
}

type RunningStep = Exclude<GuidedStartStep, { phase: "failed" | "ready" }>;

const busyLineOf: Record<RunningStep["phase"], string> = { installing: words.downloading, "signing-in": words.waitingForSignIn, checking: words.checking };

function Progress({ account, step, downloadText, onChooseAnother }: { account: StarterAccount; step: RunningStep; downloadText: ReactNode; onChooseAnother: () => void }) {
  const downloaded = step.phase === "installing" && step.download === "done";
  const busyLine = downloaded ? words.installing : busyLineOf[step.phase];
  return (
    <>
      <h2>{titleOf(account)}</h2>
      {step.phase === "installing" && (
        <>
          <h3>{words.download}</h3>
          {downloadText}
        </>
      )}
      {step.phase === "signing-in" && (
        <>
          <h3>{words.signInStep}</h3>
          <p>{words.signInText}</p>
        </>
      )}
      <p className="guided-busy" role="status">
        {busyLine}
      </p>
      {step.phase === "installing" && <InstallBar download={step.download} label={busyLine} />}
      {step.phase === "signing-in" && <SignInHelp step={step} />}
      <div className="guided-actions">
        <button type="button" onClick={onChooseAnother}>
          {words.chooseAnother}
        </button>
      </div>
    </>
  );
}

/** Without a value the bar moves, for as long as no percentage is known. */
function InstallBar({ download, label }: { download: DownloadProgress | undefined; label: string }) {
  const percent = typeof download === "number" ? download : undefined;
  return (
    <div className="guided-progress">
      <progress aria-label={label} max={100} value={percent} />
      {percent !== undefined && <span>{`${percent}%`}</span>}
    </div>
  );
}

function SignInHelp({ step }: { step: Extract<GuidedStartStep, { phase: "signing-in" }> }) {
  const [pasted, setPasted] = useState("");
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!pasted.trim()) return;
    connection.send({ type: "guided-start.paste-code", code: pasted });
    setPasted("");
  };
  return (
    <>
      {step.code && (
        <div className="guided-code" aria-live="polite">
          <p>{words.enterCode}</p>
          <strong>{step.code}</strong>
        </div>
      )}
      {step.link && (
        <p className="guided-link">
          <span>{words.noPageOpened}</span>
          <a href={step.link} target="_blank" rel="noreferrer">
            {words.openSignInPage}
          </a>
          <CopyButton text={step.link} label={words.copyLink} />
        </p>
      )}
      {step.takesCode && (
        <form className="guided-paste" onSubmit={send}>
          <label>
            {words.pasteCode}
            <input value={pasted} onChange={(event) => setPasted(event.target.value)} autoComplete="off" spellCheck={false} />
          </label>
          <button type="submit" disabled={!pasted.trim()}>
            {words.sendCode}
          </button>
        </form>
      )}
    </>
  );
}

function Failed({
  account,
  step,
  onRetry,
  onChooseAnother,
}: {
  account: StarterAccount;
  step: Extract<GuidedStartStep, { phase: "failed" }>;
  onRetry: () => void;
  onChooseAnother: () => void;
}) {
  const title = { install: words.downloadFailed, "sign-in": words.signInFailed, check: words.checkFailed }[step.during];
  const advice =
    step.problem ? problemText(step.problem, t.problems) : { install: words.checkConnection, "sign-in": null, check: words.tryOrChoose }[step.during];
  return (
    <>
      <h2>{titleOf(account)}</h2>
      <div role="alert">
        <h3>{title}</h3>
        {advice && <p>{advice}</p>}
      </div>
      <div className="guided-actions">
        <button type="button" className="primary" autoFocus onClick={onRetry}>
          {words.tryAgain}
        </button>
        <button type="button" onClick={onChooseAnother}>
          {words.chooseAnother}
        </button>
      </div>
      <details className="guided-log">
        <summary>{words.whatProgramSaid}</summary>
        <pre>{step.log}</pre>
      </details>
    </>
  );
}
