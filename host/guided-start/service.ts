import * as acp from "@agentclientprotocol/sdk";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import {
  harnessOfAccount,
  starterAccounts,
  type AccountState,
  type DownloadProgress,
  type GuidedStart,
  type GuidedStartStep,
  type SignInPrompt,
  type StarterAccount,
  type StarterHarness,
} from "../../shared/guided-start.ts";
import { HostProblemError, problemOf, type HostProblem } from "../../shared/host-problems.ts";
import type { Profile } from "../../shared/model.ts";
import type { ProfileDraft } from "../../shared/protocol.ts";
import { claudeCommand, isTooOldClaudeCode, refuseTooOldClaudeCode, versionOf } from "../acp/claude-program.ts";
import { isAuthRequiredError } from "../acp/harnesses.ts";
import type { InstallerCommand } from "./installers.ts";
import { downloadPercent, logTail, scrubbed, signInPageIn, withMoreOutput } from "./output.ts";
import { runProgram, type ProgramRun, type ProgramStart } from "./program-run.ts";
import { showsDeviceCode, signInCommand, signInStatusCommand, takesPastedCode, type InstalledAgent, type SigningInHarness } from "./sign-in.ts";
import { freeProfileDraft, isFreeProfile, starterProfileDraft, startsOnFreeModel } from "./starter-profiles.ts";

const INSTALL_TIME_LIMIT_MS = 15 * 60_000;
const SIGN_IN_TIME_LIMIT_MS = 15 * 60_000;
const STATUS_TIME_LIMIT_MS = 30_000;
/** A program fresh from its installer may take its time to start, e.g. while Windows scans it. */
const FIRST_VERSION_TIME_LIMIT_MS = 60_000;
const CHECKS_KEPT_MS = 5_000;

export type GuidedStartDependencies = {
  /** The harness's program where it is installed, with the environment a conversation on a blank profile would get. */
  installedAgent(harness: StarterHarness): InstalledAgent | null;
  /** Null where installing is refused. */
  installerOf(harness: StarterHarness): InstallerCommand | null;
  testProfile(draft: ProfileDraft): Promise<{ configOptions: SessionConfigOption[] }>;
  profiles(): Profile[];
  saveProfile(draft: ProfileDraft): Profile;
  changed(guidedStart: GuidedStart | null): void;
  accountsChanged(accounts: AccountState[]): void;
};

type Tested = { configOptions: SessionConfigOption[] };

type Phase = Extract<GuidedStartStep, { phase: "failed" }>["during"];

type Run = {
  account: StarterAccount;
  signInAgain: boolean;
  cancelled: AbortController;
  during: Phase;
  /** What the current phase's program printed, for the sign-in page and the log. */
  output: string;
  pasted: string[];
  programs: Set<ProgramRun>;
  signingIn: ProgramRun | null;
};

const withStringsScrubbed = (value: unknown, pasted: string[]): unknown => {
  if (typeof value === "string") return scrubbed(value, pasted);
  if (Array.isArray(value)) return value.map((entry) => withStringsScrubbed(entry, pasted));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withStringsScrubbed(entry, pasted)]));
};

const messageOf = (error: unknown) => (error as { message?: string } | null)?.message ?? String(error);

/** A small file arrives at once, at 100%, which is no download to tell of. */
function downloadAfter(shown: DownloadProgress | undefined, percent: number | null): DownloadProgress | undefined {
  if (!percent) return shown;
  if (percent < 100) return percent;
  return shown === undefined ? undefined : "done";
}

/**
 * Takes a newcomer from the account they have to a profile that works: installs the vendor's program where it is
 * missing, signs it in where it is signed out and checks that it answers. One run at a time, owned by the host, so a
 * reload or a second page follows it.
 */
export class GuidedStartService {
  private run: Run | null = null;
  private shown: GuidedStart | null = null;
  private accounts: AccountState[] = [];
  private readonly checks = new Map<StarterAccount, { at: number; state: Promise<AccountState> }>();
  private readonly running = new Set<ProgramRun>();
  /** Settles once the programs of the runs before are gone, as a sign-in left behind holds the port the next one needs. */
  private gone: Promise<unknown> = Promise.resolve();

  constructor(private readonly dependencies: GuidedStartDependencies) {}

  get current() {
    this.forgetReadyWithoutItsProfile();
    return this.shown;
  }

  /** Says at once which programs are installed, and of each whether it is signed in as its check ends; during a run no check gets in its way. */
  look() {
    this.accounts = starterAccounts.map((account) => {
      const installed = this.dependencies.installedAgent(harnessOfAccount[account]) !== null;
      const known = this.accounts.find((state) => state.account === account);
      return { account, installed, signedIn: installed ? (known?.signedIn ?? null) : null };
    });
    this.dependencies.accountsChanged(this.accounts);
    if (this.run) return;
    this.accounts.filter(({ account, installed }) => installed && account !== "free").forEach(({ account }) => void this.checkAndShow(account));
  }

  private async checkAndShow(account: StarterAccount) {
    const checking = this.checkedState(account);
    const state = await checking;
    if (this.checks.get(account)?.state === checking) this.showAccount(state);
  }

  begin(account: StarterAccount, { pageOnHost, signInAgain = false }: { pageOnHost: boolean; signInAgain?: boolean }) {
    this.endRun();
    const run: Run = {
      account,
      signInAgain: signInAgain && account !== "free",
      cancelled: new AbortController(),
      during: "check",
      output: "",
      pasted: [],
      programs: new Set(),
      signingIn: null,
    };
    this.run = run;
    this.show(run, { phase: this.dependencies.installedAgent(harnessOfAccount[account]) ? "checking" : "installing" });
    void this.gone.then(() => this.walk(run, pageOnHost));
  }

  pasteCode(code: string) {
    const line = code.replace(/[\r\n]+/g, "").trim();
    if (!line || !this.run?.signingIn) return;
    this.run.pasted.push(line);
    this.run.signingIn.write(`${line}\n`);
  }

  /** Back to the accounts, of which this run may have installed or signed in one. */
  cancel() {
    this.endRun();
    this.publish(null);
    this.checks.clear();
    this.look();
  }

  async stop() {
    this.endRun();
    await Promise.all([this.gone, ...[...this.running].map((program) => program.stop())]);
  }

  killNow() {
    this.running.forEach((program) => program.killNow());
  }

  private endRun() {
    const run = this.run;
    if (!run) return;
    this.run = null;
    run.cancelled.abort();
    this.gone = Promise.all([this.gone, ...[...run.programs].map((program) => program.stop().catch(() => {}))]);
  }

  private publish(guidedStart: GuidedStart | null) {
    this.shown = guidedStart;
    this.dependencies.changed(guidedStart);
  }

  private show(run: Run, step: GuidedStartStep) {
    if (this.run === run) this.publish({ account: run.account, step, ...(run.signInAgain && { signInAgain: true }) });
  }

  private forgetReadyWithoutItsProfile() {
    const step = this.shown?.step;
    if (step?.phase === "ready" && !this.dependencies.profiles().some(({ id }) => id === step.profileId)) this.shown = null;
  }

  private checkedState(account: StarterAccount) {
    const kept = this.checks.get(account);
    if (kept && Date.now() - kept.at < CHECKS_KEPT_MS) return kept.state;
    const state = this.checkAccount(account);
    this.checks.set(account, { at: Date.now(), state });
    return state;
  }

  private async checkAccount(account: StarterAccount): Promise<AccountState> {
    const harness = harnessOfAccount[account];
    try {
      const agent = await this.presentAgent(harness);
      if (!agent) return { account, installed: false, signedIn: null };
      const { signedIn } = await this.signInState(harness, agent);
      return { account, installed: true, signedIn };
    } catch {
      return { account, installed: true, signedIn: null };
    }
  }

  private showAccount(changed: AccountState) {
    this.accounts = this.accounts.map((state) => (state.account === changed.account ? changed : state));
    this.dependencies.accountsChanged(this.accounts);
  }

  /** The agent where its program is installed and usable: a Claude Code too old for Mirador counts as missing. */
  private async presentAgent(harness: StarterHarness) {
    const agent = this.dependencies.installedAgent(harness);
    if (!agent || harness !== "claude") return agent;
    return isTooOldClaudeCode(await versionOf(agent.program)) ? null : agent;
  }

  private async signInState(harness: StarterHarness, agent: InstalledAgent, run?: Run): Promise<{ signedIn: boolean | null; tested?: Tested }> {
    if (harness === "opencode") return { signedIn: true };
    const status = signInStatusCommand[harness];
    if (status) return { signedIn: await this.exitsZero(status(agent), agent.environment, run) };
    try {
      return { signedIn: true, tested: await this.dependencies.testProfile(starterProfileDraft(harness)) };
    } catch (error) {
      if (isAuthRequiredError(error)) return { signedIn: false };
      throw error;
    }
  }

  private async exitsZero(command: string[], env: Record<string, string>, run?: Run) {
    const status = await this.start({ command, env, timeoutMs: STATUS_TIME_LIMIT_MS }, run).exited;
    return status === null ? null : status === 0;
  }

  private start(start: ProgramStart, run?: Run) {
    const program = runProgram({
      ...start,
      onOutput: (printed) => {
        if (run) run.output = withMoreOutput(run.output, printed);
        start.onOutput?.(printed);
      },
    });
    this.running.add(program);
    run?.programs.add(program);
    void program.exited.then(() => {
      this.running.delete(program);
      run?.programs.delete(program);
    });
    return program;
  }

  /** What a cancelled run was waiting for is never acted on. */
  private async unlessCancelled<T>(run: Run, work: Promise<T>) {
    const result = await work;
    run.cancelled.signal.throwIfAborted();
    return result;
  }

  private async walk(run: Run, pageOnHost: boolean) {
    const harness = harnessOfAccount[run.account];
    try {
      run.cancelled.signal.throwIfAborted();
      const agent = (await this.unlessCancelled(run, this.presentAgent(harness))) ?? (await this.install(run, harness));
      await this.signInAndCheck(run, harness, agent, pageOnHost);
      this.checks.clear();
      if (this.accounts.length > 0) this.showAccount({ account: run.account, installed: true, signedIn: run.account === "free" ? null : true });
      this.show(run, { phase: "ready", profileId: this.profileFor(run.account).id });
    } catch (error) {
      if (!run.cancelled.signal.aborted) this.show(run, this.failure(run, error));
    }
    if (this.run === run) this.run = null;
  }

  private enter(run: Run, during: Phase) {
    run.during = during;
    run.output = "";
  }

  /** The installer's exit status is not to be trusted, so what counts is that its program is there and starts. */
  private async install(run: Run, harness: StarterHarness) {
    this.enter(run, "install");
    this.show(run, { phase: "installing" });
    const installer = this.dependencies.installerOf(harness);
    if (!installer) throw new Error("Installing is turned off: MIRADOR_AGENT_INSTALLERS is off.");
    const installing = this.start({ ...installer, timeoutMs: INSTALL_TIME_LIMIT_MS, onOutput: this.downloadFollower(run) }, run);
    await this.unlessCancelled(run, installing.exited);
    const agent = this.dependencies.installedAgent(harness);
    if (!agent || !(await this.unlessCancelled(run, this.starts(agent, run)))) {
      throw new Error("The installer finished, but its program isn't there or doesn't start.");
    }
    if (harness === "claude") await this.unlessCancelled(run, refuseTooOldClaudeCode(agent.environment));
    return agent;
  }

  private downloadFollower(run: Run) {
    let shown: DownloadProgress | undefined;
    return () => {
      const download = downloadAfter(shown, downloadPercent(run.output));
      if (download === shown || run.during !== "install") return;
      shown = download;
      this.show(run, { phase: "installing", download });
    };
  }

  private async starts({ program, environment }: InstalledAgent, run: Run) {
    const version = this.start({ command: claudeCommand(program, "--version"), env: environment, timeoutMs: FIRST_VERSION_TIME_LIMIT_MS }, run);
    return (await version.exited) === 0;
  }

  private async signInAndCheck(run: Run, harness: StarterHarness, agent: InstalledAgent, pageOnHost: boolean) {
    this.enter(run, "check");
    this.show(run, { phase: "checking" });
    if (harness === "opencode") return this.lastCheck(run, harness, agent);
    if (run.signInAgain) return this.signInThenCheck(run, harness, agent, pageOnHost);
    const { signedIn, tested } = await this.unlessCancelled(run, this.signInState(harness, agent, run));
    if (signedIn === false) return this.signInThenCheck(run, harness, agent, pageOnHost);
    try {
      await this.lastCheck(run, harness, agent, tested);
    } catch (error) {
      // A status can call a sign-in good that the agent itself no longer accepts.
      if (run.cancelled.signal.aborted || !isAuthRequiredError(error)) throw error;
      await this.signInThenCheck(run, harness, agent, pageOnHost);
    }
  }

  private async signInThenCheck(run: Run, harness: SigningInHarness, agent: InstalledAgent, pageOnHost: boolean) {
    await this.signIn(run, harness, agent, pageOnHost);
    this.enter(run, "check");
    this.show(run, { phase: "checking" });
    await this.lastCheck(run, harness, agent);
  }

  private async signIn(run: Run, harness: SigningInHarness, agent: InstalledAgent, pageOnHost: boolean) {
    this.enter(run, "sign-in");
    let prompt: SignInPrompt = { link: null, code: null, takesCode: takesPastedCode(harness) };
    this.show(run, { phase: "signing-in", ...prompt });
    run.signingIn = this.start(
      {
        command: signInCommand[harness](agent, pageOnHost),
        env: agent.environment,
        takesInput: true,
        timeoutMs: SIGN_IN_TIME_LIMIT_MS,
        onOutput: () => {
          const page = signInPageIn(run.output, { showsDeviceCode: showsDeviceCode(harness, pageOnHost) });
          if (page.link === prompt.link && page.code === prompt.code) return;
          prompt = { ...prompt, ...page };
          this.show(run, { phase: "signing-in", ...prompt });
        },
      },
      run,
    );
    const status = await this.unlessCancelled(run, run.signingIn.exited);
    run.signingIn = null;
    if (status !== 0) throw new Error(status === null ? "Signing in didn't finish in time." : `Signing in ended with status ${status}.`);
  }

  /** A new session of the profile: and as Claude Code's adapter opens one signed out too, its own word for Claude. */
  private async lastCheck(run: Run, harness: StarterHarness, agent: InstalledAgent, tested?: Tested) {
    const free = run.account === "free";
    const draft = free ? freeProfileDraft() : starterProfileDraft(harness);
    const { configOptions } = tested ?? (await this.unlessCancelled(run, this.dependencies.testProfile(draft)));
    if (free && !startsOnFreeModel(configOptions)) throw new HostProblemError({ code: "free-model-gone" });
    if (harness !== "claude") return;
    const signedIn = await this.unlessCancelled(run, this.exitsZero(signInStatusCommand.claude!(agent), agent.environment, run));
    if (signedIn !== true) throw acp.RequestError.authRequired();
  }

  private profileFor(account: StarterAccount) {
    const { profiles, saveProfile } = this.dependencies;
    if (account === "free") return profiles().find(isFreeProfile) ?? saveProfile(freeProfileDraft());
    const harness = harnessOfAccount[account];
    const matching = profiles().filter((profile) => profile.harness === harness);
    return matching.find((profile) => !profile.environment.trim()) ?? matching[0] ?? saveProfile(starterProfileDraft(harness));
  }

  private failure(run: Run, error: unknown): GuidedStartStep {
    const { problem } = problemOf(error);
    const message = scrubbed(messageOf(error), run.pasted);
    return {
      phase: "failed",
      during: run.during,
      ...(problem && { problem: withStringsScrubbed(problem, run.pasted) as HostProblem }),
      message,
      log: [logTail(run.output, run.pasted), message].filter(Boolean).join("\n"),
    };
  }
}
