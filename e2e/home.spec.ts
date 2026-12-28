import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { callCanvasTool, createProfile, sendMessage, signIn, startConversation, waitForTurnToEnd } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const toolDone = join(host.root, "tool-done");
const replyHeld = join(host.root, "reply-held");

test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), {
    FAKE_ACP_PROMPTS: join(host.root, "prompts"),
    FAKE_ACP_SAY_HELD_BY: replyHeld,
  });
  await host.start();
});
test.afterAll(async () => {
  writeFileSync(toolDone, "");
  await host.stop();
  await host.cleanUp();
});

async function startTitled(page: Page, title: string) {
  const conversationId = await startConversation(page, { withModels: false });
  await sendMessage(page, `TITLE ${title}`);
  await expect(page.locator(".chat-header:visible h2")).toHaveText(title);
  await waitForTurnToEnd(page);
  return conversationId;
}

const openedConversation = (conversationId: string) => new RegExp(`#/c/${conversationId}$`);

test("with no conversation open, the home page lists what waits for you, what is at work and the recent conversations", async ({ page }) => {
  const home = page.locator(".home");
  const heading = page.getByRole("heading", { name: "No conversation selected" });
  const starters = page.getByRole("heading", { name: "What shall we start with?" });
  const nothingWaits = home.getByText("Nothing waits for you.");
  const section = (name: string) => home.getByRole("region", { name });
  const rows = (name: string) => section(name).locator("li");
  const row = (name: string, title: string) => rows(name).filter({ has: page.getByRole("button", { name: title, exact: true }) });
  const goHome = async () => {
    await page.goto(host.origin);
    await expect(heading).toBeVisible();
  };

  await signIn(page, host);
  await test.step("without a workspace it offers things to start with", async () => {
    await expect(starters).toBeVisible();
    await expect(page.getByRole("button", { name: "Make a weekly meal plan with a shopping list" })).toBeVisible();
    await expect(home).toHaveCount(0);
  });

  await test.step("with a workspace and no conversations it says that nothing waits", async () => {
    await page.getByRole("button", { name: "Another folder…" }).click();
    const directory = page.getByLabel("Workspace directory");
    await directory.fill(host.projectDir);
    await directory.press("Enter");
    await expect(nothingWaits).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(starters).toHaveCount(0);
    await expect(home.locator("section")).toHaveCount(0);
  });

  const profiles = await createProfile(page, "fake", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "fake · opencode" });
  const asking = await startTitled(page, "Choose the layout");
  const working = await startTitled(page, "Long job");
  await sendMessage(page, `TOOL UNTIL ${toolDone}`);
  const quiet = await startTitled(page, "Quiet one");
  const approving = await startTitled(page, "Clean the build");
  await sendMessage(page, `TOOLS [{"kind":"execute","title":"rm -rf build"}]`);
  await expect(page.locator(".permission.pending")).toBeVisible();
  const answered = callCanvasTool(host, asking, "ask", {
    question: "Which layout?",
    options: [{ label: "Grid", description: "Cards side by side", recommended: true }, { label: "List" }],
  });
  await expect(page.locator(`.workspace li[data-reorder-id="${asking}"] .waiting-pill`)).toHaveText("Needs you");

  await test.step("the ones waiting for you show what they ask, and the working one the step it is at", async () => {
    await goHome();
    await expect(rows("Waiting for you").getByRole("button", { name: /Clean the build|Choose the layout/ })).toHaveText(["Clean the build", "Choose the layout"]);
    const question = row("Waiting for you", "Choose the layout");
    await expect(question.locator(".waiting-pill")).toHaveText("Needs you");
    await expect(question.locator(".home-row-workspace")).toHaveText("project");
    await expect(question).toContainText("Which layout?");
    const recommended = question.getByRole("button", { name: "Grid" });
    await expect(recommended).toHaveClass("primary");
    await expect(recommended).toHaveAttribute("data-hint", "Cards side by side");
    await expect(question.getByRole("button", { name: "List" })).not.toHaveClass("primary");
    const permission = row("Waiting for you", "Clean the build");
    await expect(permission.locator(".home-row-words")).toHaveText("rm -rf build");
    await expect(permission.getByRole("button")).toHaveCount(1);
    await expect(row("At work", "Long job")).toContainText("step 1: ");
    await expect(rows("At work")).toHaveCount(1);
    await expect(section("Recent")).toHaveCount(0);
    await expect(nothingWaits).toHaveCount(0);
  });

  await test.step("a simple question is answered in place, without opening its conversation", async () => {
    await row("Waiting for you", "Choose the layout").getByRole("button", { name: "Grid" }).dblclick();
    expect(await answered).toContain("Grid");
    await expect(page.locator(".notice"), "a second click on it says nothing").toHaveCount(0);
    await expect(row("Waiting for you", "Choose the layout")).toHaveCount(0);
    await expect(rows("Waiting for you")).toHaveCount(1);
    await expect(page).not.toHaveURL(/#\/c\//);
  });

  await test.step("a click on a row opens its conversation, where a permission is answered", async () => {
    await row("Waiting for you", "Clean the build").locator(".home-row-words").click();
    await expect(page).toHaveURL(openedConversation(approving));
    await page.locator(".permission.pending button.option-allow_once").click();
    await waitForTurnToEnd(page);
  });

  await test.step("when nothing waits, the recent conversations are listed, and open from the keyboard", async () => {
    await goHome();
    await expect(nothingWaits).toBeVisible();
    await expect(section("Waiting for you")).toHaveCount(0);
    await expect(rows("Recent").getByRole("button")).toHaveText(["Clean the build", "Quiet one", "Choose the layout"]);
    await rows("Recent").getByRole("button", { name: "Quiet one" }).press("Enter");
    await expect(page).toHaveURL(openedConversation(quiet));
    await goHome();
    await rows("Recent").getByRole("button", { name: "Choose the layout" }).press("Space");
    await expect(page).toHaveURL(openedConversation(asking));
  });

  await test.step("a turn that ends while you are on the home page moves to what waits, with its last words", async () => {
    await page.locator(`.workspace li[data-reorder-id="${quiet}"]`).click();
    writeFileSync(replyHeld, "");
    await sendMessage(page, "SAY All tests pass.");
    await goHome();
    await expect(row("At work", "Quiet one")).toBeVisible();
    rmSync(replyHeld);
    await expect(row("Waiting for you", "Quiet one").locator(".waiting-pill")).toHaveText("Done");
    await expect(row("Waiting for you", "Quiet one").locator(".home-row-words")).toHaveText("All tests pass.");
    await expect(row("At work", "Quiet one")).toHaveCount(0);
  });

  await test.step("it fits a narrow window", async () => {
    await page.setViewportSize({ width: 400, height: 800 });
    await expect(row("At work", "Long job")).toBeVisible();
    expect(await home.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  });

  await test.step("a click on a working conversation opens it", async () => {
    await row("At work", "Long job").getByRole("button", { name: "Long job" }).click();
    await expect(page).toHaveURL(openedConversation(working));
  });
});
