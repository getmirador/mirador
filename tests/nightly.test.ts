import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { nightlyNotes, nightlyVersionOf, plan, PLATFORMS, publish, stamp, writeOutputs, type NightlyPlatform } from "../scripts/nightly.ts";

const root = mkdtempSync(join(tmpdir(), "mirador-nightly-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NIGHTLY = "https://github.com/getmirador/mirador/releases/download/nightly";
const RELEASE = "https://github.com/getmirador/mirador/releases/latest/download";

const git = (checkout: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: checkout, encoding: "utf8" }).trim();

const versionSource = (version: string) => `/** The version. */\nexport const MIRADOR_VERSION = "${version}";\n`;

function checkoutNaming(name: string, version: string, commits = 3) {
  const checkout = join(root, name);
  mkdirSync(join(checkout, "shared"), { recursive: true });
  git(checkout, "init", "--quiet", "-b", "main");
  git(checkout, "config", "core.autocrlf", "false");
  git(checkout, "config", "commit.gpgsign", "false");
  writeFileSync(join(checkout, "shared", "version.ts"), versionSource(version));
  git(checkout, "add", "--all");
  git(checkout, "commit", "--quiet", "-m", "first");
  for (let commit = 2; commit <= commits; commit++) git(checkout, "commit", "--quiet", "--allow-empty", "-m", `commit ${commit}`);
  return checkout;
}

/** The published update.json of each platform: its version, or the status GitHub answers with instead. */
function published(versions: Record<string, string | number>) {
  const asked: string[] = [];
  const fetching = async (url: string) => {
    asked.push(url);
    const platform = PLATFORMS.find(({ manifest }) => url === `${NIGHTLY}/${manifest}`);
    const answer = platform ? (versions[platform.name] ?? 404) : 404;
    return typeof answer === "number" ? new Response(null, { status: answer }) : Response.json({ version: answer });
  };
  return { asked, fetching };
}

describe("planning a nightly", () => {
  const checkout = checkoutNaming("planning", "0.27.0");

  test("names it after the version HEAD names and the number of its commits, whatever is uncommitted", () => {
    writeFileSync(join(checkout, "shared", "version.ts"), versionSource("9.9.9"));
    try {
      expect(nightlyVersionOf(checkout)).toBe("0.27.0-nightly.3");
    } finally {
      git(checkout, "checkout", "--quiet", "--", "shared/version.ts");
    }
  });

  test("wants the platforms whose published nightly is older or missing, and no other", async () => {
    const { asked, fetching } = published({ "macos-arm64": "0.27.0-nightly.3", "linux-x64": "0.27.0-nightly.2", "win-x64": "0.27.0-nightly.3" });

    expect(await plan({ checkout, fetching })).toEqual({
      version: "0.27.0-nightly.3",
      macos: "false",
      windows: "false",
      linux: '[{"arch":"x64","runner":"ubuntu-latest"},{"arch":"arm64","runner":"ubuntu-24.04-arm"}]',
      any: "true",
    });
    expect(asked.toSorted()).toEqual(
      ["stable-linux-arm64-update.json", "stable-linux-x64-update.json", "stable-macos-arm64-update.json", "stable-win-x64-update.json"].map((file) => `${NIGHTLY}/${file}`),
    );
  });

  test("wants nothing when every platform has this commit's nightly", async () => {
    const { fetching } = published(Object.fromEntries(PLATFORMS.map(({ name }) => [name, "0.27.0-nightly.3"])));

    expect(await plan({ checkout, fetching })).toMatchObject({ macos: "false", windows: "false", linux: "[]", any: "false" });
  });

  test("wants nothing over a newer commit's nightly, as when an earlier run is started again", async () => {
    const { fetching } = published(Object.fromEntries(PLATFORMS.map(({ name }) => [name, "0.27.0-nightly.4"])));

    expect(await plan({ checkout, fetching })).toMatchObject({ any: "false" });
  });

  test("wants every platform when asked for all, without asking what is published", async () => {
    const { asked, fetching } = published({});

    expect(await plan({ checkout, all: true, fetching })).toMatchObject({ macos: "true", windows: "true", any: "true" });
    expect(asked).toEqual([]);
  });

  test("fails rather than guess when GitHub answers anything but the file or 404", async () => {
    const { fetching } = published({ "win-x64": 503 });

    await expect(plan({ checkout, fetching })).rejects.toThrow("stable-win-x64-update.json answered 503");
  });

  test("hands its answers to the workflow's next jobs", () => {
    const outputs = join(root, "github-output");
    writeFileSync(outputs, "earlier=1\n");

    writeOutputs({ version: "0.27.0-nightly.3", any: "true" }, outputs);

    expect(readFileSync(outputs, "utf8")).toBe("earlier=1\nversion=0.27.0-nightly.3\nany=true\n");
  });
});

describe("stamping the nightly version", () => {
  const environment = { CI: "true" };

  test("commits only the version file, as the nightly, without the repository's hooks", () => {
    const checkout = checkoutNaming("stamping", "0.27.0");
    const hook = join(checkout, ".git", "hooks", "pre-commit");
    mkdirSync(join(checkout, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    writeFileSync(join(checkout, "other.txt"), "staged\n");
    git(checkout, "add", "other.txt");

    stamp("0.27.0-nightly.3", { checkout, environment });

    expect(git(checkout, "show", "HEAD:shared/version.ts")).toBe(versionSource("0.27.0-nightly.3").trim());
    expect(git(checkout, "show", "--name-only", "--format=%an <%ae>|%cn <%ce>", "HEAD").split("\n").filter(Boolean)).toEqual([
      "mirador-nightly <nightly@localhost>|mirador-nightly <nightly@localhost>",
      "shared/version.ts",
    ]);
    expect(git(checkout, "status", "--porcelain")).toBe("A  other.txt");
  });

  test("refuses a version that is not a nightly, and to run outside CI, leaving the checkout as it was", () => {
    const checkout = checkoutNaming("refusing", "0.27.0");
    const head = git(checkout, "rev-parse", "HEAD");

    expect(() => stamp("0.28.0", { checkout, environment })).toThrow('Only a nightly version is stamped, not "0.28.0"');
    expect(() => stamp("0.27.0-nightly.3", { checkout, environment: {} })).toThrow("runs in CI only");

    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });
});

describe("publishing a nightly", () => {
  const VERSION = "0.27.0-nightly.3";
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const [macos, linuxX64, linuxArm64, windows] = PLATFORMS as [NightlyPlatform, NightlyPlatform, NightlyPlatform, NightlyPlatform];

  const filesOf = ({ installer, archive, checksum, manifest }: NightlyPlatform, version = VERSION) =>
    Object.fromEntries([
      [installer, "installer"],
      [archive, "archive"],
      [checksum, "checksum"],
      [manifest, JSON.stringify({ version })],
    ]);

  let folders = 0;
  function folderWith(files: Record<string, string>) {
    const folder = join(root, `built-${folders++}`);
    mkdirSync(folder);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), content);
    return folder;
  }

  function github({ hasRelease = true, failingUpload = "" } = {}) {
    const calls: string[] = [];
    let notes = "";
    const gh = (args: string[]) => {
      calls.push(args.map((arg) => (arg.startsWith(tmpdir()) ? basename(arg) : arg)).join(" "));
      if (args[1] === "view" && !hasRelease) throw new Error("release not found");
      if (failingUpload && args.some((arg) => arg.endsWith(failingUpload))) throw new Error("HTTP 502");
      if (args[1] === "edit") notes = readFileSync(args.at(-1)!, "utf8");
    };
    return { calls, gh, notes: () => notes };
  }

  const nowPublished = (...platforms: NightlyPlatform[]) => published(Object.fromEntries(platforms.map(({ name }) => [name, VERSION]))).fetching;

  const uploadsOf = ({ installer, archive, checksum, manifest }: NightlyPlatform) => [
    `release upload nightly --repo getmirador/mirador ${installer} ${archive} ${checksum} --clobber`,
    `release upload nightly --repo getmirador/mirador ${manifest} --clobber`,
  ];
  const VIEW = "release view nightly --repo getmirador/mirador";
  const MOVE_TAG = `api -X PATCH repos/getmirador/mirador/git/refs/tags/nightly -f sha=${COMMIT} -F force=true`;
  const EDIT_NOTES = "release edit nightly --repo getmirador/mirador --notes-file notes.md";

  const publishing = (folder: string, hub: ReturnType<typeof github>, fetching = nowPublished(...PLATFORMS), lines: string[] = []) =>
    publish({ folder, version: VERSION, commit: COMMIT }, { gh: hub.gh, fetching, log: (line) => lines.push(line) });

  test("uploads each platform's files with its update.json last and alone, then moves the tag and rewrites the notes", async () => {
    const hub = github();
    const folder = folderWith({ ...filesOf(macos), ...filesOf(linuxX64), ...filesOf(linuxArm64), ...filesOf(windows) });

    await publishing(folder, hub);

    expect(hub.calls).toEqual([VIEW, ...PLATFORMS.flatMap(uploadsOf), MOVE_TAG, EDIT_NOTES]);
    expect(hub.notes()).toContain(`- Windows x64: ${VERSION}`);
  });

  test("names the files each platform publishes as the apps and installers ask for them", () => {
    expect(PLATFORMS.map(({ installer, archive, checksum, manifest }) => [installer, archive, checksum, manifest])).toEqual([
      ["Mirador-macos-arm64.zip", "stable-macos-arm64-Mirador.app.tar.zst", "stable-macos-arm64-checksum.json", "stable-macos-arm64-update.json"],
      ["Mirador-linux-x64-Setup.tar.gz", "stable-linux-x64-Mirador.tar.zst", "stable-linux-x64-checksum.json", "stable-linux-x64-update.json"],
      ["Mirador-linux-arm64-Setup.tar.gz", "stable-linux-arm64-Mirador.tar.zst", "stable-linux-arm64-checksum.json", "stable-linux-arm64-update.json"],
      ["Mirador-windows-x64-Setup.zip", "stable-win-x64-Mirador.tar.zst", "stable-win-x64-checksum.json", "stable-win-x64-update.json"],
    ]);
  });

  test("makes the prerelease first when there is none, never as the latest", async () => {
    const hub = github({ hasRelease: false });

    await publishing(folderWith(filesOf(linuxX64)), hub);

    expect(hub.calls.slice(0, 2)).toEqual([VIEW, `release create nightly --repo getmirador/mirador --prerelease --latest=false --target ${COMMIT} --title Mirador nightly --notes `]);
    expect(hub.calls.slice(2)).toEqual([...uploadsOf(linuxX64), MOVE_TAG, EDIT_NOTES]);
  });

  test("names in the notes the version it uploaded, though GitHub still serves the one before", async () => {
    const hub = github();
    const stillServed = published({ [linuxX64.name]: "0.27.0-nightly.2", [macos.name]: "0.27.0-nightly.1" }).fetching;

    await publishing(folderWith(filesOf(linuxX64)), hub, stillServed);

    expect(hub.notes()).toContain(`- Linux x64: ${VERSION}`);
    expect(hub.notes()).toContain("- macOS (Apple Silicon): 0.27.0-nightly.1");
  });

  test("leaves out a platform that lacks a file, or was built as another version, and fails once the others are published", async () => {
    const hub = github();
    const { [windows.checksum]: _, ...windowsWithoutChecksum } = filesOf(windows);
    const folder = folderWith({ ...filesOf(linuxX64), ...windowsWithoutChecksum, ...filesOf(linuxArm64, "0.27.0") });
    const lines: string[] = [];

    await expect(publishing(folder, hub, nowPublished(linuxX64), lines)).rejects.toThrow("Not published: linux-arm64, win-x64");

    expect(hub.calls).toEqual([VIEW, ...uploadsOf(linuxX64), MOVE_TAG, EDIT_NOTES]);
    expect(lines).toEqual([
      "linux-arm64 is not published: stable-linux-arm64-update.json says 0.27.0, not 0.27.0-nightly.3",
      "win-x64 is not published: stable-win-x64-checksum.json missing",
    ]);
    expect(hub.notes()).toContain("- Windows x64: not published yet");
  });

  test("goes on with the other platforms when an upload breaks off, leaving that one's update.json unsent", async () => {
    const hub = github({ failingUpload: linuxX64.archive });
    const folder = folderWith({ ...filesOf(linuxX64), ...filesOf(windows) });

    await expect(publishing(folder, hub)).rejects.toThrow("Not published: linux-x64");

    expect(hub.calls).toEqual([VIEW, uploadsOf(linuxX64)[0]!, ...uploadsOf(windows), MOVE_TAG, EDIT_NOTES]);
  });

  test("leaves the tag and the notes alone when nothing reached the release", async () => {
    const hub = github({ failingUpload: linuxX64.archive });

    await expect(publishing(folderWith(filesOf(linuxX64)), hub)).rejects.toThrow("Not published: linux-x64");

    expect(hub.calls).toEqual([VIEW, uploadsOf(linuxX64)[0]!]);
  });

  test("fails on an empty or missing folder, or one with no whole platform, without touching GitHub", async () => {
    const hub = github();

    await expect(publishing(folderWith({}), hub)).rejects.toThrow("has no files");
    await expect(publishing(join(root, "no-such-folder"), hub)).rejects.toThrow("has no files");
    await expect(publishing(folderWith({ [windows.installer]: "installer" }), hub)).rejects.toThrow("can be published");

    expect(hub.calls).toEqual([]);
  });

  test("the notes say what each platform has, how to install it and how to go back to the release", () => {
    const notes = nightlyNotes([
      { label: "Linux x64", version: "0.27.0-nightly.3" },
      { label: "macOS (Apple Silicon)", version: "0.27.0-nightly.1" },
      { label: "Windows x64", version: null },
    ]);

    expect(notes.split("\n")[0]).toBe("Built every night from main: it replaces the installed Mirador, uses the same data and updates itself to the next nightly.");
    expect(notes).toContain("- Linux x64: 0.27.0-nightly.3\n- macOS (Apple Silicon): 0.27.0-nightly.1\n- Windows x64: not published yet\n");
    expect(notes).toContain(`curl -fsSL ${RELEASE}/install.sh | MIRADOR_DOWNLOAD_URL=${NIGHTLY} sh`);
    expect(notes).toContain(`$env:MIRADOR_DOWNLOAD_URL = "${NIGHTLY}"\nirm ${RELEASE}/install.ps1 | iex`);
    expect(notes).toContain(`curl -fsSL ${RELEASE}/install.sh | sh`);
    expect(notes).toContain("new PowerShell window");
  });
});
