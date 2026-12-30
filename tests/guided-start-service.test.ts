import { afterAll, expect, test } from "bun:test";
import * as acp from "@agentclientprotocol/sdk";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstallerCommand } from "../host/guided-start/installers.ts";
import { GuidedStartService, type GuidedStartDependencies } from "../host/guided-start/service.ts";
import { FREE_MODEL, freeProfileDraft, isOffFreeModel, starterProfileDraft, withFreeModelAlone } from "../host/guided-start/starter-profiles.ts";
import { hasStarterProfile, type AccountState, type GuidedStart, type StarterHarness } from "../shared/guided-start.ts";
import type { Profile } from "../shared/model.ts";
import type { ProfileDraft } from "../shared/protocol.ts";
import { parseEnvironment } from "../shared/profile-environment.ts";
import { fakeProgram } from "./fake-program.ts";

const scratch = mkdtempSync(join(tmpdir(), "guided-start-"));
const services: GuidedStartService[] = [];
afterAll(async () => {
  await Promise.all(services.map((service) => service.stop()));
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * A vendor's program: signed in once the folder holds `signed-in`. Its sign-in prints a page and a code, starts a child
 * of its own, and ends when the folder gets `approve`, or when it is pasted a code.
 */
const vendorProgram = (state: string) => `
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const state = ${JSON.stringify(state)};
const args = process.argv.slice(2).join(" ");
const signedIn = () => existsSync(join(state, "signed-in"));
const signIn = () => (writeFileSync(join(state, "signed-in"), ""), process.exit(0));
if (args === "--version") {
  console.log(existsSync(join(state, "version")) ? readFileSync(join(state, "version"), "utf8") : "99.0.0");
  process.exit(0);
}
if (args === "login status" || args === "auth status") process.exit(signedIn() ? 0 : 1);
writeFileSync(join(state, "sign-in-args"), args);
const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(join(state, "child-pid"), String(child.pid));
console.log("Open \\x1b[94mhttps://example.com/sign-in?state=s3cr3t\\x1b[0m and enter WXYZ-1234 there");
process.stdin.on("data", (data) => {
  const pasted = String(data).trim();
  if (pasted === "good-code") signIn();
  console.log("Wrong code " + pasted);
  process.exit(1);
});
setInterval(() => existsSync(join(state, "approve")) && signIn(), 20);
`;

/**
 * An installer's downloads as the test draws them: it prints the file `print-0`, then `print-1` and so on as each
 * appears, until one is empty. Told to stop, it draws once more.
 */
const printsWhatItIsGiven = (state: string) => `
const printing = require("node:fs");
process.on("SIGTERM", () => (process.stderr.write("\\r######## 90.0%"), process.exit(1)));
(async () => {
  for (let next = 0; ; next++) {
    const file = require("node:path").join(${JSON.stringify(state)}, "print-" + next);
    while (!printing.existsSync(file)) await Bun.sleep(10);
    const text = printing.readFileSync(file, "utf8");
    if (!text) break;
    process.stderr.write(text);
  }
  install();
})();
`;

const programNames: Record<StarterHarness, string> = { codex: "codex", claude: "claude", antigravity: "agy", copilot: "copilot", opencode: "opencode" };

const modelOptions = (current: string, offered: string[]): SessionConfigOption[] => [
  { type: "select", id: "model", name: "Model", category: "model", currentValue: current, options: offered.map((value) => ({ value, name: value })) },
];

function setUp({ installed = [] as StarterHarness[], signedIn = false, installerInstalls = true, installerPrints = false, profiles = [] as Profile[] } = {}) {
  const state = mkdtempSync(join(scratch, "state-"));
  const bin = join(state, "bin");
  mkdirSync(bin);
  const programOf = (harness: StarterHarness) => join(bin, programNames[harness]);
  const install = (harness: StarterHarness) => fakeProgram(bin, programNames[harness], vendorProgram(state));
  installed.forEach(install);
  if (signedIn) writeFileSync(join(state, "signed-in"), "");

  const installerRuns = () => (existsSync(join(state, "installer-runs")) ? readFileSync(join(state, "installer-runs"), "utf8").trim().split("\n") : []);
  const installerFor = (harness: StarterHarness): InstallerCommand => {
    const script = `
const { appendFileSync, chmodSync, rmSync, writeFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(join(state, "installer-runs"))}, ${JSON.stringify(`${harness}\n`)});
console.log("Downloading https://example.com/release.tar.gz?token=abc");
function install() {
  if (!${installerInstalls}) return;
  writeFileSync(${JSON.stringify(programOf(harness))}, "#!" + process.execPath + "\\n" + ${JSON.stringify(vendorProgram(state))});
  chmodSync(${JSON.stringify(programOf(harness))}, 0o755);
  rmSync(${JSON.stringify(join(state, "version"))}, { force: true });
}
${installerPrints ? printsWhatItIsGiven(state) : "install();"}
`;
    return { command: [fakeProgram(state, `install-${harness}`, script)], env: {} };
  };

  const published: (GuidedStart | null)[] = [];
  const accountLists: AccountState[][] = [];
  const saved: ProfileDraft[] = [];
  const tested: ProfileDraft[] = [];
  let answer: (draft: ProfileDraft) => Promise<{ configOptions: SessionConfigOption[] }> = async (draft) => {
    if (draft.harness !== "opencode" && draft.harness !== "claude" && !existsSync(join(state, "signed-in"))) throw acp.RequestError.authRequired();
    return { configOptions: modelOptions(draft.model ?? "default", [draft.model ?? "default"]) };
  };
  const dependencies: GuidedStartDependencies = {
    installedAgent: (harness) => (existsSync(programOf(harness)) ? { program: programOf(harness), environment: {} } : null),
    installerOf: installerFor,
    testProfile: (draft) => {
      tested.push(draft);
      return answer(draft);
    },
    profiles: () => profiles,
    saveProfile: (draft) => {
      saved.push(draft);
      const profile = { ...draft, id: `saved-${saved.length}`, createdAt: 1 } as Profile;
      profiles.push(profile);
      return profile;
    },
    changed: (guidedStart) => published.push(guidedStart),
    accountsChanged: (accounts) => accountLists.push(accounts),
  };
  const service = new GuidedStartService(dependencies);
  services.push(service);

  const step = () => published.at(-1)?.step;
  let printed = 0;
  const print = (text: string) => {
    const file = join(state, `print-${printed++}`);
    writeFileSync(`${file}.partial`, text);
    renameSync(`${file}.partial`, file);
  };
  const downloads = () => published.flatMap((guidedStart) => (guidedStart?.step.phase === "installing" ? [guidedStart.step.download] : []));
  const reaches = async (phase: string) => {
    await until(() => step()?.phase === phase);
    return step() as Extract<GuidedStart["step"], { phase: "failed" }>;
  };
  return {
    service,
    state,
    published,
    accountLists,
    saved,
    tested,
    profiles,
    installerRuns,
    step,
    reaches,
    print,
    downloads,
    phases: () => published.map((guidedStart) => guidedStart?.step.phase).filter((phase, index, all) => phase !== all[index - 1]),
    approve: () => writeFileSync(join(state, "approve"), ""),
    answerTests: (next: typeof answer) => (answer = next),
  };
}

async function until(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waited in vain");
    await Bun.sleep(10);
  }
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const posixTest = test.skipIf(process.platform === "win32");

posixTest("a missing program is installed, signed in with its page and checked, then gets a profile", async () => {
  const guided = setUp();

  guided.service.begin("chatgpt", { pageOnHost: false });
  await until(() => Boolean((guided.step() as { code?: string | null } | undefined)?.code));

  expect(guided.step()).toEqual({ phase: "signing-in", link: "https://example.com/sign-in?state=s3cr3t", code: "WXYZ-1234", takesCode: false });
  expect(readFileSync(join(guided.state, "sign-in-args"), "utf8")).toBe("login --device-auth");
  guided.approve();
  await guided.reaches("ready");

  expect(guided.phases()).toEqual(["installing", "checking", "signing-in", "checking", "ready"]);
  expect(guided.installerRuns()).toEqual(["codex"]);
  expect(guided.saved).toEqual([starterProfileDraft("codex")]);
  expect(guided.saved[0]!.bypassPermissions).toBe(false);
  expect(guided.step()).toEqual({ phase: "ready", profileId: "saved-1" });
});

posixTest("an installed and signed-in program is neither downloaded nor signed in again", async () => {
  const guided = setUp({ installed: ["codex"], signedIn: true });

  guided.service.begin("chatgpt", { pageOnHost: true });
  await guided.reaches("ready");

  expect(guided.phases()).toEqual(["checking", "ready"]);
  expect(guided.installerRuns()).toEqual([]);
  expect(existsSync(join(guided.state, "sign-in-args"))).toBe(false);
});

posixTest("a profile the harness already has is used rather than another one", async () => {
  const existing = { ...starterProfileDraft("codex"), id: "mine", createdAt: 1 } as Profile;
  const guided = setUp({ installed: ["codex"], signedIn: true, profiles: [existing] });

  guided.service.begin("chatgpt", { pageOnHost: true });
  await guided.reaches("ready");

  expect(guided.step()).toEqual({ phase: "ready", profileId: "mine" });
  expect(guided.saved).toEqual([]);
});

posixTest("a page on the host's computer signs Codex in without a code", async () => {
  const guided = setUp({ installed: ["codex"] });

  guided.service.begin("chatgpt", { pageOnHost: true });
  await until(() => Boolean((guided.step() as { link?: string } | undefined)?.link));

  expect(guided.step()).toMatchObject({ code: null });
  expect(readFileSync(join(guided.state, "sign-in-args"), "utf8")).toBe("login");
  guided.approve();
  await guided.reaches("ready");
});

posixTest("cancelling ends the sign-in with everything it started", async () => {
  const guided = setUp({ installed: ["copilot"] });
  guided.service.begin("copilot", { pageOnHost: true });
  await until(() => existsSync(join(guided.state, "child-pid")));
  await until(() => readFileSync(join(guided.state, "child-pid"), "utf8") !== "");
  const child = Number(readFileSync(join(guided.state, "child-pid"), "utf8"));
  expect(isAlive(child)).toBe(true);

  guided.service.cancel();

  expect(guided.published.at(-1)).toBeNull();
  await until(() => !isAlive(child));
  await Bun.sleep(100);
  expect(guided.published.at(-1)).toBeNull();
  expect(guided.saved).toEqual([]);
});

posixTest("back at the accounts, the one just installed says so", async () => {
  const guided = setUp();
  guided.service.look();
  const chatgpt = () => guided.accountLists.at(-1)!.find(({ account }) => account === "chatgpt");
  expect(chatgpt()).toEqual({ account: "chatgpt", installed: false, signedIn: null });
  guided.service.begin("chatgpt", { pageOnHost: true });
  await guided.reaches("signing-in");

  guided.service.cancel();

  expect(chatgpt()).toEqual({ account: "chatgpt", installed: true, signedIn: null });
  await until(() => chatgpt()?.signedIn === false);
});

posixTest("choosing another account ends the sign-in before the next one starts", async () => {
  const guided = setUp({ installed: ["copilot", "codex"] });
  guided.service.begin("copilot", { pageOnHost: true });
  await until(() => existsSync(join(guided.state, "child-pid")) && readFileSync(join(guided.state, "child-pid"), "utf8") !== "");
  const child = Number(readFileSync(join(guided.state, "child-pid"), "utf8"));
  rmSync(join(guided.state, "sign-in-args"));

  guided.service.begin("chatgpt", { pageOnHost: true });
  await until(() => existsSync(join(guided.state, "sign-in-args")));

  expect(isAlive(child)).toBe(false);
  expect(guided.service.current?.account).toBe("chatgpt");
  guided.service.cancel();
});

posixTest("what a cancelled run was waiting for is not acted on", async () => {
  const guided = setUp({ installed: ["opencode"] });
  const answer = Promise.withResolvers<{ configOptions: SessionConfigOption[] }>();
  guided.answerTests(() => answer.promise);
  guided.service.begin("free", { pageOnHost: true });
  await until(() => guided.tested.length === 1);

  guided.service.cancel();
  answer.resolve({ configOptions: modelOptions(FREE_MODEL, [FREE_MODEL]) });
  await Bun.sleep(100);

  expect(guided.published.at(-1)).toBeNull();
  expect(guided.saved).toEqual([]);
});

posixTest("an installer that ends well without installing anything has failed, and says what it printed without secrets", async () => {
  const guided = setUp({ installerInstalls: false });

  guided.service.begin("chatgpt", { pageOnHost: true });
  const failed = await guided.reaches("failed");

  expect(failed.during).toBe("install");
  expect(failed.log).toBe("Downloading https://example.com/release.tar.gz?…\nThe installer finished, but its program isn't there or doesn't start.");
  expect(guided.saved).toEqual([]);
});

posixTest("an agent that doesn't start is asked once, and why shows under what was printed before", async () => {
  const guided = setUp({ installed: ["copilot", "codex"], signedIn: true });
  guided.answerTests(async () => {
    throw new Error("It gave no answer.");
  });

  guided.service.begin("google", { pageOnHost: true });
  guided.service.begin("copilot", { pageOnHost: true });
  expect((await guided.reaches("failed")).log).toBe("It gave no answer.");
  expect(guided.tested.map(({ harness }) => harness)).toEqual(["copilot"]);
});

posixTest("a Claude Code too old for Mirador is installed again", async () => {
  const guided = setUp({ installed: ["claude"], signedIn: true });
  writeFileSync(join(guided.state, "version"), "1.0.0");

  guided.service.begin("claude", { pageOnHost: true });
  await guided.reaches("ready");

  expect(guided.installerRuns()).toEqual(["claude"]);
  expect(guided.phases()).toEqual(["checking", "installing", "checking", "ready"]);
});

posixTest("Claude is ready only once it says itself that it is signed in, and takes the code pasted", async () => {
  const guided = setUp({ installed: ["claude"] });

  guided.service.begin("claude", { pageOnHost: true });
  await until(() => Boolean((guided.step() as { link?: string } | undefined)?.link));
  expect(guided.step()).toMatchObject({ code: null, takesCode: true });
  guided.service.pasteCode(" good-code\r\n");
  await guided.reaches("ready");

  expect(guided.tested.map(({ harness }) => harness)).toEqual(["claude"]);
});

posixTest("a sign-in that fails keeps neither the link's query, the code nor what was pasted", async () => {
  const guided = setUp({ installed: ["antigravity"] });
  guided.service.begin("google", { pageOnHost: true });
  await until(() => Boolean((guided.step() as { link?: string } | undefined)?.link));

  guided.service.pasteCode("my-pasted-secret");
  const failed = await guided.reaches("failed");

  expect(failed.during).toBe("sign-in");
  expect(failed.log).toContain("Wrong code …");
  for (const secret of ["s3cr3t", "WXYZ-1234", "my-pasted-secret"]) expect(JSON.stringify(failed)).not.toContain(secret);
  expect(readFileSync(join(guided.state, "sign-in-args"), "utf8")).toBe("acp --login");
});

posixTest("the free account starts on the model that keeps nothing, pinned for titles too, in a profile of its own", async () => {
  const existing = { ...starterProfileDraft("opencode"), id: "mine", createdAt: 1 } as Profile;
  const guided = setUp({ installed: ["opencode"], profiles: [existing] });

  guided.service.begin("free", { pageOnHost: true });
  await guided.reaches("ready");

  expect(guided.saved).toEqual([freeProfileDraft()]);
  expect(guided.saved[0]).toMatchObject({ name: "opencode (free)", freeModel: true, model: FREE_MODEL });
  const pinned = JSON.parse(parseEnvironment(guided.saved[0]!.environment).set.OPENCODE_CONFIG_CONTENT!);
  expect(pinned).toEqual({
    model: FREE_MODEL,
    small_model: FREE_MODEL,
    provider: { opencode: { models: { "deepseek-v4.1-flash-free": { options: { reasoningEffort: "none" } } } } },
  });
  expect(guided.tested).toEqual([freeProfileDraft()]);
});

posixTest("the free account fails where its model is gone, never starting on another", async () => {
  const guided = setUp({ installed: ["opencode"] });
  guided.answerTests(async () => ({ configOptions: modelOptions("opencode/big-pickle", ["opencode/big-pickle", "opencode/deepseek-v4.1-flash"]) }));

  guided.service.begin("free", { pageOnHost: true });
  const failed = await guided.reaches("failed");

  expect(failed.problem).toEqual({ code: "free-model-gone" });
  expect(failed.during).toBe("check");
  expect(guided.saved).toEqual([]);
});

test("only the free profile is held back where it isn't on its model", () => {
  const free = freeProfileDraft() as Profile;
  const elsewhere = modelOptions("opencode/big-pickle", ["opencode/big-pickle", FREE_MODEL]);

  expect(isOffFreeModel(free, elsewhere)).toBe(true);
  expect(isOffFreeModel(free, modelOptions("opencode/big-pickle", ["opencode/big-pickle"]))).toBe(true);
  expect(isOffFreeModel(free, [])).toBe(true);
  expect(isOffFreeModel(free, modelOptions(FREE_MODEL, ["opencode/big-pickle", FREE_MODEL]))).toBe(false);
  expect(isOffFreeModel(starterProfileDraft("opencode") as Profile, elsewhere)).toBe(false);
});

test("the free profile offers its model alone, and says so where that model is gone", () => {
  const free = freeProfileDraft() as Profile;
  const offered = modelOptions(FREE_MODEL, ["opencode/big-pickle", FREE_MODEL]);
  const withoutIt = modelOptions("opencode/big-pickle", ["opencode/big-pickle"]);

  expect(withFreeModelAlone(free, offered)).toEqual(modelOptions(FREE_MODEL, [FREE_MODEL]));
  expect(withFreeModelAlone(free, withoutIt)).toEqual(withoutIt);
  expect(withFreeModelAlone(starterProfileDraft("opencode") as Profile, offered)).toEqual(offered);
  expect(withFreeModelAlone(undefined, offered)).toEqual(offered);
});

posixTest("looking says at once what is installed, then who is signed in", async () => {
  const guided = setUp({ installed: ["codex", "opencode"], signedIn: true });
  const accounts = (signedIn: Record<string, boolean | null>) =>
    (["chatgpt", "claude", "google", "copilot", "free"] as const).map((account) => ({
      account,
      installed: account === "chatgpt" || account === "free",
      signedIn: signedIn[account] ?? null,
    }));

  guided.service.look();

  expect(guided.accountLists.at(-1)).toEqual(accounts({}));
  await until(() => guided.accountLists.at(-1)!.some(({ signedIn }) => signedIn === true));
  expect(guided.accountLists.at(-1)).toEqual(accounts({ chatgpt: true }));
});

posixTest("a check begun before the accounts were looked at anew says nothing any more", async () => {
  const guided = setUp({ installed: ["copilot"] });
  const answers = [Promise.withResolvers<{ configOptions: SessionConfigOption[] }>(), Promise.withResolvers<{ configOptions: SessionConfigOption[] }>()];
  guided.answerTests(() => answers[guided.tested.length - 1]!.promise);
  const copilot = () => guided.accountLists.at(-1)!.find(({ account }) => account === "copilot");
  guided.service.look();
  await until(() => guided.tested.length === 1);
  guided.service.cancel();
  await until(() => guided.tested.length === 2);

  answers[1]!.resolve({ configOptions: [] });
  await until(() => copilot()?.signedIn === true);
  answers[0]!.reject(acp.RequestError.authRequired());
  await Bun.sleep(50);

  expect(copilot()?.signedIn).toBe(true);
});

posixTest("looking during a run starts no check beside it", async () => {
  const guided = setUp({ installed: ["codex", "copilot"] });
  guided.service.begin("chatgpt", { pageOnHost: true });
  await guided.reaches("signing-in");

  guided.service.look();
  await Bun.sleep(50);

  expect(guided.tested).toEqual([]);
  guided.service.cancel();
  await until(() => guided.tested.length === 1);
});

const bar = (percent: string) => `\r##########  ${percent}%`;

posixTest("how far the download is gets published once for each whole percentage, then that it is done", async () => {
  const guided = setUp({ installerPrints: true });
  const shows = (download: number | "done") => until(() => guided.downloads().at(-1) === download);
  guided.service.begin("chatgpt", { pageOnHost: true });

  guided.print(`\r#=#=#                              ${bar("0.4")}`);
  guided.print(bar("10.0"));
  await shows(10);
  guided.print(bar("10.9"));
  guided.print(bar("45.5"));
  await shows(45);
  guided.print(`${bar("100.0")}\n`);
  await shows("done");
  guided.print(`${bar("100.0")}\n`);
  guided.print(bar("3.0"));
  await shows(3);
  guided.print("");
  await guided.reaches("signing-in");

  expect(guided.downloads()).toEqual([undefined, undefined, 10, 45, "done", 3]);
  guided.service.cancel();
});

posixTest("a small file that arrives at once shows no download", async () => {
  const guided = setUp({ installerPrints: true });
  guided.service.begin("chatgpt", { pageOnHost: true });

  guided.print(`${bar("100.0")}\n`);
  guided.print("");
  await guided.reaches("signing-in");

  expect(guided.downloads()).toEqual([undefined, undefined]);
  guided.service.cancel();
});

posixTest("what a cancelled installer still draws is not published", async () => {
  const guided = setUp({ installerPrints: true });
  guided.service.begin("chatgpt", { pageOnHost: true });
  guided.print(bar("10.0"));
  await until(() => guided.downloads().at(-1) === 10);

  guided.service.cancel();
  await guided.service.stop();

  expect(guided.published.at(-1)).toBeNull();
  expect(guided.downloads()).toEqual([undefined, undefined, 10]);
});

posixTest("signing in again runs sign-in on an already signed-in program, reuses the plain profile, and updates accounts", async () => {
  const custom = { ...starterProfileDraft("codex"), id: "custom", environment: "CODEX_HOME=/tmp/work", createdAt: 1 } as Profile;
  const plain = { ...starterProfileDraft("codex"), id: "plain", environment: "", createdAt: 2 } as Profile;
  const guided = setUp({ installed: ["codex"], signedIn: true, profiles: [custom, plain] });
  const chatgpt = () => guided.accountLists.at(-1)?.find(({ account }) => account === "chatgpt");
  guided.service.look();
  await until(() => chatgpt()?.signedIn === true);

  guided.service.begin("chatgpt", { pageOnHost: true, signInAgain: true });
  await until(() => Boolean((guided.step() as { link?: string } | undefined)?.link));
  expect(guided.published.at(-1)?.signInAgain).toBe(true);
  expect(existsSync(join(guided.state, "sign-in-args"))).toBe(true);

  guided.approve();
  await guided.reaches("ready");

  expect(guided.phases()).toEqual(["checking", "signing-in", "checking", "ready"]);
  expect(guided.step()).toEqual({ phase: "ready", profileId: "plain" });
  expect(guided.published.at(-1)?.signInAgain).toBe(true);
  expect(guided.saved).toEqual([]);
  expect(chatgpt()).toEqual({ account: "chatgpt", installed: true, signedIn: true });
});

posixTest("a failed sign-in again keeps signInAgain on the published state", async () => {
  const guided = setUp({ installed: ["antigravity"], signedIn: true });

  guided.service.begin("google", { pageOnHost: true, signInAgain: true });
  await until(() => Boolean((guided.step() as { link?: string } | undefined)?.link));
  guided.service.pasteCode("wrong-code");
  const failed = await guided.reaches("failed");

  expect(failed.during).toBe("sign-in");
  expect(guided.published.at(-1)?.signInAgain).toBe(true);
});

posixTest("a normal run omits signInAgain and updates looked accounts on completion", async () => {
  const guided = setUp({ installed: ["codex"], signedIn: false });
  const chatgpt = () => guided.accountLists.at(-1)?.find(({ account }) => account === "chatgpt");
  guided.service.look();
  await until(() => chatgpt()?.signedIn === false);

  guided.service.begin("chatgpt", { pageOnHost: true });
  await guided.reaches("signing-in");
  expect("signInAgain" in guided.published.at(-1)!).toBe(false);

  guided.approve();
  await guided.reaches("ready");

  expect("signInAgain" in guided.published.at(-1)!).toBe(false);
  expect(chatgpt()).toEqual({ account: "chatgpt", installed: true, signedIn: true });
});

posixTest("signInAgain is ignored for the free account, and custom-env profiles are reused when no plain one exists", async () => {
  const freeGuided = setUp({ installed: ["opencode"] });
  freeGuided.service.begin("free", { pageOnHost: true, signInAgain: true });
  await freeGuided.reaches("ready");
  expect("signInAgain" in freeGuided.published.at(-1)!).toBe(false);

  const customOnly = { ...starterProfileDraft("codex"), id: "custom", environment: "CODEX_HOME=/tmp/work", createdAt: 1 } as Profile;
  const codexGuided = setUp({ installed: ["codex"], signedIn: true, profiles: [customOnly] });
  codexGuided.service.begin("chatgpt", { pageOnHost: true });
  await codexGuided.reaches("ready");
  expect(codexGuided.step()).toEqual({ phase: "ready", profileId: "custom" });
  expect(codexGuided.saved).toEqual([]);
});

test("hasStarterProfile recognizes the pinned free profile and ignores unrelated local opencode profiles", () => {
  const localFree = { ...starterProfileDraft("opencode"), freeModel: true, environment: "OPENCODE_CONFIG=/tmp/local.json" };
  expect(hasStarterProfile([localFree], "free")).toBe(false);
  expect(hasStarterProfile([freeProfileDraft()], "free")).toBe(true);
  expect(hasStarterProfile([starterProfileDraft("codex")], "chatgpt")).toBe(true);
  expect(hasStarterProfile([starterProfileDraft("codex")], "copilot")).toBe(false);
});
