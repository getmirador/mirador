import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const MACOS_GIT_SHIM = "/usr/bin/git";
const MACOS_XCODE_SELECT = "/usr/bin/xcode-select";
let darwinGitPath: string | null | undefined;

export interface GitResolution {
  platform?: NodeJS.Platform;
  which?: (program: string, path?: string) => string | null;
  findWithXcrun?: () => string | null;
  exists?: (path: string) => boolean;
}

let seenDeveloperTools = false;

/** Only a yes is kept, as a Mac without them may get them while the host runs. */
function hasDeveloperTools() {
  seenDeveloperTools ||= Bun.spawnSync([MACOS_XCODE_SELECT, "-p"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  return seenDeveloperTools;
}

function findDarwinGit(): string | null {
  const found = Bun.spawnSync(["xcrun", "--find", "git"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const path = found.exitCode === 0 ? found.stdout.toString().trim() : "";
  return path || null;
}

/**
 * The git binary to spawn. On macOS `/usr/bin/git` is an `xcrun` shim that adds ~30 ms per call; when `git` on PATH is
 * that shim, resolve the real binary behind it once so repeated git calls bypass the shim. Any other `git` on PATH
 * (such as Homebrew's, a custom PATH, or non-macOS) stays `"git"`.
 */
export function resolveGitBinary(
  env?: Record<string, string | undefined>,
  { platform = process.platform, which = (program, path) => Bun.which(program, path === undefined ? undefined : { PATH: path }), findWithXcrun = findDarwinGit, exists = existsSync }: GitResolution = {},
): string {
  if (platform !== "darwin") return "git";
  if (which("git", env?.PATH) !== MACOS_GIT_SHIM) return "git";
  const resolved = findWithXcrun();
  return resolved && resolved !== MACOS_GIT_SHIM && exists(resolved) ? resolved : "git";
}

/** Cached `resolveGitBinary` for the running host. */
export function resolvedGit(env?: Record<string, string | undefined>): string {
  return resolveGitBinary(env, {
    findWithXcrun: () => {
      if (!hasDeveloperTools()) return null;
      if (darwinGitPath === undefined) darwinGitPath = findDarwinGit();
      return darwinGitPath;
    },
  });
}

/**
 * Where it isn't, as on a Windows without Git for Windows, every folder counts as one outside a repository. On a Mac
 * without the developer tools `/usr/bin/git` and `xcrun` are there all the same, but bring up Apple's offer to install them.
 */
export function gitIsInstalled({
  platform = process.platform,
  which = (program) => Bun.which(program, { PATH: process.env.PATH ?? "" }),
  developerTools = hasDeveloperTools,
}: { platform?: NodeJS.Platform; which?: (program: string) => string | null; developerTools?: () => boolean } = {}) {
  const git = which("git");
  if (git === null) return false;
  return platform !== "darwin" || git !== MACOS_GIT_SHIM || developerTools();
}

/** What git exits with outside a repository, and what stands in for its answer where it isn't installed. */
export const WITHOUT_GIT = { stdout: "", said: "Git isn't installed on this computer.", exitCode: 128 };

const PLINK = /(^|[\\/"'\s])(tortoise)?plink(\.exe)?(["'\s]|$)/i;

/** The ssh command with the option that has it fail rather than ask; PuTTY's plink has one of its own. */
const neverAsking = (sshCommand: string) => `${sshCommand} ${PLINK.test(sshCommand) ? "-batch" : "-o BatchMode=yes"}`;

const shellQuoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

/**
 * The `core.sshCommand` of the owner's or the computer's git config. A repository's own is passed over, as it names a
 * program and a sandboxed room's agent may have written it.
 */
export function configuredSshCommand(env: Record<string, string | undefined> = process.env, directory = process.cwd()): string | null {
  const read = Bun.spawnSync([resolvedGit(env), ...GIT_WITHOUT_REPOSITORY_PROGRAMS, "config", "--null", "--show-scope", "--get-all", "core.sshCommand"], { cwd: directory, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const fields = read.stdout.toString().split("\0");
  let command: string | null = null;
  for (let at = 0; at + 1 < fields.length; at += 2) if (fields[at] !== "local" && fields[at] !== "worktree") command = fields[at + 1] || null;
  return command;
}

let ownersSshCommand: { configured: string | null } | undefined;

/** Read once, as nearly every git the host starts asks for it. */
function ownersConfiguredSshCommand() {
  if (!ownersSshCommand && gitIsInstalled()) ownersSshCommand = { configured: configuredSshCommand() };
  return ownersSshCommand?.configured ?? null;
}

/**
 * The ssh git would run for the owner, looked up in git's own order, so that it reaches their keys: on Windows only the
 * system's ssh.exe talks to the system's ssh-agent, and Git for Windows brings another ssh.
 */
export function sshCommandWithoutPrompts(env: Record<string, string | undefined> = process.env, configured: () => string | null = ownersConfiguredSshCommand): string {
  return env.GIT_SSH_COMMAND ?? neverAsking(configured() ?? (env.GIT_SSH ? shellQuoted(env.GIT_SSH) : "ssh"));
}

/** Nobody is there to type a password or a key's passphrase, and a prompt would land in the terminal the host was started from. */
export const environmentWithoutPrompts = () => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: sshCommandWithoutPrompts(),
});

/**
 * A repository's fsmonitor setting names a program git runs on a plain status, in its submodules too, as `-c` reaches
 * them; a sandboxed room's agent may have written one. Mirador's own git never runs it.
 */
export const GIT_WITHOUT_FSMONITOR = ["-c", "core.fsmonitor=false"];

/** What Mirador's own git runs with when it only looks or works in the background: neither fsmonitor nor any hook. */
export const GIT_WITHOUT_REPOSITORY_PROGRAMS = [...GIT_WITHOUT_FSMONITOR, "-c", "core.hooksPath=/dev/null"];

/** What a commit, land, pull or worktree the owner asked for runs with: their hooks, as their own git would. */
export const GIT_WITH_OWNERS_HOOKS = GIT_WITHOUT_FSMONITOR;

/**
 * Git takes its config from the folder a repository's `.git/commondir` names, which a sandboxed room's VM can write;
 * naming the repository's own `.git` folder as its common folder keeps git from reading that file. A `.git` file, a
 * linked worktree's or a submodule's, is left to git, and a `.git` folder without a HEAD is passed over, as git does.
 */
export function ownCommonFolderOf(directory: string): { GIT_COMMON_DIR?: string } {
  for (let folder = resolve(directory); ; folder = dirname(folder)) {
    const gitEntry = statSync(join(folder, ".git"), { throwIfNoEntry: false });
    if (gitEntry?.isFile()) return {};
    if (gitEntry?.isDirectory() && statSync(join(folder, ".git", "HEAD"), { throwIfNoEntry: false })) return { GIT_COMMON_DIR: join(folder, ".git") };
    if (dirname(folder) === folder) return {};
  }
}

/**
 * The repository as its commits were made: its own common folder, and objects as written, never what a replace ref,
 * which a sandboxed room's agent may add, shows in their place, so a diff can't show harmless content for harmful.
 */
export const repositoryAsCommitted = (directory: string) => ({ ...ownCommonFolderOf(directory), GIT_NO_REPLACE_OBJECTS: "1" });

/** The environment Mirador's own git runs with in `directory`: no prompts, and the repository as committed. */
export const gitEnvironmentFor = (directory: string) => ({ ...environmentWithoutPrompts(), ...repositoryAsCommitted(directory) });
