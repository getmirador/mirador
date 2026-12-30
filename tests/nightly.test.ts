import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  nightlyNotes,
  nightlyVersionOf,
  plan,
  PLATFORMS,
  publish,
  retryMacos,
  stamp,
  unacquiredMacosJob,
  writeOutputs,
  type NightlyPlatform,
  type WorkflowJob,
  type WorkflowRun,
} from "../scripts/nightly.ts";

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

  const uploadsOf = ({ installer, archive, checksum, manifest }: NightlyPlatform) => [
    `release upload nightly --repo getmirador/mirador ${installer} ${archive} ${checksum} --clobber`,
    `release upload nightly --repo getmirador/mirador ${manifest} --clobber`,
  ];
  const VIEW = "release view nightly --repo getmirador/mirador";
  const MOVE_TAG = `api -X PATCH repos/getmirador/mirador/git/refs/tags/nightly -f sha=${COMMIT} -F force=true`;
  const EDIT_NOTES = "release edit nightly --repo getmirador/mirador --notes-file notes.md";

  const publishing = (folder: string, hub: ReturnType<typeof github>, fetching = published({}).fetching, lines: string[] = []) =>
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

    await expect(publishing(folder, hub, published({}).fetching, lines)).rejects.toThrow("Not published: linux-arm64, win-x64");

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

  test("skips platforms already published at the same version and keeps their versions in the notes", async () => {
    const hub = github();
    const folder = folderWith({ ...filesOf(macos), ...filesOf(linuxX64), ...filesOf(windows) });
    const lines: string[] = [];
    const { asked, fetching } = published({
      [macos.name]: "0.27.0-nightly.2",
      [linuxX64.name]: VERSION,
      [linuxArm64.name]: VERSION,
      [windows.name]: VERSION,
    });

    await publishing(folder, hub, fetching, lines);

    expect(hub.calls).toEqual([VIEW, ...uploadsOf(macos), MOVE_TAG, EDIT_NOTES]);
    expect(lines).toEqual([`linux-x64 already has ${VERSION}, skipping`, `win-x64 already has ${VERSION}, skipping`]);
    expect(hub.notes()).toContain(`- macOS (Apple Silicon): ${VERSION}`);
    expect(hub.notes()).toContain(`- Linux x64: ${VERSION}`);
    expect(hub.notes()).toContain(`- Linux arm64: ${VERSION}`);
    expect(hub.notes()).toContain(`- Windows x64: ${VERSION}`);
    expect(asked).toHaveLength(PLATFORMS.length);
  });

  test("skips platforms already published at a newer version and leaves the nightly tag alone", async () => {
    const hub = github();
    const folder = folderWith({ ...filesOf(macos), ...filesOf(linuxX64) });
    const lines: string[] = [];
    const newer = "0.27.0-nightly.4";
    const { asked, fetching } = published({ [macos.name]: "0.27.0-nightly.2", [linuxX64.name]: newer });

    await publishing(folder, hub, fetching, lines);

    expect(hub.calls).toEqual([VIEW, ...uploadsOf(macos), EDIT_NOTES]);
    expect(lines).toEqual([`linux-x64 already has ${newer}, skipping`]);
    expect(hub.notes()).toContain(`- macOS (Apple Silicon): ${VERSION}`);
    expect(hub.notes()).toContain(`- Linux x64: ${newer}`);
    expect(asked).toHaveLength(PLATFORMS.length);
  });

  test("leaves the nightly tag alone even when the strictly newer platform is not in the upload folder", async () => {
    const hub = github();
    const newer = "0.27.0-nightly.4";
    const { fetching } = published({ [macos.name]: "0.27.0-nightly.2", [windows.name]: newer });

    await publishing(folderWith(filesOf(macos)), hub, fetching);

    expect(hub.calls).toEqual([VIEW, ...uploadsOf(macos), EDIT_NOTES]);
    expect(hub.notes()).toContain(`- macOS (Apple Silicon): ${VERSION}`);
    expect(hub.notes()).toContain(`- Windows x64: ${newer}`);
  });

  test("does nothing when every complete platform in the folder is already at this version or newer", async () => {
    const hub = github();
    const folder = folderWith({ ...filesOf(macos), ...filesOf(linuxX64) });
    const lines: string[] = [];
    const { fetching } = published({ [macos.name]: VERSION, [linuxX64.name]: "0.27.0-nightly.4" });

    await publishing(folder, hub, fetching, lines);

    expect(hub.calls).toEqual([]);
    expect(lines).toEqual([`macos-arm64 already has ${VERSION}, skipping`, "linux-x64 already has 0.27.0-nightly.4, skipping"]);
  });

  test("still fails on an incomplete platform even when every complete platform was already published", async () => {
    const hub = github();
    const { [windows.checksum]: _, ...windowsWithoutChecksum } = filesOf(windows);
    const folder = folderWith({ ...filesOf(macos), ...windowsWithoutChecksum });
    const { fetching } = published({ [macos.name]: VERSION });

    await expect(publishing(folder, hub, fetching)).rejects.toThrow("Not published: win-x64");
    expect(hub.calls).toEqual([]);
  });

  test("fails on an empty or missing folder, or one with no whole platform, without touching GitHub", async () => {
    const hub = github();
    const { asked, fetching } = published({});

    await expect(publishing(folderWith({}), hub, fetching)).rejects.toThrow("has no files");
    await expect(publishing(join(root, "no-such-folder"), hub, fetching)).rejects.toThrow("has no files");
    await expect(publishing(folderWith({ [windows.installer]: "installer" }), hub, fetching)).rejects.toThrow("can be published");

    expect(hub.calls).toEqual([]);
    expect(asked).toEqual([]);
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

describe("retrying an unacquired macOS runner", () => {
  const RUN_ID = "123456789";
  const REPO = "getmirador/mirador";

  const job = (overrides: Partial<WorkflowJob> = {}): WorkflowJob => ({
    id: 100,
    name: "macos",
    status: "completed",
    conclusion: "cancelled",
    runner_id: 0,
    steps: [],
    ...overrides,
  });

  const run = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
    status: "completed",
    conclusion: "failure",
    run_attempt: 1,
    ...overrides,
  });

  function fakeGh(responses: Record<string, unknown[]>) {
    const calls: string[] = [];
    const queues = new Map(Object.entries(responses).map(([key, values]) => [key, [...values]]));
    const gh = (args: string[]) => {
      const key = args.join(" ");
      calls.push(key);
      const queue = queues.get(key);
      if (!queue || queue.length === 0) throw new Error(`Unexpected gh call: ${key}`);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) throw next;
      return typeof next === "string" ? next : JSON.stringify(next);
    };
    return { calls, gh };
  }

  const runPath = `api repos/${REPO}/actions/runs/${RUN_ID}`;
  const nightlyRunsPath = `api repos/${REPO}/actions/workflows/nightly.yml/runs?branch=main&per_page=5`;
  const attemptJobs = (attempt: number) => `api repos/${REPO}/actions/runs/${RUN_ID}/attempts/${attempt}/jobs?per_page=100`;
  const rerunJob = (id: number) => `api -X POST repos/${REPO}/actions/jobs/${id}/rerun`;
  const noNewerRuns = [{ workflow_runs: [{ id: Number(RUN_ID) }] }];

  test("identifies only a lone macOS job that stopped without a runner or steps", () => {
    const unacquired = job({ id: 42, conclusion: "cancelled", runner_id: 0, steps: [] });
    expect(
      unacquiredMacosJob([
        job({ id: 1, name: "plan", conclusion: "success", runner_id: 10, steps: [{}] }),
        job({ id: 2, name: "windows", conclusion: "skipped", runner_id: null, steps: [] }),
        unacquired,
      ]),
    ).toBe(unacquired);

    const failureWithoutSteps = job({ id: 43, conclusion: "failure", runner_id: null });
    delete failureWithoutSteps.steps;
    expect(unacquiredMacosJob([failureWithoutSteps])).toBe(failureWithoutSteps);

    expect(unacquiredMacosJob([job({ runner_id: 55 })])).toBeNull();
    expect(unacquiredMacosJob([job({ steps: [{ name: "Checkout" }] })])).toBeNull();
    expect(unacquiredMacosJob([job(), job({ id: 2, name: "linux", conclusion: "failure" })])).toBeNull();
    expect(unacquiredMacosJob([job({ name: "windows" })])).toBeNull();
    expect(unacquiredMacosJob([job({ conclusion: "success" })])).toBeNull();
  });

  test("waits, reruns the macOS job, polls while queued, and returns acquired once the next attempt gets a runner", async () => {
    const slept: number[] = [];
    const lines: string[] = [];
    const { calls, gh } = fakeGh({
      [runPath]: [
        run(),
        run(),
        run({ status: "queued", conclusion: null, run_attempt: 2 }),
        run({ status: "in_progress", conclusion: null, run_attempt: 2 }),
      ],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 }), job({ id: 102, name: "publish", conclusion: "success" })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [
        { jobs: [job({ id: 201, status: "queued", conclusion: null, runner_id: 0 })] },
        { jobs: [job({ id: 201, status: "in_progress", conclusion: null, runner_id: 999 })] },
      ],
    });

    const outcome = await retryMacos(RUN_ID, {
      repo: REPO,
      backoffMs: 1000,
      pollMs: 250,
      gh,
      sleep: async (ms) => void slept.push(ms),
      log: (line) => lines.push(line),
    });

    expect(outcome).toBe("acquired");
    expect(slept).toEqual([1000, 250, 250]);
    expect(calls).toContain(rerunJob(101));
    expect(lines.some((line) => line.includes("acquired runner 999"))).toBe(true);
  });

  test("retries across multiple attempts using each attempt's own macOS job id without duplicate job fetches until exhausted", async () => {
    const slept: number[] = [];
    const { calls, gh } = fakeGh({
      [runPath]: [
        run({ run_attempt: 1 }),
        run({ run_attempt: 1 }),
        run({ status: "completed", conclusion: "failure", run_attempt: 2 }),
        run({ status: "completed", conclusion: "failure", run_attempt: 2 }),
        run({ status: "completed", conclusion: "failure", run_attempt: 3 }),
      ],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [{ jobs: [job({ id: 201 })] }],
      [rerunJob(201)]: [""],
      [attemptJobs(3)]: [{ jobs: [job({ id: 301 })] }],
    });

    const outcome = await retryMacos(RUN_ID, {
      repo: REPO,
      maxRetries: 2,
      backoffMs: 10,
      pollMs: 5,
      gh,
      sleep: async (ms) => void slept.push(ms),
      log: () => {},
    });

    expect(outcome).toBe("exhausted");
    expect(calls.filter((call) => call.startsWith("api -X POST"))).toEqual([rerunJob(101), rerunJob(201)]);
    expect(calls.filter((call) => call === attemptJobs(2))).toHaveLength(1);
    expect(slept).toEqual([10, 5, 10, 5]);
  });

  test("stops with not-applicable when macOS failed after getting a runner, or when a retry fails for another reason", async () => {
    const realFailure = fakeGh({
      [runPath]: [run()],
      [attemptJobs(1)]: [{ jobs: [job({ id: 101, conclusion: "failure", runner_id: 77, steps: [{}] })] }],
    });
    expect(await retryMacos(RUN_ID, { repo: REPO, gh: realFailure.gh, sleep: async () => {}, log: () => {} })).toBe("not-applicable");
    expect(realFailure.calls).toEqual([runPath, attemptJobs(1)]);

    const publishFailedOnRetry = fakeGh({
      [runPath]: [run(), run(), run({ status: "completed", conclusion: "failure", run_attempt: 2 })],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [{ jobs: [job({ id: 201 }), job({ id: 202, name: "publish", conclusion: "failure", runner_id: 88, steps: [{}] })] }],
    });
    expect(await retryMacos(RUN_ID, { repo: REPO, maxRetries: 1, gh: publishFailedOnRetry.gh, sleep: async () => {}, log: () => {} })).toBe("not-applicable");
  });

  test("stops with superseded when a newer Nightly run on main exists before rerunning", async () => {
    const { calls, gh } = fakeGh({
      [runPath]: [run(), run()],
      [nightlyRunsPath]: [{ workflow_runs: [{ id: Number(RUN_ID) + 1 }, { id: Number(RUN_ID) }] }],
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
    });

    expect(await retryMacos(RUN_ID, { repo: REPO, gh, sleep: async () => {}, log: () => {} })).toBe("superseded");
    expect(calls.filter((call) => call.startsWith("api -X POST"))).toEqual([]);
  });

  test("stops with already-retried when the run changes during backoff or jumps ahead", async () => {
    const duringBackoff = fakeGh({
      [runPath]: [run({ run_attempt: 1 }), run({ status: "in_progress", conclusion: null, run_attempt: 2 })],
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
    });
    expect(await retryMacos(RUN_ID, { repo: REPO, gh: duringBackoff.gh, sleep: async () => {}, log: () => {} })).toBe("already-retried");

    const jumpedAhead = fakeGh({
      [runPath]: [run({ run_attempt: 1 }), run({ run_attempt: 1 }), run({ status: "queued", conclusion: null, run_attempt: 3 })],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
    });
    expect(await retryMacos(RUN_ID, { repo: REPO, gh: jumpedAhead.gh, sleep: async () => {}, log: () => {} })).toBe("already-retried");
  });

  test("returns succeeded or cancelled when the rerun completes without reporting a macOS runner", async () => {
    const succeeded = fakeGh({
      [runPath]: [run(), run(), run({ status: "completed", conclusion: "success", run_attempt: 2 })],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [{ jobs: [job({ id: 201, conclusion: "skipped", runner_id: null })] }],
    });
    expect(await retryMacos(RUN_ID, { repo: REPO, gh: succeeded.gh, sleep: async () => {}, log: () => {} })).toBe("succeeded");

    const cancelled = fakeGh({
      [runPath]: [run(), run(), run({ status: "completed", conclusion: "cancelled", run_attempt: 2 })],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [{ jobs: [job({ id: 201, conclusion: "cancelled", runner_id: 0 })] }],
    });
    expect(await retryMacos(RUN_ID, { repo: REPO, gh: cancelled.gh, sleep: async () => {}, log: () => {} })).toBe("cancelled");
  });

  test("tolerates transient gh api errors while polling and throws if they persist", async () => {
    const transient = fakeGh({
      [runPath]: [
        run(),
        run(),
        new Error("HTTP 502"),
        run({ status: "in_progress", conclusion: null, run_attempt: 2 }),
        run({ status: "in_progress", conclusion: null, run_attempt: 2 }),
      ],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [new Error("HTTP 404"), { jobs: [job({ id: 201, status: "in_progress", conclusion: null, runner_id: 42 })] }],
    });
    expect(await retryMacos(RUN_ID, { repo: REPO, maxPollErrors: 2, gh: transient.gh, sleep: async () => {}, log: () => {} })).toBe("acquired");

    const persistent = fakeGh({
      [runPath]: [run(), run(), new Error("HTTP 503"), new Error("HTTP 503")],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
    });
    await expect(retryMacos(RUN_ID, { repo: REPO, maxPollErrors: 1, gh: persistent.gh, sleep: async () => {}, log: () => {} })).rejects.toThrow("HTTP 503");
  });

  test("waits for eventual consistency when run_attempt takes multiple polls to increment, and bounds waiting", async () => {
    const { gh } = fakeGh({
      [runPath]: [run({ run_attempt: 1 }), run({ run_attempt: 1 }), run({ run_attempt: 1 }), run({ status: "in_progress", conclusion: null, run_attempt: 2 })],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [{ jobs: [job({ id: 201, status: "in_progress", conclusion: null, runner_id: 555 })] }],
    });

    expect(await retryMacos(RUN_ID, { repo: REPO, maxAppearancePolls: 3, gh, sleep: async () => {}, log: () => {} })).toBe("acquired");

    const stuckQueued = fakeGh({
      [runPath]: [run(), run(), run({ status: "queued", conclusion: null, run_attempt: 2 })],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
      [attemptJobs(2)]: [{ jobs: [job({ id: 201, status: "queued", conclusion: null, runner_id: 0 })] }],
    });
    await expect(retryMacos(RUN_ID, { repo: REPO, maxWaitPolls: 2, gh: stuckQueued.gh, sleep: async () => {}, log: () => {} })).rejects.toThrow(
      `Run ${RUN_ID} attempt 2 stayed unfinished after 2 polls`,
    );
  });

  test("throws when run_attempt never increments within maxAppearancePolls", async () => {
    const { gh } = fakeGh({
      [runPath]: [run({ run_attempt: 1 }), run({ run_attempt: 1 }), run({ run_attempt: 1 })],
      [nightlyRunsPath]: noNewerRuns,
      [attemptJobs(1)]: [{ jobs: [job({ id: 101 })] }],
      [rerunJob(101)]: [""],
    });

    await expect(retryMacos(RUN_ID, { repo: REPO, maxAppearancePolls: 2, gh, sleep: async () => {}, log: () => {} })).rejects.toThrow(
      `Run ${RUN_ID} did not start attempt 2`,
    );
  });

  test("returns not-failed when the run is not completed with failure", async () => {
    const { gh } = fakeGh({ [runPath]: [run({ status: "in_progress", conclusion: null })] });
    expect(await retryMacos(RUN_ID, { repo: REPO, gh, sleep: async () => {}, log: () => {} })).toBe("not-failed");
  });

  test("rejects non-numeric run ids", async () => {
    await expect(retryMacos("not-a-number")).rejects.toThrow('Invalid workflow run ID: "not-a-number"');
  });
});
