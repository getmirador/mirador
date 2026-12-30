#!/usr/bin/env bun
/**
 * The nightly builds' own steps, as .github/workflows/nightly.yml and .github/workflows/nightly-retry.yml run them:
 *   plan [--all]                         works out the nightly version from HEAD and which platforms lack it
 *   stamp <version>                      names the version in a commit that never leaves the CI runner
 *   pack-macos <dist>                    packs the signed, stapled macOS app's update files into dist/
 *   publish <folder> <version> <commit>  puts the built platforms' files on the prerelease `nightly`
 *   retry-macos <run-id>                 reruns macOS (and publish) when GitHub gave it no runner
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksumFile, electrobunTools, manifestFile, packSignedMacApp, type UpdateManifest } from "../desktop/scripts/update-files.ts";
import { isNewerBuild, isNightly, NIGHTLY_DOWNLOADS, NIGHTLY_TAG, RELEASE_DOWNLOADS, RELEASES_REPOSITORY } from "../shared/newer-version.ts";

const CHECKOUT = join(import.meta.dir, "..");
/** With a forward slash on Windows too, as git reads it. */
const VERSION_FILE = "shared/version.ts";
const VERSION_VALUE = /(MIRADOR_VERSION = ")([^"]+)(")/;
const GIVE_UP_AFTER_MILLISECONDS = 60_000;
const THROWAWAY_COMMIT = ["user.name=mirador-nightly", "user.email=nightly@localhost", "core.hooksPath=/dev/null", "commit.gpgsign=false"].flatMap((setting) => ["-c", setting]);
const LINUX_RUNNERS = [
  { arch: "x64", runner: "ubuntu-latest" },
  { arch: "arm64", runner: "ubuntu-24.04-arm" },
];

const publishedPlatform = (name: string, label: string, installer: string, archive: string) => ({
  name,
  label,
  installer,
  archive: `stable-${name}-${archive}`,
  checksum: checksumFile(`stable-${name}`),
  manifest: manifestFile(`stable-${name}`),
});

export const PLATFORMS = [
  publishedPlatform("macos-arm64", "macOS (Apple Silicon)", "Mirador-macos-arm64.zip", "Mirador.app.tar.zst"),
  publishedPlatform("linux-x64", "Linux x64", "Mirador-linux-x64-Setup.tar.gz", "Mirador.tar.zst"),
  publishedPlatform("linux-arm64", "Linux arm64", "Mirador-linux-arm64-Setup.tar.gz", "Mirador.tar.zst"),
  publishedPlatform("win-x64", "Windows x64", "Mirador-windows-x64-Setup.zip", "Mirador.tar.zst"),
];
export type NightlyPlatform = (typeof PLATFORMS)[number];

export type Fetch = (url: string) => Promise<Response>;
/** Runs gh with the arguments, and throws when it fails. */
export type Gh = (args: string[]) => void;
/** Runs gh with the arguments, returns stdout, and throws when it fails. */
export type GhOutput = (args: string[]) => string;
export type WorkflowJob = { id: number; name: string; status: string; conclusion: string | null; runner_id: number | null; steps?: unknown[] };
export type WorkflowRun = { status: string; conclusion: string | null; run_attempt: number };
export type RetryMacosOutcome = "not-applicable" | "already-retried" | "superseded" | "not-failed" | "acquired" | "succeeded" | "cancelled" | "exhausted";

const fetchInTime: Fetch = (url) => fetch(url, { signal: AbortSignal.timeout(GIVE_UP_AFTER_MILLISECONDS) });
const git = (checkout: string, args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();

function versionIn(source: string) {
  const version = source.match(VERSION_VALUE)?.[2];
  if (!version) throw new Error(`${VERSION_FILE} names no MIRADOR_VERSION`);
  return version;
}

/** Counted over the whole history, so a shallow clone would give a number no installed nightly takes. */
export const nightlyVersionOf = (checkout: string) =>
  `${versionIn(git(checkout, ["show", `HEAD:${VERSION_FILE}`]))}-nightly.${git(checkout, ["rev-list", "--count", "HEAD"])}`;

async function publishedVersion(platform: NightlyPlatform, fetching: Fetch) {
  const url = `${NIGHTLY_DOWNLOADS}/${platform.manifest}`;
  const response = await fetching(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return ((await response.json()) as UpdateManifest).version;
}

/** An older commit's run, started again, must not put its build over a newer one. */
async function lacks(platform: NightlyPlatform, version: string, fetching: Fetch) {
  const published = await publishedVersion(platform, fetching);
  return published === null || isNewerBuild(version, published);
}

export async function plan({ checkout = CHECKOUT, all = false, fetching = fetchInTime } = {}) {
  const version = nightlyVersionOf(checkout);
  const isWanted = await Promise.all(PLATFORMS.map(async (platform) => all || (await lacks(platform, version, fetching))));
  const wanted = PLATFORMS.filter((_, index) => isWanted[index]).map(({ name }) => name);
  return {
    version,
    macos: String(wanted.includes("macos-arm64")),
    windows: String(wanted.includes("win-x64")),
    linux: JSON.stringify(LINUX_RUNNERS.filter(({ arch }) => wanted.includes(`linux-${arch}`))),
    any: String(wanted.length > 0),
  };
}

export function writeOutputs(outputs: Record<string, string>, file = process.env.GITHUB_OUTPUT) {
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  process.stdout.write(lines.join(""));
  if (file) appendFileSync(file, lines.join(""));
}

/** The desktop app is built from committed files only, so the nightly's version has to be in a commit. */
export function stamp(version: string, { checkout = CHECKOUT, environment = process.env as Record<string, string | undefined> } = {}) {
  if (!isNightly(version)) throw new Error(`Only a nightly version is stamped, not "${version}"`);
  if (!environment.CI) throw new Error("stamp commits the version, so it runs in CI only, never in your checkout");
  const file = join(checkout, VERSION_FILE);
  writeFileSync(file, readFileSync(file, "utf8").replace(VERSION_VALUE, `$1${version}$3`));
  git(checkout, [...THROWAWAY_COMMIT, "commit", "--quiet", "-m", `Build the nightly ${version}`, "--", VERSION_FILE]);
}

function packMacos(dist: string) {
  const built = join(CHECKOUT, "desktop", "artifacts", manifestFile("stable-macos-arm64"));
  packSignedMacApp(dist, JSON.parse(readFileSync(built, "utf8")) as UpdateManifest, electrobunTools());
}

const filesOf = ({ installer, archive, checksum, manifest }: NightlyPlatform) => [installer, archive, checksum, manifest];

function whyNotPublishable(platform: NightlyPlatform, files: string[], folder: string, version: string) {
  const missing = filesOf(platform).filter((file) => !files.includes(file));
  if (missing.length > 0) return `${missing.join(", ")} missing`;
  const built = (JSON.parse(readFileSync(join(folder, platform.manifest), "utf8")) as UpdateManifest).version;
  return built === version ? null : `${platform.manifest} says ${built}, not ${version}`;
}

const onNightlyRelease = (subcommand: string, ...args: string[]) => ["release", subcommand, NIGHTLY_TAG, "--repo", RELEASES_REPOSITORY, ...args];

function createReleaseUnlessThere(commit: string, gh: Gh) {
  try {
    gh(onNightlyRelease("view"));
  } catch {
    gh(onNightlyRelease("create", "--prerelease", "--latest=false", "--target", commit, "--title", "Mirador nightly", "--notes", ""));
  }
}

/** The update.json goes last and alone, so an upload that breaks off reads as not published and the next run does it again. */
function upload(platform: NightlyPlatform, folder: string, gh: Gh) {
  const { installer, archive, checksum, manifest } = platform;
  gh(onNightlyRelease("upload", ...[installer, archive, checksum].map((file) => join(folder, file)), "--clobber"));
  gh(onNightlyRelease("upload", join(folder, manifest), "--clobber"));
}

export function nightlyNotes(published: { label: string; version: string | null }[]) {
  return [
    "Built every night from main: it replaces the installed Mirador, uses the same data and updates itself to the next nightly.",
    "",
    "## Versions",
    "",
    ...published.map(({ label, version }) => `- ${label}: ${version ?? "not published yet"}`),
    "",
    "## Install",
    "",
    "Quit Mirador first. On macOS or Linux:",
    "",
    "```sh",
    `curl -fsSL ${RELEASE_DOWNLOADS}/install.sh | MIRADOR_DOWNLOAD_URL=${NIGHTLY_DOWNLOADS} sh`,
    "```",
    "",
    "On Windows, in PowerShell:",
    "",
    "```powershell",
    `$env:MIRADOR_DOWNLOAD_URL = "${NIGHTLY_DOWNLOADS}"`,
    `irm ${RELEASE_DOWNLOADS}/install.ps1 | iex`,
    "```",
    "",
    "## Go back to the release",
    "",
    "Quit Mirador and run the usual install command. On Windows, run it in a new PowerShell window, where MIRADOR_DOWNLOAD_URL is not set.",
    "",
    "```sh",
    `curl -fsSL ${RELEASE_DOWNLOADS}/install.sh | sh`,
    "```",
    "",
    "```powershell",
    `irm ${RELEASE_DOWNLOADS}/install.ps1 | iex`,
    "```",
    "",
  ].join("\n");
}

/** GitHub can go on serving a file just replaced as it was, so what this run uploaded is not read back. */
function rewriteNotes(uploaded: NightlyPlatform[], version: string, alreadyPublished: Map<NightlyPlatform, string | null>, gh: Gh) {
  const published = PLATFORMS.map((platform) => ({
    label: platform.label,
    version: uploaded.includes(platform) ? version : (alreadyPublished.get(platform) ?? null),
  }));
  const folder = mkdtempSync(join(tmpdir(), "mirador-nightly-notes-"));
  try {
    const notes = join(folder, "notes.md");
    writeFileSync(notes, nightlyNotes(published));
    gh(onNightlyRelease("edit", "--notes-file", notes));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const runGh: Gh = (args) => void execFileSync("gh", args, { stdio: ["ignore", "ignore", "inherit"] });
const readGh: GhOutput = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: GIVE_UP_AFTER_MILLISECONDS });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function publish(
  { folder, version, commit }: { folder: string; version: string; commit: string },
  { gh = runGh, fetching = fetchInTime, log = console.log as (line: string) => void } = {},
) {
  const files = existsSync(folder) ? readdirSync(folder) : [];
  if (files.length === 0) throw new Error(`Nothing to publish: ${folder} has no files`);
  const notPublished: string[] = [];
  const leaveOut = (platform: NightlyPlatform, why: string) => {
    log(`${platform.name} is not published: ${why}`);
    notPublished.push(platform.name);
  };
  const complete = PLATFORMS.filter((platform) => filesOf(platform).some((file) => files.includes(file))).filter((platform) => {
    const why = whyNotPublishable(platform, files, folder, version);
    if (why) leaveOut(platform, why);
    return !why;
  });
  if (complete.length === 0) throw new Error(`No platform in ${folder} can be published`);
  const alreadyPublished = new Map(await Promise.all(PLATFORMS.map(async (platform) => [platform, await publishedVersion(platform, fetching)] as const)));
  const toUpload = complete.filter((platform) => {
    const existing = alreadyPublished.get(platform) ?? null;
    if (existing !== null && !isNewerBuild(version, existing)) {
      log(`${platform.name} already has ${existing}, skipping`);
      return false;
    }
    return true;
  });
  if (toUpload.length > 0) {
    createReleaseUnlessThere(commit, gh);
    const uploaded = toUpload.filter((platform) => {
      try {
        upload(platform, folder, gh);
        return true;
      } catch (error) {
        leaveOut(platform, messageOf(error));
        return false;
      }
    });
    if (uploaded.length > 0) {
      // Avoid moving the rolling tag backward when a rerun publishes an older build for one lagging platform.
      const hasNewerPublished = [...alreadyPublished.values()].some((existing) => existing !== null && isNewerBuild(existing, version));
      if (!hasNewerPublished) {
        gh(["api", "-X", "PATCH", `repos/${RELEASES_REPOSITORY}/git/refs/tags/${NIGHTLY_TAG}`, "-f", `sha=${commit}`, "-F", "force=true"]);
      }
      rewriteNotes(uploaded, version, alreadyPublished, gh);
    }
  }
  if (notPublished.length > 0) throw new Error(`Not published: ${notPublished.join(", ")}`);
}

export function unacquiredMacosJob(jobs: WorkflowJob[]): WorkflowJob | null {
  const unfinished = jobs.filter((job) => job.conclusion !== "success" && job.conclusion !== "skipped");
  if (unfinished.length !== 1) return null;
  const [job] = unfinished;
  if (!job || job.name !== "macos") return null;
  if (job.conclusion !== "cancelled" && job.conclusion !== "failure") return null;
  if (job.runner_id || (job.steps?.length ?? 0) > 0) return null;
  return job;
}

export async function retryMacos(
  runId: string,
  {
    repo = RELEASES_REPOSITORY,
    maxRetries = 4,
    backoffMs = 3 * 60_000,
    pollMs = 60_000,
    maxAppearancePolls = 5,
    maxWaitPolls = 40,
    maxPollErrors = 3,
    gh = readGh,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    log = console.log as (line: string) => void,
  } = {},
): Promise<RetryMacosOutcome> {
  if (!/^\d+$/.test(runId)) throw new Error(`Invalid workflow run ID: "${runId}"`);
  const currentRunId = Number(runId);
  const readJson = <T>(path: string) => JSON.parse(gh(["api", path])) as T;
  const readJobs = (attemptNumber: number) => readJson<{ jobs: WorkflowJob[] }>(`repos/${repo}/actions/runs/${runId}/attempts/${attemptNumber}/jobs?per_page=100`).jobs;
  const hasNewerNightlyRun = () => {
    const { workflow_runs: runs } = readJson<{ workflow_runs: { id: number }[] }>(`repos/${repo}/actions/workflows/nightly.yml/runs?branch=main&per_page=5`);
    return runs.some((other) => other.id > currentRunId);
  };

  let run = readJson<WorkflowRun>(`repos/${repo}/actions/runs/${runId}`);
  if (run.status !== "completed" || run.conclusion !== "failure") {
    log(`Run ${runId} is ${run.status} (${run.conclusion ?? "no conclusion"}), nothing to retry`);
    return "not-failed";
  }

  let attempt = run.run_attempt;
  let jobs = readJobs(attempt);
  for (let retry = 1; retry <= maxRetries; retry++) {
    const macos = unacquiredMacosJob(jobs);
    if (!macos) {
      log(`Run ${runId} attempt ${attempt} did not fail with an unacquired macOS runner, stopping`);
      return "not-applicable";
    }

    log(`Waiting ${backoffMs} ms before retry ${retry}/${maxRetries} of run ${runId} (job ${macos.id})`);
    await sleep(backoffMs);

    run = readJson<WorkflowRun>(`repos/${repo}/actions/runs/${runId}`);
    if (run.status !== "completed" || run.run_attempt !== attempt) {
      log(`Run ${runId} changed to ${run.status} (attempt ${run.run_attempt}) during backoff, stopping`);
      return "already-retried";
    }
    if (run.conclusion !== "failure") {
      log(`Run ${runId} is now ${run.conclusion ?? "without conclusion"}, stopping`);
      return "not-failed";
    }
    if (hasNewerNightlyRun()) {
      log(`A newer Nightly run on main has started since run ${runId}, stopping`);
      return "superseded";
    }

    gh(["api", "-X", "POST", `repos/${repo}/actions/jobs/${macos.id}/rerun`]);
    const nextAttempt = attempt + 1;
    let appearancePolls = 0;
    let waitPolls = 0;
    let pollErrors = 0;

    while (true) {
      await sleep(pollMs);
      let nextJobs: WorkflowJob[];
      try {
        run = readJson<WorkflowRun>(`repos/${repo}/actions/runs/${runId}`);
        if (run.run_attempt < nextAttempt) {
          pollErrors = 0;
          appearancePolls += 1;
          if (appearancePolls >= maxAppearancePolls) throw new Error(`Run ${runId} did not start attempt ${nextAttempt}`);
          continue;
        }
        if (run.run_attempt > nextAttempt) {
          log(`Run ${runId} moved ahead to attempt ${run.run_attempt}, stopping`);
          return "already-retried";
        }
        nextJobs = readJobs(nextAttempt);
        pollErrors = 0;
      } catch (error) {
        if (appearancePolls >= maxAppearancePolls) throw error;
        pollErrors += 1;
        if (pollErrors > maxPollErrors) throw error;
        log(`Poll error ${pollErrors}/${maxPollErrors} while watching run ${runId} attempt ${nextAttempt}: ${messageOf(error)}`);
        continue;
      }

      const nextMacos = nextJobs.find((job) => job.name === "macos");
      if (nextMacos?.runner_id) {
        log(`Run ${runId} attempt ${nextAttempt} acquired runner ${nextMacos.runner_id}`);
        return "acquired";
      }

      if (run.status === "completed") {
        if (run.conclusion === "success") {
          log(`Run ${runId} attempt ${nextAttempt} succeeded`);
          return "succeeded";
        }
        if (run.conclusion === "cancelled") {
          log(`Run ${runId} attempt ${nextAttempt} was cancelled`);
          return "cancelled";
        }
        attempt = nextAttempt;
        jobs = nextJobs;
        break;
      }

      waitPolls += 1;
      if (waitPolls >= maxWaitPolls) throw new Error(`Run ${runId} attempt ${nextAttempt} stayed unfinished after ${maxWaitPolls} polls`);
    }
  }

  if (!unacquiredMacosJob(jobs)) {
    log(`Run ${runId} attempt ${attempt} did not fail with an unacquired macOS runner, stopping`);
    return "not-applicable";
  }

  log(`Run ${runId} did not acquire a macOS runner after ${maxRetries} retries`);
  return "exhausted";
}

const USAGE = "Usage: nightly.ts plan [--all] | stamp <version> | pack-macos <dist> | publish <folder> <version> <commit> | retry-macos <run-id>";

if (import.meta.main) {
  const [command, first, version, commit] = process.argv.slice(2);
  if (command === "plan") writeOutputs(await plan({ all: first === "--all" }));
  else if (command === "stamp" && first) stamp(first);
  else if (command === "pack-macos" && first) packMacos(first);
  else if (command === "publish" && first && version && commit) await publish({ folder: first, version, commit });
  else if (command === "retry-macos" && first) {
    const outcome = await retryMacos(first);
    if (outcome === "exhausted") throw new Error(`macOS did not acquire a runner after retrying run ${first}`);
  } else throw new Error(USAGE);
}
