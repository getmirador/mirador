import type { StarterHarness } from "../../shared/guided-start.ts";
import { findOpencode, installedHarnesses, launchEnvironment } from "../acp/harnesses.ts";
import type { InstalledAgent } from "./sign-in.ts";

const programIn: Record<StarterHarness, (environment: Record<string, string>) => string | null | undefined> = {
  claude: (environment) => environment.CLAUDE_CODE_EXECUTABLE,
  codex: (environment) => environment.CODEX_PATH,
  copilot: (environment) => environment.COPILOT_PATH,
  antigravity: (environment) => environment.AGY_PATH,
  opencode: (environment) => findOpencode(environment.PATH),
};

/** The program conversations on a blank profile of the harness would run, and the environment they would give it. */
export function installedAgent(harness: StarterHarness, claudeProgramSetting: string): InstalledAgent | null {
  if (!installedHarnesses(claudeProgramSetting).includes(harness)) return null;
  const environment = launchEnvironment(harness, null, claudeProgramSetting);
  const program = programIn[harness](environment);
  return program ? { program, environment } : null;
}
