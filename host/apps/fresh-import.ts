import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { HostProblemError } from "../../shared/host-problems.ts";

const TRIAL_SCRIPT = join(import.meta.dir, "trial-import.ts");
export const TRIAL_GIVES_UP_AFTER_MS = 15_000;

export type TrialResult = { loaded: string[] } | { failed: string };

/**
 * The code on disk loads, but not into this host: Bun keeps what it first read of a package.json and of which folders
 * hold node_modules, and no purge reaches that, so a changed layout of dependencies loads only in a new process.
 */
export class NeedsRestart extends Error {}

/**
 * Makes the next import of the host files, in the folder's plugin, get the code as it is on disk now, its dependencies
 * included; whatever imported it before keeps what it got. It loads in a process of its own first, since Bun keeps a
 * module that failed to load and fails it for good, also once its file is fixed.
 */
export async function importAnew(folder: string, hostFiles: string[], givesUpAfterMs = TRIAL_GIVES_UP_AFTER_MS): Promise<void> {
  const loaded = await trialImport(folder, hostFiles, givesUpAfterMs);
  forgetModules(folder, loaded);
  try {
    for (const file of hostFiles) await import(file);
  } catch (error) {
    throw new NeedsRestart(error instanceof Error ? error.message : String(error));
  }
  const elsewhere = loaded.find((module) => !(module in require.cache));
  if (elsewhere) throw new NeedsRestart(`Bun didn't load ${elsewhere}`);
}

/** Those the trial loaded too, since a module that failed to load here isn't listed, yet is kept. */
function forgetModules(folder: string, loaded: string[]) {
  const inside = `${realpathSync(folder)}${sep}`;
  for (const module of [...Object.keys(require.cache).filter((each) => each.startsWith(inside)), ...loaded]) delete require.cache[module];
}

/** The modules of the folder that loading the host files brings; throws why they don't load. */
async function trialImport(folder: string, hostFiles: string[], givesUpAfterMs: number): Promise<string[]> {
  const scratch = mkdtempSync(join(tmpdir(), "mirador-plugin-trial-"));
  const resultFile = join(scratch, "result.json");
  try {
    const trial = Bun.spawn([process.execPath, "--no-env-file", TRIAL_SCRIPT, resultFile, folder, ...hostFiles], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    let gaveUp = false;
    const deadline = setTimeout(() => {
      gaveUp = true;
      trial.kill("SIGKILL");
    }, givesUpAfterMs);
    const exitCode = await trial.exited;
    clearTimeout(deadline);
    if (gaveUp) throw new HostProblemError({ code: "plugin-load-timed-out", seconds: givesUpAfterMs / 1000 });
    const result: TrialResult = await Bun.file(resultFile)
      .json()
      .catch(() => ({ failed: `it stopped while loading (exit code ${exitCode})` }));
    if ("failed" in result) throw new Error(result.failed);
    return result.loaded;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
