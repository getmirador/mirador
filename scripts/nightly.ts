#!/usr/bin/env bun
/**
 * The nightly builds' own steps, as .github/workflows/nightly.yml runs them:
 *   plan [--all]                         works out the nightly version from HEAD and which platforms lack it
 *   stamp <version>                      names the version in a commit that never leaves the CI runner
 *   pack-macos <dist>                    packs the signed, stapled macOS app's update files into dist/
 *   publish <folder> <version> <commit>  puts the built platforms' files on the prerelease `nightly`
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
async function rewriteNotes(uploaded: NightlyPlatform[], version: string, gh: Gh, fetching: Fetch) {
  const published = await Promise.all(
    PLATFORMS.map(async (platform) => ({ label: platform.label, version: uploaded.includes(platform) ? version : await publishedVersion(platform, fetching) })),
  );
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
  createReleaseUnlessThere(commit, gh);
  const uploaded = complete.filter((platform) => {
    try {
      upload(platform, folder, gh);
      return true;
    } catch (error) {
      leaveOut(platform, messageOf(error));
      return false;
    }
  });
  if (uploaded.length > 0) {
    gh(["api", "-X", "PATCH", `repos/${RELEASES_REPOSITORY}/git/refs/tags/${NIGHTLY_TAG}`, "-f", `sha=${commit}`, "-F", "force=true"]);
    await rewriteNotes(uploaded, version, gh, fetching);
  }
  if (notPublished.length > 0) throw new Error(`Not published: ${notPublished.join(", ")}`);
}

const USAGE = "Usage: nightly.ts plan [--all] | stamp <version> | pack-macos <dist> | publish <folder> <version> <commit>";

if (import.meta.main) {
  const [command, first, version, commit] = process.argv.slice(2);
  if (command === "plan") writeOutputs(await plan({ all: first === "--all" }));
  else if (command === "stamp" && first) stamp(first);
  else if (command === "pack-macos" && first) packMacos(first);
  else if (command === "publish" && first && version && commit) await publish({ folder: first, version, commit });
  else throw new Error(USAGE);
}
