import type { StarterHarness } from "../../shared/guided-start.ts";
import { claudeCommand } from "../acp/claude-program.ts";

/** The harnesses whose program signs in; opencode's free models need no account. */
export type SigningInHarness = Exclude<StarterHarness, "opencode">;

export type InstalledAgent = { program: string; environment: Record<string, string> };

/**
 * Each program's own sign-in, which opens the page itself. Codex's browser sign-in finishes on the host's localhost,
 * which a browser on another machine can't reach; from there it signs in with a code instead.
 */
export const signInCommand: Record<SigningInHarness, (agent: InstalledAgent, pageOnHost: boolean) => string[]> = {
  codex: ({ program }, pageOnHost) => [program, "login", ...(pageOnHost ? [] : ["--device-auth"])],
  claude: ({ program }) => claudeCommand(program, "auth", "login"),
  copilot: ({ program }) => [program, "login"],
  antigravity: ({ program }) => [program, "acp", "--login"],
};

/** Those whose program says itself whether it is signed in, by its exit code; the others are asked by starting them. */
export const signInStatusCommand: Partial<Record<StarterHarness, (agent: InstalledAgent) => string[]>> = {
  codex: ({ program }) => [program, "login", "status"],
  claude: ({ program }) => claudeCommand(program, "auth", "status"),
};

export const showsDeviceCode = (harness: SigningInHarness, pageOnHost: boolean) => harness === "copilot" || (harness === "codex" && !pageOnHost);

export const takesPastedCode = (harness: SigningInHarness) => harness === "claude" || harness === "antigravity";
