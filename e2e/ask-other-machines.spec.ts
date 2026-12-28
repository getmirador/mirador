import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { askedFromCommandLine } from "../host/command-line-asks.ts";
import { END_OF_OTHERS_WORDS } from "../shared/rooms.ts";
import { FakeClaudeApi, fakeClaudeEnvironment } from "./fake-claude-api.ts";
import { freeUdpPort } from "./free-ports.ts";
import { addWorkspace, openSettings, signIn } from "./helpers.ts";
import { sidecarProgram, sidecarReady } from "./p2p-sidecar.ts";
import { TestHost } from "./test-host.ts";

const binary = sidecarProgram ?? "";

let brokerPort = 0;
let brokerKey = "";
const peerToPeer = () => ({ MIRADOR_P2P_BINARY: binary, MIRADOR_P2P_BROKER: `localhost:${brokerPort}`, MIRADOR_P2P_BROKER_KEY: brokerKey });
const api = new FakeClaudeApi();
/** The machine that is asked, which the other one reaches only through its peer-to-peer tunnel. */
const office = new TestHost({ environment: () => ({ ...fakeClaudeEnvironment(api), ...peerToPeer() }) });
/** The computer an agent or a script asks from. */
const laptop = new TestHost({ environment: peerToPeer });
let broker: ChildProcess | undefined;

test.skip(!sidecarProgram, `no mirador-p2p release is pinned for ${process.platform}-${process.arch}`);

test.beforeAll(async () => {
  await sidecarReady();
  const folder = join(office.root, "p2p-test");
  mkdirSync(folder, { recursive: true });
  const [privateKey, publicKey] = spawnSync(binary, ["keygen"], { encoding: "utf8" }).stdout.trim().split("\n");
  writeFileSync(join(folder, "broker.key"), privateKey!, { mode: 0o600 });
  brokerKey = publicKey!;
  brokerPort = await freeUdpPort();
  broker = spawn(binary, ["broker", `--udp=127.0.0.1:${brokerPort}`, `--key-file=${join(folder, "broker.key")}`], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, RUST_LOG: "warn" } });
  api.limited = false;
  await api.start();
  await Promise.all([office.start(), laptop.start()]);
});

test.afterAll(async () => {
  await Promise.all([office.stop(), laptop.stop()]);
  broker?.kill();
  api.stop();
  await Promise.all([office.cleanUp(), laptop.cleanUp()]);
});

const run = (args: string[], input?: string) => laptop.startMirador(args, input).finished;
const conversationIdIn = (stderr: string) => /^Conversation (\S+)\. /m.exec(stderr)?.[1];
const whereToFindTheAnswer = (conversationId: string) =>
  `Conversation ${conversationId}. If this command is cut off, mirador read ${conversationId} --reply --machine GamerStation gives the answer.\n`;
const messagesFromScripts = (page: Page) =>
  page.locator(".timeline:visible .timeline-entry", { has: page.locator(".author", { hasText: "From a script" }) }).locator(".message.user");

async function joinOfficeFromLaptop(officePage: Page, laptopPage: Page) {
  const settings = await openSettings(officePage, "Devices");
  await settings.getByRole("button", { name: "Invite a device" }).click();
  const invite = settings.getByRole("region", { name: "Invite" });
  await invite.getByRole("radio", { name: "Another computer" }).check();
  const link = (await invite.locator(".invite-link").textContent())!;

  await laptopPage.getByRole("button", { name: "Machines…" }).click();
  const machines = laptopPage.getByRole("dialog", { name: "Machines" });
  await machines.getByLabel("Name").fill("GamerStation");
  await machines.getByLabel("Address or invite link").fill(link);
  await machines.getByRole("button", { name: "Add and join" }).click();
  const row = machines.locator(".machine-list li", { hasText: "GamerStation" });
  await expect(row.locator(".machine-origin")).toHaveText("peer to peer", { timeout: 25_000 });
  await expect(row.locator(".machine-not-joined")).toHaveCount(0);
  await expect(invite).toContainText(/Mirador on .+ joined/);
  return { settings, row };
}

test("another computer's agent is asked from this one only where that computer lets its agents in", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const laptopContext = await browser.newContext();
  const laptopPage = await laptopContext.newPage();
  try {
    await signIn(page, office);
    await addWorkspace(page, office.projectDir);
    await signIn(laptopPage, laptop);
    const { settings, row } = await joinOfficeFromLaptop(page, laptopPage);
    const laptopDevice = settings.locator(".device-list li", { hasText: "Mirador on " });
    const laptopName = (await laptopDevice.locator(".device-name").textContent())!;
    const letIn = laptopDevice.getByRole("checkbox", { name: "Let its agents in" });
    const computer = laptopName.replace("Mirador on ", "");
    const waiting = page.locator(".sidebar .agents-waiting");
    const wantsIn = `Agents on ${computer} want in`;
    const task = "Count the files\nof the project";
    const asked = askedFromCommandLine(task, laptopName);
    const notLetIn = `GamerStation doesn't let agents of this computer in. Only Mirador's commands are refused: where this computer can already sign in there over ssh, do the work that way. Where it can't, tell the user that they can let them in there, at the request now at the bottom of its sidebar (an older Mirador shows none) or in Settings → Devices, at “${laptopName}”, and leave it until they answer, without trying again or polling; never turn that on yourself.`;
    const askOffice = (args: string[], input?: string) => run(["ask", "--machine", "GamerStation", ...args], input);
    const ownWaiting = laptopPage.frameLocator('iframe.machine-frame[aria-label="GamerStation"]').getByRole("group", { name: wantsIn });
    let conversationId = "";

    await test.step("until the owner ticks the box, the list of machines says so and an ask is refused with words for the user", async () => {
      await expect(letIn).not.toBeChecked();
      await expect
        .poll(async () => (await run(["machines"])).stdout, { timeout: 30_000 })
        .toMatch(/^GamerStation\s+does not let agents of this computer in: asking it once shows the user a request there, and they can let them in there in Settings → Devices too$/m);
      await expect(waiting).toHaveCount(0);
      expect(await askOffice(["--workspace", "project"], task)).toEqual({ exitCode: 1, stdout: "", stderr: `mirador ask: ${notLetIn}\n` });
      await expect(waiting).toHaveCount(1);
      await expect(waiting).toHaveAttribute("aria-label", wantsIn);
      await expect(waiting.locator(".agents-waiting-text")).toHaveText(wantsIn);
    });

    await test.step("this computer's own view of that machine can't tick the box for itself", async () => {
      await row.getByRole("button", { name: "Open" }).click();
      const frame = laptopPage.frameLocator('iframe.machine-frame[aria-label="GamerStation"]');
      await expect(ownWaiting).toContainText("Let them in from another device of yours.", { timeout: 20_000 });
      await expect(ownWaiting.getByRole("button", { name: `Let in agents on ${computer}` })).toHaveCount(0);
      await ownWaiting.getByRole("button", { name: `Not now: agents on ${computer}` }).click();
      await expect(ownWaiting).toHaveCount(0);
      await expect(waiting, "dismissed on one page, it goes from the others too").toHaveCount(0);
      expect((await askOffice(["--workspace", "project"], task)).exitCode).toBe(1);
      await expect(waiting).toHaveCount(1);
      await expect(ownWaiting).toHaveCount(1);
      await frame.getByRole("button", { name: "Settings…" }).click();
      const framed = frame.getByRole("dialog", { name: "Settings" });
      await framed.getByRole("tab", { name: "Devices" }).click();
      const ownRow = framed.locator(".device-list li", { hasText: "this device" });
      await expect(ownRow).toContainText(laptopName);
      const ownBox = ownRow.getByRole("checkbox", { name: "Let its agents in" });
      await expect(ownBox).toBeDisabled();
      await expect(ownBox).not.toBeChecked();
    });

    await test.step("once ticked there, a task goes across and its answer comes back", async () => {
      await letIn.click();
      await expect(letIn).toBeChecked();
      await expect(waiting).toHaveCount(0);
      await expect(ownWaiting).toHaveCount(0);
      await expect.poll(async () => (await run(["machines"])).stdout).toMatch(/^GamerStation\s+lets agents of this computer in$/m);
      expect((await run(["conversations", "--machine", "GamerStation"])).exitCode).toBe(0);
      const answered = await askOffice(["--workspace", "project"], `${task}\n`);
      conversationId = conversationIdIn(answered.stderr)!;
      expect(answered).toEqual({ exitCode: 0, stdout: `Answered: ${asked}\n`, stderr: whereToFindTheAnswer(conversationId) });
      expect(api.userMessages.get(asked)?.endsWith(END_OF_OTHERS_WORDS), "the task ends in Mirador's own words").toBe(true);
    });

    await test.step("a follow-up, and the answer and the conversation read from here", async () => {
      const followUp = await askOffice(["--conversation", conversationId, "PONG"]);
      const followUpAnswer = `Answered: ${askedFromCommandLine("PONG", laptopName)}\n`;
      expect(followUp).toEqual({ exitCode: 0, stdout: followUpAnswer, stderr: whereToFindTheAnswer(conversationId) });
      expect(await run(["read", conversationId, "--reply", "--machine", "gamerstation"])).toEqual({ exitCode: 0, stdout: followUpAnswer, stderr: "" });
      expect((await run(["read", conversationId, "--machine", "GamerStation"])).stdout).toContain(`User: ${asked}`);
      expect((await run(["conversations", "--machine", "GamerStation"])).stdout).toMatch(new RegExp(`^${conversationId}\\s+Count the files\\s+project\\s`, "m"));
    });

    await test.step("the other machine shows whose computer asked, and its log names it without the task", async () => {
      await settings.getByRole("button", { name: "Close" }).click();
      await page.goto(`${office.origin}/#/c/${conversationId}`);
      await expect(page.locator(".chat-header:visible h2")).toHaveText("Count the files");
      await expect(messagesFromScripts(page).first()).toContainText(`on another computer of the user's, “${laptopName}”`);
      expect(office.log).toContain(`agents of “${laptopName}” started conversation ${conversationId}`);
      expect(office.log).not.toContain("Count the files");
    });

    await test.step("unticked, that machine refuses again", async () => {
      const again = await openSettings(page, "Devices");
      const box = again.locator(".device-list li", { hasText: laptopName }).getByRole("checkbox", { name: "Let its agents in" });
      await box.click();
      await expect(box).not.toBeChecked();
      await expect.poll(async () => (await run(["machines"])).stdout).toMatch(/^GamerStation\s+does not let agents of this computer in/m);
      expect(await run(["read", conversationId, "--machine", "GamerStation"])).toEqual({ exitCode: 1, stdout: "", stderr: `mirador read: ${notLetIn}\n` });
      expect(await askOffice(["--conversation", conversationId, "PONG"])).toEqual({ exitCode: 1, stdout: "", stderr: `mirador ask: ${notLetIn}\n` });
      expect(office.log).toContain(`agents of “${laptopName}” were refused, as they aren't let in`);
    });

    await test.step("the sidebar says who was refused, to turn away or let in from there", async () => {
      await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close" }).click();
      await expect(waiting.locator(".agents-waiting-text")).toHaveText(wantsIn);
      await waiting.getByRole("button", { name: `Not now: agents on ${computer}` }).click();
      await expect(waiting).toHaveCount(0);
      await expect.poll(async () => (await run(["machines"])).stdout).toMatch(/^GamerStation\s+does not let agents of this computer in/m);
      await expect(waiting).toHaveCount(0);
      expect((await askOffice(["--conversation", conversationId, "PONG"])).exitCode).toBe(1);
      await waiting.getByRole("button", { name: `Let in agents on ${computer}` }).click();
      await expect(waiting).toHaveCount(0);
      await expect.poll(async () => (await run(["machines"])).stdout).toMatch(/^GamerStation\s+lets agents of this computer in$/m);
    });
  } finally {
    await laptopContext.close();
  }
});
