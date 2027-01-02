import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, callCanvasTool, createProfile, sendMessage, signIn, untilFramePainted } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const promptsFile = join(host.root, "prompts");
const agentSaw = () => readFileSync(promptsFile, "utf8");
const profileName = "price runs";

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  cpSync(join(import.meta.dirname, "..", "tests", "fixtures", "folding-plugins", "keeper"), join(host.dataDir, "plugins", "keeper"), { recursive: true });
  cpSync(join(import.meta.dirname, "..", "tests", "fixtures", "canvas-plugins", "board"), join(host.dataDir, "plugins", "board"), { recursive: true });
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: promptsFile });
  writeFileSync(promptsFile, "");
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const tabFrame = (page: Page) => page.locator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");
const tabView = (page: Page) => page.frameLocator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");
const tabToggle = (page: Page, title: string) => page.locator(".canvas-panel:visible .workspace-tab-toggle").filter({ hasText: new RegExp(`^${title}$`) });
const workspaceList = (page: Page) => page.locator(".workspace > ul");
const fold = (page: Page) => page.locator(".workspace .plugin-fold");
const foldToggle = (page: Page) => fold(page).locator(".section-toggle");

test("a plugin keeps the runs it starts in a fold of their own, and brings one up into the list", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, profileName, "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${profileName} · opencode` });
  const previousUrl = page.url();
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await expect(page).not.toHaveURL(previousUrl);

  await test.step("the runs the plugin starts go into its fold, named and counted, and stay out of the list", async () => {
    await tabToggle(page, "Keeper").click();
    await untilFramePainted(page, tabFrame(page));
    await expect(tabView(page).locator("#profile option", { hasText: profileName })).toBeAttached();
    await tabView(page).locator("#profile").selectOption(profileName);
    await tabView(page).getByRole("button", { name: "Start a run" }).click();
    await expect(foldToggle(page)).toHaveText("Price watch · 1");
    await tabView(page).getByRole("button", { name: "Start a run" }).click();
    await expect(foldToggle(page)).toHaveText("Price watch · 2");
    await tabView(page).getByRole("button", { name: "Start a run" }).click();
    await expect(foldToggle(page)).toHaveText("Price watch · 3");
    await expect.poll(() => agentSaw().split("Check the price\n").length - 1).toBe(3);
    await expect(workspaceList(page).locator("li", { hasText: "Price watch run" })).toHaveCount(0);
  });

  await test.step("the fold opens on its runs, the newest first, with no Done mark, and one opens like any conversation", async () => {
    await foldToggle(page).click();
    await expect(fold(page).locator("li .conversation-title")).toHaveText(["Price watch run 3", "Price watch run 2", "Price watch run 1"]);
    await expect(fold(page).locator(".waiting-pill")).toHaveCount(0);
    await fold(page).locator("li", { hasText: "Price watch run 1" }).click();
    await expect(page.locator(".chat-header:visible")).toContainText("Price watch run 1");
  });

  await test.step("a run shows as working while a task it handed over works, and keeps the task under it in the fold", async () => {
    const runId = page.url().match(/#\/c\/(.+)$/)![1]!;
    const run = fold(page).locator(`li[data-reorder-id="${runId}"]`);
    await expect(run.locator(".dot")).toHaveClass(/status-idle/);
    const taskTitle = "STOPPED QUIET Look up the old price";
    await callCanvasTool(host, runId, "hand_over", { profile: profileName, task: taskTitle });
    await expect(run.locator(".dot"), "the run works through its task").toHaveClass(/status-running/);
    await expect(workspaceList(page).getByText(taskTitle), "the task is no row of the list").toHaveCount(0);
    await expect(foldToggle(page), "the fold counts its runs alone").toHaveText("Price watch · 3");

    await run.getByRole("button", { name: "1 delegated" }).click();
    const task = fold(page).locator("li.under-caller", { hasText: taskTitle });
    await expect(task.locator(".dot")).toHaveClass(/status-running/);

    const card = page.locator(".delegated-tasks:visible li", { hasText: taskTitle });
    await card.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(run.locator(".dot"), "the run is idle again once its task stopped").toHaveClass(/status-idle/);
    await card.getByRole("button", { name: "Dismiss" }).click();
    await expect(task).toHaveCount(0);
  });

  await test.step("a run the user writes in moves into the list", async () => {
    await sendMessage(page, "Why did the price drop?");
    await expect(workspaceList(page).locator("li", { hasText: "Price watch run 1" })).toBeVisible();
    await expect(foldToggle(page)).toHaveText("Price watch · 2");
    await expect(fold(page).locator("li .conversation-title")).toHaveText(["Price watch run 3", "Price watch run 2"]);
    await workspaceList(page).locator("li").filter({ hasNotText: "Price watch run" }).click();
    await untilFramePainted(page, tabFrame(page));
  });

  await test.step("the run the plugin brings up moves into the list, marked Done, and leaves the other in the fold", async () => {
    await tabView(page).getByRole("button", { name: "Bring up the latest" }).click();
    await expect(tabView(page).locator("#said")).toHaveText("Brought up");
    const broughtUp = workspaceList(page).locator("li", { hasText: "Price watch run 3" });
    await expect(broughtUp).toBeVisible();
    await expect(broughtUp.locator(".waiting-pill")).toHaveText("Done");
    await expect(foldToggle(page)).toHaveText("Price watch · 1");
  });

  await test.step("the fold's trash deletes what it holds, once confirmed, and the fold goes with it", async () => {
    await fold(page).locator(".older-heading").hover();
    await fold(page).getByRole("button", { name: "Delete the conversations in Price watch…" }).click();
    const prompt = page.getByRole("alertdialog", { name: "Delete the conversation in Price watch?" });
    await expect(prompt.locator("li")).toHaveText(["Price watch run 2"]);
    await prompt.getByRole("button", { name: "Delete 1 conversation" }).click();
    await expect(fold(page)).toHaveCount(0);
    await expect(workspaceList(page).locator("li", { hasText: "Price watch run 3" })).toBeVisible();
    await expect(workspaceList(page).locator("li", { hasText: "Price watch run 1" })).toBeVisible();
  });
});
