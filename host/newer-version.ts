import { existsSync } from "node:fs";
import { join } from "node:path";
import { isNewerBuild, isNewerVersion, isNightly, NIGHTLY_TAG, releasePage, updatesUrl, type NewerVersion } from "../shared/newer-version.ts";
import { MIRADOR_VERSION } from "../shared/version.ts";
import { environmentWithoutPrompts, GIT_WITH_OWNERS_HOOKS, GIT_WITHOUT_REPOSITORY_PROGRAMS } from "./git-environment.ts";
import { Lookout } from "./lookout.ts";
import { HostProblemError } from "../shared/host-problems.ts";

const GIVE_UP_AFTER_MILLISECONDS = 60_000;

async function git(directory: string, args: string[]) {
  const child = Bun.spawn(["git", ...GIT_WITHOUT_REPOSITORY_PROGRAMS, "-C", directory, ...args], {
    env: environmentWithoutPrompts(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: GIVE_UP_AFTER_MILLISECONDS,
  });
  const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (exitCode !== 0) throw new HostProblemError({ code: "newer-version-git-failed", command: args[0]!, exitCode });
  return output.trim();
}

/** Fetches only the branch the checkout follows, so refs that other tools keep on the same remote stay as they are. */
export async function newerCommits(checkout: string, fetching: boolean): Promise<NewerVersion | null> {
  const branch = await git(checkout, ["symbolic-ref", "--quiet", "HEAD"]);
  const [remote, remoteBranch, upstream] = (await git(checkout, ["for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream:short)", branch])).split("\t");
  if (!remote || !remoteBranch || !upstream) return null;
  if (fetching)
    await git(checkout, ["fetch", "--quiet", "--no-tags", remote, remoteBranch]).catch(() => {
      throw new HostProblemError({ code: "newer-version-fetch-failed", upstream });
    });
  const commits = Number(await git(checkout, ["rev-list", "--count", "HEAD..@{upstream}"]));
  if (commits === 0) return null;
  return { kind: "checkout", commits, upstream, upstreamCommit: await git(checkout, ["rev-parse", "@{upstream}"]) };
}

/**
 * Pulls the checkout's upstream into it, fast-forward only, so its own commits and uncommitted work are never rewritten;
 * git's own error shows when it can't, and so does the reason git could not even start.
 */
export async function pullCheckout(checkout: string): Promise<string | null> {
  try {
    const child = Bun.spawn(["git", ...GIT_WITH_OWNERS_HOOKS, "-C", checkout, "pull", "--ff-only", "--quiet"], {
      env: environmentWithoutPrompts(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: GIVE_UP_AFTER_MILLISECONDS,
    });
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    return exitCode === 0 ? null : stderr.trim() || "git pull failed";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** GitHub answers 404 while the repository is private or nothing is published yet, which leaves nothing to show. */
async function publishedAt<Published>(url: string, headers: Record<string, string> = {}): Promise<Published | null> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(GIVE_UP_AFTER_MILLISECONDS) }).catch(() => {
    throw new HostProblemError({ code: "newer-version-github-unreachable" });
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new HostProblemError({ code: "newer-version-github-answered", status: response.status });
  return (await response.json()) as Published;
}

export async function newerRelease(latestReleaseUrl: string, current = MIRADOR_VERSION): Promise<NewerVersion | null> {
  const release = await publishedAt<{ tag_name?: unknown }>(latestReleaseUrl, { Accept: "application/vnd.github+json" });
  const tag = release?.tag_name;
  if (typeof tag !== "string") return null;
  const version = tag.replace(/^v/, "");
  return isNewerVersion(version, current) ? { kind: "release", version, url: releasePage(tag) } : null;
}

const UPDATE_PLATFORM_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macos", linux: "linux", win32: "win" };

/** Reads the file the desktop app updates itself from, so the host and the app find the same nightly. */
export async function newerNightly(current = MIRADOR_VERSION, address = updatesUrl(current)): Promise<NewerVersion | null> {
  const update = await publishedAt<{ version?: unknown }>(`${address}/stable-${UPDATE_PLATFORM_NAMES[process.platform]}-${process.arch}-update.json`);
  const version = update?.version;
  if (typeof version !== "string" || !isNewerBuild(version, current)) return null;
  return { kind: "release", version, url: releasePage(NIGHTLY_TAG) };
}

/** A host with `.git` in its own source directory runs from a checkout; a release's or a nightly's copy of the source has none. */
export function newerVersionLookup(sourceDir: string, latestReleaseUrl: string, current = MIRADOR_VERSION, nightlyAddress = updatesUrl(current)) {
  if (existsSync(join(sourceDir, ".git"))) return (fetching: boolean) => newerCommits(sourceDir, fetching);
  return isNightly(current) ? () => newerNightly(current, nightlyAddress) : () => newerRelease(latestReleaseUrl, current);
}

/**
 * Runs one checkout pull at a time and tells the host it now runs older code before clearing `running`, so an idle
 * restart watching `running` sees no gap between the pull ending and the host code being marked changed.
 */
export class CheckoutPull {
  private inFlight: Promise<string | null> | null = null;

  constructor(
    private readonly run: () => Promise<string | null>,
    private readonly pulled: () => void,
  ) {}

  get running(): boolean {
    return this.inFlight !== null;
  }

  pull(): Promise<string | null> {
    if (this.inFlight) return this.inFlight;
    let started: Promise<string | null>;
    try {
      started = this.run();
    } catch (error) {
      return Promise.reject(error);
    }
    this.inFlight = started.then(
      (failure) => {
        try {
          if (!failure) this.pulled();
        } finally {
          this.inFlight = null;
        }
        return failure;
      },
      (error) => {
        this.inFlight = null;
        throw error;
      },
    );
    return this.inFlight;
  }
}

export class NewerVersionWatcher extends Lookout<NewerVersion> {}
