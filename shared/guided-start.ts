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

export type GuidedStart = { account: StarterAccount; step: GuidedStartStep };
