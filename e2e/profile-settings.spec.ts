import { expect, test } from "@playwright/test";
import { addWorkspace, createProfile, openProfiles, reloadFromRestartedHost, sendMessage, signIn, signInWithWorkspace, startConversation, waitForTurnToEnd, conversationSettings, openProfileTab } from "./helpers.ts";
import { ScriptedModel, scriptedOpencodeEnvironment } from "./scripted-model.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();
const model = new ScriptedModel();
const PROFILE = "planner";

test.beforeAll(async () => {
  await model.start();
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
  model.stop();
});

test("a profile sets the mode, YOLO and Questions of the conversations that start with it or move to it", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const plainProfile = await createProfile(page, "plain", scriptedOpencodeEnvironment(model, `${host.root}/plain`), "", "opencode");
  await plainProfile.getByRole("button", { name: "Close" }).click();
  const created = await createProfile(page, PROFILE, scriptedOpencodeEnvironment(model, `${host.root}/${PROFILE}`), "", "opencode");
  await openProfileTab(created, "Defaults");
  await expect(created.getByLabel("Profile mode", { exact: true }).locator("option")).toHaveText(["Agent's default", "Build", "Plan"], { timeout: 40_000 });
  await created.getByRole("button", { name: "Close" }).click();

  const sessionMode = async () => (await conversationSettings(page)).getByLabel("Session Mode", { exact: true });
  const yolo = async () => (await conversationSettings(page)).getByLabel("YOLO", { exact: true });
  const questions = async () => (await conversationSettings(page)).getByLabel("Questions", { exact: true });
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "plain · opencode" });
  const plain = await startConversation(page);
  await expect(await sessionMode()).toHaveValue("build");

  await test.step("the profile offers the modes the agent listed, and keeps one with YOLO and Questions", async () => {
    const editor = await openProfiles(page);
    await editor.locator(".profile-list li", { hasText: PROFILE }).click();
    await openProfileTab(editor, "Defaults");
    await expect(editor.getByLabel("Profile mode", { exact: true }).locator("option")).toContainText(["Agent's default", "Build", "Plan"]);
    await editor.getByLabel("Profile mode", { exact: true }).selectOption("plan");
    await editor.getByLabel("Profile YOLO").check();
    await editor.getByLabel("Profile questions").selectOption("next-message");
    await editor.getByRole("button", { name: "Save" }).click();
    await expect(editor.locator(".saved")).toHaveText("Saved");
    await editor.getByRole("button", { name: "Close" }).click();
  });

  let profiled = "";
  await test.step("a conversation that starts with the profile takes them", async () => {
    await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${PROFILE} · opencode` });
    profiled = await startConversation(page);
    await expect(await sessionMode()).toHaveValue("plan");
    await expect(await yolo()).toBeChecked();
    await expect(await questions()).toHaveValue("next-message");
  });

  await test.step("a conversation moved to the profile takes them too", async () => {
    await page.locator(`li[data-reorder-id="${plain}"]`).click();
    await expect(await sessionMode()).toHaveValue("build");
    await expect(await yolo()).not.toBeChecked();
    await (await conversationSettings(page)).getByLabel("Profile", { exact: true }).selectOption({ label: PROFILE });
    await expect(page.locator(".timeline:visible")).toContainText(`Now using the profile “${PROFILE}”`);
    await expect(await sessionMode()).toHaveValue("plan");
    await expect(await yolo()).toBeChecked();
    await expect(await questions()).toHaveValue("next-message");
  });

  await test.step("after a host restart before its first message, the conversation keeps the profile's mode", async () => {
    await host.stop();
    await host.start();
    await reloadFromRestartedHost(page);
    await page.locator(`li[data-reorder-id="${profiled}"]`).click();
    await sendMessage(page, "hello after the restart");
    await waitForTurnToEnd(page);
    await expect(page.locator(".timeline:visible .message.agent", { hasText: "hello after the restart" })).toBeVisible();
    await expect(await sessionMode()).toHaveValue("plan");
  });
});

test("a profile keeps which profile to go on with at its usage limit, and whether to ask first", async ({ page }) => {
  await signInWithWorkspace(page, host);
  const spare = await createProfile(page, "reserve", scriptedOpencodeEnvironment(model, `${host.root}/reserve`), "", "opencode");
  await spare.getByRole("button", { name: "Close" }).click();
  const editor = await createProfile(page, "steady", scriptedOpencodeEnvironment(model, `${host.root}/steady`), "", "opencode");
  const fallback = editor.getByLabel("Profile to continue on at the usage limit");
  const picked = fallback.locator("option:checked");
  const withoutAsking = editor.getByLabel("Continue there without asking");

  const save = async () => {
    await editor.getByRole("button", { name: "Save" }).click();
    await expect(editor.locator(".saved")).toHaveText("Saved");
  };
  const reopenAfterReload = async () => {
    await page.reload();
    await openProfiles(page);
    await editor.locator(".profile-list li", { hasText: "steady" }).click();
    await openProfileTab(editor, "Defaults");
  };

  await openProfileTab(editor, "Defaults");
  await expect(picked).toHaveText("Wait for the reset");
  await expect(fallback.locator("option", { hasText: "steady" })).toHaveCount(0);
  await expect(withoutAsking).toBeHidden();
  await fallback.selectOption({ label: "reserve · opencode" });
  await withoutAsking.check();
  await save();

  await reopenAfterReload();
  await expect(picked).toHaveText("reserve · opencode");
  await expect(withoutAsking).toBeChecked();
  await fallback.selectOption({ label: "Wait for the reset" });
  await expect(withoutAsking).toBeHidden();
  await save();

  await reopenAfterReload();
  await expect(picked).toHaveText("Wait for the reset");
  await expect(withoutAsking).toBeHidden();
  await fallback.selectOption({ label: "reserve · opencode" });
  await expect(withoutAsking).not.toBeChecked();
});
