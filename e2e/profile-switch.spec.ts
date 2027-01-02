import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, conversationSettings, createProfile, sendMessage, signIn, startConversation } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const agentLogFile = join(host.root, "agent-log");
const sessionsHeld = join(host.root, "sessions-held");
const profileNames = ["first", "held", "last"] as const;
const promptsFile = (name: string) => join(host.root, `${name}-prompts`);

const environmentFor = (name: (typeof profileNames)[number]) =>
  [
    `OPENCODE_FAKE_ACP_NAME=${name}`,
    `OPENCODE_FAKE_ACP_PROMPTS=${promptsFile(name)}`,
    `OPENCODE_FAKE_ACP_LOG=${agentLogFile}`,
    ...(name === "held" ? ["OPENCODE_FAKE_ACP_MODES=1", `OPENCODE_FAKE_ACP_NEW_SESSIONS_HELD_BY=${sessionsHeld}`] : []),
  ].join("\n");

const linesOf = (file: string) => readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
const prompts = (name: (typeof profileNames)[number]) => linesOf(promptsFile(name));
const heldSessionsClosed = () => linesOf(agentLogFile).filter((line) => line.startsWith("held closed ")).length;
const agentOutput = () => {
  const logs = join(host.dataDir, "logs");
  if (!existsSync(logs)) return "";
  return readdirSync(logs, { recursive: true })
    .filter((entry) => String(entry).endsWith(".log"))
    .map((entry) => readFileSync(join(logs, String(entry)), "utf8"))
    .join("\n");
};
const newSessionRequests = () => (agentOutput().match(/asked for a new session/g) ?? []).length;

const status = (page: Page) => page.locator(".chat-header:visible .badge");
const profilePicker = async (page: Page) => (await conversationSettings(page)).getByLabel("Profile", { exact: true });
const chosenProfile = async (page: Page) => (await profilePicker(page)).locator("option:checked");

test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_LOG: agentLogFile });
  profileNames.forEach((name) => writeFileSync(promptsFile(name), ""));
  writeFileSync(agentLogFile, "");
  writeFileSync(sessionsHeld, "");
  await host.start();
});

test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("quick profile picks finish on the last one without waiting for a superseded session, and a message sent meanwhile goes there", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  for (const name of profileNames) {
    const profiles = await createProfile(page, name, environmentFor(name), "", "opencode");
    await profiles.getByRole("button", { name: "Close" }).click();
  }

  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "first · opencode" });
  await startConversation(page, { withModels: false });
  await expect(status(page)).toHaveText("idle", { timeout: 30_000 });

  const requestsBeforeTheHeldPick = newSessionRequests();
  await (await profilePicker(page)).selectOption({ label: "held" });
  await expect(status(page)).toHaveText("starting", { timeout: 30_000 });
  await expect.poll(newSessionRequests, { timeout: 30_000 }).toBeGreaterThan(requestsBeforeTheHeldPick);

  const composer = page.locator(".composer:visible textarea");
  await composer.fill("between the picks");
  await composer.press("Enter");
  await expect(page.locator(".queue:visible .queued-text")).toHaveText("between the picks");

  await (await profilePicker(page)).selectOption({ label: "last" });
  await expect(await chosenProfile(page)).toHaveText("last", { timeout: 5_000 });
  await expect.poll(() => prompts("last"), { timeout: 5_000 }).toEqual(["between the picks"]);
  await expect(status(page)).toHaveText("idle", { timeout: 5_000 });
  expect(heldSessionsClosed()).toBe(0);

  await test.step("going back to the profile that still opens ends up open on it", async () => {
    for (const label of ["held", "last", "held"]) await (await profilePicker(page)).selectOption({ label });
    rmSync(sessionsHeld, { force: true });
    await expect(status(page)).toHaveText("idle", { timeout: 15_000 });
    await expect(await chosenProfile(page)).toHaveText("held");
    await sendMessage(page, "after the picks");
    await expect.poll(() => prompts("held")).toEqual(["after the picks"]);
    expect(prompts("last")).toEqual(["between the picks"]);
  });
  await expect.poll(heldSessionsClosed, "the session left behind is closed once it opened").toBeGreaterThan(0);

  await test.step("Stop, pressed while a picked profile opens, stops the message sent meanwhile", async () => {
    await (await profilePicker(page)).selectOption({ label: "last" });
    await expect(status(page)).toHaveText("idle", { timeout: 15_000 });
    writeFileSync(sessionsHeld, "");
    const requestsBefore = newSessionRequests();
    await (await profilePicker(page)).selectOption({ label: "held" });
    await expect.poll(newSessionRequests, { timeout: 30_000 }).toBeGreaterThan(requestsBefore);
    await composer.fill("STOPPED BEFORE the profile opened");
    await composer.press("Enter");
    await expect(page.locator(".queue:visible .queued-text")).toHaveText("STOPPED BEFORE the profile opened");
    await page.locator(".composer:visible button.stop").click();
    rmSync(sessionsHeld, { force: true });
    await expect.poll(() => prompts("held")).toEqual(["after the picks", "STOPPED BEFORE the profile opened"]);
    await expect(status(page)).toHaveText("idle", { timeout: 15_000 });
  });
});
