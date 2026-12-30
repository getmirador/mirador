import type { HostProblem } from "./host-problems.ts";
import type { HarnessId } from "./model.ts";

/** An account a newcomer may already have; "free" is for those with none of them. */
export type StarterAccount = "chatgpt" | "claude" | "google" | "copilot" | "free";

export const starterAccounts: StarterAccount[] = ["chatgpt", "claude", "google", "copilot", "free"];

/** The agents whose programs the first screen installs. */
export type StarterHarness = Extract<HarnessId, "codex" | "claude" | "antigravity" | "copilot" | "opencode">;

export const harnessOfAccount: Record<StarterAccount, StarterHarness> = {
  chatgpt: "codex",
  claude: "claude",
  google: "antigravity",
  copilot: "copilot",
  free: "opencode",
};

export type AccountState = {
  account: StarterAccount;
  installed: boolean;
  /** null while not known yet, or where it could not be told. */
  signedIn: boolean | null;
};

export type SignInPrompt = {
  /** The sign-in page, for where no browser opened by itself. */
  link: string | null;
  /** The device code to enter on that page. */
  code: string | null;
  /** The page may hand the user a code for Mirador to give the program. */
  takesCode: boolean;
};

/** A percentage from 1 to 99, then "done" while the installer goes on without one. */
export type DownloadProgress = number | "done";

export type GuidedStartStep =
  | { phase: "installing"; download?: DownloadProgress }
  | { phase: "checking" }
  | ({ phase: "signing-in" } & SignInPrompt)
  | { phase: "ready"; profileId: string }
  | { phase: "failed"; during: "install" | "sign-in" | "check"; problem?: HostProblem; message: string; log: string };

export type GuidedStart = { account: StarterAccount; step: GuidedStartStep; signInAgain?: boolean };

/** opencode's one free model whose provider says it keeps nothing and learns from nothing sent to it. */
export const FREE_MODEL = "opencode/deepseek-v4.1-flash-free";

const [FREE_MODEL_PROVIDER, FREE_MODEL_NAME] = FREE_MODEL.split("/") as [string, string];

/**
 * opencode names conversations with `small_model`, which would otherwise send their text to another free model. Left to
 * think, even at its lowest effort, the model can spend minutes and all of its output on that, before it writes anything.
 */
const FREE_MODEL_SETTINGS = {
  model: FREE_MODEL,
  small_model: FREE_MODEL,
  provider: { [FREE_MODEL_PROVIDER]: { models: { [FREE_MODEL_NAME]: { options: { reasoningEffort: "none" } } } } },
};

export const PINNED_FREE_MODEL = `OPENCODE_CONFIG_CONTENT='${JSON.stringify(FREE_MODEL_SETTINGS)}'`;

export type FreeProfileMarks = { harness: HarnessId; freeModel?: boolean; environment: string };

export const isFreeProfile = ({ harness, freeModel, environment }: FreeProfileMarks) =>
  harness === "opencode" && freeModel === true && environment.split(/\r?\n/).includes(PINNED_FREE_MODEL);

export const hasStarterProfile = (profiles: FreeProfileMarks[], account: StarterAccount) =>
  account === "free" ? profiles.some(isFreeProfile) : profiles.some(({ harness }) => harness === harnessOfAccount[account]);
