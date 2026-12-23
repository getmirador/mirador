#!/usr/bin/env bun
/**
 * Makes the app that sees and works the desktop for agents on macOS: cua's own, with nothing changed in its programs,
 * under Mirador's name, icon and Developer ID, as macOS asks for permissions in an app's name.
 * Usage: bun scripts/publish-computer-driver.ts build <folder>     makes and signs it, to try before it is published
 *        bun scripts/publish-computer-driver.ts publish <folder>   has Apple notarize the one there, publishes it as a
 *        prerelease of the public repository and pins it in host/computer/driver-release.ts
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { machOFiles, notarize, SIGNING_IDENTITY, staple } from "../desktop/scripts/sign-macos-app.ts";
import { ComputerDriver } from "../host/computer/computer-driver.ts";
import { DriverInstaller } from "../host/computer/driver-installer.ts";
import { CUA_RELEASE_URL, DRIVER_VERSION, MAC_ARCHIVE, MAC_BUNDLE_ID, MAC_EXECUTABLE, macPackage } from "../host/computer/driver-release.ts";
import { MAC_DRIVER_APP } from "../shared/computer-setup.ts";
import { RELEASES_REPOSITORY } from "../shared/newer-version.ts";

const CUA_ARCHIVE = `cua-driver-rs-${DRIVER_VERSION}-darwin-arm64-cli.tar.gz`;
const CUA_ARCHIVE_SHA256 = "2f5b54610ee9d72e81e377697edba34b207c2c7d22b84fbf6c9efbe4cbec4748";
const NOTICES = ["LICENSE", "THIRD_PARTY_NOTICES.md"];
const ICONS = join(import.meta.dir, "..", "desktop", "icon.iconset");
const PINS = join(import.meta.dir, "..", "host", "computer", "driver-release.ts");
const INFO = {
  CFBundleIdentifier: MAC_BUNDLE_ID,
  CFBundleName: MAC_DRIVER_APP,
  CFBundleDisplayName: MAC_DRIVER_APP,
  CFBundleIconFile: "AppIcon",
  NSScreenCaptureUsageDescription: `${MAC_DRIVER_APP} shows agents the windows of the apps you let them use.`,
  NSAppleEventsUsageDescription: `${MAC_DRIVER_APP} asks another app to do something only when an agent you let use it needs that.`,
};

function run(command: string[], env?: Record<string, string>) {
  const result = Bun.spawnSync(command, { env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed with exit code ${result.exitCode}`);
  return result.stdout.toString();
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function withScratchFolder<T>(work: (folder: string) => T | Promise<T>) {
  const folder = mkdtempSync(join(tmpdir(), "mirador-computer-driver-"));
  try {
    return await work(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function unpackCuasRelease(folder: string) {
  const response = await fetch(`${CUA_RELEASE_URL}${CUA_ARCHIVE}`);
  if (!response.ok) throw new Error(`Downloading ${CUA_ARCHIVE} failed: ${response.status} ${response.statusText}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256Of(bytes) !== CUA_ARCHIVE_SHA256) throw new Error(`${CUA_ARCHIVE} is not the expected one: its SHA-256 is ${sha256Of(bytes)}.`);
  const archive = join(folder, CUA_ARCHIVE);
  writeFileSync(archive, bytes);
  run(["tar", "-xf", archive, "-C", folder, "--strip-components", "1"]);
  return join(folder, "CuaDriver.app");
}

function giveMiradorsName(app: string, notices: string) {
  const contents = join(app, "Contents");
  const resources = join(contents, "Resources");
  mkdirSync(resources, { recursive: true });
  Object.entries(INFO).forEach(([key, value]) => run(["plutil", "-replace", key, "-string", value, join(contents, "Info.plist")]));
  run(["iconutil", "-c", "icns", ICONS, "-o", join(resources, "AppIcon.icns")]);
  NOTICES.forEach((notice) => cpSync(join(notices, notice), join(resources, notice)));
  /** Apple's ticket for the app as cua signed it. */
  rmSync(join(contents, "CodeResources"), { force: true });
  run(["xattr", "-cr", app]);
}

function signKeepingEntitlements(path: string, scratch: string) {
  const entitlements = run(["codesign", "-d", "--entitlements", "-", "--xml", path]);
  const file = join(scratch, "entitlements.plist");
  writeFileSync(file, entitlements);
  run(["codesign", "--force", "--options", "runtime", "--timestamp", ...(entitlements ? ["--entitlements", file] : []), "--sign", SIGNING_IDENTITY, path]);
}

/** The app is signed last, which signs its main program too. */
function signApp(app: string, scratch: string) {
  const main = join(dirname(app), MAC_EXECUTABLE);
  const helpers = machOFiles(app).filter(({ path }) => path !== main);
  helpers.forEach(({ path }) => signKeepingEntitlements(path, scratch));
  signKeepingEntitlements(app, scratch);
  run(["codesign", "--verify", "--strict", "--deep", app]);
}

/** Whose permissions macOS checks once the driver runs, as Mirador starts it. */
async function checkMacosKnowsItAsMiradors(program: string) {
  await withScratchFolder(async (dataDir) => {
    const driver = new ComputerDriver({ dataDir, program });
    try {
      const { data } = await driver.call("check_permissions", { prompt: false });
      const { responsible_bundle_id: checked } = data.source as { responsible_bundle_id?: string };
      if (checked !== MAC_BUNDLE_ID) throw new Error(`macOS checks the permissions of ${checked}, not of ${MAC_BUNDLE_ID}.`);
    } finally {
      await driver.stop();
    }
  });
}

async function build(folder: string) {
  const app = join(folder, `${MAC_DRIVER_APP}.app`);
  if (existsSync(app)) throw new Error(`${app} is there already.`);
  mkdirSync(folder, { recursive: true });
  await withScratchFolder(async (scratch) => {
    const cuas = await unpackCuasRelease(scratch);
    const renamed = join(scratch, basename(app));
    renameSync(cuas, renamed);
    giveMiradorsName(renamed, scratch);
    signApp(renamed, scratch);
    cpSync(renamed, app, { recursive: true, verbatimSymlinks: true });
  });
  await checkMacosKnowsItAsMiradors(join(folder, MAC_EXECUTABLE));
  console.error(`Made ${app}`);
}

/** As a host downloads it. */
async function checkItInstalls(release: ReturnType<typeof macPackage>) {
  await withScratchFolder(async (dataDir) => {
    const installer = new DriverInstaller({ dataDir, release, onChange: () => {} });
    await installer.install();
    const program = installer.executable();
    if (!program) throw new Error(`The published app doesn't install: ${JSON.stringify(installer.status())}`);
    const app = join(program, "..", "..", "..");
    run(["codesign", "--verify", "--strict", "--deep", app]);
    run(["spctl", "--assess", "--type", "execute", app]);
    await checkMacosKnowsItAsMiradors(program);
  });
}

function pin({ tag, size, sha256 }: Parameters<typeof macPackage>[0]) {
  const code = readFileSync(PINS, "utf8");
  const pinned = code.replace(/const MAC_RELEASE = \{.*\};/, `const MAC_RELEASE = { tag: "${tag}", size: ${size.toLocaleString("en-US").replaceAll(",", "_")}, sha256: "${sha256}" };`);
  if (pinned === code) throw new Error(`${PINS} was left as it was.`);
  writeFileSync(PINS, pinned);
}

async function publish(folder: string) {
  const app = join(folder, `${MAC_DRIVER_APP}.app`);
  notarize(app);
  staple(app);
  const archive = join(folder, MAC_ARCHIVE);
  run(["tar", "--no-xattrs", "-czf", archive, "-C", folder, basename(app)], { COPYFILE_DISABLE: "1" });
  const sha256 = sha256Of(readFileSync(archive));
  const release = { tag: `computer-control-${DRIVER_VERSION}-${sha256.slice(0, 7)}`, size: statSync(archive).size, sha256 };
  const notes = `The app Mirador downloads on macOS when you set up computer control: cua-driver ${DRIVER_VERSION} (MIT, https://github.com/trycua/cua) under Mirador's name. Not a Mirador release.`;
  // A prerelease, never the latest, so nothing that looks for Mirador's newest release or its update files finds it.
  run(["gh", "release", "create", release.tag, "--repo", RELEASES_REPOSITORY, "--prerelease", "--latest=false", "--title", `Computer control for macOS ${DRIVER_VERSION}`, "--notes", notes, archive]);
  await checkItInstalls(macPackage(release));
  pin(release);
  console.error(`Published ${release.tag} and pinned it in ${PINS}`);
}

const [step, folder] = process.argv.slice(2);
if (step === "build" && folder) await build(resolve(folder));
else if (step === "publish" && folder) await publish(resolve(folder));
else throw new Error("Usage: publish-computer-driver.ts build|publish <folder>");
