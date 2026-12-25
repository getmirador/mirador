import { expect, test, type Page } from "@playwright/test";
import { FakeClaudeApi, subscriptionEnvironment } from "./fake-claude-api.ts";
import { addWorkspace, conversationSettings, createProfile, lastAgentMessage, openProfiles, openProfileTab, sendMessage, signIn, startConversation, waitForTurnToEnd } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();
/** Two Claude accounts, each with a settings folder of its own. */
const work = new FakeClaudeApi();
const spare = new FakeClaudeApi();
const CONTINUE = "Continue where you left off.";

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await work.start();
  await spare.start();
  spare.limited = false;
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
  work.stop();
  spare.stop();
});

const notice = (page: Page) => page.getByRole("region", { name: "Usage limit" }).filter({ visible: true });
const userMessages = (page: Page) => page.locator(".timeline:visible .message.user");
const profileShown = async (page: Page) => (await conversationSettings(page)).getByLabel("Profile", { exact: true }).locator("option:checked");

async function setFallback(page: Page, fallback: string, { withoutAsking }: { withoutAsking: boolean }) {
  const profiles = await openProfiles(page);
  await profiles.locator(".profile-list li", { hasText: "Work" }).click();
  await openProfileTab(profiles, "Defaults");
  await profiles.getByLabel("Profile to continue on when this one can't").selectOption({ label: `${fallback} · Claude Code` });
  await profiles.getByLabel("Continue there without asking").setChecked(withoutAsking);
  await profiles.getByRole("button", { name: "Save" }).click();
  await expect(profiles.locator(".saved")).toHaveText("Saved");
  await profiles.getByRole("button", { name: "Close" }).click();
}

const startOnWork = async (page: Page) => {
  await page.getByRole("navigation").getByLabel("Agent", { exact: true }).selectOption({ label: "Work · Claude Code" });
  await startConversation(page);
};

test("a conversation waiting at its usage limit offers the fallback its profile gets meanwhile, and one click goes on there", async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  await (await createProfile(page, "Spare", subscriptionEnvironment(spare))).getByRole("button", { name: "Close" }).click();
  await (await createProfile(page, "Work", subscriptionEnvironment(work))).getByRole("button", { name: "Close" }).click();
  await startOnWork(page);

  work.limited = false;
  await sendMessage(page, "plan the parser");
  await expect(lastAgentMessage(page)).toHaveText("Answered: plan the parser", { timeout: 120_000 });
  await waitForTurnToEnd(page);
  work.limited = true;
  await sendMessage(page, "write the parser");
  await expect(notice(page)).toContainText("the agent continues by itself at", { timeout: 120_000 });
  await waitForTurnToEnd(page);
  await sendMessage(page, "and its tests");
  await expect(notice(page).getByRole("button", { name: /^Continue on/ })).toHaveCount(0);

  await setFallback(page, "Spare", { withoutAsking: false });
  await notice(page).getByRole("button", { name: "Continue on Spare" }).click();
  await expect(notice(page)).toHaveCount(0, { timeout: 60_000 });
  await expect(userMessages(page)).toHaveText(["plan the parser", "write the parser", CONTINUE, "and its tests"], { timeout: 120_000 });
  await expect(lastAgentMessage(page)).toHaveText("Answered: and its tests", { timeout: 120_000 });
  await waitForTurnToEnd(page);
  await expect(page.locator(".timeline:visible .notice-line", { hasText: "Now using the profile “Spare”" })).not.toContainText("usage limit");
  await expect(await profileShown(page)).toHaveText("Spare");
  expect(spare.history.flat().join("\n"), "the other account's session hears what came before").toContain("write the parser");
  expect(work.answered.concat(work.refused)).not.toContain(CONTINUE);
});

test("with Without asking, the conversation goes on there by itself and says why", async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page, host);
  await setFallback(page, "Spare", { withoutAsking: true });
  await startOnWork(page);
  await sendMessage(page, "sum the notes up");

  await expect(page.locator(".timeline:visible .notice-line", { hasText: "Now using the profile “Spare”" })).toContainText(/The profile “Work” reached its usage limit, which resets at .+\. Now using/, { timeout: 120_000 });
  await expect(userMessages(page)).toHaveText(["sum the notes up", CONTINUE], { timeout: 120_000 });
  await expect(lastAgentMessage(page), "the other account's session hears what came before").toContainText(/User: sum the notes up.+Continue where you left off\.$/s, { timeout: 120_000 });
  await waitForTurnToEnd(page);
  await expect(notice(page)).toHaveCount(0);
  await expect(await profileShown(page)).toHaveText("Spare");
});

test("a fallback whose agent can't start leaves the conversation waiting on its own profile, and says so", async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page, host);
  await (await createProfile(page, "Broken", subscriptionEnvironment(spare), "exit 3")).getByRole("button", { name: "Close" }).click();
  await setFallback(page, "Broken", { withoutAsking: true });
  await startOnWork(page);
  await sendMessage(page, "tidy the notes");

  await expect(page.locator(".status-detail:visible")).toContainText("Could not go on with the profile “Broken”: ", { timeout: 120_000 });
  await expect(notice(page)).toContainText("the agent continues by itself at");
  await expect(notice(page).getByRole("button", { name: "Continue on Broken" })).toBeVisible();
  await expect(page.locator(".timeline:visible .notice-line", { hasText: "Now using the profile" })).toHaveCount(0);
  await expect(await profileShown(page)).toHaveText("Work");
  await expect(userMessages(page)).toHaveText(["tidy the notes"]);
});

const failedTurns = (page: Page) => page.locator(".timeline:visible .error-line", { hasText: "502" });

test("a failing provider is tried once more by itself, then the failed turn offers the fallback, and one click goes on there", async ({ page }) => {
  test.setTimeout(300_000);
  work.limited = false;
  work.failing = true;
  await signIn(page, host);
  await setFallback(page, "Spare", { withoutAsking: false });
  await startOnWork(page);
  await sendMessage(page, "list the open questions");

  const offer = page.locator(".try-again-line:visible").getByRole("button", { name: "Continue on Spare" });
  await expect(offer).toBeVisible({ timeout: 240_000 });
  await expect(userMessages(page)).toHaveText(["list the open questions", CONTINUE]);
  await expect(failedTurns(page)).toHaveCount(2);
  await expect(page.locator(".try-again-line:visible").getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(await profileShown(page)).toHaveText("Work");

  await offer.click();
  await expect(userMessages(page)).toHaveText(["list the open questions", CONTINUE, CONTINUE], { timeout: 120_000 });
  await expect(lastAgentMessage(page)).toContainText("Answered:", { timeout: 120_000 });
  await waitForTurnToEnd(page);
  await expect(page.locator(".try-again-line:visible")).toHaveCount(0);
  await expect(await profileShown(page)).toHaveText("Spare");
});

test("with Without asking, a provider that keeps failing has the conversation go on there by itself, which says why", async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page, host);
  await setFallback(page, "Spare", { withoutAsking: true });
  await startOnWork(page);
  await sendMessage(page, "draft the summary");

  await expect(page.locator(".timeline:visible .notice-line", { hasText: "Now using the profile “Spare”" })).toContainText("The profile “Work” stopped at an error of its provider.", { timeout: 240_000 });
  await expect(userMessages(page)).toHaveText(["draft the summary", CONTINUE, CONTINUE], { timeout: 120_000 });
  await expect(lastAgentMessage(page)).toContainText("Answered:", { timeout: 120_000 });
  await waitForTurnToEnd(page);
  await expect(await profileShown(page)).toHaveText("Spare");
});
